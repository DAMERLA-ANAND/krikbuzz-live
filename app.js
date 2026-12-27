import { setupExplore, showMomentum, deliveryRow } from './explore.js';
import { createConversations } from './conversation-ui.js';
import { createPredictionPanel } from './prediction-ui.js';

const $ = selector => document.querySelector(selector);
const savedKey = 'krikbuzz:demo:feed:v3';
let token = null, user = null;
try {
  localStorage.removeItem('krikbuzz-token');
  localStorage.removeItem('krikbuzz:demo:feed:v2');
  localStorage.removeItem('krikbuzz-user');
} catch {
  // Private browsing may disable storage.
}
let authMode = 'login';

const recent = [];
let seq = null;
let socket, reconnectTimer, watchdog;
let failures = 0;
let synced = false;
const conversations = createConversations({ api, showAuth, getUser: () => user });
const picks = createPredictionPanel({ api, showAuth, getUser: () => user });

function showTeams(ball) {
  const chasing = ball.innings % 2 === 0;
  const first = ball.score.firstInnings;
  const teams = [
    ['🇮🇳', 'IND', 'INDIA'],
    ['🇦🇺', 'AUS', 'AUSTRALIA'],
  ];
  if (chasing) teams.reverse();
  document.querySelectorAll('.team-heading').forEach((heading, i) => {
    const [flag, code, name] = teams[i];
    heading.querySelector('.flag').textContent = flag;
    heading.querySelector('strong').textContent = code;
    heading.querySelector('small').textContent = name;
  });
  $('.scorecard-footer strong').textContent = teams[0][2];
  $('.match-label span:last-child').textContent = chasing ? 'DEMO · 2ND INNINGS' : 'DEMO · 1ST INNINGS';
  $('.team-away .score').textContent = first ? first.runs + '/' + first.wickets : '—/—';
  $('.team-away .score-detail').textContent = first ? first.overs + ' overs · Target ' + ball.score.target : 'UP NEXT';
}

function connectionStatus(text, kind, detail) {
  const el = $('#connection');
  el.className = 'connection ' + kind;
  el.replaceChildren(document.createElement('i'), ' ' + text);
  $('.live-pill').textContent = '● ' + text.toUpperCase();
  $('#feed-status').textContent = detail;
}

function validBall(b) {
  return b?.matchId === 'demo' && Number.isSafeInteger(b.seq) && b.seq > 0 &&
    Number.isInteger(b.score?.runs) && Number.isInteger(b.score.wickets) &&
    Number.isInteger(b.totalRuns) && Number.isInteger(b.over) && Number.isInteger(b.ball);
}

let summary, insight;

function showFigures(ball) {
  const card = ball.score.players;
  const stats = $('#player-stats');
  if (!card || card.partial) {
    stats.textContent = 'Full figures available from the next innings.';
    return;
  }
  function table(title, headers, rows) {
    const el = document.createElement('table');
    el.createCaption().textContent = title;
    for (const row of [headers, ...rows]) {
      const tr = el.insertRow();
      row.forEach((value, i) => {
        const cell = document.createElement(row === headers || !i ? 'th' : 'td');
        cell.textContent = value;
        tr.append(cell);
      });
    }
    return el;
  }
  stats.replaceChildren(
    table('Batting', ['Batter','R','B','4s','6s'], card.batters.map(p =>
      [p.name + (p.out ? ' (out)' : ''),p.runs,p.balls,p.fours,p.sixes])),
    table('Bowling', ['Bowler','Overs','R','W'], card.bowlers.map(p =>
      [p.name,Math.floor(p.balls / 6) + '.' + p.balls % 6,p.runs,p.wickets]))
  );
}

function showInsight(target) {
  const matches = target && target.innings === insight?.target.innings && target.over === insight.target.over;
  $('#insight').textContent = matches ? 'AI selection · ' + insight.text :
    'Based on independent simulator draws over six legal balls, excluding early finishes.';
}

