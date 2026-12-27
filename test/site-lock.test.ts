// The password for the whole site.
import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';

import { isPass, makePass } from '../src/site-lock.ts';
import { Caller, cleanUp, makeContent, member, ORIGIN, startServer, type TestServer } from './helpers.ts';

const PASSWORD = 'practice-password-1';
const DAY = 86_400;
const seconds = () => Math.floor(Date.now() / 1000);
let open: TestServer, locked: TestServer;
let id: string;
let admin: Caller;
const logs: string[] = [];
before(async () => {
  for (const name of ['log', 'warn', 'error'] as const) mock.method(console, name, (...parts: unknown[]) => { logs.push(parts.map((p) => (p instanceof Error ? p.stack : String(p))).join(' ')); });
  [open, locked] = await Promise.all([startServer(), startServer({ SITE_PASSWORD: PASSWORD, SESSION_TRANSPORT: 'bearer' })]);
  id = await makeContent();
  admin = await member(open, 'Admin', { admin: true });
});
after(async () => {
  mock.restoreAll();
  await cleanUp(open, locked);
});

const ask = (method: string, path: string, { pass, body, headers = {}, server = locked }: { pass?: string; body?: unknown; headers?: Record<string, string>; server?: TestServer } = {}) =>
  new Caller(server).send(method, path, body, { ...(pass ? { 'X-Site-Pass': pass } : {}), ...headers });
const unlock = (password: string, server = locked) => ask('POST', '/api/site-pass', { body: { password }, server });

test('the website and the server make the same pass', () => {
  assert.equal(makePass(PASSWORD, 1_900_000_000), '1900000000.YaMJtBQtONJ8mDDer92WbHjplNSIDSF7ivTKHNzwZ70');
  const now = 1_899_999_000;
  assert.ok(isPass(PASSWORD, makePass(PASSWORD, 1_900_000_000), now));
});

test('without the setting there is no lock', async () => {
  assert.equal((await ask('GET', `/api/content/${id}`, { server: open })).status, 200);
  assert.deepEqual((await unlock(PASSWORD, open)).data, { code: 'not_found', message: 'Not found.' });
  assert.equal((await unlock(PASSWORD, open)).status, 404);
});

test('only a valid pass opens the site', async () => {
  const now = seconds();
  const good = makePass(PASSWORD, now + 60);
  const [expires, signature] = good.split('.') as [string, string];
  for (const pass of [undefined, 'x', '.', signature, `${now + 61}.${signature}`, `${expires}.${'A'.repeat(43)}`, `${expires}.${signature.slice(1)}`, `${good}=`, `0${good}`, `${good}, ${good}`, PASSWORD,
    makePass(PASSWORD, now - 1), makePass(PASSWORD, now + 31 * DAY + 60), makePass(PASSWORD, 1e11), makePass('an-older-password', now + 60)]) {
    const { status, data } = await ask('GET', `/api/content/${id}`, { pass });
    assert.deepEqual([status, data], [401, { code: 'site_locked', message: 'This site is private. Please enter the password.' }], pass);
  }
  for (const pass of [good, makePass(PASSWORD, now + 31 * DAY - 60)]) assert.equal((await ask('GET', `/api/content/${id}`, { pass })).status, 200);
});

test('the password gives a pass for 30 days', async () => {
  for (const wrong of ['', 'practice-password-2', PASSWORD.toUpperCase(), 'x'.repeat(1000)]) {
    const { status, data } = await unlock(wrong);
    assert.deepEqual([status, data], [401, { code: 'wrong_password', message: 'That password is not right.' }]);
  }
  for (const body of [{}, { password: 5 }, { password: 'x'.repeat(1001) }, { password: PASSWORD, x: 1 }, undefined]) assert.equal((await ask('POST', '/api/site-pass', { body })).status, 400);
  const { status, data, headers } = await unlock(`${PASSWORD} `);
  assert.deepEqual([status, Object.keys(data), headers.get('cache-control'), headers.get('access-control-allow-origin')], [200, ['token', 'expiresAt'], 'no-store', ORIGIN]);
  assert.equal(new Date(data.expiresAt).getTime() / 1000, Number(data.token.split('.')[0]));
  assert.ok(Math.abs(Number(data.token.split('.')[0]) - seconds() - 30 * DAY) < 10);
  assert.equal((await ask('GET', '/api/homepage', { pass: data.token })).status, 200);
  assert.equal((await ask('POST', '/api/site-pass', { body: { password: PASSWORD }, headers: { Origin: 'https://evil.test' } })).status, 403);
});

