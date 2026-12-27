import { aiEnabled, selectStatistic } from './ai.js';
import { ApiError, asyncRoute, rateLimit } from './security.js';

const queries = Object.freeze({
  score: 'Current innings score, wickets and legal overs',
  rate: 'Current run rate',
  wickets: 'Number of wickets lost in this innings',
  extras: 'Innings extras breakdown',
  boundaries: 'Innings fours and sixes off the bat',
  last_ball: 'What happened on the latest delivery',
  last_over: 'Runs in the last complete over',
  this_over: 'Runs so far in the over of the latest delivery',
  chase: 'Current target, runs needed and legal balls remaining',
  top_scorer: 'Leading individual batter',
  unsupported: 'All other questions including forecasts and records outside this innings',
});

function localIntent(question, previous) {
  const q = question.toLowerCase().replace(/[?!.,]/g, '').trim();
  if (/^(again|update|and now|what about now|now)$/.test(q)) return previous || 'unsupported';
  if (/^(?:who(?:'s| is| was) (?:the )?)?(?:top scorer|highest scorer|leading batter)$|^who (?:has )?scored (?:the )?most runs$/.test(q)) return 'top_scorer';
  if (/\b(will|predict|yesterday|tomorrow|world|ever|record|ignore|instead|player|his|her|their|previous innings)\b|\d/.test(q)) return 'unsupported';
  if (/^(?:what happened (?:on |in )?|show (?:me )?)?(?:the )?(?:last|latest|previous) (?:delivery|ball)$/.test(q)) return 'last_ball';
  if (/^(?:how many runs (?:were scored )?(?:in |from )?|runs (?:in |from )?)?(?:the )?(?:last|previous) (?:completed? )?over$/.test(q)) return 'last_over';
  if (/^(?:(?:how many )?runs (?:in |from )?)?(?:this|current) over(?: so far)?$/.test(q)) return 'this_over';
  if (/^(?:(?:what(?:'s| is)|show me) (?:the )?)?(?:current |live |match )?(?:score|scorecard|total|runs)(?: now| so far)?$|^how many runs(?: so far| have been scored)?$/.test(q)) return 'score';
  if (/^(?:(?:what(?:'s| is)|show) (?:the )?)?(?:current )?(?:run rate|rr|crr)$/.test(q)) return 'rate';
  if (/^(?:how many )?wickets(?: have fallen| lost| down| so far)?$/.test(q)) return 'wickets';
  if (/^(?:how many )?(?:extras|wides|no.balls|byes|leg.byes)(?: so far)?$/.test(q)) return 'extras';
  if (/^(?:how many )?(?:fours|sixes|boundaries)(?: and sixes)?(?: so far| have been hit)?$/.test(q)) return 'boundaries';
  if (/^(?:what(?:'s| is) the )?target$|^(?:how many )?(?:runs|balls)(?: are)? (?:left|needed|required|remaining)(?: to win)?$/.test(q)) return 'chase';
  return 'unsupported';
}

export function installAssistant(app, db, store) {
  const totals = db.prepare(`
    SELECT SUM(total_runs) AS runs, MIN(seq) AS firstSeq
    FROM balls WHERE match_id=? AND innings=? AND over_number=? AND seq<=?
  `);
  const boundaries = db.prepare(`
    SELECT SUM(runs=4) AS fours, SUM(runs=6) AS sixes
    FROM balls WHERE match_id=? AND innings=? AND seq<=?
  `);
  const lastOver = db.prepare(`
    SELECT over_number AS number,runs,closing_seq AS seq FROM over_results
    WHERE match_id=? AND innings=? AND closing_seq<=? ORDER BY over_number DESC LIMIT 1
  `);

  // Capture one cutoff before inference. A slow answer still refers to precisely
  // the match state the fan asked about, even across an innings change.
  function answer(match, ball, intent, mode) {
    const { seq, score, innings, over } = ball;
    const reply = (answer, sourceSeqs = [seq]) => ({ answer, intent, mode, asOfSeq: seq, sourceSeqs, grounded: true });
    const refuse = answer => ({ answer, intent, mode, asOfSeq: seq, sourceSeqs: [], grounded: false });
    switch (intent) {
      case 'score':
        return reply(`${score.runs} runs for ${score.wickets} wickets after ${score.overs} overs.`);
      case 'rate':
        return score.legalBalls ? reply(`The current run rate is ${score.runRate.toFixed(2)} runs per over.`)
          : refuse('There is no run rate yet because no legal ball has been bowled.');
      case 'wickets':
        return reply(`Wickets lost this innings: ${score.wickets}.`);
      case 'extras': {
        const { wides, noBalls, byes, legByes, penalties } = score.extras;
        return reply(`Extras total ${wides + noBalls + byes + legByes + penalties} runs. Wides ${wides}, no-balls ${noBalls}, byes ${byes}, leg-byes ${legByes}, penalties ${penalties}.`);
      }
      case 'boundaries': {
        const { fours, sixes } = boundaries.get(match, innings, seq);
        return reply(`The batters have hit ${fours} fours and ${sixes} sixes this innings.`);
      }
      case 'last_ball':
        return reply(`${ball.wicket ? 'Wicket! ' : ''}${ball.totalRuns} run${ball.totalRuns === 1 ? '' : 's'} on the latest delivery${ball.extras.runs ? ' including ' + ball.extras.runs + ' ' + ball.extras.type.replace('_', ' ') + ' extras' : ''}.`);
      case 'last_over': {
        const last = lastOver.get(match, innings, seq);
        return last ? reply(`Over ${last.number + 1} produced ${last.runs} runs including extras.`, [last.seq])
          : refuse('No over has been completed in this innings.');
      }
      case 'this_over': {
        const row = totals.get(match, innings, over, seq);
        return reply(`Over ${over + 1} has produced ${row.runs} runs including extras.`, [...new Set([row.firstSeq, seq])]);
      }
      case 'chase': {
        if (!score.target) return refuse('The first innings is still on record. There is no active chase.');
        if (score.runs >= score.target) return reply(`The chasing side has reached the target of ${score.target}.`);
        if (ball.inningsComplete) return reply(`The chase ended at ${score.runs} against a target of ${score.target}.`);
        return reply(`Target ${score.target}. The chasing side needs ${score.target - score.runs} runs from ${120 - score.legalBalls} legal balls.`);
      }
      case 'top_scorer': {
        const players = score.players;
        if (!players || players.partial) return refuse('Batter data is incomplete for this innings.');
        const runs = Math.max(...players.batters.map(p => p.runs));
        const leaders = players.batters.filter(p => p.runs === runs).map(p => p.name);
        return reply(leaders.join(' and ') + (leaders.length > 1 ? ' share the lead with ' : ' leads with ') + runs + ' runs.');
      }
      default:
        return refuse('I can’t establish that from this innings. Try the score, recent overs, wickets, boundaries, extras or chase target.');
    }
  }

  app.post('/api/matches/:id/ask', rateLimit(60, 60000), asyncRoute(async (req, res) => {
    const question = typeof req.body.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > 500) throw new ApiError(400, 'INVALID_QUESTION', 'Enter a question of up to 500 characters.');
    const previous = typeof req.body.previous === 'string' && Object.hasOwn(queries, req.body.previous)
      ? req.body.previous : null;
    const match = req.params.id;
    const seq = store.head(match);
    if (!seq) return res.json({ answer: 'No deliveries have been recorded yet.', grounded: false, asOfSeq: 0, sourceSeqs: [] });
    const [ball] = store.page(match, seq - 1, seq, 1);
    const selected = aiEnabled ? await selectStatistic(question, queries, previous) : null;
    const intent = selected ?? localIntent(question, previous);
    const mode = selected ? 'openai' : aiEnabled ? 'fallback' : 'local';
    res.json(answer(match, ball, intent, mode));
  }));
}