function showStory(event) {
  if (!event) return;
  if (event.type === 'commentary') {
    const b = recent.find(item => item.seq === event.seq);
    if (!b || b.commentaryMode === 'openai') return;
    b.commentary = event.text;
    b.commentaryMode = 'openai';
    const row = document.querySelector('#feed [data-seq="' + b.seq + '"]');
    if (row) row.replaceWith(deliveryRow(b));
    if (seq === b.seq) $('#latest').textContent = b.commentary;
    saveFeed();
  } else if (event.type === 'insight' && (!insight || event.seq > insight.seq)) {
    insight = event;
    showInsight(recent.at(-1)?.nextPrediction);
  } else if (event.type === 'summary') {
    if (summary && (event.seq < summary.seq || (event.seq === summary.seq && summary.mode === 'openai'))) return;
    summary = event;
    $('#recap').hidden = false;
    $('#recap-label').textContent = event.mode === 'openai' ? 'AI-CURATED HIGHLIGHTS' : 'INNINGS HIGHLIGHTS';
    $('#recap-title').textContent = event.headline;
    $('#highlights').replaceChildren(...event.highlights.map(h => {
      const li = document.createElement('li');
      li.textContent = h.overNo + '.' + h.ball + ' · ' + h.commentary;
      return li;
    }));
  }
}

async function restoreStories(connection) {
  const data = await api('/api/matches/demo/stories');
  if (connection !== socket) return;
  if (data.summary) showStory({type:'summary', ...data.summary});
  if (data.insight) showStory({type:'insight', ...data.insight});
  for (const line of data.lines) showStory({type:'commentary', ...line});
}

function paintFeed(incremental) {
  const b = recent.at(-1);
  const feed = $('#feed');
  if (!b) {
    feed.textContent = 'Waiting for the first delivery…';
    $('#score').textContent = '0/0';
    $('#overs').textContent = '0.0 overs · RR 0.00';
    $('#latest').textContent = 'Waiting for the first delivery…';
    $('#ball-count').textContent = 'No deliveries yet';
    return;
  }
  if (incremental && feed.firstElementChild?.classList.contains('ball-entry')) {
    feed.prepend(deliveryRow(b));
    if (feed.children.length > 24) feed.lastElementChild.remove();
  } else {
    feed.replaceChildren(...recent.slice().reverse().map(deliveryRow));
  }
  showTeams(b);
  showDemoRoomScore();
  showFigures(b);
  showMomentum(recent);
  showInsight(b.nextPrediction);
  $('#score').innerHTML = `${b.score.runs}<span class="score-slash">/</span>${b.score.wickets}`;
  $('#overs').textContent = `${b.score.overs} overs · RR ${Number(b.score.runRate).toFixed(2)}`;
  $('#latest').textContent = b.commentary;
  $('#ball-count').textContent = `Delivery ${b.seq} · Over ${b.over}.${b.ball}`;

}

function restoreFeed() {
  try {
    const saved = JSON.parse(localStorage.getItem(savedKey));
    if (!Array.isArray(saved) || !saved.length || saved.length > 24 ||
        !saved.every((b, i) => validBall(b) && (!i || b.seq === saved[i - 1].seq + 1))) return;
    recent.push(...saved);
    seq = recent.at(-1).seq;
    paintFeed();
  } catch {
    // Recover from an unreadable cache by starting with a fresh window.
    recent.length = 0;
    seq = null;
  }
}

function checkpoint() {
  // Render once after replay, even when the fan was away for thousands of balls.
  paintFeed(synced);
  saveFeed();
}

function saveFeed() {
  try {
    localStorage.setItem(savedKey, JSON.stringify(recent));
  } catch {
    // Storage limits must not interrupt a live connection.
  }
}

function onMessage(message) {
  if (message.type === 'start') {
    if (!Number.isSafeInteger(message.after) || message.after < 0) throw Error('Invalid starting cursor');
    seq = message.after;
    recent.length = 0;
    return;
  }
  if (message.type === 'ball') {
    if (!validBall(message) || seq === null) throw Error('Invalid delivery');
    if (message.seq <= seq) return;
    if (message.seq !== seq + 1) throw Error('Delivery gap');
    recent.push(message);
    if (recent.length > 24) recent.shift();
    seq = message.seq;
    if (synced) {
      checkpoint();
      picks.delivery(message);
      if (message.wicket && alerts && 'Notification' in window && Notification.permission === 'granted') {
        navigator.serviceWorker.ready.then(reg => reg.showNotification('Demo wicket · ' + message.score.runs + '/' + message.score.wickets,
          {body: message.commentary, tag:'demo-' + message.seq})).catch(() => {});
      }
    }
    return;
  }
  if (message.type === 'synced') {
    if (message.seq !== seq) throw Error('Incomplete replay');
    checkpoint();
    synced = true;
    failures = 0;
    connectionStatus('Live', 'online', 'Live delivery updates');
    picks.connected(recent.at(-1));
    conversations.connected();
    restoreStories(socket).catch(() => {}); // Live events continue if history is unavailable.
    return;
  }
  if (message.type === 'chat') conversations.receive(message.message);
  if (message.type === 'leaderboard') picks.standings(message);
  showStory(message);
}

