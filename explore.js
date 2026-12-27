const $ = selector => document.querySelector(selector);

function el(tag, text, cls) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (cls) item.className = cls;
  return item;
}

function link(text, href) {
  const a = el('a',text,'external');
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.href = href;
  return a;
}

// Both feeds use these same renderers. Provider-only gaps stay blank.
function feedRow({badge,wicket,title,detail,meta,score}) {
  const entry = el('article','','ball-entry');
  const content = el('div','');
  content.append(el('div',title,'ball-title'));
  if (detail) content.append(el('div',detail,'ball-description'));
  if (meta) content.append(el('small',meta));
  entry.append(el('span',badge,'ball-badge'+(wicket?' wicket':'')),content,
    el('span',score,'ball-score'));
  return entry;
}

export function deliveryRow(b) {
  const number = b.number ?? (b.over+'.'+b.ball);
  const title = b.wicket ? 'Wicket!' : Number.isInteger(b.totalRuns) ?
    b.totalRuns+' run'+(b.totalRuns===1?'':'s') :
    b.badge==='6' ? 'Six!' : b.badge==='4' ? 'Four!' : 'Delivery';
  const meta = b.commentaryMode==='openai' ? 'AI selection' : b.players ??
    (b.batter ? b.bowler+' to '+b.batter : '');
  const entry = feedRow({
    badge:b.wicket?'W':number, wicket:b.wicket, title,
    detail:b.commentary, meta:[b.wicket && b.number ? number : '',meta].filter(Boolean).join(' · '),
    score:b.score ? b.score.runs+'/'+b.score.wickets : '',
  });
  if (b.seq!=null) entry.dataset.seq = b.seq;
  return entry;
}

export function showMomentum(recent, root=$('#momentum')) {
  const balls = recent.filter(b=>b.innings===recent.at(-1).innings).slice(-12);
  const runs = balls.reduce((sum,b)=>sum+b.totalRuns,0);
  const wickets = balls.filter(b=>b.wicket).length;
  const legal = balls.filter(b=>b.legal).length;
  const boundary = b=>b.number ? ['4','6'].includes(b.badge) : [4,6].includes(b.runs);
  const boundaries = balls.filter(boundary).length;
  const knownRuns = balls.every(b=>Number.isInteger(b.totalRuns));
  const knownWickets = balls.every(b=>typeof b.wicket==='boolean');
  const knownLegal = balls.every(b=>typeof b.legal==='boolean');
  root.hidden = false;
  root.querySelector('.form-label').textContent = 'LAST ' + balls.length + (balls.length===1?' DELIVERY':' DELIVERIES');
  root.querySelector('.form-score').textContent = [
    knownRuns && runs+' runs', knownWickets && wickets+' wkts'
  ].filter(Boolean).join(' · ') || 'Recent balls';
  root.querySelector('.form-balls').replaceChildren(...balls.map(b=>{
    const code = b.wicket ? 'W' : b.extras?.type==='wide' ? 'Wd' : b.extras?.type==='no_ball' ? 'Nb' :
      b.totalRuns===0 ? '•' : b.totalRuns ?? (b.badge || '–');
    const dot = el('span',code,b.wicket?'out':boundary(b)?'boundary':'');
    dot.title = b.commentary;
    dot.setAttribute('aria-label',b.commentary);
    return dot;
  }));
  root.querySelector('.form-detail').textContent = [
    knownRuns && knownLegal && (legal ? 'RR ' + (runs*6/legal).toFixed(2) : 'No legal balls'),
    (boundaries || !balls[0].number) && boundaries + (boundaries===1?' boundary':' boundaries'),
  ].filter(Boolean).join(' · ');
}

function matchChoice(match, select) {
  const button = el('button','','panel section-panel match-choice');
  button.type = 'button';
  const last = match.innings.at(-1);
  button.append(el('span',(match.format || 'Cricket').toUpperCase(),'eyebrow'),
    el('strong',match.name),el('span',last ? last.runs+'/'+last.wickets+' · '+last.overs+' ov' : 'Awaiting first ball','brief-score'),
    el('span',match.status,'brief-status'),el('span','View scorecard →','open-card'));
  button.onclick = ()=>select(match.id);
  return button;
}

