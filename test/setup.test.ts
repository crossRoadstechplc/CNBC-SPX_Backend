// Settings, migrations, start and stop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, mock, test } from 'node:test';

import { loadConfig } from '../src/config.ts';
import { migrate, pendingMigrations } from '../src/migrations.ts';
import { requireLocal, TEST_DATABASE_URL } from './database.ts';
import { cleanUp, db, startServer } from './helpers.ts';

after(() => cleanUp());

const good = { DATABASE_URL: 'postgresql://x', AUTH_SECRET: 'x'.repeat(32), RATES_URL: 'off' };
const live = { ...good, RENDER: 'true', RENDER_EXTERNAL_URL: 'https://api.onrender.com', APP_URL: 'http://localhost:8081' };

test('settings are checked', () => {
  assert.deepEqual(loadConfig(good).webOrigins, ['http://localhost:8081']);
  assert.equal(loadConfig(good).trustProxy, 'none');
  assert.equal(loadConfig(good).youtubeChannelId, 'UCU0w9kN8GhATQQnSrPC46SA');
  const config = loadConfig({ ...live, WEB_ORIGINS: 'https://a.example, https://b.example/', PORT: '10000' });
  assert.deepEqual([config.production, config.apiUrl, config.port, config.trustProxy], [true, 'https://api.onrender.com', 10000, 'cloudflare']);
  assert.deepEqual(config.webOrigins, ['http://localhost:8081', 'https://a.example', 'https://b.example']);
  assert.deepEqual([loadConfig(good), config, loadConfig({ ...good, YOUTUBE_NEW_VIDEOS: 'public' })].map((c) => c.youtubeNewVideos), ['off', 'private', 'public']);
  assert.deepEqual([{}, { SITE_PASSWORD: '  ' }, { SITE_PASSWORD: ' practice-password-1 ' }].map((e) => loadConfig({ ...good, ...e }).sitePassword), [null, null, 'practice-password-1']);
  const bad: [Record<string, string>, RegExp][] = [
    [{ ...good, DATABASE_URL: '' }, /DATABASE_URL/], [{ ...good, AUTH_SECRET: 'short' }, /AUTH_SECRET/],
    [{ ...good, WEB_ORIGINS: '*' }, /WEB_ORIGINS/], [{ ...good, WEB_ORIGINS: 'https://*.example.com' }, /WEB_ORIGINS/],
    [{ ...good, WEB_ORIGINS: 'https://a.example/path' }, /WEB_ORIGINS/], [{ ...good, WEB_ORIGINS: 'null' }, /WEB_ORIGINS/],
    [{ ...live, APP_URL: '' }, /APP_URL/], [{ ...live, WEB_ORIGINS: 'http://a.example' }, /WEB_ORIGINS/],
    [{ ...live, API_URL: 'http://localhost:4000' }, /API_URL/], [{ ...good, SESSION_TRANSPORT: 'none' }, /SESSION_TRANSPORT/],
    [{ ...good, TRUST_PROXY: 'true' }, /TRUST_PROXY/], [{ ...good, GOOGLE_CLIENT_ID: 'x' }, /GOOGLE/], [{ ...good, S3_BUCKET: 'x' }, /S3/],
    [{ ...good, SITE_PASSWORD: 'nine-char' }, /^(?![^]*nine-char)[^]*SITE_PASSWORD must be at least 10/], [{ ...good, YOUTUBE_CHANNEL_ID: '@spx' }, /YOUTUBE_CHANNEL_ID/], [{ ...good, YOUTUBE_NEW_VIDEOS: 'yes' }, /YOUTUBE_NEW_VIDEOS/],
  ];
  for (const [env, message] of bad) assert.throws(() => loadConfig(env), message);
});

test('the tests refuse any database but their own', () => {
  for (const url of ['postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/neondb', 'postgresql://postgres@127.0.0.1:55322/postgres', 'postgresql://localhost:55432/x']) {
    assert.throws(() => requireLocal(url));
  }
});

test('migrations can be run again, also at the same time', async () => {
  assert.deepEqual(await Promise.all([migrate(TEST_DATABASE_URL), migrate(TEST_DATABASE_URL)]), [[], []]);
  assert.deepEqual(await pendingMigrations(db), []);
});

test('Better Auth needs no table or column that the migrations lack', async () => {
  const { getMigrations } = await import('better-auth/db/migration');
  const { createAuth } = await import('../src/auth.ts');
  const { toBeCreated, toBeAdded } = await getMigrations(createAuth(loadConfig({ ...good, DATABASE_URL: TEST_DATABASE_URL }), db).options);
  assert.deepEqual([toBeCreated, toBeAdded], [[], []]);
});

test('health reports the database, and headers are safe', async () => {
  const server = await startServer();
  const res = await fetch(`${server.url}/health`);
  assert.deepEqual([res.status, await res.json()], [200, { status: 'ok' }]);
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  await server.close();
});

test('live answers without touching the database, so keep-awake visits let Neon sleep', async () => {
  const server = await startServer();
  const query = mock.method(db, 'query');
  const res = await fetch(`${server.url}/live`);
  assert.deepEqual([res.status, await res.json(), query.mock.callCount()], [200, { status: 'ok' }, 0]);
  await fetch(`${server.url}/health`);
  assert.equal(query.mock.callCount(), 1); // Proves that the count works.
  query.mock.restore();
  await server.close();
});

const run = (env: Record<string, string>) => {
  const child = spawn(process.execPath, ['src/index.ts'], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } as NodeJS.ProcessEnv });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  return { child, output: () => output, exit: new Promise<number | null>((resolve) => child.on('exit', resolve)) };
};

test('the real process starts on PORT, and stops with a clear message when it cannot', async () => {
  const missing = run({});
  assert.equal(await missing.exit, 1);
  assert.match(missing.output(), /DATABASE_URL is missing/);
  const unreachable = run({ ...good, DATABASE_URL: 'postgresql://user:topsecret@127.0.0.1:9/x' });
  assert.equal(await unreachable.exit, 1);
  assert.match(unreachable.output(), /cannot be reached/);
  assert.doesNotMatch(unreachable.output(), /topsecret/);

  const port = String(20000 + Math.floor(Math.random() * 20000));
  const { child, output, exit } = run({ ...good, DATABASE_URL: TEST_DATABASE_URL, PORT: port });
  for (let i = 0; i < 100 && !output().includes('API ready'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  child.kill('SIGTERM'); // Windows ends the process at once; elsewhere it finishes by itself.
  const code = await exit;
  if (process.platform !== 'win32') assert.equal(code, 0);
});
