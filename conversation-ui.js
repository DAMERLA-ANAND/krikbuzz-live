const $ = selector => document.querySelector(selector);
const base = '/api/matches/demo';
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

function node(tag, text, className) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

const cheers = [
  ['🔥','On fire'],['👏','Applause'],['❤️','Love it'],['😂','Laugh'],
  ['😮','Wow'],['🏏','Cricket'],['4️⃣','Four'],['6️⃣','Six'],
];
const emoji = [...cheers.map(([symbol])=>symbol),'🙌','🤯','🥳','💪','🥶','😅','😭','💔','🤞','🎯','🏆','💯','⚡','🇮🇳','🇦🇺','🫶'];
const isCheer = text => cheers.some(([symbol])=>symbol===text);

function chatRow(message) {
  const entry = document.createElement('article');
  entry.className = 'chat-line';
  entry.dataset.seq = message.seq;
  const initial = Array.from(message.name.trim())[0]?.toUpperCase() || '?';
  const avatar = node('span',initial,'fan-avatar tone-'+(initial.codePointAt(0)%5));
  avatar.setAttribute('aria-hidden','true');
  const time = node('time', timeFormat.format(new Date(message.createdAt)));
  time.dateTime = message.createdAt;
  const reply = node('button','↩ Reply','reply-button');
  reply.type = 'button';
  reply.setAttribute('aria-label','Reply to '+message.name);
  const body = node('div','','chat-body');
  const ref = message.text.match(/^↪ #(\d+) /);
  const text = message.text.slice(ref?.[0].length || 0);
  body.append(node('strong',message.name),time);
  if (ref) {
    const jump = node('button','↪ Message #'+ref[1],'reply-link');
    jump.type = 'button';
    jump.dataset.target = ref[1];
    body.append(jump);
  }
  body.append(node('p',text,isCheer(text)?'cheer-message':''));
  entry.append(avatar,body,reply);
  return entry;
}

function setupAssistant(api) {
  const question = $('#ask-question');
  const thread = $('#ask-answer');
  const status = $('#ask-status');
  const clear = $('#clear-ask');
  const controls = document.querySelectorAll('.ask-ideas button, .ask-button');
  let previous = null;
  let version = 0;
  let busy = false;
  const voice = $('#voice-ask');
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let listening;
  if (Recognition && window.isSecureContext) {
    voice.hidden = false;
    voice.onclick = () => {
      if (listening) return listening.stop();
      try {
        const input = new Recognition();
        input.lang = 'en-IN';
        input.onresult = event => {
          if (listening !== input) return;
          question.value = event.results[0][0].transcript.slice(0, question.maxLength);
          status.textContent = 'Review your question, then press Ask.';
          question.focus();
        };
        input.onerror = () => {
          if (listening === input) status.textContent = 'Dictation unavailable. Type your question instead.';
        };
        input.onend = () => {
          if (listening !== input) return;
          listening = null;
          voice.textContent = 'Dictate';
          if (status.textContent === 'Listening…') status.textContent = '';
        };
        input.start();
        listening = input;
        voice.textContent = 'Stop';
        status.textContent = 'Listening…';
      } catch {
        status.textContent = 'Dictation unavailable. Type your question instead.';
      }
    };
  }

  function stopVoice() {
    const active = listening;
    listening = null;
    voice.textContent = 'Dictate';
    active?.abort();
  }

  function pending(state) {
    busy = state;
    voice.disabled = state;
    for (const button of controls) button.disabled = state;
  }

  function reset() {
    stopVoice();
    version++;
    previous = null;
    pending(false);
    thread.replaceChildren();
    question.value = '';
    status.textContent = '';
    clear.hidden = true;
  }
  clear.onclick = reset;

  async function ask(text) {
    if (busy || !text) return;
    stopVoice();
    const id = ++version;
    pending(true);
    status.textContent = 'Checking the match…';
    clear.hidden = false;
    try {
      const data = await api(base + '/ask', {
        method: 'POST', body: JSON.stringify({ question: text, previous }),
      });
      if (version !== id) return;
      const item = document.createElement('article');
      const mode = data.mode === 'openai' ? 'OpenAI assistant' : data.mode === 'fallback' ? 'Local fallback' : 'Match data';
      const source = data.sourceSeqs?.length ? ' · ' + data.sourceSeqs.map(n => '#' + n).join('–') : '';
      item.append(node('p', text, 'question'), node('p', data.answer), node('small', mode + source));
      thread.append(item);
      while (thread.children.length > 20) thread.firstElementChild.remove();
      thread.scrollTop = thread.scrollHeight;
      previous = data.grounded ? data.intent : null;
      status.textContent = '';
      if (question.value.trim() === text) question.value = '';
    } catch (error) {
      if (version === id) status.textContent = error.message || 'Unable to reach the match.';
    } finally {
      if (version === id) pending(false);
    }
  }

  $('#ask-form').onsubmit = event => {
    event.preventDefault();
    ask(question.value.trim());
  };
  for (const button of document.querySelectorAll('.ask-ideas button')) {
    button.onclick = () => ask(button.textContent);
  }
  return reset;
}

export function createConversations({ api, getUser, showAuth }) {
  const resetAssistant = setupAssistant(api);
  const list = $('#chat-messages');
  const input = $('#chat-text');
  const status = $('#chat-status');
  const historyStatus = $('#chat-history-status');
  const older = $('#older-chat');
  const retry = $('#retry-chat');
  const jump = $('#latest-chat');
  const submit = $('#send-chat');
  let online = false;
  let syncing = false;
  let cursor = null;
  let oldest = null;
  let target = 0;
  let generation = 0;
  let accountVersion = 0;
  let sending = false;
  let retryAt = 0;
  let timer;
  let draft;
  let replyTo = '';
  let unread = 0;
  const tray = $('#emoji-tray');
  const toggle = $('#toggle-emoji');
  const unreadBadge = $('#chat-unread');
  const room = $('#discussion');
  let matchId = 'demo';
  let demoOnline = false;
  let liveSocket, reconnectTimer, watchdog, failures = 0;
  const drafts = new Map();
  const chatPath = ()=>'/api/matches/'+encodeURIComponent(matchId)+'/chat';

  function setReply(row) {
    replyTo = row ? '↪ #'+row.dataset.seq+' ' : '';
    $('#reply-bar').hidden = !row;
    $('#reply-target').textContent = row ? 'Replying to '+row.querySelector('strong').textContent+' · '+row.querySelector('p').textContent : '';
    input.oninput();
  }
  $('#cancel-reply').onclick = ()=>{ setReply(null); input.focus(); };
  list.onclick = event=>{
    if (event.target.matches('.reply-button')) {
      setReply(event.target.closest('article'));
      input.focus();
    }
    if (event.target.matches('.reply-link')) {
      const target = list.querySelector('[data-seq="'+event.target.dataset.target+'"]');
      if (!target) {
        status.textContent = 'Load older messages to see this reply’s original post.';
        return;
      }
      target.scrollIntoView({block:'nearest'});
      target.tabIndex = -1;
      target.focus({preventScroll:true});
    }
  };
  function showTray(open) {
    tray.hidden = !open;
    toggle.setAttribute('aria-expanded',String(open));
  }
  toggle.onclick = ()=>showTray(tray.hidden);
  room.addEventListener('keydown',event=>{
    if(event.key==='Escape' && !tray.hidden) { showTray(false); toggle.focus(); }
  });
  for (const symbol of emoji) {
    const button = node('button',symbol);
    button.type = 'button';
    button.onclick = ()=>{
      if (input.value.length - (input.selectionEnd-input.selectionStart) + symbol.length + replyTo.length > 500) {
        status.textContent = 'Message too long for this emoji.';
        return;
      }
      input.setRangeText(symbol,input.selectionStart,input.selectionEnd,'end');
      input.oninput();
      showTray(false);
      input.focus();
    };
    tray.append(button);
  }
  for (const [symbol,label] of cheers) {
    const button = node('button',symbol);
    button.type = 'button';
    button.disabled = true;
    button.title = 'Send '+label;
    button.setAttribute('aria-label',button.title);
    button.onclick = ()=>send(symbol,true);
    $('#quick-cheers').append(button);
  }
  function burst(text) {
    const layer = $('#reaction-burst');
    if (layer.children.length>=8 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const icon = node('span',text);
    layer.append(icon);
    setTimeout(()=>icon.remove(),1600);
  }

  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 35;
  function toLatest() {
    list.scrollTop = list.scrollHeight;
    jump.hidden = true;
  }
  jump.onclick = toLatest;
  list.onscroll = () => { if (nearBottom()) jump.hidden = true; };

  function updateSubmit() {
    clearTimeout(timer);
    const remaining = Math.ceil((retryAt - Date.now()) / 1000);
    submit.disabled = !online || sending || remaining > 0;
    for (const b of $('#quick-cheers').children) b.disabled = submit.disabled;
    submit.textContent = sending ? 'Sending…' : remaining > 0 ? remaining + 's' : getUser() ? 'Send' : 'Sign in';
    if (remaining > 0) timer = setTimeout(updateSubmit, 250);
  }

  function append(messages) {
    const follow = nearBottom();
    const fragment = document.createDocumentFragment();
    let next = cursor;
    for (const message of messages) {
      if (next !== null && message.seq <= next) continue;
      if (next !== null && message.seq !== next + 1) throw Error('Chat history changed. Please retry.');
      fragment.append(chatRow(message));
      next = message.seq;
    }
    if (!fragment.childElementCount) return;
    cursor = next;
    oldest ??= messages[0].seq;
    list.append(fragment);
    // Retain the reader's position while trimming messages above the viewport.
    while (list.children.length > 200) {
      const height = list.firstElementChild.offsetHeight;
      if (!follow && height > list.scrollTop && list.children.length <= 500) break;
      list.firstElementChild.remove();
      if (!follow) list.scrollTop -= height;
      oldest++;
    }
    older.hidden = oldest <= 1;
    historyStatus.textContent = '';
    if (follow) toLatest();
    else jump.hidden = false;
  }

  // Live messages can race the history response. While catching up only track
  // the highest notification and drain committed rows through that cursor.
  async function sync() {
    if (syncing || !online) return;
    const id = ++generation;
    syncing = true;
    retry.hidden = true;
    older.disabled = true;
    historyStatus.textContent = 'Catching up…';
    try {
      do {
        const suffix = cursor === null ? '' : '?since=' + cursor;
        const data = await api(chatPath() + suffix);
        if (id !== generation) return;
        if (data.reset) {
          list.replaceChildren();
          oldest = cursor = null;
          target = 0;
        }
        const ai = data.moderation === 'openai';
        $('#moderation-mode').textContent = ai ? 'OpenAI moderation' : 'Local moderation';
        $('#assistant-mode').textContent = ai
          ? 'OpenAI interprets your question. Answers come from match data and stay out of the discussion.'
          : 'Local match data. Questions are not posted to the discussion.';
        target = Math.max(target, data.head);
        const before = cursor;
        append(data.messages);
        cursor ??= 0;
        if (cursor < target && before === cursor) throw Error('Could not recover missing messages.');
      } while (cursor < target);
      historyStatus.textContent = cursor ? '' : 'Start the discussion. Who’s winning this one?';
    } catch (error) {
      if (id === generation) {
        historyStatus.textContent = error.message || 'Could not load chat.';
        retry.hidden = false;
      }
    } finally {
      if (id === generation) {
        syncing = false;
        older.disabled = false;
      }
    }
  }

  function receive(message) {
    if (!online || !Number.isSafeInteger(message?.seq) || message.matchId !== matchId) return;
    target = Math.max(target, message.seq);
    if (syncing || message.seq <= cursor) return;
    if (cursor === null || message.seq !== cursor + 1) return void sync();
    append([message]);
    if (room.hidden) {
      unreadBadge.hidden = false;
      unreadBadge.textContent = ++unread>99?'99+':String(unread);
    } else if (isCheer(message.text)) burst(message.text);
  }

  retry.onclick = sync;
  older.onclick = async () => {
    const id = generation;
    const before = oldest;
    older.disabled = true;
    try {
      const data = await api(chatPath()+'?before=' + before);
      if (generation !== id || oldest !== before) return;
      const height = list.scrollHeight;
      list.prepend(...data.messages.map(chatRow));
      list.scrollTop += list.scrollHeight - height;
      oldest = data.messages[0]?.seq ?? before;
      older.hidden = !data.hasOlder;
      older.textContent = 'Load older messages';
    } catch {
      if (generation === id) older.textContent = 'Retry older messages';
    } finally {
      if (generation === id) older.disabled = false;
    }
  };

  input.oninput = () => { $('#chat-length').textContent = (replyTo.length+input.value.length) + ' / 500'; };
  $('#chat-form').onsubmit = async event => {
    event.preventDefault();
    if (!input.value.trim()) return;
    await send(replyTo+input.value.trim(),false);
  };
  async function send(text,quick) {
    if (!online || sending || Date.now() < retryAt) return;
    if (!getUser()) return showAuth();
    if (text.length>500) {
      status.textContent = 'Shorten your reply to fit 500 characters.';
      return;
    }
    const version = accountVersion;
    // Reuse the key after a timeout so a lost acknowledgement cannot double-post.
    if (draft?.text !== text) {
      const key = crypto.getRandomValues(new Uint32Array(4)).join('-');
      draft = { text, key };
    }
    sending = true;
    updateSubmit();
    status.textContent = 'Checking message…';
    try {
      const data = await api(chatPath(), {
        authenticated: true, method: 'POST', headers: { 'Idempotency-Key': draft.key },
        body: JSON.stringify({ text }),
      });
      if (version !== accountVersion) return;
      receive(data.message);
      draft = null;
      if (!quick && replyTo+input.value.trim() === text) {
        input.value = '';
        setReply(null);
        showTray(false);
      }
      input.oninput();
      status.textContent = 'Sent';
      toLatest();
    } catch (error) {
      if (version !== accountVersion) return;
      if (error.status === 429) retryAt = Date.now() + (error.retryAfter || 10) * 1000;
      status.textContent = error.status ? error.message : 'Delivery unconfirmed. Retry to check or send once.';
    } finally {
      if (version === accountVersion) {
        sending = false;
        updateSubmit();
      }
    }
  };

  function setOnline(value) {
    online = value;
    $('#room-state').textContent = value ? '● Live discussion' : 'Connecting…';
    updateSubmit();
    if (value) return void sync();
    generation++;
    syncing = false;
    older.disabled = true;
    retry.hidden = true;
    historyStatus.textContent = 'Connecting to discussion…';
  }
  function closeRoom() {
    clearTimeout(reconnectTimer);
    clearTimeout(watchdog);
    const old = liveSocket;
    liveSocket = null;
    old?.close();
    setOnline(false);
  }
  // The demo socket continues scoring independently. Only the selected
  // provider match gets a chat socket, with its own replay cursor.
  function connectRoom() {
    if (matchId==='demo' || liveSocket || !navigator.onLine) return;
    const url = new URL('/ws',location.href);
    url.protocol = location.protocol==='https:'?'wss:':'ws:';
    url.search = new URLSearchParams({matchId,sync:'1',since:'0'});
    const ws = liveSocket = new WebSocket(url);
    function lost() {
      if (ws!==liveSocket) return;
      closeRoom();
      reconnectTimer = setTimeout(connectRoom,Math.min(15000,750*2**failures++));
    }
    function arm() {
      clearTimeout(watchdog);
      watchdog = setTimeout(lost,18000);
    }
    arm();
    ws.onclose = ws.onerror = lost;
    ws.onmessage = event=>{
      if (ws!==liveSocket) return;
      arm();
      try {
        const frame = JSON.parse(event.data);
        if (frame.type==='synced') {
          failures = 0;
          setOnline(true);
        } else if (frame.type==='chat') receive(frame.message);
      } catch { lost(); }
    };
  }
  window.addEventListener('offline',()=>{ if(matchId!=='demo') closeRoom(); });
  window.addEventListener('online',connectRoom);
  function selectRoom(id) {
    if (matchId===id) return;
    closeRoom();
    if (input.value) drafts.set(matchId,input.value);
    else drafts.delete(matchId);
    matchId = id;
    accountVersion++;
    draft = null;
    failures = target = unread = 0;
    oldest = cursor = null;
    sending = false;
    list.replaceChildren();
    $('#reaction-burst').replaceChildren();
    unreadBadge.hidden = older.hidden = jump.hidden = true;
    status.textContent = '';
    input.value = drafts.get(id) ?? '';
    setReply(null);
    showTray(false);
    if (id==='demo') setOnline(demoOnline);
    else connectRoom();
  }
  return {
    receive, selectRoom,
    opened() {
      unread = 0;
      unreadBadge.hidden = true;
      toLatest();
    },
    connected() {
      demoOnline = true;
      if (matchId==='demo') setOnline(true);
    },
    disconnected() {
      demoOnline = false;
      if (matchId==='demo') setOnline(false);
    },
    accountChanged() {
      drafts.clear();
      setReply(null);
      showTray(false);
      accountVersion++;
      draft = null;
      sending = false;
      retryAt = 0;
      status.textContent = '';
      updateSubmit();
      resetAssistant();
    },
  };
}
