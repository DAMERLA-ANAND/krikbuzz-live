import { randomUUID } from 'node:crypto';
import { aiEnabled, moderateChat } from './ai.js';
import { ApiError, asyncRoute } from './security.js';

const pageSize = 50;
const policy = 'cricket-v1';
const rejected = () => new ApiError(422, 'CHAT_BLOCKED', 'Please remove abusive language or threats and try again.');

function migrate(db) {
  if (!db.pragma('table_info(chat)').some(column => column.name === 'seq')) {
    db.exec(`
      ALTER TABLE chat ADD COLUMN seq INTEGER;
      ALTER TABLE chat ADD COLUMN request_key TEXT;
      ALTER TABLE chat ADD COLUMN moderation TEXT NOT NULL DEFAULT 'legacy';
      WITH ordered AS MATERIALIZED (
        SELECT id, ROW_NUMBER() OVER(PARTITION BY match_id ORDER BY created_at,rowid) AS n FROM chat
      )
      UPDATE chat SET seq=ordered.n FROM ordered WHERE chat.id=ordered.id;
      CREATE UNIQUE INDEX chat_sequence ON chat(match_id,seq);
      CREATE UNIQUE INDEX chat_retry ON chat(match_id,user_id,request_key) WHERE request_key IS NOT NULL;
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_attempts(user_id TEXT NOT NULL, attempted_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_user_time ON chat_attempts(user_id,attempted_at);
    CREATE INDEX IF NOT EXISTS chat_time ON chat_attempts(attempted_at);
  `);
}

// Keep the original display text. Normalize only the policy comparison.
function blockedLocally(value) {
  const text = value.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '')
    .replace(/[01345@$]/g, c => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', '@': 'a', '$': 's' })[c]);
  const insults = /\b(?:fuck(?:ing|er|ed)?|shit|bitch|cunt|asshole|bastard|dickhead|idiot|moron|slut|motherfucker|madarchod|behenchod|bhenchod|chutiya|kys)\b/i;
  const threats = /\b(?:kill yourself|go die|(?:kill|hurt|rape) (?:you|him|her|them|your family)|i(?:'ll| will) kill)\b/i;
  return insults.test(text) || threats.test(text.replace(/[^\p{L}']+/gu, ' ')) ||
    /\bf[\W_]*u[\W_]*c[\W_]*k\b/i.test(text) || /मादरचोद|बहनचोद|चूतिया/u.test(text);
}

async function review(text, name) {
  if (blockedLocally(text) || blockedLocally(name)) throw rejected();
  if (!aiEnabled) return policy + '/local';
  const decision = await moderateChat(text, name);
  if (!decision) {
    throw new ApiError(503, 'MODERATION_UNAVAILABLE', 'Moderation is temporarily unavailable. Your message was not posted.');
  }
  if (decision.blocked) throw rejected();
  return policy + '/' + decision.model;
}

function cursor(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ApiError(400, 'INVALID_CHAT_CURSOR', 'Invalid chat cursor.');
  }
  return Number(value);
}

export function installChat(app, db, auth, broadcast) {
  db.transaction(migrate).immediate(db);
  const fields = 'id,match_id AS matchId,seq,name,text,created_at AS createdAt';
  const latest = db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM chat WHERE match_id=?');
  const after = db.prepare(`SELECT ${fields} FROM chat WHERE match_id=? AND seq>? ORDER BY seq LIMIT ?`);
  const before = db.prepare(`SELECT ${fields} FROM chat WHERE match_id=? AND seq<? ORDER BY seq DESC LIMIT ?`);
  const previous = db.prepare(`SELECT ${fields} FROM chat WHERE match_id=? AND user_id=? AND request_key=?`);
  const prune = db.prepare('DELETE FROM chat_attempts WHERE attempted_at<=?');
  const usage = db.prepare('SELECT COUNT(*) AS count,MIN(attempted_at) AS first FROM chat_attempts WHERE user_id=?');
  const reserve = db.prepare('INSERT INTO chat_attempts VALUES(?,?)');
  const active = db.prepare('SELECT 1 FROM sessions WHERE id=? AND user_id=? AND expires_at>?');
  const insert = db.prepare(`
    INSERT INTO chat(id,user_id,match_id,seq,name,text,created_at,request_key,moderation)
    VALUES(@id,@userId,@matchId,@seq,@name,@text,@createdAt,@key,@moderation)
  `);

  const history = db.transaction((match, query) => {
    if (query.since !== undefined && query.before !== undefined) {
      throw new ApiError(400, 'INVALID_CHAT_CURSOR', 'Choose either since or before.');
    }
    const head = latest.get(match).seq;
    const since = query.since === undefined ? null : cursor(query.since);
    const reset = since !== null && since > head;
    const forward = since !== null && !reset;
    const until = query.before === undefined ? head + 1 : cursor(query.before);
    const rows = forward ? after.all(match, since, pageSize) : before.all(match, until, pageSize).reverse();
    return {
      messages: rows, head, reset,
      hasMore: forward && (rows.at(-1)?.seq ?? since) < head,
      hasOlder: rows.length > 0 && rows[0].seq > 1,
      moderation: aiEnabled ? 'openai' : 'local',
    };
  });

  function existing(input) {
    if (!input.key) return null;
    const old = previous.get(input.matchId, input.userId, input.key);
    if (old && old.text !== input.text) {
      throw new ApiError(409, 'CHAT_KEY_CONFLICT', 'This request key was already used for a different message.');
    }
    return old;
  }

  // Reserve before awaiting moderation so concurrent requests share the limit.
  const admit = db.transaction(input => {
    const message = existing(input);
    if (message) return { message };
    const now = Date.now();
    prune.run(now - 10000);
    const { count, first } = usage.get(input.userId);
    if (count >= 5) return { seconds: Math.ceil((first + 10000 - now) / 1000) };
    reserve.run(input.userId, now);
    return {};
  });

  const commit = db.transaction((input, sessionId, moderation) => {
    if (!active.get(sessionId, input.userId, Date.now())) {
      throw new ApiError(401, 'SESSION_INVALID', 'Sign in to continue.');
    }
    const duplicate = existing(input);
    if (duplicate) return { message: duplicate, duplicate: true };
    const { matchId, name, text } = input;
    const message = {
      id: randomUUID(), matchId, seq: latest.get(matchId).seq + 1,
      name, text, createdAt: new Date().toISOString(),
    };
    insert.run({ ...message, userId: input.userId, key: input.key, moderation });
    return { message, duplicate: false };
  });

  app.get('/api/matches/:id/chat', (req, res) => res.json(history(req.params.id, req.query)));
  app.post('/api/matches/:id/chat', auth, asyncRoute(async (req, res) => {
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    const key = req.get('Idempotency-Key') ?? null;
    if (!text.replace(/[\p{Cf}\s]/gu, '') || text.length > 500 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text)) {
      throw new ApiError(400, 'INVALID_CHAT', 'Enter a single message of 1–500 characters.');
    }
    if (key !== null && !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
      throw new ApiError(400, 'INVALID_CHAT_KEY', 'Invalid Idempotency-Key.');
    }
    const input = { matchId: req.params.id, userId: req.user.id, name: req.user.name, text, key };
    const admission = admit.immediate(input);
    if (admission.message) return res.json({ message: admission.message });
    if (admission.seconds) {
      res.set('Retry-After', String(admission.seconds));
      throw new ApiError(429, 'RATE_LIMITED', 'Five messages per 10 seconds. Please slow down.');
    }
    const moderation = await review(text, input.name);
    const { message, duplicate } = commit.immediate(input, req.sessionId, moderation);
    if (!duplicate) broadcast(input.matchId, { type: 'chat', message });
    res.status(duplicate ? 200 : 201).json({ message });
  }));
}
