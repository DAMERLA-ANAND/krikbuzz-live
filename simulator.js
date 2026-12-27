// Integer weights are shared by the simulator and its advisory forecast.
const outcomes = [
  [60, { extrasRuns: 1, extraType: 'wide' }],
  [15, { batRuns: 4, extrasRuns: 1, extraType: 'no_ball' }],
  [15, { batRuns: 1, extrasRuns: 1, extraType: 'no_ball' }],
  [35, { wicket: true }], [155, { batRuns: 4 }], [40, { batRuns: 6 }],
  [270, { batRuns: 1 }], [130, { batRuns: 2 }], [250, { batRuns: 0 }], [30, { batRuns: 3 }],
];

export function simulateBall() {
  let roll = Math.random() * 1000;
  for (const [weight, input] of outcomes) {
    if (roll < weight) return input;
    roll -= weight;
  }
}

// Probability of each run range under six legal balls, ignoring early stops.
// Every simulated illegal ball adds runs, so the capped DP has no cycles.
function distribution() {
  const mass = Array.from({ length: 7 }, () => Array(12).fill(0));
  mass[0][0] = 1;
  let high = 0;
  for (let legal = 0; legal < 6; legal++) {
    for (let runs = 0; runs <= 10; runs++) {
      for (const [weight, event] of outcomes) {
        const total = runs + (event.batRuns ?? 0) + (event.extrasRuns ?? 0);
        const probability = mass[legal][runs] * weight / 1000;
        if (total > 10) high += probability;
        else mass[legal + Number(!event.extraType)][total] += probability;
      }
    }
  }
  const low = Math.round(mass[6].slice(0, 6).reduce((a, b) => a + b) * 100);
  const upper = Math.round(high * 100);
  return { '0-5': low, '6-10': 100 - low - upper, '11+': upper };
}

export const forecast = { version: 'demo-full-over-v1', percentages: distribution() };