test('accounts and admins need it too, and nothing is looked up before', async () => {
  const pass = makePass(PASSWORD, seconds() + 60);
  const signIn = { email: admin.email, password: admin.password };
  assert.equal((await ask('POST', '/api/session/sign-in', { body: signIn })).data.code, 'site_locked');
  const { token } = (await ask('POST', '/api/session/sign-in', { body: signIn, pass })).data;
  const Authorization = `Bearer ${token}`;
  assert.equal((await ask('GET', '/api/admin/content', { headers: { Authorization }, pass })).status, 200);
  assert.equal((await ask('GET', '/api/admin/content', { pass })).data.code, 'unauthorized', 'a pass is no login');
  const query = mock.method(open.db, 'query');
  for (const [method, path, body] of [
    ['GET', '/api/session'], ['POST', '/api/session/exchange', { code: 'x', verifier: 'x' }], ['POST', '/api/session/sign-up', {}], ['GET', '/api/config'], ['GET', '/api/admin/content'],
    ['POST', '/api/admin/content', {}], ['GET', '/api/admin/youtube/connection'], ['GET', '/api/content'], ['GET', '/API/content'], ['GET', '/api//content'], ['GET', '/api/homepage'], ['GET', '/api/search?q=test'],
    ['GET', '/api/sitemap'], ['GET', '/api/prices'], ['POST', `/api/content/${id}/views`, {}], ['HEAD', '/api/content'], ['GET', '/api/nothing'], ['GET', '/api'], ['GET', '/api/youtube/nothing'],
    // Near the open ones.
    ['POST', '/api/google/start'], ['GET', '/api/google/app'], ['GET', '/api/google/start/x'], ['GET', '/api/auth/callback/other'], ['GET', '/api/auth/get-session'], ['GET', '/api/google/start%2f..%2f..%2fcontent'], ['GET', '/api/site-pass'],
  ] as [string, string, unknown?][]) {
    const { status, data } = await ask(method, path, { body, headers: { Authorization } });
    assert.equal(status, 401, `${method} ${path}`);
    if (method !== 'HEAD') assert.equal(data.code, 'site_locked', `${method} ${path}`);
  }
  assert.equal(query.mock.callCount(), 0);
  query.mock.restore();
});

test('what is open, because a browser goes there by itself or a service asks', async () => {
  const plain = async (path: string) => {
    const res = await fetch(`${locked.url}${path}`, { redirect: 'manual' });
    return { status: res.status, to: res.headers.get('location') ?? '', text: await res.text() };
  };
  assert.deepEqual([(await plain('/live')).status, (await plain('/health')).status], [200, 200]);
  assert.match((await plain('/media/x')).text, /This video is no longer available/);
  const invite = await plain(`/api/youtube/invite/${'x'.repeat(43)}`);
  assert.ok(invite.text.startsWith('<!doctype html>') && !invite.text.includes('private'));
  assert.ok((await plain('/api/youtube/callback?state=x')).text.startsWith('<!doctype html>'));
  const start = await plain(`/api/google/start?${new URLSearchParams({ next: '/', challenge: 'x'.repeat(43) })}`);
  assert.deepEqual([start.status, new URL(start.to).hostname], [302, 'accounts.google.com']);
  assert.doesNotMatch((await plain('/api/auth/callback/google?state=x&code=x')).text, /site_locked/);
  const finish = await plain(`/api/google/finish?${new URLSearchParams({ next: '/', challenge: 'x'.repeat(43) })}`);
  assert.ok(finish.to.startsWith(`${ORIGIN}/login?`));
});

test('a page of ours may send the pass and read the refusal', async () => {
  const preflight = await ask('OPTIONS', '/api/content', { headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-site-pass' } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers')!, /X-Site-Pass/);
  for (const { status, headers } of [await ask('GET', '/api/content'), await unlock('wrong-password')]) {
    assert.deepEqual([status, headers.get('access-control-allow-origin'), headers.get('access-control-allow-credentials'), headers.get('cache-control')], [401, ORIGIN, 'true', 'no-store']);
  }
  assert.equal((await ask('GET', '/api/content', { headers: { Origin: 'https://evil.test' } })).headers.get('access-control-allow-origin'), null);
});

test('ten tries in five minutes, for each address', async () => {
  const server = await startServer({ SITE_PASSWORD: PASSWORD, TRUST_PROXY: 'cloudflare' }, { limits: { sitePass: 10 } });
  const { LIMITS } = await import('../src/limits.ts');
  assert.deepEqual(LIMITS.sitePass, [10, 300_000]);
  const from = (address: string, password: string) => ask('POST', '/api/site-pass', { server, body: { password }, headers: { 'CF-Connecting-IP': address } });
  for (let i = 0; i < 10; i++) assert.equal((await from('203.0.113.1', 'wrong-password')).status, 401);
  const refused = await from('203.0.113.1', PASSWORD);
  assert.deepEqual([refused.status, refused.data.code, refused.headers.get('access-control-allow-origin')], [429, 'rate_limited', ORIGIN]);
  assert.equal((await from('203.0.113.2', PASSWORD)).status, 200);
  await server.close();
});

test('neither the password nor a pass is in the logs', async () => {
  const pass = makePass(PASSWORD, seconds() + 60);
  const query = mock.method(locked.db, 'query', () => Promise.reject(new Error('the database is away')));
  assert.equal((await ask('GET', '/api/content', { pass })).status, 500);
  query.mock.restore();
  const broken = await fetch(`${locked.url}/api/site-pass`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: `{"password":"${PASSWORD}` });
  assert.equal(broken.status, 400);
  const all = logs.join('\n');
  assert.match(all, /the database is away/);
  for (const secret of [PASSWORD, pass, pass.split('.')[1]!, 'wrong-password']) assert.ok(!all.includes(secret));
});