function card(match) {
  const item = el('article','','panel section-panel');
  item.append(el('div', (match.format || 'Cricket').toUpperCase(),'eyebrow'),el('h3',match.name));
  for (const s of match.innings) {
    const row = el('div','','innings-line');
    row.append(el('span',s.inning.split(',').at(-1).trim()),el('strong',s.runs+'/'+s.wickets),
      el('small',s.overs+' ov · RR '+(s.rate ?? '—')));
    item.append(row);
    if (s.projection !== null) {
      item.append(el('p','At this pace · '+s.projection+' after '+(match.format==='t20'?20:50)+' overs (estimate)','estimate'));
    }
  }
  if (!match.innings.length) item.append(el('p','No score reported yet.'));
  item.append(el('p',match.status || 'Awaiting the next update'),
    link('Match details on Google ↗','https://www.google.com/search?q='+encodeURIComponent(match.name+' cricket score')));
  return item;
}

const deliveryCache = new Map();
function liveFeed(match,api,checkedAt) {
  const container = el('div','');
  const ticker = el('section','','ticker panel');
  const latest = el('span','');
  ticker.append(el('span','LATEST','ticker-tag'),latest);
  const strip = $('#momentum').cloneNode(true);
  strip.removeAttribute('id');
  strip.querySelectorAll('[id]').forEach(node=>{
    node.removeAttribute('id');
    node.replaceChildren();
  });
  strip.hidden = true;
  const panel = el('section','','panel section-panel live-feed');
  const header = el('div','','section-heading');
  const label = el('div','');
  const heading = el('h2','Ball-by-ball');
  label.append(el('div','THE ACTION','eyebrow'),heading);
  const button = el('button','Load deliveries','link-button');
  button.type = 'button';
  const status = el('span','','muted');
  status.setAttribute('role','status');
  header.append(label,status);
  const list = el('div','','feed');
  list.setAttribute('aria-live','polite');
  const note = el('p','');
  panel.append(header,list,note);
  container.append(ticker,strip,panel);
  const time = at => new Date(at).toLocaleString();
  function render(data) {
    list.replaceChildren();
    strip.hidden = true;
    if (match.ballCoverage && data?.balls.length) {
      const balls = data.balls.map(b=>({...b,commentary:b.text,wicket:b.badge==='W'?true:b.wicket}));
      const first = balls[0];
      heading.textContent = 'Ball-by-ball';
      latest.textContent = first.number+' · '+first.commentary;
      status.textContent = (data.state==='stale'?'Delayed · ':'CricAPI · ')+time(data.checkedAt);
      button.textContent = '↻ Refresh balls';
      note.textContent = 'Newest first · Manual updates';
      showMomentum(balls.slice().reverse(),strip);
      list.replaceChildren(...balls.map(deliveryRow));
      return;
    }
    // Score checks can span multiple balls. Show the same layout with explicit
    // observation times and score changes, without generating missing balls.
    const last = match.innings.at(-1);
    const updates = match.updates?.length ? match.updates : last ? [{...last,at:checkedAt}] : [];
    latest.textContent = match.status || (last ? last.inning+' · '+last.runs+'/'+last.wickets : 'Waiting for play');
    heading.textContent = 'Score updates';
    status.textContent = 'Manual checks';
    note.textContent = !match.ballCoverage ? 'CricAPI has no individual deliveries for this match. Each row is a score check.' :
      data?.state==='busy' ? 'Another viewer is loading deliveries. Try again shortly.' :
      data ? 'No verified deliveries available. Try again after '+time(data.retryAt)+'.' :
      'Load up to 24 recent deliveries on demand.';
    if (!updates.length) list.append(el('div','Waiting for the first reported score.','empty'));
    updates.forEach((s,i)=>{
      const prev = updates[i+1];
      const runs = s.runs-prev?.runs, wickets = s.wickets-prev?.wickets, balls = s.balls-prev?.balls;
      const comparable = prev?.inning===s.inning && runs>=0 && wickets>=0 && balls>=0;
      const title = comparable ? '+'+runs+' runs · '+wickets+' wkts in '+balls+' legal balls' :
        s.inning.split(',').at(-1).trim();
      list.append(feedRow({badge:String(s.overs), title, score:s.runs+'/'+s.wickets,
        detail:s.overs+' overs · '+time(s.at)}));
    });
  }
  if (match.ballCoverage) {
    header.append(button);
    button.onclick = async ()=>{
      button.disabled = true;
      status.textContent = 'Checking deliveries…';
      try {
        const data = await api('/api/live-scores/'+encodeURIComponent(match.id)+'/balls',{method:'POST',body:'{}'});
        deliveryCache.set(match.id,data);
        render(data);
      } catch (error) { status.textContent = error.message; }
      finally { button.disabled = false; }
    };
  }
  render(deliveryCache.get(match.id));
  return container;
}

