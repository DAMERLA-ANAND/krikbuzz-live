import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { launch, waitUntil } from './test-server.js';

test('Chrome mobile, desktop, account, chat, Ask and offline score', {timeout:45000}, async t => {
  const {origin} = await launch(t,true,true);
  const dir = mkdtempSync(join(tmpdir(),'krikbuzz-chrome-'));
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ['--user-data-dir='+dir,'--headless=new','--disable-background-networking','--no-first-run',
      '--disable-gpu','--remote-debugging-port=0','about:blank'], {windowsHide:true,stdio:'ignore'});
  let socket;
  t.after(async () => {
    socket?.terminate();
    if (chrome.pid && chrome.exitCode === null && !chrome.signalCode) {
      const exit = once(chrome,'exit');
      chrome.kill();
      await exit;
    }
    rmSync(dir,{recursive:true,force:true,maxRetries:6});
  });
  const file = join(dir,'DevToolsActivePort');
  await waitUntil(()=>existsSync(file));
  const port = Number(readFileSync(file,'utf8').split('\n')[0]);
  const pages = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  socket = new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
  await once(socket,'open');
  const errors = [], pending = new Map();
  const scoreRequests = [];
  let id = 0;
  socket.on('message', raw => {
    const event = JSON.parse(raw);
    if (event.method === 'Network.requestWillBeSent' && event.params.request.url === origin+'/api/live-scores') {
      scoreRequests.push(event.params.request.method);
    }
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description);
    pending.get(event.id)?.(event);
    pending.delete(event.id);
  });
  function send(method,params={}) {
    return new Promise((resolve,reject)=>{
      pending.set(++id, event=>event.error ? reject(Error(event.error.message)) : resolve(event.result));
      socket.send(JSON.stringify({id,method,params}));
    });
  }
  async function js(expression) {
    const result = await send('Runtime.evaluate',{expression,returnByValue:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception.description);
    return result.result.value;
  }
  const check = expression => waitUntil(()=>js(expression),9000).catch(err=>{
    throw Error(expression+' '+errors.join(' ')+' '+err.message);
  });
  const size = width => send('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:width<700});
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setBlockedURLs',{urls:['*fonts.googleapis.com*','*fonts.gstatic.com*']});
  await size(360);
  await send('Page.navigate',{url:origin});
  await check("document.querySelector('#player-stats table') && !!document.querySelector('.connection.online')");
  await check("!!document.querySelector('#percentages')?.textContent");
  await check("!!document.querySelector('#form-balls span')");
  await js("document.querySelectorAll('.match-nav button')[1].click()");
  await check("document.querySelectorAll('.match-choice').length===2");
  await js("document.querySelector('.match-choice').click()");
  await check("document.querySelector('#selected-match').textContent.includes('54/1')");
  await js("document.querySelector('.live-feed button').click()");
  await check("document.querySelector('.live-feed .ball-badge.wicket')?.textContent==='W'");
  assert.equal(await js("document.querySelector('.live-feed .ball-score').textContent"),'54/1');
  assert.equal(await js("document.querySelector('.live-feed .ball-entry small').textContent"),'7.2 · Smith to Shah');
  assert.equal(await js("document.querySelector('#selected-match .form-balls').textContent"),'4W');
  assert.equal(await js("document.querySelector('#selected-match .ticker').textContent.includes('Wicket')"),true);
  assert.equal(await js("document.querySelector('.live-feed .ball-entry').className===document.querySelector('#feed .ball-entry').className"),true);
  await js("document.querySelector('#all-matches').click();document.querySelectorAll('.match-choice')[1].click()");
  await check("location.hash==='#live/second' && document.querySelector('#selected-match').textContent.includes('27/2')");
  assert.equal(await js("document.querySelector('.live-feed button')===null"),true);
  assert.equal(await js("document.querySelector('.live-feed h2').textContent"),'Score updates');
  assert.equal(await js("document.querySelector('.live-feed .ball-score').textContent"),'27/2');
  assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'));
  await js("document.dispatchEvent(new Event('visibilitychange'));document.querySelectorAll('.match-nav button')[0].click();document.querySelectorAll('.match-nav button')[1].click()");
  assert.deepEqual(scoreRequests,['GET']);
  await js("document.querySelector('#reload-scores').click()");
  await check("document.querySelector('#score-source').textContent.includes('Cached')");
  assert.deepEqual(scoreRequests,['GET','POST']);
  await js('window.beforeLiveReload=true');
  await send('Page.reload');
  await check("!window.beforeLiveReload && !!document.querySelector('#selected-match')?.textContent.includes('27/2')");
  assert.deepEqual(scoreRequests,['GET','POST','POST']);
  await js("document.querySelectorAll('.match-nav button')[2].click()");
  await check("document.querySelectorAll('#channels a').length===3");
  assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'));
  await js("document.querySelectorAll('.match-nav button')[0].click()");
  await js("document.querySelector('#player-card').open=true;document.querySelector('#forecast').open=true");
  for(const width of [360,1280]) {
    await size(width);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'), 'Overflow at '+width);
  }
  await js("document.querySelector('.ask-ideas button:last-child').click()");
  await check("!!document.querySelector('#ask-answer article')");
  await check("!document.querySelector('#auth-toggle').disabled");
  await js("document.querySelector('#auth-toggle').click();document.querySelector('#auth-mode').click();" +
    "document.querySelector('#auth-name').value='Fan';document.querySelector('#auth-email').value='fan@example.org';"+
    "document.querySelector('#auth-password').value='test-only-123';document.querySelector('#auth-form').requestSubmit()");
  await check("document.querySelector('#auth-toggle').textContent==='Fan'");
  await check("!!document.querySelector('.bucket:enabled')");
  await js("document.querySelector('.bucket:enabled').click()");
  await check("document.querySelector('#pick-badge').textContent==='Locked in'");
  await js("document.querySelector('#discussion-tab').click()");
  await check("location.hash==='#discussion' && document.querySelector('#demo-view').hidden && !!document.querySelector('#room-score').textContent");
  await size(360);
  assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'));
  await js("const chat=document.querySelector('#chat-text');chat.value='Great game';chat.oninput();chat.form.requestSubmit()");
  await check("document.querySelector('#chat-messages').textContent.includes('Great game')");
  await check("!document.querySelector('#send-chat').disabled");
  await js("chat.value='My pick ';document.querySelector('#quick-cheers button').click()");
  await check("!!document.querySelector('.chat-line .cheer-message') && !document.querySelector('#send-chat').disabled");
  assert.equal(await js("chat.value"),'My pick ');
  await js("document.querySelector('.reply-button').click();document.querySelector('#toggle-emoji').click();document.querySelector('#emoji-tray button').click();chat.form.requestSubmit()");
  await check("!!document.querySelector('.reply-link') && document.querySelector('#chat-messages').textContent.includes('My pick 🔥')");
  assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'));
  await js("document.querySelectorAll('.match-nav button')[1].click();document.querySelector('#join-room').click()");
  await check("location.hash==='#discussion/second' && document.querySelector('#room-score').textContent==='27/2' && !document.querySelector('#send-chat').disabled");
  assert.equal(await js("document.querySelector('#chat-messages').children.length"),0);
  await js("chat.value='Good bowling';chat.form.requestSubmit()");
  await check("document.querySelector('#chat-messages').textContent.includes('Good bowling') && !document.querySelector('#send-chat').disabled");
  await js("chat.value='second draft';const picker=document.querySelector('#room-choice');picker.value='first';picker.onchange()");
  await check("location.hash==='#discussion/first' && !document.querySelector('#send-chat').disabled");
  assert.equal(await js("chat.value+document.querySelector('#chat-messages').textContent"),'');
  await js("document.querySelector('#quick-cheers button').click()");
  await check("!!document.querySelector('.chat-line .cheer-message')");
  await js("picker.value='second';picker.onchange()");
  await check("document.querySelector('#chat-messages').textContent.includes('Good bowling') && chat.value==='second draft'");
  assert.equal(await js("document.querySelector('.cheer-message')===null"),true);
  await js("document.querySelector('#room-card').click()");
  await check("location.hash==='#live/second' && !document.querySelector('#real-scores').hidden");
  await js("document.querySelectorAll('.match-nav button')[0].click()");
  await check('!!navigator.serviceWorker.controller');
  await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
  await check("!!document.querySelector('.connection.offline')");
  const score = await js("document.querySelector('#score').textContent");
  await js('window.beforeOfflineReload=true');
  await send('Page.reload');
  await check("!window.beforeOfflineReload && !!document.querySelector('.connection.offline') && !!document.querySelector('#feed article')");
  assert.equal(await js("document.querySelector('#score').textContent"),score);
  assert.deepEqual(errors,[]);
});
