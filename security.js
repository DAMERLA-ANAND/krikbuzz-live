import express from 'express';
import { config } from './config.js';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

// Browser clients must originate here. Native API clients need no Origin header.
export function allowedOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (config.publicOrigin) return origin === config.publicOrigin;
  const protocol = config.isProduction || req.socket.encrypted ? 'https' : 'http';
  return origin === `${protocol}://${req.headers.host}`;
}

export function configureHttp(app) {
  app.disable('x-powered-by');
  if (config.proxyHops) app.set('trust proxy', config.proxyHops);
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': [
        "default-src 'self'", "base-uri 'none'", "frame-ancestors 'none'",
        "object-src 'none'", "form-action 'self'", "img-src 'self' https://i.ytimg.com", "style-src 'self' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com", "connect-src 'self' ws: wss:",
      ].join('; '),
    });
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!allowedOrigin(req)) throw new ApiError(403, 'ORIGIN_DENIED', 'Origin not allowed.');
    if (req.method === 'POST' && !req.is('application/json') &&
        (Number(req.get('content-length')) > 0 || req.get('transfer-encoding'))) {
      throw new ApiError(415, 'JSON_REQUIRED', 'Send a JSON request body.');
    }
    next();
  }, express.json({ limit: '16kb', inflate: false }), (req, res, next) => {
    if (req.method === 'POST' && (!req.body || Array.isArray(req.body) || typeof req.body !== 'object')) {
      throw new ApiError(400, 'INVALID_BODY', 'Expected a JSON object.');
    }
    next();
  });
}

// Rolling windows per process. Expire inactive keys and bound the table even
// when a client repeatedly supplies different identifiers.
export function rateLimit(max, windowMs, identify = req => req.ip) {
  const windows = new Map();
  const cleanup = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, times] of windows) {
      if (times.at(-1) <= cutoff) windows.delete(key);
    }
  }, windowMs);
  cleanup.unref();

  return (req, res, next) => {
    const key = identify(req);
    const now = Date.now();
    const times = (windows.get(key) ?? []).filter(time => time > now - windowMs);
    if (times.length >= max || (!times.length && windows.size >= 20000 && !windows.has(key))) {
      const seconds = Math.max(1, Math.ceil(((times[0] ?? now) + windowMs - now) / 1000));
      res.set('Retry-After', String(seconds));
      throw new ApiError(429, 'RATE_LIMITED', `Try again in ${seconds} seconds.`);
    }
    times.push(now);
    windows.set(key, times);
    next();
  };
}

export function apiErrorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof ApiError) {
    if (error.status === 401) res.set('WWW-Authenticate', 'Bearer');
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  if (error.status === 413) return res.status(413).json({ error: 'Request exceeds 16 KB.', code: 'BODY_TOO_LARGE' });
  if (error.status === 415) return res.status(415).json({ error: 'Unsupported encoding.', code: 'UNSUPPORTED_ENCODING' });
  if (error.status === 400 || error instanceof URIError) {
    return res.status(400).json({ error: 'Malformed request.', code: 'BAD_REQUEST' });
  }
  console.error('Request failed', req.method, req.route?.path, error.code ?? error.name);
  res.status(500).json({ error: 'Could not complete the request.', code: 'INTERNAL_ERROR' });
}
