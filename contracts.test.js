import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import { launch, waitUntil } from './test-server.js';
import { runsBucket, predictionPoints } from './predictions.js';
import { forecast } from './simulator.js';
import { normalizeDelivery } from './cricket.js';
import { currentScores, inningsStats } from './live-scores.js';
import { highlights } from './highlights.js';
import { matchHighlights, deliveries } from './live-balls.js';

test('real deliveries require provider coverage, isolate matches and reuse calls',async ()=>{
  let calls=0;
  const load=matchHighlights({key:'test',request:async ()=>{
    calls++;
    return Response.json({status:'success',data:{id:'a',bbb:[
      {ball:'4.1',totalRuns:0},{ball:'4.2',wicket:true},{ball:'4.3'}
    ]}});
  }});
  const match={id:'a',ballCoverage:true};
  assert.deepEqual((await load({id:'a'})).balls,[]);
  assert.equal(calls,0);
  const [result]=await Promise.all([load(match),load(match)]);
  assert.equal(result.balls[0].badge,'W');
  assert.equal(result.balls.length,2);
  await load(match);
  assert.equal(calls,1);
  assert.deepEqual(deliveries({id:'b',bbb:[{ball:'1.1',totalRuns:6}]},'a'),[]);
});

test('manual score checks preserve snapshots without inferring deliveries',async ()=>{
  let now=100;
  const scores=currentScores({provider:'cricapi',key:'test',now:()=>now,request:async()=>Response.json({
    status:'success',data:[{id:'a',name:'A v B',matchStarted:true,bbbEnabled:false,
      score:[{inning:'A',r:now===100?10:16,w:0,o:now===100?2:2.4}]}]
  })});
  await scores();
  now+=61000;
  const [m]=(await scores(true)).matches;
  assert.equal(m.ballCoverage,false);
  assert.deepEqual(m.updates.map(u=>u.runs),[16,10]);
});

test('score analysis converts cricket notation and limits forecasts',()=>{
  const score={inning:'A',r:44,w:1,o:7.2};
  assert.equal(inningsStats(score,'t20',0).rate,'6.00');
  assert.equal(inningsStats(score,'t20',0).projection,120);
  assert.equal(inningsStats(score,'t20',1).projection,null);
  assert.equal(inningsStats({...score,o:7.6},'odi',0),null);
});

test('official public highlights only, partial outages, shared quota and no key leak', async ()=>{
  let calls=0;
  const id='UCt2JXOLNxqry7B_4rRZME3Q';
  const fetchVideos=highlights({key:'secret',request:async url=>{
    calls++;
    if (url.pathname.endsWith('channels')) return Response.json({items:[{id,contentDetails:{relatedPlaylists:{uploads:'feed'}}}]});
    const v={snippet:{videoOwnerChannelId:id,title:'Match Highlights'},status:{privacyStatus:'public'},
      contentDetails:{videoId:'abcdefghijk',videoPublishedAt:'2026-01-01'}};
    return Response.json({items:[v,v,{...v,status:{privacyStatus:'private'},contentDetails:{...v.contentDetails,videoId:'01234567890'}},
      {...v,snippet:{...v.snippet,videoOwnerChannelId:'unknown'},contentDetails:{...v.contentDetails,videoId:'xyz12345678'}}]});
  }});
  const [data]=await Promise.all([fetchVideos(),fetchVideos()]);
  assert.equal(calls,2);
  assert.equal(data.state,'partial');
  assert.equal(data.videos.length,1);
  assert.ok(!JSON.stringify(data).includes('secret'));
});

test('real scores isolate credentials, share requests and flag stale snapshots', async () => {
  let time = 100, calls = 0;
  const scores = currentScores({provider:'cricapi',key:'secret',now:()=>time,request:async () => {
    if (++calls > 1) throw Error('offline');
    return Response.json({status:'success',apikey:'secret',data:[
      {name:'A vs B',matchStarted:true,matchEnded:false,score:[{inning:'A',r:54,w:1,o:7.2}]},
      {name:'Finished',matchStarted:true,matchEnded:true},
    ]});
  }});
  const [first] = await Promise.all([scores(), scores()]);
  assert.equal(calls,1);
  assert.equal(first.matches.length,1);
  assert.equal(first.matches[0].scores[0],'A · 54/1 (7.2 ov)');
  assert.ok(!JSON.stringify(first).includes('secret'));
  time += 61000;
  assert.deepEqual(await scores(),first);
  assert.equal(calls,1);
  const stale = await scores(true);
  assert.equal(stale.state,'stale');
  assert.deepEqual(stale.matches,first.matches);
});

