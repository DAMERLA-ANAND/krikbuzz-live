import { randomUUID } from 'node:crypto';
import { inningsComplete } from './cricket.js';
import { ApiError } from './security.js';

const buckets = ['0-5', '6-10', '11+'];
const pageSize = 20;

export function runsBucket(runs) {
  return runs <= 5 ? buckets[0] : runs <= 10 ? buckets[1] : buckets[2];
}

export function predictionPoints(pick, runs) {
  if (!buckets.includes(pick)) return 0;
  const distance = Math.abs(buckets.indexOf(pick) - buckets.indexOf(runsBucket(runs)));
  return [10, 3, 0][distance] ?? 0;
}

// Use the last actual delivery, including a wide or no-ball, to close voting.
// The sixth legal ball leaves the following window open until its first delivery.
export function nextPrediction(last) {
  if (!last) return { innings: 1, over: 0 };
  if (last.inningsComplete || last.over >= 19) return { innings: last.innings + 1, over: 0 };
  return { innings: last.innings, over: last.over + 1 };
}

function migrate(db) {
  if (db.pragma('table_info(predictions)').some(column => column.name === 'status')) return;
  db.exec(`
    ALTER TABLE predictions ADD COLUMN placed_at TEXT;
    ALTER TABLE predictions ADD COLUMN placed_seq INTEGER;
    ALTER TABLE predictions ADD COLUMN resolved_seq INTEGER;
    ALTER TABLE predictions ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending','settled','void'));
    CREATE INDEX pick_history ON predictions(match_id,user_id,innings DESC,over_number DESC);
    CREATE INDEX settled_picks ON predictions(match_id,status,user_id);
    CREATE TABLE over_results (
      match_id TEXT NOT NULL, innings INTEGER NOT NULL, over_number INTEGER NOT NULL,
      runs INTEGER NOT NULL, closing_seq INTEGER NOT NULL,
      PRIMARY KEY(match_id,innings,over_number),
      FOREIGN KEY(match_id,closing_seq) REFERENCES balls(match_id,seq)
    );
    INSERT INTO over_results
      SELECT match_id,innings,over_number,SUM(total_runs),MAX(seq) FROM balls
      GROUP BY match_id,innings,over_number HAVING SUM(is_legal)=6;
    UPDATE predictions AS p SET status='settled', resolved_seq=r.closing_seq,
      points=prediction_points(p.bucket,r.runs)
      FROM over_results AS r WHERE p.match_id=r.match_id AND p.innings=r.innings
        AND p.over_number=r.over_number;
  `);

  // Retain legacy picks for the active over and the next open window.
  // Old builds allowed arbitrary future picks that could otherwise lock a fan out.
  const lastRow = db.prepare('SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1');
  const voidOld = db.prepare(`
    UPDATE predictions SET status='void', points=0, resolved_seq=@seq
    WHERE match_id=@match AND status='pending'
      AND NOT (innings=@innings AND over_number=@over)
      AND NOT (innings=@active AND over_number=@started)
  `);
  for (const { id } of db.prepare('SELECT id FROM matches').all()) {
    const row = lastRow.get(id);
    const last = row && {
      innings: row.innings, over: row.over_number, inningsComplete: inningsComplete(JSON.parse(row.score_after)),
    };
    voidOld.run({
      match: id, seq: row?.seq ?? 0, ...nextPrediction(last),
      active: last && !last.inningsComplete ? last.innings : -1, started: last?.over ?? -1,
    });
  }
}

