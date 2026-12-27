import { aiEnabled, compose } from './ai.js';
import { forecast } from './simulator.js';

function describe(ball) {
  const { batter, bowler, totalRuns, wicket, extras } = ball;
  const runs = `${totalRuns} run${totalRuns === 1 ? '' : 's'}`;
  const detail = extras.runs ? ` including ${extras.runs} ${extras.type.replace('_', ' ')} extras` : '';
  const outcome = wicket ? `Wicket! ${batter} is out. ${runs}${detail}.`
    : `${runs}${detail}.`;
  return {
    duel: `${bowler} to ${batter} — ${outcome}`,
    result: `${outcome} ${batter} facing ${bowler}.`,
    compact: `${batter} vs ${bowler}: ${wicket ? 'out, ' : ''}${runs}${detail}.`,
  };
}

export function installStories(app, db, store, broadcast, cloud) {
  const commit = fn => cloud ? cloud.serial(() => { fn(); }) : fn();
  db.exec(`CREATE TABLE IF NOT EXISTS stories (
    match_id TEXT, kind TEXT, seq INTEGER, data TEXT NOT NULL,
    PRIMARY KEY(match_id,kind,seq))`);
  const save = db.prepare('INSERT OR REPLACE INTO stories VALUES(?,?,?,?)');
  const latest = db.prepare('SELECT data FROM stories WHERE match_id=? AND kind=? ORDER BY seq DESC LIMIT 1');
  const update = db.prepare('UPDATE balls SET ai_line=? WHERE match_id=? AND seq=? AND ai_line IS NULL');
  const moments = db.prepare(`
    SELECT seq, COALESCE(json_extract(score_after,'$.players.bowler') || ' to ' ||
      json_extract(score_after,'$.players.batter') || ' — ', '') || commentary AS commentary,
      over_number AS overNo, ball_number AS ball FROM balls
    WHERE match_id=? AND innings=? AND seq<=?
    ORDER BY wicket DESC,total_runs DESC,seq DESC LIMIT 9
  `);
  const lines = db.prepare('SELECT seq,ai_line AS text FROM balls WHERE match_id=? AND ai_line IS NOT NULL ORDER BY seq DESC LIMIT 24');
  db.exec('CREATE INDEX IF NOT EXISTS ai_lines ON balls(match_id,seq) WHERE ai_line IS NOT NULL');

  function publish(match, kind, data) {
    save.run(match, kind, data.seq, JSON.stringify(data));
    broadcast(match, { type: kind, ...data });
  }

  async function commentary(ball) {
    if (!aiEnabled || !ball.batter) return;
    const { matchId, seq, batter, bowler, runs, extras, wicket } = ball;
    const choices = describe(ball);
    const ids = await compose('Choose the most natural one-line cricket commentary for this delivery.',
      { batter, bowler, runs, extras, wicket }, choices);
    if (!ids) return;
    const text = choices[ids[0]];
    await commit(() => {
      if (update.run(text, matchId, seq).changes) broadcast(matchId, { type: 'commentary', seq, text });
    });
  }

  async function recap({ matchId, innings, score, seq }) {
    const rows = moments.all(matchId, innings, seq);
    const choices = Object.fromEntries(rows.map(row => [String(row.seq), row.commentary]));
    const headline = `${innings % 2 ? 'India' : 'Australia'} finished on ${score.runs}/${score.wickets} in ${score.overs} overs.`;
    function send(ids, mode) {
      const highlights = rows.filter(row => ids.includes(String(row.seq))).sort((a,b) => a.seq - b.seq);
      return commit(() => publish(matchId, 'summary', { seq, innings, headline, highlights, mode }));
    }
    const count = Math.min(3, rows.length);
    await send(rows.slice(0, count).map(row => String(row.seq)), 'local');
    const ids = await compose('Choose the most significant moments for a concise innings summary.',
      { headline }, choices, count);
    if (ids) await send(ids, 'openai');
  }

  async function outlook(matchId) {
    const { target, recentOvers, asOfSeq } = store.predictions.context(matchId);
    const choices = { baseline: 'The simulator draws each delivery independently. These estimates assume six legal balls.' };
    if (recentOvers.length) {
      choices.recent = `The last completed over yielded ${recentOvers.at(-1).runs} runs. Each new draw is independent.`;
      choices.average = `The last ${recentOvers.length} completed overs averaged ${(recentOvers.reduce((n,o) => n + o.runs, 0) / recentOvers.length).toFixed(1)} runs.`;
    }
    const ids = recentOvers.length ? await compose('Choose the clearest explanation for the next-over estimate.',
      { target, recentOvers, forecast }, choices) : null;
    if (ids) await commit(() => publish(matchId, 'insight', { seq: asOfSeq, target, text: choices[ids[0]], mode: 'openai' }));
  }

  app.get('/api/matches/:id/stories', (req, res) => {
    const match = req.params.id;
    const read = kind => JSON.parse(latest.get(match, kind)?.data ?? 'null');
    res.json({ summary: read('summary'), insight: read('insight'), lines: lines.all(match) });
  });

  return ball => {
    // The authoritative write and fan-out have already finished.
    setImmediate(() => {
      const jobs = [commentary(ball)];
      if (ball.inningsComplete) jobs.push(recap(ball));
      if (ball.legal && ball.ball === 6 && !ball.inningsComplete) jobs.push(outlook(ball.matchId));
      for (const job of jobs) job.catch(error => console.warn('Story unavailable', error.name));
    });
  };
}