test('score discovery skips finished fixtures and remembers the active page', async ()=>{
  const offsets=[];
  let time=0;
  const load=currentScores({provider:'cricapi',key:'test',now:()=>time,request:async url=>{
    const offset=Number(url.searchParams.get('offset'));
    offsets.push(offset);
    return Response.json({status:'success',info:{totalRows:71},data:[
      {name:'A vs B',matchStarted:true,matchEnded:offset!==50}
    ]});
  }});
  assert.equal((await load()).matches.length,1);
  time+=61000;
  await load();
  assert.deepEqual(offsets,[0,50]);
  await Promise.all([load(true),load(true)]);
  await load(true);
  assert.deepEqual(offsets,[0,50,50]);
});

test('cricket and prediction rules', () => {
  assert.deepEqual([0,5,6,10,11,30].map(runsBucket), ['0-5','0-5','6-10','6-10','11+','11+']);
  assert.deepEqual(['0-5','6-10','11+'].map(pick => [3,7,12].map(n => predictionPoints(pick,n))),
    [[10,3,0],[3,10,3],[0,3,10]]);
  assert.equal(Object.values(forecast.percentages).reduce((a,b) => a+b),100);
  assert.equal(normalizeDelivery({extraType:'bye',extrasRuns:2}).legal,true);
  assert.equal(normalizeDelivery({extraType:'wide',extrasRuns:1}).legal,false);
  assert.throws(() => normalizeDelivery({batRuns:-1}));
});

async function setup(t, auto, fake) {
  const {origin,database} = await launch(t, auto, fake);
  const base = origin + '/api/matches/demo';
  const clients = new Set();
  t.after(() => { for (const ws of clients) ws.terminate(); });
  async function call(path, status = 200, body, token, headers = {}) {
    const res = await fetch((path.startsWith('/api/') ? origin : base) + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type':'application/json', ...(token ? {Authorization:'Bearer '+token} : {}), ...headers },
    });
    const data = res.status === 204 ? {} : await res.json();
    assert.equal(res.status,status,path + ' ' + (data.error ?? 'unexpected status'));
    return data;
  }
  async function connect(since,match='demo') {
    const ws = new WebSocket(origin.replace('http','ws') + '/ws?matchId='+encodeURIComponent(match)+'&since='+since);
    clients.add(ws);
    const events = [], balls = [];
    ws.on('message', raw => {
      const event = JSON.parse(raw);
      events.push(event);
      if (event.type === 'ball') balls.push({ seq:event.seq, delay:Date.now()-Date.parse(event.createdAt) });
    });
    await once(ws,'open');
    return {ws,events,balls};
  }
  async function signup(name) {
    const credentials = { name, email:name+'@example.org',password:'test-only-123',role:'admin' };
    const result = await call('/api/auth/signup',201,credentials);
    assert.equal(result.user.role,'fan');
    assert.ok(!('password' in result.user));
    return {...result,credentials};
  }
  async function admin() {
    const account = await signup('operator');
    const db = new Database(database);
    db.prepare("UPDATE users SET role='admin' WHERE id=?").run(account.user.id);
    db.close();
    return account.token;
  }
  return { call,connect,signup,admin,origin };
}

