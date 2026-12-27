import pg from 'pg';
import { config } from './config.js';

// Each function keeps a disposable read model. Postgres serializes mutations
// and stores their ordered row changes, including session and prediction state.
export function cloudRuntime(db, app, simulate) {
  const pool = new pg.Pool({ connectionString:process.env.DATABASE_URL, max:2,
    connectionTimeoutMillis:4000, idleTimeoutMillis:15000, query_timeout:6500 });
  pool.on('error', e => console.warn('Postgres connection', e.code));
  let cursor = 0, nextBall = 0, emit, initialized = false, peers = 0, timer, inflight;
  let queue = Promise.resolve(), events = [], tasks = [];
  const replay = new Map();
  function track() {
    db.exec('CREATE TEMP TABLE changes (entry TEXT)');
    for (const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const cols = db.pragma('table_info('+name+')').map(c=>c.name);
      const set = cols.map(c=>c+'=excluded.'+c).join(',');
      replay.set(name, {
        put:db.prepare(`INSERT INTO ${name}(rowid,${cols.join(',')}) VALUES(?,${cols.map(()=>'?').join(',')}) ON CONFLICT(rowid) DO UPDATE SET ${set}`),
        del:db.prepare('DELETE FROM '+name+' WHERE rowid=?'),
      });
      for (const op of ['INSERT','UPDATE','DELETE']) {
        const values = op === 'DELETE' ? 'old.rowid' : 'new.rowid,' + cols.map(c=>'new.'+c).join(',');
        db.exec(`CREATE TEMP TRIGGER capture_${name}_${op} AFTER ${op} ON ${name}
          BEGIN INSERT INTO changes VALUES(json_array('${name}',${values})); END`);
      }
    }
  }

  async function apply(client) {
    for (;;) {
      const {rows} = await client.query('SELECT id, payload FROM krikbuzz_log_v2 WHERE id>$1 ORDER BY id LIMIT 256',[cursor]);
      if (!rows.length) return;
      const warm = cursor > 0;
      db.transaction(() => {
        for (const {payload} of rows) {
          for (const [name,...args] of payload.changes) {
            const statements = replay.get(name);
            (args.length === 1 ? statements.del : statements.put).run(...args);
          }
        }
        db.exec('DELETE FROM changes');
      })();
      cursor = rows.at(-1).id;
      nextBall = rows.at(-1).payload.nextBall;
      if (warm && peers) {
        for (const {payload} of rows) for (const args of payload.events) emit(...args);
        emit('demo', {type:'catchup'});
      }
      if (rows.length < 256) return;
    }
  }

  async function run(work) {
    const client = await pool.connect();
    let previous, writing = false, discard = false;
    const onError = () => { discard = true; };
    client.on('error', onError);
    try {
      if (!initialized) {
        await client.query('CREATE TABLE IF NOT EXISTS krikbuzz_log_v2(id bigserial PRIMARY KEY, payload jsonb NOT NULL)');
        track();
        initialized = true;
      }
      // Read history in autocommit mode. A suspended function must never
      // hold up other clients while downloading its initial snapshot.
      await apply(client);
      if (!work && (!config.autoSimulate || nextBall > Date.now())) return;
      // Server-side deadlines remain effective even if Vercel freezes JS.
      await client.query(`BEGIN;
        SET LOCAL idle_in_transaction_session_timeout = '${work ? 8000 : 2000}ms';
        SET LOCAL lock_timeout = '3500ms';
        SET LOCAL statement_timeout = '5000ms';
        SELECT pg_advisory_xact_lock(724392)`);
      // Another instance may have committed while we waited.
      await apply(client);
      previous = nextBall;
      db.exec('SAVEPOINT cloud_write');
      writing = true;
      events = [];
      tasks = [];
      const now = Date.now();
      if (!nextBall) nextBall = now;
      // Resume the match clock after Vercel suspends an idle function.
      for (let i=0; config.autoSimulate && nextBall<=now && i<500; i++) {
        simulate(nextBall);
        nextBall += config.simulatorIntervalMs;
      }
      const done = await work?.();
      const changes = db.prepare('SELECT entry FROM changes ORDER BY rowid').all().map(r=>JSON.parse(r.entry));
      let id = cursor;
      if (changes.length) {
        const result = await client.query('INSERT INTO krikbuzz_log_v2(payload) VALUES($1) RETURNING id',
          // The socket hub already reconciles every committed ball using
          // its sequence cursor. Avoid storing a second copy of the score.
          [JSON.stringify({changes, events:events.filter(([,event])=>event.type !== 'ball'),nextBall})]);
        id = result.rows[0].id;
      }
      await client.query('COMMIT');
      db.exec('DELETE FROM changes; RELEASE cloud_write');
      writing = false;
      cursor = id;
      for (const args of events) emit(...args);
      done?.();
      for (const task of tasks) task();
    } catch (err) {
      if (writing) {
        if (db.inTransaction) db.exec('ROLLBACK');
        nextBall = previous;
      }
      // Destroy the connection so an interrupted transaction cannot return
      // to the pool with a pending query or an advisory lock.
      discard = true;
      throw err;
    } finally {
      client.removeListener('error', onError);
      client.release(discard);
    }
  }
  function serial(work) {
    const p = queue.then(()=>run(work));
    queue = p.catch(e=>console.error('Cloud sync failed',e.code,e.name));
    return p;
  }
  function sync() {
    return inflight ??= serial().finally(()=>{inflight=null;});
  }
  return {
    scorePool: pool,
    start(fn) { emit = fn; },
    enqueue(...args) { events.push(args); },
    afterCommit(ball, write) {
      if (ball.inningsComplete || Date.now()-Date.parse(ball.createdAt)<3000) tasks.push(()=>write(ball));
    },
    serial, sync,
    joined() {
      if (++peers === 1) timer = setInterval(()=>sync().catch(()=>{}),350);
    },
    left() { if (--peers === 0) clearInterval(timer); },
    async http(req,res) {
      try {
        const path = req.url.split('?')[0];
        if (['/api/health','/api/live-scores','/api/highlights','/api/discussions'].includes(path) ||
            /^\/api\/live-scores\/[^/]+\/balls$/.test(path)) return app(req,res);
        if (req.method === 'GET' || req.method === 'HEAD' ||
            path === '/api/auth/refresh' || /^\/api\/matches\/[^/]+\/ask$/.test(path)) {
          await sync();
          return app(req,res);
        }
        // Return a successful mutation only after durable commit.
        await serial(()=>new Promise(resolve=>{
          const end = res.end.bind(res);
          res.end = (...args)=>{ res.end = end; resolve(()=>end(...args)); return res; };
          app(req,res);
        }));
      } catch {
        if (!res.headersSent) {
          res.removeHeader('Content-Length');
          res.removeHeader('Set-Cookie');
          res.statusCode = 503;
          res.end('{"error":"Match storage unavailable"}');
        } else res.destroy();
      }
    },
  };
}