function disconnected() {
  synced = false;
  picks.disconnected();
  conversations.disconnected();
  clearTimeout(watchdog);
  const last = recent.at(-1);
  const info = last ? `Last update ${new Date(last.createdAt).toLocaleTimeString()} · #${last.seq}` : 'Waiting for connection';
  connectionStatus(navigator.onLine ? 'Reconnecting' : 'Offline', 'offline', info);
  clearTimeout(reconnectTimer);
  if (navigator.onLine) {
    const delay = Math.min(15000, 500 * 2 ** Math.min(failures++, 5));
    reconnectTimer = setTimeout(connect, delay * (0.75 + Math.random() * 0.5));
  }
}

function reconnect() {
  const old = socket;
  socket = null;
  old?.close();
  if (!synced && recent.length) checkpoint();
  disconnected();
}

function connect() {
  clearTimeout(reconnectTimer);
  if (!navigator.onLine) return disconnected();
  if (socket) return;
  const url = new URL('/ws', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('matchId', 'demo');
  url.searchParams.set('sync', '1');
  if (seq !== null) url.searchParams.set('since', seq);
  connectionStatus('Syncing', '', recent.length ? `Catching up from #${seq}` : 'Connecting to live feed…');
  const ws = new WebSocket(url);
  socket = ws;
  function armTimeout() {
    clearTimeout(watchdog);
    watchdog = setTimeout(reconnect, 12000);
  }
  armTimeout();
  ws.onmessage = event => {
    if (socket !== ws) return;
    try {
      onMessage(JSON.parse(event.data));
      armTimeout();
    } catch {
      // Resume from the last contiguous delivery. Ignore late frames from this socket.
      reconnect();
    }
  };
  ws.onclose = () => { if (socket === ws) reconnect(); };
  ws.onerror = () => { if (socket === ws) reconnect(); };
}

window.addEventListener('offline', reconnect);
window.addEventListener('online', connect);

// Public match requests never carry a bearer token. Refresh credentials stay
// in the scoped HTTP-only cookie, and a failed write retries only after a 401.
let restoring;
let sessionVersion = 0;
let sessionReady = false;
const accountDialog = $('#account-dialog');
const authDialog = $('#auth-dialog');
const toggle = $('#auth-toggle');

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.body) headers.set('Content-Type', 'application/json');
  if (path.startsWith('/api/auth/')) headers.set('X-Krikbuzz-Client', 'web');
  let response;
  try {
    response = await fetch(path, { ...options, headers, signal: AbortSignal.timeout(15000) });
  } catch (error) {
    if (error.name === 'TimeoutError') {
      throw Error(options.method === 'POST'
        ? 'The server took too long. Check for updates before trying again.'
        : 'The server took too long. Please try again.');
    }
    throw error;
  }
  if (response.status === 204) return;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.retryAfter = Number(response.headers.get('Retry-After'));
    throw error;
  }
  return data;
}

function setSession(data) {
  sessionVersion++;
  const changed = user?.id !== data?.user?.id;
  token = data?.token ?? null;
  user = data?.user ?? null;
  toggle.textContent = user?.name || 'Sign in';
  toggle.setAttribute('aria-label', user ? `Account for ${user.name}` : 'Sign in');
  if (changed) {
    accountDialog.close();
    picks.accountChanged();
    conversations.accountChanged();
  }
}

function restoreSession() {
  if (restoring) return restoring;
  const version = sessionVersion;
  restoring = request('/api/auth/refresh', { method: 'POST', body: '{}' })
    .then(data => {
      if (version === sessionVersion) {
        setSession(data);
        sessionReady = true;
      }
    })
    .catch(error => {
      if (version !== sessionVersion) return;
      if (error.status === 401) setSession(null);
      sessionReady = error.status === 401;
      if (!sessionReady) throw error;
    })
    .finally(() => { restoring = null; });
  return restoring;
}

async function api(path, options = {}) {
  if (!options.authenticated) return request(path, options);
  const { authenticated, ...init } = options;
  const accountId = user?.id;
  const used = token;
  if (!used) throw Error('Sign in to continue.');
  const send = () => request(path, { ...init, headers: { ...init.headers, Authorization: 'Bearer ' + token } });
  try {
    return await send();
  } catch (error) {
    if (error.status !== 401) throw error;
    if (used === token) await restoreSession();
    if (!token || accountId !== user?.id) {
      throw Error('Your session changed. Check your account and try again.');
    }
    return send();
  }
}