test('live discussions isolate chat, reconnect history and permissions per fixture',async t=>{
  const {call,connect,signup}=await setup(t,false,true);
  assert.deepEqual((await call('/api/discussions')).matches,[]);
  await call('/api/live-scores');
  assert.deepEqual((await call('/api/discussions')).matches.map(m=>m.id),['first','second']);
  const {token}=await signup('supporter');
  const a=await connect(0,'first'), b=await connect(0,'second'), demo=await connect(0);
  const path='/api/matches/first/chat', other='/api/matches/second/chat';
  await call('/api/matches/invalid/chat',404);
  await call('/api/matches/first/predictions',404,{},token);
  await call(path,401,{text:'no login'});
  await call(path,422,{text:'reject'},token);
  const key={'Idempotency-Key':'same-in-both'};
  await call(path,201,{text:'Four!'},token,key);
  await call(other,201,{text:'👏'},token,key);
  await waitUntil(()=>a.events.length && b.events.length);
  assert.deepEqual(a.events.map(e=>e.message.text),['Four!']);
  assert.deepEqual(b.events.map(e=>e.message.text),['👏']);
  a.ws.terminate();
  await call(path,201,{text:'Second post'},token);
  const again=await connect(0,'first');
  assert.deepEqual((await call(path+'?since=1')).messages.map(m=>m.text),['Second post']);
  await call(path,201,{text:'Third post'},token);
  await waitUntil(()=>again.events.length);
  assert.equal(again.events[0].message.seq,3);
  assert.equal((await call(other)).head,1);
  assert.equal((await call('/chat')).head,0);
  assert.equal(demo.events.length,0);
  assert.equal(b.events.length,1);
  await call(other,429,{text:'Cannot evade cooldown by switching'},token);
});

test('auth, roles, chat, predictions, player scores, innings and replay', async t => {
  const {call,connect,signup,admin,origin} = await setup(t);
  assert.deepEqual(await call('/api/health'),{status:'ok'});
  assert.equal((await call('/api/live-scores')).state,'disabled');
  assert.equal((await call('/api/matches'))[0].id,'demo');
  assert.equal((await fetch(origin+'/server.js')).status,404);
  await call('/api/matches/unknown/chat',404);
  await call('/balls?since=-1',400);
  await call('/simulate',401,{});
  const {token,credentials} = await signup('fan');
  await call('/api/auth/signup',409,credentials);
  await call('/api/auth/login',401,{...credentials,password:'wrong'});
  const login = await call('/api/auth/login',200,credentials);
  await call('/api/auth/logout',204,{},login.token);
  await call('/api/auth/me',401,undefined,login.token);
  await call('/simulate',403,{},token);
  const op = await admin();
  const {events,balls} = await connect(0);
  const pick = {innings:1,over:0,bucket:'6-10'};
  await call('/predictions',201,pick,token);
  await call('/predictions',409,pick,token);
  await call('/predictions',409,{...pick,over:2},op);
  const send = (body,headers,status=201) => call('/simulate',status,body,op,headers);
  const key = {'Idempotency-Key':'once'};
  const wide = {extrasRuns:1,extraType:'wide'};
  await send(wide,key);
  await send(wide,key,200);
  await call('/predictions',409,pick,op);
  await send({batRuns:4});
  await send({batRuns:1});
  await send({extraType:'no_ball',extrasRuns:1,batRuns:1});
  await send({extraType:'bye',extrasRuns:1});
  for (let i=0;i<3;i++) await send({});
  const data = (await call('/balls?since=0')).balls;
  assert.deepEqual(data.map(b=>b.score.runs),[1,5,6,8,9,9,9,9]);
  const score = data.at(-1).score;
  assert.equal(score.overs,'1.0');
  assert.equal(score.runRate,9);
  assert.equal(score.players.bowlers[0].runs,8);
  assert.equal(score.players.batters[0].runs,5);
  assert.equal((await call('/leaderboard')).leaderboard[0].points,10);
  assert.equal((await call('/predictions',200,undefined,token)).summary.exactStreak,1);
  const top = await call('/ask',200,{question:'Who is the top scorer?'});
  assert.ok(top.answer.includes(data[0].batter) && top.answer.includes('5 runs'));
  assert.equal((await call('/ask',200,{question:'Who will win tomorrow?'})).grounded,false);
  await call('/chat',422,{text:'you idiot'},token);
  for(let i=0;i<4;i++) await call('/chat',201,{text:'nice '+i},token);
  await call('/chat',429,{text:'limit'},token);
  await call('/chat',201,{text:'wow'},op,key);
  await call('/chat',200,{text:'wow'},op,key);
  assert.deepEqual((await call('/chat?since=2')).messages.map(m=>m.seq),[3,4,5]);
  await waitUntil(()=>events.some(e=>e.type==='chat') && events.some(e=>e.type==='leaderboard'));
  await call('/predictions',201,{...pick,over:1},token);
  for(let i=0;i<6;i++) await send({wicket:true});
  assert.equal((await call('/predictions',200,undefined,token)).predictions[0].status,'settled');
  await call('/predictions',201,{...pick,over:2},token);
  for(let i=0;i<4;i++) await send({wicket:true});
  assert.equal((await call('/predictions',200,undefined,token)).predictions[0].status,'void');
  const chase = await send({batRuns:6});
  assert.equal(chase.ball.score.target,10);
  assert.equal((await call('/stories')).summary.highlights.length,3);
  await send({batRuns:4});
  assert.equal((await send({})).ball.innings,3);
  await waitUntil(()=>balls.length===21);
  const replay = await connect(16);
  await send({});
  await waitUntil(()=>replay.balls.length>=6);
  assert.deepEqual(replay.balls.map(b=>b.seq),[17,18,19,20,21,22]);
  for (let i=0;i<65;i++) await send({});
  const longReplay = await connect(0);
  await send({});
  await waitUntil(()=>longReplay.balls.length>=88);
  assert.deepEqual(longReplay.balls.map(b=>b.seq),Array.from({length:88},(_,i)=>i+1));
  assert.equal((await call('/balls?since=0')).balls.length,88);
});