export function createPredictions(db) {
  db.function('prediction_points', { deterministic: true }, predictionPoints);
  db.transaction(migrate).immediate(db);
  db.exec('CREATE INDEX IF NOT EXISTS result_sequence ON over_results(match_id,closing_seq)');

  const latest = db.prepare(`
    SELECT innings,over_number AS "over",seq,created_at AS createdAt,score_after
    FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1
  `);
  function state(match) {
    const row = latest.get(match);
    const score = row ? JSON.parse(row.score_after) : null;
    const target = nextPrediction(row && { ...row, inningsComplete: inningsComplete(score) });
    return {
      matchId: match, asOfSeq: row?.seq ?? 0, observedAt: row?.createdAt ?? null,
      target, innings: row?.innings ?? 1, score,
    };
  }

  const insert = db.prepare(`
    INSERT INTO predictions(id,user_id,match_id,innings,over_number,bucket,placed_at,placed_seq)
    VALUES(@id,@user,@match,@innings,@over,@bucket,@placedAt,@placedSeq)
    ON CONFLICT(user_id,match_id,innings,over_number) DO UPDATE SET
      id=excluded.id,bucket=excluded.bucket,placed_at=excluded.placed_at,placed_seq=excluded.placed_seq,
      status='pending',resolved_seq=NULL,points=0
    WHERE predictions.status='void'
  `);
  const started = db.prepare('SELECT 1 FROM balls WHERE match_id=? AND innings=? AND over_number=? LIMIT 1');
  const submit = db.transaction((match, user, { innings, over, bucket }) => {
    if (!Number.isSafeInteger(innings) || innings < 1 || !Number.isSafeInteger(over) ||
        over < 0 || over >= 20 || !buckets.includes(bucket)) {
      throw new ApiError(400, 'INVALID_PREDICTION', 'Choose a valid innings, over and runs range.');
    }
    const { target, asOfSeq } = state(match);
    if (started.get(match, innings, over)) {
      throw new ApiError(409, 'OVER_LOCKED', 'That over is locked.');
    }
    if (innings !== target.innings || over !== target.over) {
      const past = innings < target.innings || (innings === target.innings && over < target.over);
      throw new ApiError(409, past ? 'OVER_LOCKED' : 'OVER_NOT_OPEN',
        past ? 'That over is locked.' : 'Only the next over is open.');
    }
    const pick = { id: randomUUID(), innings, over, bucket, placedAt: new Date().toISOString(), placedSeq: asOfSeq };
    if (!insert.run({ ...pick, user, match }).changes) {
      throw new ApiError(409, 'ALREADY_PREDICTED', 'You already picked a range for this over.');
    }
    return { ...pick, status: 'pending', points: 0 };
  });

  const complete = db.prepare(`
    INSERT INTO over_results(match_id,innings,over_number,runs,closing_seq)
    SELECT match_id,innings,over_number,SUM(total_runs),MAX(seq) FROM balls
    WHERE match_id=? AND innings=? AND over_number=?
    GROUP BY match_id,innings,over_number HAVING SUM(is_legal)=6
    ON CONFLICT DO NOTHING RETURNING runs,closing_seq
  `);
  const settle = db.prepare(`
    UPDATE predictions SET status='settled', points=prediction_points(bucket,?), resolved_seq=?
    WHERE match_id=? AND innings=? AND over_number=? AND status='pending'
  `);
  const voidRemaining = db.prepare(`
    UPDATE predictions SET status='void', points=0, resolved_seq=?
    WHERE match_id=? AND innings=? AND status='pending'
  `);

  // Always called inside the delivery transaction, before any fan-out.
  function onDelivery(ball) {
    const { matchId, innings, over, seq } = ball;
    if (ball.legal && ball.ball === 6) {
      const result = complete.get(matchId, innings, over);
      if (result) settle.run(result.runs, result.closing_seq, matchId, innings, over);
    }
    if (ball.inningsComplete) voidRemaining.run(seq, matchId, innings);
  }

  const recent = db.prepare(`
    SELECT over_number AS "over",runs,closing_seq AS closingSeq
    FROM over_results WHERE match_id=? AND innings=? ORDER BY over_number DESC LIMIT 5
  `);
  const context = db.transaction(match => {
    const snapshot = state(match);
    const overs = recent.all(match, snapshot.target.innings).reverse();
    return {
      ...snapshot,
      recentOvers: overs.map(row => ({ ...row, bucket: runsBucket(row.runs) })),
    };
  });

  const rankings = db.prepare(`
    SELECT p.user_id AS id, u.name, SUM(p.points) AS points, COUNT(*) AS predictions,
      SUM(p.points=10) AS exact, SUM(p.points=3) AS adjacent
    FROM predictions p JOIN users u ON p.user_id=u.id
    WHERE p.match_id=? AND p.status='settled' GROUP BY p.user_id
    ORDER BY points DESC,exact DESC,u.name COLLATE NOCASE,u.id
  `);
  // Share a single ranking calculation across fans until another over closes.
  const lastResult = db.prepare('SELECT MAX(closing_seq) AS seq FROM over_results WHERE match_id=?');
  const cache = new Map();
  function ranks(match) {
    const version = lastResult.get(match).seq;
    const cached = cache.get(match);
    if (cached && cached.version === version) return cached;
    const byUser = new Map();
    const leaderboard = [];
    for (const { id, ...row } of rankings.iterate(match)) {
      const entry = { ...row, rank: byUser.size + 1 };
      byUser.set(id, entry);
      if (entry.rank <= 50) leaderboard.push(entry);
    }
    const value = { byUser, leaderboard, version };
    cache.set(match, value);
    return value;
  }

  const history = db.prepare(`
    SELECT p.id,p.innings,p.over_number AS "over",p.bucket,p.status,p.points,
      p.placed_at AS placedAt,p.placed_seq AS placedSeq,p.resolved_seq AS resolvedSeq,
      r.runs AS actualRuns
    FROM predictions p LEFT JOIN over_results r
      ON r.match_id=p.match_id AND r.innings=p.innings AND r.over_number=p.over_number
    WHERE p.match_id=? AND p.user_id=? AND (p.innings,p.over_number)<(?,?)
    ORDER BY p.innings DESC,p.over_number DESC LIMIT ?
  `);
  const streak = db.prepare(`
    SELECT points FROM predictions WHERE match_id=? AND user_id=? AND status='settled'
    ORDER BY innings DESC,over_number DESC
  `);
  const pending = db.prepare(`
    SELECT bucket FROM predictions WHERE match_id=? AND user_id=? AND innings=? AND over_number=? AND status='pending'
  `);
  const personal = db.transaction((match, user, before) => {
    const cursor = before === undefined ? [Number.MAX_SAFE_INTEGER, 0] : parseCursor(before);
    const rows = history.all(match, user, ...cursor, pageSize + 1);
    const page = rows.slice(0, pageSize);
    const tail = page.at(-1);
    const predictions = page.map(row => ({
      ...row, actualBucket: row.actualRuns === null ? null : runsBucket(row.actualRuns),
    }));
    const { target, asOfSeq } = state(match);
    const standings = ranks(match);
    const entry = standings.byUser.get(user);
    const pick = pending.get(match, user, target.innings, target.over);
    let exactStreak = 0;
    for (const row of streak.iterate(match, user)) {
      if (row.points !== 10) break;
      exactStreak++;
    }
    return {
      asOfSeq, target, predictions, currentPick: pick ? { ...target, bucket: pick.bucket } : null,
      nextCursor: rows.length > pageSize ? `${tail.innings}:${tail.over}` : null,
      summary: {
        rankedThrough: standings.version, rank: entry?.rank ?? null,
        points: entry?.points ?? 0, predictions: entry?.predictions ?? 0,
        exact: entry?.exact ?? 0, adjacent: entry?.adjacent ?? 0, exactStreak,
      },
    };
  });

  return {
    onDelivery, submit: submit.immediate, context, personal, target: match => state(match).target,
    standings(match) {
      const { leaderboard, version } = ranks(match);
      return { leaderboard, rankedThrough: version };
    },
  };
}

function parseCursor(value) {
  if (typeof value === 'string' && /^[1-9]\d{0,15}:\d{1,2}$/.test(value)) {
    const pair = value.split(':').map(Number);
    if (pair.every(Number.isSafeInteger)) return pair;
  }
  throw new ApiError(400, 'INVALID_CURSOR', 'Invalid prediction history cursor.');
}