function showAuth() {
  $('#auth-error').textContent = '';
  authDialog.showModal();
  $(authMode === 'login' ? '#auth-email' : '#auth-name').focus();
}

toggle.onclick = () => {
  if (!user) return showAuth();
  $('#account-title').textContent = user.name;
  $('#account-email').textContent = user.email;
  $('#account-role').textContent = user.role === 'admin' ? 'Administrator' : 'Fan';
  $('#account-id').textContent = user.id;
  $('#logout-error').textContent = '';
  accountDialog.showModal();
};

$('#logout').onclick = async () => {
  $('#logout').disabled = true;
  try {
    await request('/api/auth/logout', {
      method: 'POST', body: '{}', headers: { Authorization: 'Bearer ' + token },
    });
    setSession(null);
    sessionReady = true;
    $('#chat-text').value = '';
    $('#chat-text').oninput();
  } catch {
    $('#logout-error').textContent = 'Could not sign out. Reconnect and try again.';
  } finally {
    $('#logout').disabled = false;
  }
};

$('#auth-form').onsubmit = async event => {
  event.preventDefault();
  const mode = authMode;
  const password = $('#auth-password').value;
  if (new TextEncoder().encode(password).length > 72) {
    $('#auth-error').textContent = 'Choose a password of at most 72 UTF-8 bytes.';
    return;
  }
  $('#auth-error').textContent = '';
  $('.auth-submit').disabled = true;
  $('#auth-mode').disabled = true;
  const body = { email: $('#auth-email').value, password };
  if (mode === 'signup') body.name = $('#auth-name').value;
  try {
    const data = await request('/api/auth/' + mode, { method: 'POST', body: JSON.stringify(body) });
    setSession(data);
    sessionReady = true;
    authDialog.close();
    $('#auth-form').reset();
  } catch (error) {
    $('#auth-error').textContent = error.message;
  } finally {
    $('.auth-submit').disabled = false;
    $('#auth-mode').disabled = false;
  }
};

$('#auth-mode').onclick = () => {
  const signup = authMode === 'login';
  authMode = signup ? 'signup' : 'login';
  $('#auth-error').textContent = '';
  $('#auth-title').textContent = signup ? 'Create account' : 'Sign in';
  $('.auth-submit').textContent = $('#auth-title').textContent + ' ↗';
  $('#name-field').hidden = !signup;
  $('#auth-name').required = signup;
  $('#auth-mode').textContent = signup ? 'Already a member? Sign in' : 'New to Krikbuzz? Create an account';
  $('#auth-password').autocomplete = signup ? 'new-password' : 'current-password';
  $(signup ? '#auth-name' : '#auth-email').focus();
};
document.querySelectorAll('.dialog-close').forEach(button => {
  button.onclick = () => button.closest('dialog').close();
});
authDialog.onclose = () => { $('#auth-password').value = ''; };

function resumeAccount() {
  if (!navigator.onLine || sessionReady) return;
  toggle.disabled = true;
  restoreSession().catch(() => {
    $('#prediction-status').textContent = 'Could not restore your account. Sign in or reconnect.';
  }).finally(() => { toggle.disabled = false; });
}

window.addEventListener('online', resumeAccount);
resumeAccount();

let alerts = false;
const alertButton = $('#wicket-alert');
if ('Notification' in window && 'serviceWorker' in navigator && window.isSecureContext) {
  alertButton.hidden = false;
  alertButton.onclick = async () => {
    try {
      alerts = !alerts && await Notification.requestPermission() === 'granted';
      alertButton.textContent = alerts ? 'Disable wicket alerts' : Notification.permission === 'denied'
        ? 'Alerts blocked in browser settings' : 'Enable demo wicket alerts while open';
    } catch {
      alertButton.textContent = 'Notifications unavailable';
    }
  };
}

function showDemoRoomScore() {
  if ($('#room-choice').value!=='demo') return;
  const b = recent.at(-1);
  $('#room-score').textContent = b ? (b.innings%2 ? 'IND ' : 'AUS ') + b.score.runs + '/' + b.score.wickets : '—';
  $('#room-overs').textContent = b ? b.score.overs + ' overs · RR ' + Number(b.score.runRate).toFixed(2) : 'Waiting for play';
}
setupExplore(api,conversations,showDemoRoomScore);

restoreFeed();
connect();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
