// Loaded only in the isolated fixture server. No external requests.
globalThis.fetch = async (url, options) => {
  if (url.pathname==='/v1/match_bbb') return Response.json({status:'success',data:{id:'first',bbb:[
    {over:7,ball:1,commentary:'Four runs',isFour:true,totalRuns:4,wicket:false,score:{runs:54,wickets:0}},
    {over:7,ball:2,wicket:true,totalRuns:0,score:{runs:54,wickets:1},bowler:'Smith',batter:'Shah'}
  ]}});
  if (url.hostname === 'api.cricapi.com') return Response.json({status:'success', data:[
    {id:'first', name:'A vs B', bbbEnabled:true, matchStarted:true, score:[{inning:'A',r:54,w:1,o:7.2}]},
    {id:'second', name:'C vs D', matchStarted:true, score:[{inning:'D',r:27,w:2,o:3.1}]},
  ]});
  const body = JSON.parse(options.body);
  if (url.endsWith('/moderations')) {
    if (body.input[0] === 'timeout') throw Error('offline');
    return Response.json({ results: [{ flagged: body.input[0] === 'reject' }, { flagged: false }] });
  }
  const input = JSON.parse(body.input);
  if (input.facts?.runs === 6) await new Promise(resolve => setTimeout(resolve, 500));
  if (input.question === 'invalid output') return Response.json({status:'completed',output:[]});
  const result = input.question ? { intent: 'score' } :
    { ids: Object.keys(input.choices).slice(0, body.instructions.includes('exactly 3') ? 3 : 1) };
  return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
};
