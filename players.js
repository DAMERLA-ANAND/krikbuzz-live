// Fictional demo squads. The final five slots rotate through the bowling attack.
const squads = [
  ['Arjun Rao','Dev Shah','Neel Patel','Kabir Sen','Ravi Das','Yash Gill','Nikhil Jain','Aman Roy','Vikram Iyer','Rohan Singh','Sameer Khan'],
  ['Max Abbott','Sam Lane','Luke Bell','Ryan Hart','Cole West','Jack King','Evan Brooks','Will Drake','Noah Flynn','Theo Reid','Finn Blake'],
];

export function playerStats(row, before) {
  if (row.match_id !== 'demo') return null;
  const side = (row.innings - 1) % 2;
  const card = before?.players ?? {
    striker: 0, partner: 1, batters: [], bowlers: [],
    partial: Boolean(before?.runs || before?.legalBalls || before?.wickets),
  };
  const bowler = squads[1 - side][6 + row.over_number % 5];
  const batter = squads[side][card.striker];
  const newBatter = { name: batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false };
  const bat = card.batters.find(p => p.name === batter) ?? newBatter;
  if (bat === newBatter) card.batters.push(bat);
  const newBowler = { name: bowler, runs: 0, balls: 0, wickets: 0 };
  const bowl = card.bowlers.find(p => p.name === bowler) ?? newBowler;
  if (bowl === newBowler) card.bowlers.push(bowl);
  bat.runs += row.runs;
  bat.balls += Number(row.extra_type !== 'wide');
  bat.fours += Number(row.runs === 4);
  bat.sixes += Number(row.runs === 6);
  bowl.balls += row.is_legal;
  bowl.runs += row.runs + (row.is_legal ? 0 : row.extras);
  card.batter = batter;
  card.bowler = bowler;
  if (row.wicket) {
    bat.out = true;
    // A no-ball dismissal or a dismissal with runs is a run-out in this simulator.
    bowl.wickets += Number(row.is_legal && !row.total_runs);
    card.striker = Math.min(10, (before?.wickets ?? 0) + 2);
  }
  const running = row.extra_type === 'penalty' ? row.runs : row.total_runs - Number(!row.is_legal);
  const end = Boolean(row.is_legal && row.ball_number === 6);
  if (Boolean(running % 2) !== end) [card.striker, card.partner] = [card.partner, card.striker];
  return card;
}
