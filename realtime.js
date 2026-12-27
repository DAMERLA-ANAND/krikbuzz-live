import { WebSocket, WebSocketServer } from 'ws';
import { allowedOrigin, ApiError } from './security.js';

const PAGE_SIZE = 64;
const MAX_PENDING_BYTES = 512 * 1024;

function parseCursor(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : null;
}

// Fix the response boundary once, then yield between pages to keep live sockets responsive.
export function historyRoute(store) {
  return (req, res, next) => {
    const match = req.params.id;
    let cursor = parseCursor(req.query.since);
    if (cursor === null) throw new ApiError(400, 'INVALID_CURSOR', 'Invalid since cursor.');

    const through = store.head(match);
    res.type('json').set('Cache-Control', 'no-store');
    let separator = '{"balls":[';
    function writePage() {
      if (res.destroyed) return;
      try {
        const rows = store.page(match, cursor, through, PAGE_SIZE);
        const chunk = separator + rows.map(row => JSON.stringify(row)).join(',');
        if (rows.length) cursor = rows.at(-1).seq;
        if (!rows.length || cursor >= through) return res.end(chunk + ']}');
        separator = ',';
        if (res.write(chunk)) setImmediate(writePage);
        else res.once('drain', writePage);
      } catch (error) {
        if (res.headersSent) res.destroy();
        else next(error);
      }
    }
    writePage();
  };
}

function send(ws, data) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > MAX_PENDING_BYTES) {
    ws.close(1013, 'Reconnect with last applied sequence');
    return false;
  }
  try {
    ws.send(data);
    return true;
  } catch {
    ws.terminate();
    return false;
  }
}

const packet = ball => JSON.stringify({ type: 'ball', ...ball });

export function attachRealtime(server, store, cloud, isDiscussion) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const rooms = new Map();

  // While replaying, the socket consumes only the durable log. A live write just
  // raises its target. No per-client queue of unbounded pending events is needed.
  function replay(peer) {
    const { ws, match } = peer;
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      if (ws.bufferedAmount > MAX_PENDING_BYTES / 2) {
        if (Date.now() - peer.lastProgress > 15000) return ws.close(1013, 'Slow connection');
        setTimeout(replay, 25, peer);
        return;
      }
      const rows = store.page(match, peer.cursor, peer.target, PAGE_SIZE);
      for (const ball of rows) {
        if (ball.seq !== peer.cursor + 1) throw new Error('Missing sequence in delivery history');
        if (!send(ws, packet(ball))) return;
        peer.cursor = ball.seq;
        peer.lastProgress = Date.now();
      }
      if (peer.cursor < peer.target) {
        if (!rows.length) throw new Error('Incomplete delivery history');
        setImmediate(replay, peer);
        return;
      }
      // No await between the final cursor check and switching to live delivery.
      peer.replaying = false;
      if (peer.sync) send(ws, JSON.stringify({ type: 'synced', seq: peer.cursor }));
    } catch (error) {
      console.error('Replay failed', match, error.message);
      ws.close(1011, 'Replay unavailable');
    }
  }

  function advance(peer, target, data) {
    if (target <= peer.target) return;
    peer.target = target;
    if (peer.replaying) return;
    if (data && target === peer.cursor + 1) {
      if (send(peer.ws, data)) peer.cursor = target;
      return;
    }
    peer.replaying = true;
    peer.lastProgress = Date.now();
    setImmediate(replay, peer);
  }

  function broadcast(match, event) {
    const room = rooms.get(match);
    if (!room) return;
    const data = JSON.stringify(event);
    for (const peer of room) {
      if (event.type === 'catchup') advance(peer, store.head(match));
      else if (event.type === 'ball') advance(peer, event.seq, data);
      else send(peer.ws, data);
    }
  }

  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    function reject(status) {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
    try {
      if (!allowedOrigin(req)) return reject('403 Forbidden');
      const url = new URL(req.url, 'http://localhost');
      const params = url.searchParams;
      const match = params.get('matchId');
      const since = parseCursor(params.get('since'));
      if ((url.pathname !== '/ws' && !(cloud && url.pathname === '/api/live')) || !match || since === null || params.getAll('since').length > 1) {
        return reject('400 Bad Request');
      }
      if (cloud) await cloud.sync();
      if (!store.exists(match) && !await isDiscussion?.(match)) return reject('404 Not Found');
      const sync = params.get('sync') === '1';
      const target = store.head(match);
      if (since > target && !sync) return reject('409 Conflict');

      wss.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => ws.terminate());
        ws.alive = true;
        ws.on('pong', () => { ws.alive = true; });
        // Only the browser opts into control frames and a limited first view.
        // An explicit valid since always replays every subsequent ball.
        const fresh = sync && (!params.has('since') || since > target);
        const cursor = fresh ? Math.max(0, target - 24) : since;
        const peer = { ws, match, cursor, target, sync, replaying: true, lastProgress: Date.now() };
        if (!rooms.has(match)) rooms.set(match, new Set());
        const room = rooms.get(match);
        room.add(peer);
        cloud?.joined();
        ws.on('close', () => {
          cloud?.left();
          room.delete(peer);
          if (!room.size) rooms.delete(match);
        });
        if (fresh) send(ws, JSON.stringify({ type: 'start', after: cursor }));
        replay(peer);
      });
    } catch (error) {
      console.error('WebSocket upgrade failed', error.message);
      socket.destroy();
    }
  });

  // Repair even a missed final publish, without waiting for another ball.
  const reconcile = setInterval(() => {
    if (cloud) return; // Cross-instance reconciliation follows the durable log.
    for (const [match, room] of rooms) {
      try {
        const target = store.head(match);
        for (const peer of room) advance(peer, target);
      } catch (error) {
        console.error('Delivery reconciliation failed', error.message);
      }
    }
  }, 400);
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const { ws, sync, replaying } of room) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (!ws.alive) {
          ws.terminate();
          continue;
        }
        ws.alive = false;
        ws.ping();
        // Browser JavaScript cannot observe protocol pings during a pause.
        if (sync && !replaying) send(ws, '{"type":"heartbeat"}');
      }
    }
  }, 8000);
  server.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(reconcile);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  return broadcast;
}
