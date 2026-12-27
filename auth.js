import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { ApiError, asyncRoute, rateLimit } from './security.js';

const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const cookieName = 'krikbuzz_refresh';
const cookieOptions = {
  httpOnly: true, sameSite: 'strict', path: '/api/auth',
  secure: config.isProduction || config.publicOrigin.startsWith('https:'),
};
const claims = { issuer: 'krikbuzz', audience: 'krikbuzz-api' };
const digest = value => createHash('sha256').update(value).digest('hex');
const unauthorized = () => new ApiError(401, 'SESSION_INVALID', 'Sign in to continue.');
const badCredentials = () => new ApiError(401, 'BAD_CREDENTIALS', 'Email or password is incorrect.');
const emailOf = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const publicUser = ({ id, email, name, role }) => ({ id, email, name, role });

// Do comparable work for an unknown email without using a real account hash.
const dummyHash = '$2a$12$' + 'a'.repeat(53);
let workers = 0;
async function passwordWork(password, hash) {
  if (workers >= 4) throw new ApiError(503, 'AUTH_BUSY', 'Sign-in is busy. Please retry shortly.');
  workers++;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./password-worker.js', import.meta.url), {
        workerData: { password, hash }, execArgv: [], env: {},
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Password worker exited without a result.')));
    });
  } finally {
    workers--;
  }
}

function signupInput(body) {
  const email = emailOf(body.email);
  const name = typeof body.name === 'string' ? body.name.trim().normalize('NFC') : '';
  const password = body.password;
  if (email.length > 254 || !/^[^\s@\p{Cc}]+@[^\s@\p{Cc}.]+(?:\.[^\s@\p{Cc}.]+)+$/u.test(email)) {
    throw new ApiError(400, 'INVALID_EMAIL', 'Provide a valid email address.');
  }
  if (!name || name.length > 50 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) {
    throw new ApiError(400, 'INVALID_NAME', 'Choose a display name of 1–50 characters.');
  }
  if (typeof password !== 'string' || !password.trim() || [...password].length < 8 ||
      Buffer.byteLength(password) > 72 || password.includes('\0')) {
    throw new ApiError(400, 'INVALID_PASSWORD', 'Use at least 8 characters and at most 72 UTF-8 bytes.');
  }
  return { email, name, password };
}

function refreshHash(req) {
  const cookie = req.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(cookieName + '='));
  const value = cookie?.slice(cookieName.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? digest(value) : null;
}

function browserRequest(req) {
  // A cross-origin form cannot supply this header. The API also checks Origin
  // and never grants cross-origin requests access to credentials.
  return req.get('X-Krikbuzz-Client') === 'web';
}

