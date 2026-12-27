import { inningsComplete, normalizeDelivery, scoreInnings } from './cricket.js';
import { createPredictions, nextPrediction } from './predictions.js';
import { playerStats } from './players.js';

export class DeliveryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// One atomic migration. Backfill in primary-key order without loading the whole log.
function migrate(db) {
  const columns = db.pragma('table_info(balls)').map(column => column.name);
  if (!columns.includes('ai_line')) db.exec('ALTER TABLE balls ADD COLUMN ai_line TEXT');
  if (!columns.includes('extra_type')) {
    db.exec(`
      ALTER TABLE balls ADD COLUMN extra_type TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE balls ADD COLUMN is_legal INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE balls ADD COLUMN total_runs INTEGER NOT NULL DEFAULT 0;
      UPDATE balls SET extra_type=CASE WHEN extras>0 THEN 'no_ball' ELSE 'none' END,
        is_legal=CASE WHEN extras>0 THEN 0 ELSE 1 END, total_runs=runs+extras;
    `);
  }
  if (!columns.includes('score_after')) {
    db.exec('ALTER TABLE balls ADD COLUMN score_after TEXT');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS innings_history ON balls(match_id,innings,seq);
    CREATE INDEX IF NOT EXISTS over_history ON balls(match_id,innings,over_number);
    CREATE INDEX IF NOT EXISTS prediction_over ON predictions(match_id,innings,over_number);
    CREATE TABLE IF NOT EXISTS delivery_requests (
      match_id TEXT NOT NULL, request_key TEXT NOT NULL, payload TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY(match_id,request_key),
      FOREIGN KEY(match_id,seq) REFERENCES balls(match_id,seq)
    );
  `);
  if (!db.prepare('SELECT 1 FROM balls WHERE score_after IS NULL LIMIT 1').get()) return;

  const batch = db.prepare(`
    SELECT * FROM balls WHERE (match_id,seq) > (?,?) ORDER BY match_id,seq LIMIT 256
  `);
  const save = db.prepare('UPDATE balls SET score_after=? WHERE match_id=? AND seq=?');
  let match = '';
  let cursor = 0;
  const scores = new Map();
  for (;;) {
    const rows = batch.all(match, cursor);
    if (!rows.length) return;
    for (const row of rows) {
      if (match !== row.match_id) scores.clear();
      match = row.match_id;
      cursor = row.seq;
      const score = scoreDelivery(row, scores.get(row.innings), scores.get(row.innings - 1));
      scores.set(row.innings, score);
      save.run(JSON.stringify(score), match, cursor);
    }
  }
}

function scoreDelivery(row, before, first) {
  const score = scoreInnings([row], before);
  if (row.innings % 2 === 0 && first) {
    const { players, ...firstInnings } = first;
    return { ...score, target: first.runs + 1, firstInnings };
  }
  return score;
}

function publicBall(row) {
  const score = JSON.parse(row.score_after);
  const ball = {
    matchId: row.match_id, seq: row.seq, innings: row.innings,
    over: row.over_number, ball: row.ball_number,
    runs: row.runs, totalRuns: row.total_runs, wicket: Boolean(row.wicket),
    extras: { type: row.extra_type, runs: row.extras }, legal: Boolean(row.is_legal),
    commentary: row.ai_line || row.commentary, commentaryMode: row.ai_line ? 'openai' : 'local',
    batter: score.players?.batter, bowler: score.players?.bowler, createdAt: row.created_at,
    score, inningsComplete: inningsComplete(score),
  };
  return { ...ball, nextPrediction: nextPrediction(ball) };
}

function commentary(delivery) {
  const { wicket, totalRuns, extrasRuns, extraType } = delivery;
  const detail = extrasRuns ? ` (${extrasRuns} ${extraType.replace('_', ' ')} extra${extrasRuns === 1 ? '' : 's'})` : '';
  return `${wicket ? 'WICKET! ' : ''}${totalRuns} run${totalRuns === 1 ? '' : 's'}${detail}.`;
}

export function createBallStore(db) {
  db.transaction(migrate).immediate(db);
  const predictions = createPredictions(db);
  const matchById = db.prepare('SELECT id,source,innings FROM matches WHERE id=?');
  const changeInnings = db.prepare('UPDATE matches SET innings=? WHERE id=?');
  const last = db.prepare('SELECT seq FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1');
  const previous = db.prepare(`
    SELECT score_after FROM balls WHERE match_id=? AND innings=? ORDER BY seq DESC LIMIT 1
  `);
  const readBatch = db.prepare(`
    SELECT * FROM balls WHERE match_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?
  `);
  const insert = db.prepare(`
    INSERT INTO balls(match_id,seq,innings,over_number,ball_number,runs,wicket,extras,
      commentary,created_at,extra_type,is_legal,total_runs,score_after)
    VALUES (@match_id,@seq,@innings,@over_number,@ball_number,@runs,@wicket,@extras,
      @commentary,@created_at,@extra_type,@is_legal,@total_runs,@score_after)
  `);
  const remember = db.prepare('INSERT INTO delivery_requests VALUES (?,?,?,?)');
  const findRequest = db.prepare(`
    SELECT b.*,r.payload FROM delivery_requests r JOIN balls b USING(match_id,seq)
    WHERE r.match_id=? AND r.request_key=?
  `);
  function totals(match, innings = 1) {
    const row = previous.get(match, innings);
    return row ? JSON.parse(row.score_after) : scoreInnings([]);
  }

  const head = match => last.get(match)?.seq ?? 0;

  // BEGIN IMMEDIATE serializes writers before reading the last committed sequence.
  // The log itself doubles as the durable queue for reconnecting sockets.
  const append = db.transaction((match, input, requestKey, timestamp) => {
    const record = matchById.get(match);
    if (!record) throw new DeliveryError(404, 'Match not found.');
    if (record.source !== 'simulator') throw new DeliveryError(403, 'This match uses a live provider.');
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new DeliveryError(400, 'Expected a delivery object.');
    }
    if (requestKey !== undefined && !/^[a-zA-Z0-9._:-]{1,128}$/.test(requestKey)) {
      throw new DeliveryError(400, 'Invalid Idempotency-Key.');
    }
    const extrasRuns = input.extrasRuns ?? input.extras ?? 0;
    let delivery;
    try {
      delivery = normalizeDelivery({
        batRuns: input.batRuns ?? input.runs ?? 0,
        extrasRuns, extraType: input.extraType ?? (extrasRuns ? 'no_ball' : 'none'),
        wicket: input.wicket ?? false,
      });
    } catch (error) {
      if (error instanceof TypeError) throw new DeliveryError(400, error.message);
      throw error;
    }
    const payload = JSON.stringify([input.innings, input.over, delivery]);
    if (requestKey) {
      const existing = findRequest.get(match, requestKey);
      if (existing) {
        if (existing.payload !== payload) throw new DeliveryError(409, 'Key already used for another delivery.');
        return { ball: publicBall(existing), duplicate: true };
      }
    }

    // The final score stays visible until the next delivery. Innings IDs never
    // repeat, including across demo games, so old predictions cannot collide.
    let innings = record.innings;
    let before = totals(match, innings);
    if (inningsComplete(before)) {
      innings += 1;
      changeInnings.run(innings, match);
      before = scoreInnings([]);
    }
    const over = Math.floor(before.legalBalls / 6);
    const ballNumber = before.legalBalls % 6 + 1;
    for (const [name, expected] of Object.entries({ innings, over })) {
      const value = input[name];
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || value < (name === 'innings' ? 1 : 0)) {
        throw new DeliveryError(400, `Invalid ${name}.`);
      }
      if (value !== expected) throw new DeliveryError(409, `Current ${name} is ${expected}.`);
    }
    const row = {
      match_id: match, seq: head(match) + 1, innings, over_number: over, ball_number: ballNumber,
      runs: delivery.batRuns, wicket: Number(delivery.wicket), extras: delivery.extrasRuns,
      total_runs: delivery.totalRuns, extra_type: delivery.extraType, is_legal: Number(delivery.legal),
      commentary: commentary(delivery), created_at: new Date(timestamp ?? Date.now()).toISOString(),
    };
    const first = innings % 2 === 0 ? totals(match, innings - 1) : undefined;
    const players = playerStats(row, before);
    row.score_after = JSON.stringify({ ...scoreDelivery(row, before, first), players });
    insert.run(row);
    if (requestKey) remember.run(match, requestKey, payload, row.seq);
    const ball = publicBall(row);
    predictions.onDelivery(ball);
    return { ball, overComplete: ball.legal && ball.ball === 6, duplicate: false };
  });

  return {
    append: append.immediate, totals, head, predictions,
    exists: match => Boolean(matchById.get(match)),
    page: (match, since, through, limit) => readBatch.all(match, since, through, limit).map(publicBall),
  };
}
