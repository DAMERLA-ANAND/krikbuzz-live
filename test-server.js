import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export async function waitUntil(check, timeout = 6000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= end) throw Error('Timed out waiting for ' + check);
    await delay(10);
  }
}

export async function launch(t, auto = false, fake = false) {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-'));
  const database = join(dir, 'test.sqlite');
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: '0', AUTO_SIMULATE: String(auto), SIM_INTERVAL_MS: '1000',
    DATABASE_PATH: database, OPENAI_API_KEY: fake ? 'stub' : '', PUBLIC_ORIGIN: '',
    CRICKET_DATA_API_KEY: fake?'stub':'', CRICKET_DATA_PROVIDER: fake?'cricapi':'', YOUTUBE_API_KEY: '',
    JWT_SECRET: randomBytes(32).toString('hex'),
  };
  const child = spawn(process.execPath, fake ? ['--import','./fixtures/provider.js','server.js'] : ['server.js'],
    { env, windowsHide: true, stdio: ['ignore','pipe','inherit'] });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  await waitUntil(() => {
    if (child.exitCode !== null) throw Error('Server failed to start');
    return output.includes('localhost:');
  });
  const origin = 'http://127.0.0.1:' + output.match(/localhost:(\d+)/)[1];
  return { database, origin };
}