export function installAuth(app, db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions(
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      refresh_hash TEXT UNIQUE, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  `);
  const byEmail = db.prepare('SELECT id,email,name,role,password FROM users WHERE email=?');
  const byId = db.prepare('SELECT id,email,name,role FROM users WHERE id=?');
  const insertUser = db.prepare("INSERT INTO users(id,email,name,password,role) VALUES(?,?,?,?,'fan')");
  const insertSession = db.prepare('INSERT INTO sessions(id,user_id,refresh_hash,expires_at) VALUES(?,?,?,?)');
  const active = `SELECT u.id,u.email,u.name,u.role,s.id AS sid,s.expires_at
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE u.role IN ('fan','admin') AND s.expires_at>?`;
  const byAccess = db.prepare(active + ' AND s.id=? AND u.id=?');
  const byRefresh = db.prepare(active + ' AND s.refresh_hash=?');
  const revoke = db.prepare('DELETE FROM sessions WHERE id=?');
  const revokeCookie = db.prepare('DELETE FROM sessions WHERE refresh_hash=?');
  const purge = db.prepare('DELETE FROM sessions WHERE expires_at<=?');
  const authLimit = rateLimit(24, 60000);
  const sessionLimit = rateLimit(120, 60000);

  function credentials(session) {
    const expires = Math.min(session.expires_at, Date.now() + 15 * 60 * 1000);
    const token = jwt.sign({ sid: session.sid, exp: Math.floor(expires / 1000) }, config.jwtSecret, {
      ...claims, algorithm: 'HS256', subject: session.id,
    });
    return { token, user: publicUser(session) };
  }

  function readAccess(req) {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '')?.[1];
    if (!token || token.length > 2048) throw unauthorized();
    let payload;
    try {
      payload = jwt.verify(token, config.jwtSecret, { ...claims, algorithms: ['HS256'] });
    } catch {
      throw unauthorized();
    }
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string' || !Number.isInteger(payload.exp)) {
      throw unauthorized();
    }
    const session = byAccess.get(Date.now(), payload.sid, payload.sub);
    if (!session) throw unauthorized();
    return session;
  }

  function auth(req, res, next) {
    const session = readAccess(req);
    req.user = publicUser(session);
    req.sessionId = session.sid;
    next();
  }

  const beginSession = db.transaction((id, signup, browser, previous) => {
    if (signup) insertUser.run(id, signup.email, signup.name, signup.hash);
    const user = byId.get(id);
    if (!user || !['fan', 'admin'].includes(user.role)) throw badCredentials();
    purge.run(Date.now());
    if (previous) revokeCookie.run(previous);
    const refresh = browser ? randomBytes(32).toString('base64url') : null;
    const sid = randomUUID();
    const expires_at = Date.now() + SESSION_MS;
    insertSession.run(sid, id, refresh ? digest(refresh) : null, expires_at);
    return { refresh, result: credentials({ ...user, sid, expires_at }) };
  });

  function issue(req, res, id, signup) {
    const browser = browserRequest(req);
    const { refresh, result } = beginSession.immediate(id, signup, browser, browser && refreshHash(req));
    if (refresh) res.cookie(cookieName, refresh, { ...cookieOptions, maxAge: SESSION_MS });
    res.status(signup ? 201 : 200).json(result);
  }

  app.post('/api/auth/signup', authLimit, asyncRoute(async (req, res) => {
    const { email, password, name } = signupInput(req.body);
    const hash = await passwordWork(password);
    try {
      issue(req, res, randomUUID(), { email, name, hash });
    } catch (error) {
      if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
      throw new ApiError(409, 'EMAIL_TAKEN', 'Email already registered.');
    }
  }));

  app.post('/api/auth/login', authLimit, asyncRoute(async (req, res) => {
    const email = emailOf(req.body.email);
    const { password } = req.body;
    if (!email || email.length > 254 || typeof password !== 'string' || !password || Buffer.byteLength(password) > 72) {
      throw badCredentials();
    }
    const user = byEmail.get(email);
    const ok = await passwordWork(password, user?.password ?? dummyHash);
    if (!user || !ok) throw badCredentials();
    issue(req, res, user.id);
  }));

  app.get('/api/auth/me', auth, (req, res) => res.json({ user: req.user }));
  app.post('/api/auth/refresh', sessionLimit, (req, res) => {
    if (!browserRequest(req)) throw unauthorized();
    const hash = refreshHash(req);
    const session = hash && byRefresh.get(Date.now(), hash);
    if (!session) {
      res.clearCookie(cookieName, cookieOptions);
      throw unauthorized();
    }
    res.json(credentials(session));
  });
  app.post('/api/auth/logout', (req, res) => {
    if (browserRequest(req)) {
      const hash = refreshHash(req);
      if (req.get('Authorization')) {
        try {
          revoke.run(readAccess(req).sid);
        } catch (error) {
          // An expired bearer still permits revocation via the refresh cookie.
          if (!(error instanceof ApiError && error.status === 401)) throw error;
        }
      }
      if (hash) revokeCookie.run(hash);
      res.clearCookie(cookieName, cookieOptions);
    } else {
      revoke.run(readAccess(req).sid);
    }
    res.status(204).end();
  });
  return auth;
}

export function admin(req, res, next) {
  if (req.user.role !== 'admin') throw new ApiError(403, 'ADMIN_REQUIRED', 'Admin access required.');
  next();
}
