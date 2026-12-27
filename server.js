import { installStories } from './stories.js';
import { cloudRuntime } from './cloud.js';
import { currentScores } from './live-scores.js';
import { matchHighlights } from './live-balls.js';
import { highlights } from './highlights.js';
import { forecast, simulateBall } from './simulator.js';
import express from 'express';
import { createServer } from 'node:http';
import Database from 'better-sqlite3';
import { installAuth, admin } from './auth.js';
import { ApiError, apiErrorHandler, configureHttp, rateLimit } from './security.js';
import { installChat } from './chat.js';
import { installAssistant } from './assistant.js';
import { aiEnabled } from './ai.js';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { createBallStore, DeliveryError } from './ball-store.js';
import { attachRealtime, historyRoute } from './realtime.js';

const root = config.projectRoot;
mkdirSync(path.dirname(config.databasePath), { recursive: true });
const db = new Database(config.databasePath);
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,name TEXT NOT NULL,password TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'fan');
CREATE TABLE IF NOT EXISTS matches(id TEXT PRIMARY KEY,title TEXT NOT NULL,team_a TEXT NOT NULL,team_b TEXT NOT NULL,innings INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'simulator');
CREATE TABLE IF NOT EXISTS balls(match_id TEXT NOT NULL,seq INTEGER NOT NULL,innings INTEGER NOT NULL,over_number INTEGER NOT NULL,ball_number INTEGER NOT NULL,runs INTEGER NOT NULL,wicket INTEGER NOT NULL,extras INTEGER NOT NULL,commentary TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(match_id,seq));
CREATE TABLE IF NOT EXISTS predictions(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,match_id TEXT NOT NULL,innings INTEGER NOT NULL,over_number INTEGER NOT NULL,bucket TEXT NOT NULL,points INTEGER NOT NULL DEFAULT 0,UNIQUE(user_id,match_id,innings,over_number));
CREATE TABLE IF NOT EXISTS chat(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,match_id TEXT NOT NULL,name TEXT NOT NULL,text TEXT NOT NULL,created_at TEXT NOT NULL);
`);
const matchColumns = db.prepare('PRAGMA table_info(matches)').all();
if (!matchColumns.some(column => column.name === 'source')) {
  db.exec("ALTER TABLE matches ADD COLUMN source TEXT NOT NULL DEFAULT 'simulator'");
}
db.prepare("INSERT OR IGNORE INTO matches(id,title,team_a,team_b,innings,created_at,source) VALUES('demo','India vs Australia · Live','IND','AUS',1,datetime('now'),'simulator')").run();
const store = createBallStore(db);
const { totals, predictions } = store;
const app = express();
configureHttp(app);
// Only the browser bundle is public. The SQLite log and server files share this directory.
app.get('/', (_, res) => res.sendFile('index.html', { root }));
for (const file of ['index.html', 'app.js', 'explore.js', 'prediction-ui.js', 'conversation-ui.js', 'styles.css', 'icon.svg', 'manifest.json', 'sw.js']) {
  app.get('/' + file, (_, res) => res.sendFile(file, { root }));
}

const cloud = process.env.VERCEL ? cloudRuntime(db, app, simulate) : null;
const server = createServer(cloud?.http ?? app);
const publish = attachRealtime(server, store, cloud, isDiscussion);
cloud?.start(publish);
const broadcast = cloud?.enqueue ?? publish;
const auth = installAuth(app, db);

// Publish only once the entire write transaction has successfully returned.
function deliver(match, input, key, timestamp) {
  const result = store.append(match, input, key, timestamp);
  if (!result.duplicate) {
    broadcast(match, { type: 'ball', ...result.ball });
    if (cloud) cloud.afterCommit(result.ball, writeStories);
    else writeStories(result.ball);
    if (result.overComplete || result.ball.inningsComplete) {
      broadcast(match, {
        type: 'leaderboard', asOfSeq: result.ball.seq, ...predictions.standings(match),
      });
    }
  }
  return result;
}

app.get('/api/health', (_, res) => res.json({ status: 'ok' }));
const scores = currentScores({ provider: process.env.CRICKET_DATA_PROVIDER?.trim(),
  key: process.env.CRICKET_DATA_API_KEY?.trim(), pool:cloud?.scorePool });
const priorChat = db.prepare('SELECT 1 FROM chat WHERE match_id=? LIMIT 1');
async function isDiscussion(id) {
  if (typeof id !== 'string' || !id || id.length>160) return false;
  if (priorChat.get(id)) return true;
  return (await scores.cached()).some(match=>match.id===id);
}
app.get('/api/discussions', (_,res,next)=>scores.cached().then(matches=>res.json({matches})).catch(next));
app.get('/api/live-scores', (_, res, next) => scores().then(data => res.json(data)).catch(next));
app.post('/api/live-scores', (_, res, next) => scores(true).then(data => res.json(data)).catch(next));
const fetchBalls = matchHighlights({key:process.env.CRICKET_DATA_API_KEY?.trim(),pool:cloud?.scorePool});
app.post('/api/live-scores/:match/balls', async (req,res,next)=>{
  try {
    const data = await scores();
    const match = data.matches.find(m=>m.id===req.params.match);
    if (!match) return res.status(404).json({error:'Match no longer listed. Refresh the scores.'});
    res.json(await fetchBalls(match));
  } catch (error) { next(error); }
});
const videos = highlights({key:process.env.YOUTUBE_API_KEY?.trim()});
app.get('/api/highlights', (_,res,next)=> videos().then(data=>res.json(data)).catch(next));
app.get('/api/ready', (_, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({
      status: 'ready',
      ai: { configured: aiEnabled, mode: aiEnabled ? 'openai' : 'local' },
      simulator: { enabled: config.autoSimulate, intervalMs: config.autoSimulate ? config.simulatorIntervalMs : null },
    });
  } catch {
    res.status(503).json({ status: 'not_ready' });
  }
});

app.param('id', (req, res, next, id) => {
  if (store.exists(id)) return next();
  const missing = new ApiError(404, 'MATCH_NOT_FOUND', 'Match not found.');
  if (req.route.path !== '/api/matches/:id/chat') return next(missing);
  isDiscussion(id).then(found=>next(found ? undefined : missing)).catch(next);
});

app.get('/api/matches', (_, res) => {
  const matches = db.prepare('SELECT id,title,team_a,team_b,innings,created_at,source FROM matches').all();
  res.json(matches.map(match => ({
    ...match, score: totals(match.id, match.innings), nextPrediction: predictions.target(match.id),
  })));
});
app.get('/api/matches/:id/balls', historyRoute(store));

const deliveryFields = new Set(['innings', 'over', 'runs', 'batRuns', 'extras', 'extrasRuns', 'extraType', 'wicket']);
app.post('/api/matches/:id/simulate', auth, admin, rateLimit(120, 60000, req => req.user.id), (req, res) => {
  const wrapped = Object.hasOwn(req.body, 'delivery');
  const input = wrapped ? req.body.delivery : req.body;
  if (!input || Array.isArray(input) || typeof input !== 'object' ||
      (wrapped && Object.keys(req.body).length !== 1) ||
      Object.entries(input).some(([key, value]) => !deliveryFields.has(key) || value === null) ||
      ('runs' in input && 'batRuns' in input) || ('extras' in input && 'extrasRuns' in input)) {
    throw new ApiError(400, 'INVALID_DELIVERY', 'Provide one delivery with unambiguous fields.');
  }
  try {
    const { ball, duplicate } = deliver(req.params.id, input, req.get('Idempotency-Key'));
    res.status(duplicate ? 200 : 201).json({ ball });
  } catch (error) {
    if (!(error instanceof DeliveryError)) throw error;
    throw new ApiError(error.status, error.status === 409 ? 'DELIVERY_CONFLICT' : 'INVALID_DELIVERY', error.message);
  }
});

app.post('/api/matches/:id/predictions', auth, (req, res) => {
  const prediction = predictions.submit(req.params.id, req.user.id, req.body);
  res.status(201).json({ prediction });
});

app.get('/api/matches/:id/predictions', auth, (req, res) => {
  res.json(predictions.personal(req.params.id, req.user.id, req.query.before));
});

app.get('/api/matches/:id/prediction-context', (req, res) => {
  res.json({ ...predictions.context(req.params.id), forecast: req.params.id === 'demo' ? forecast : null });
});

app.get('/api/matches/:id/leaderboard', (req, res) => {
  const match = req.params.id;
  res.json({ asOfSeq: store.head(match), ...predictions.standings(match) });
});

installChat(app, db, auth, broadcast);
installAssistant(app, db, store);
const writeStories = installStories(app, db, store, broadcast, cloud);

app.use('/api', (_, res) => res.status(404).json({ error: 'Endpoint not found.', code: 'NOT_FOUND' }));
app.use(apiErrorHandler);

function simulate(timestamp) {
  if (cloud) return deliver('demo', simulateBall(), undefined, timestamp);
  try {
    deliver('demo', simulateBall());
  } catch (error) {
    console.error('Simulator:', error.message);
  }
}

if (!cloud) {
  if(config.autoSimulate)setInterval(simulate,config.simulatorIntervalMs);
  server.listen(config.port,()=>console.log(`Krikbuzz Live running on http://localhost:${server.address().port} (${config.autoSimulate?'demo simulator enabled':'demo simulator disabled'})`));
}
export default server;
