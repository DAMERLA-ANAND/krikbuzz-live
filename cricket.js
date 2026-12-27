export const EXTRA_TYPES = Object.freeze(['none', 'wide', 'no_ball', 'bye', 'leg_bye', 'penalty']);

export function inningsComplete(score) {
  return score.wickets >= 10 || score.legalBalls >= 120 ||
    (score.target != null && score.runs >= score.target);
}

export function normalizeDelivery(input) {
  const { batRuns = 0, extrasRuns = 0, extraType = 'none', wicket = false } = input ?? {};
  if (!Number.isSafeInteger(batRuns) || batRuns < 0 || batRuns > 6) {
    throw new TypeError('batRuns must be a whole number between 0 and 6.');
  }
  if (!Number.isSafeInteger(extrasRuns) || extrasRuns < 0 || extrasRuns > 10) {
    throw new TypeError('extrasRuns must be a whole number between 0 and 10.');
  }
  if (!EXTRA_TYPES.includes(extraType)) throw new TypeError('Unsupported extra type.');
  if (typeof wicket !== 'boolean') throw new TypeError('wicket must be a boolean.');
  if ((extraType === 'wide' || extraType === 'no_ball') && extrasRuns < 1) {
    throw new TypeError('Wides and no-balls must include at least one extra run.');
  }
  if (extraType === 'none' && extrasRuns !== 0) {
    throw new TypeError('An extras-free delivery cannot have extras runs.');
  }
  if (extraType !== 'none' && batRuns > 0 && extraType !== 'no_ball') {
    throw new TypeError('Batter runs are only accepted alongside no-ball extras.');
  }
  if (extraType === 'wide' && wicket) throw new TypeError('A wide cannot record a batter dismissal.');
  return Object.freeze({
    batRuns,
    extrasRuns,
    extraType,
    totalRuns: batRuns + extrasRuns,
    legal: extraType !== 'wide' && extraType !== 'no_ball',
    wicket,
  });
}

// A stored prefix and its remaining deliveries must give the same result as full replay.
export function scoreInnings(deliveries, previous) {
  let { runs = 0, wickets = 0, legalBalls = 0 } = previous ?? {};
  const extras = {
    wides: 0, noBalls: 0, byes: 0, legByes: 0, penalties: 0,
    ...previous?.extras,
  };
  for (const ball of deliveries) {
    const total = Number.isSafeInteger(ball.total_runs) ? ball.total_runs : ball.runs + ball.extras;
    runs += total;
    wickets += Number(Boolean(ball.wicket));
    if (ball.is_legal === undefined ? !ball.extras : Boolean(ball.is_legal)) legalBalls += 1;
    const kind = ball.extra_type ?? (ball.extras ? 'no_ball' : 'none');
    if (kind === 'wide') extras.wides += ball.extras;
    else if (kind === 'no_ball') extras.noBalls += ball.extras;
    else if (kind === 'bye') extras.byes += ball.extras;
    else if (kind === 'leg_bye') extras.legByes += ball.extras;
    else if (kind === 'penalty') extras.penalties += ball.extras;
  }
  return Object.freeze({
    runs,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    runRate: legalBalls ? Number((runs * 6 / legalBalls).toFixed(2)) : 0,
    extras: Object.freeze(extras),
  });
}