test('OpenAI contract with a stub, moderation outages and delayed copy',async t=>{
  const {call,admin,connect}=await setup(t,false,true);
  const token=await admin();
  const {events}=await connect(0);
  await call('/chat',422,{text:'reject'},token);
  await call('/chat',503,{text:'timeout'},token);
  await call('/chat',201,{text:'great game'},token);
  assert.equal((await call('/chat')).messages.length,1);
  await call('/simulate',201,{batRuns:6},token);
  await waitUntil(()=>events.some(e=>e.type==='ball'));
  assert.ok(!events.some(e=>e.type==='commentary'));
  await waitUntil(()=>events.some(e=>e.type==='commentary' && e.seq===1));
  assert.equal((await call('/balls?since=0')).balls[0].commentaryMode,'openai');
  for(let i=0;i<10;i++) await call('/simulate',201,{wicket:true},token);
  await waitUntil(()=>events.some(e=>e.type==='summary' && e.mode==='openai'));
  const stories=await call('/stories');
  assert.equal(stories.summary.highlights.length,3);
  assert.equal(stories.lines.length,11);
  assert.equal(stories.insight.target.over,1);
  assert.equal((await call('/ask',200,{question:'Score?'})).mode,'openai');
  assert.equal((await call('/ask',200,{question:'invalid output'})).grounded,false);
});

test('50 simultaneous sockets with live simulator and reconnect',async t=>{
  const {call,connect}=await setup(t,true);
  const head=(await call('/balls')).balls.at(-1)?.seq ?? 0;
  const clients=await Promise.all(Array.from({length:50},()=>connect(head)));
  await waitUntil(()=>clients.every(c=>c.balls.length>=5),9000);
  for(const c of clients) assert.deepEqual(c.balls.slice(0,5).map(b=>b.seq),[1,2,3,4,5].map(i=>i+head));
  const samples=clients.flatMap(c=>c.balls.slice(0,5).map(b=>b.delay)).sort((a,b)=>a-b);
  console.log({samples:samples.length,p50:samples[124],p95:samples[237],p99:samples[247],max:samples.at(-1)});
  assert.ok(samples.at(-1)<1000);
  clients[0].ws.terminate();
  await waitUntil(()=>clients[1].balls.length>=7);
  const replay=await connect(head+5);
  await waitUntil(()=>replay.balls.length>=3);
  assert.deepEqual(replay.balls.slice(0,3).map(b=>b.seq),[head+6,head+7,head+8]);
});
