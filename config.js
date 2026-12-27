import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
function integerSetting(name, fallback, min, max) {
  if (process.env[name] === undefined || process.env[name] === '') return fallback;
  const value = Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}.`);
  }
  return value;
}

const isProduction = process.env.NODE_ENV === 'production';
const jwtSecret = process.env.JWT_SECRET?.trim() || (isProduction ? '' : randomBytes(48).toString('base64url'));
if (jwtSecret.length < 32 || jwtSecret === 'krikbuzz-local-demo-secret-change-in-production' ||
    jwtSecret.startsWith('replace-with-')) {
  throw new Error('Set JWT_SECRET to a unique random value of at least 32 characters.');
}
const publicOrigin = process.env.PUBLIC_ORIGIN?.trim() || '';
if (publicOrigin && (!/^https?:\/\//.test(publicOrigin) || new URL(publicOrigin).origin !== publicOrigin)) {
  throw new Error('PUBLIC_ORIGIN must be an HTTP or HTTPS origin without a trailing slash.');
}
if (isProduction && publicOrigin && !publicOrigin.startsWith('https://')) {
  throw new Error('Use HTTPS for the production PUBLIC_ORIGIN.');
}

export const config = Object.freeze({
  projectRoot,
  databasePath: process.env.VERCEL ? ':memory:' : path.resolve(projectRoot, process.env.DATABASE_PATH || 'data/krikbuzz.sqlite'),
  port: integerSetting('PORT', 3000, process.env.NODE_ENV === 'test' ? 0 : 1, 65535),
  jwtSecret,
  isProduction,
  publicOrigin,
  proxyHops: integerSetting('TRUST_PROXY_HOPS', 0, 0, 10),
  ai: Object.freeze({
    model: process.env.OPENAI_MODEL?.trim() || 'gpt-6-luna',
    key: process.env.OPENAI_API_KEY?.trim() || '',
    timeout: integerSetting('AI_TIMEOUT_MS', 5500, 1000, 10000),
  }),
  autoSimulate: process.env.AUTO_SIMULATE !== 'false',
  simulatorIntervalMs: integerSetting('SIM_INTERVAL_MS', 2500, 1000, 3000),
});