function clip(video) {
  const a = link('', 'https://www.youtube.com/watch?v='+encodeURIComponent(video.id));
  if (video.image) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = video.image;
    img.referrerPolicy = 'no-referrer';
    a.append(img);
  }
  a.append(el('small',video.channel+' · '+new Date(video.date).toLocaleDateString()),
    el('strong',video.title),el('span','▶ Watch on YouTube ↗'));
  return a;
}

export function setupExplore(api, conversations, showDemoRoomScore) {
  let active = 'demo-view';
  let snapshot, selected = null;
  const busy = new Set();
  const buttons = document.querySelectorAll('.match-nav button');
  const clock = time => time ? ' · '+new Date(time).toLocaleTimeString() : '';
  const saveView = () => {
    const hash = active==='discussion' ? '#discussion'+(roomId==='demo'?'':'/'+encodeURIComponent(roomId)) :
      active==='real-scores' ? '#live'+(selected?'/'+encodeURIComponent(selected):'') : '';
    history.replaceState(null,'',location.pathname+location.search+hash);
  };
  const picker = $('#room-choice');
  let roomId = 'demo', fixtures = [];
  function chooseRoom(id) {
    roomId = id;
    const match = fixtures.find(m=>m.id===id);
    picker.replaceChildren(new Option('India vs Australia · Demo','demo'),
      ...fixtures.map(m=>new Option(m.name,m.id)));
    if (id!=='demo' && !match) picker.add(new Option('Previous match',id));
    picker.value = id;
    $('#room-fixture').textContent = id==='demo' ? 'India v Australia · Demo' : match?.name ?? 'Previous match';
    if (id==='demo') showDemoRoomScore();
    else {
      const last = match?.innings.at(-1);
      $('#room-score').textContent = last ? last.runs+'/'+last.wickets : '—';
      $('#room-overs').textContent = last ? last.overs+' ov · Last check' : 'Score unavailable';
    }
    conversations.selectRoom(id);
  }
  picker.onchange = ()=>{
    chooseRoom(picker.value);
    selected = roomId==='demo'?null:roomId;
    saveView();
  };
  $('#room-card').onclick = ()=>{
    if (roomId==='demo') return switchTo($('.match-nav [aria-controls="demo-view"]'));
    selected = roomId;
    switchTo($('.match-nav [aria-controls="real-scores"]'));
  };
  async function updateRooms() {
    try {
      const data = await api('/api/discussions');
      if (active!=='discussion') return;
      fixtures = data.matches;
      chooseRoom(roomId);
    } catch {
      // Keep the last known choices available if the directory is offline.
    }
  }
  function select(id) {
    selected = id;
    saveView();
    drawScores();
    $('#live-title').focus();
  }
  $('#all-matches').onclick = ()=>select(null);

  function drawScores() {
    const data = snapshot;
    const match = data.matches.find(m=>m.id===selected);
    const missing = selected && !match;
    if (missing) {
      selected = null;
      saveView();
    }
    $('#all-matches').hidden = !match;
    $('#live-title').textContent = match ? 'Match scorecard' : 'Choose a match';
    $('#reload-scores').textContent = match?.ballCoverage ? '↻ Refresh score & balls' :
      match ? '↻ Refresh score' : '↻ Refresh scores';
    const join = el('button','Join match discussion →','button');
    join.type = 'button';
    join.id = 'join-room';
    join.onclick = ()=>{
      chooseRoom(match.id);
      switchTo($('#discussion-tab'));
      picker.focus();
    };
    if (match) chooseRoom(match.id);
    $('#selected-match').replaceChildren(...(match ? [card(match),join,liveFeed(match,api,data.checkedAt)] : []));
    $('#real-results').replaceChildren(...(match ? [] : data.matches.map(m=>matchChoice(m,select))));
    const stamp = data.checkedAt ? new Date(data.checkedAt).toLocaleString() : '';
    const label = ({
      disabled:'Live scores are not configured. Follow the scores on Google below.',
      unavailable:'CricAPI unavailable. Try refreshing in ten minutes.',
      busy:'Another fan is updating the scores. Try again shortly.',
      stale:'Showing saved scores from '+stamp+'. The last update failed.',
      current:data.matches.length?'CricAPI · Checked '+stamp+' · Manual refresh only':
        'No live matches reported at '+stamp+'. Check again later.',
    })[data.state];
    $('#score-source').textContent = (missing?'That match is no longer listed. ':'')+label;
  }
  async function refresh(manual=false) {
    const id = active;
    const selectedAtRequest = selected;
    if (document.hidden || !['real-scores','videos-view'].includes(id) || busy.has(id)) return;
    const scores = id==='real-scores';
    const status = $(scores?'#score-source':'#video-source');
    busy.add(id);
    if (scores) $('#reload-scores').disabled = true;
    status.textContent = scores ? 'Checking scores…' : 'Checking official channels…';
    try {
      const data = scores ? await api('/api/live-scores',manual ? {method:'POST',body:'{}'} : {}) :
        await api('/api/highlights');
      if (scores) {
        const reused = snapshot?.checkedAt === data.checkedAt;
        snapshot = data;
        fixtures = data.matches;
        if (active!=='real-scores') return;
        drawScores();
        if (manual && selected && selected===selectedAtRequest && active===id) {
          $('#selected-match .live-feed button')?.click();
        }
        if (manual && reused && data.state==='current' && data.retryAt>Date.now()) {
          status.textContent += ' · Cached. Refresh after '+new Date(data.retryAt).toLocaleTimeString();
        }
      } else {
        $('#channels').replaceChildren(...data.channels.map(c=>link(c.name+' ↗','https://www.youtube.com/channel/'+c.id)));
        $('#clips').replaceChildren(...data.videos.map(clip));
        status.textContent = ({
          disabled:'Explore the official channels below. Automatic video updates are off.',
          unavailable:'Videos are unavailable. Open an official channel below.',
          stale:'Saved results · last checked',
          partial:'Some channels are unavailable',
          current:data.videos.length?'Latest highlights on YouTube':'No recent highlights found',
        })[data.state]+clock(data.checkedAt);
      }
    } catch {
      status.textContent = 'Connection unavailable. Displayed results may be out of date.';
    } finally {
      busy.delete(id);
      if (scores) $('#reload-scores').disabled = false;
    }
  }
  function switchTo(button, manual=false) {
    active = button.getAttribute('aria-controls');
    for (const b of buttons) {
      b.setAttribute('aria-pressed',String(b===button));
      document.getElementById(b.getAttribute('aria-controls')).hidden = b!==button;
    }
    $('#view-name').textContent = active==='demo-view'?'DEMO':button.firstChild.textContent.toUpperCase();
    if (active==='demo-view') chooseRoom('demo');
    if (active==='discussion') {
      conversations.opened();
      updateRooms();
    }
    saveView();
    if (active==='real-scores' && snapshot && !manual) drawScores();
    else refresh(manual);
  }
  for (const button of buttons) button.onclick = ()=>switchTo(button);
  $('#reload-scores').onclick = ()=>refresh(true);
  if (location.hash==='#discussion' || location.hash.startsWith('#discussion/')) {
    const id = location.hash.slice('#discussion/'.length);
    if (/^[a-zA-Z0-9_-]{1,160}$/.test(id)) {
      selected = id;
      chooseRoom(id);
    }
    switchTo($('#discussion-tab'));
  }
  if (location.hash==='#live' || location.hash.startsWith('#live/')) {
    try { selected = decodeURIComponent(location.hash.slice(6)) || null; } catch { selected = null; }
    switchTo($('.match-nav [aria-controls="real-scores"]'),performance.getEntriesByType('navigation')[0]?.type==='reload');
  }
  document.addEventListener('visibilitychange',()=>{
    if (active==='videos-view' || (active==='real-scores' && !snapshot)) refresh();
  });
  setInterval(()=>{ if(active==='videos-view') refresh(); },900000);
}
