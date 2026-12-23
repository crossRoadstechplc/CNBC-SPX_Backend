// The channel owner's approval and transcript drafts, against a stand-in for Google.
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { Caller, cleanUp, db, member, rejects, startServer, type TestServer } from './helpers.ts';
import { CHANNEL, refusal, SCOPE, startGoogle, track, vtt } from './google.ts';

const VIDEO = 'aqz-KE-bpKQ';
type Google = Awaited<ReturnType<typeof startGoogle>>;
let google: Google;
let server: TestServer;
let other: TestServer; // The same database with another AUTH_SECRET, like the developer's computer next to Render.
let admin: Caller;
let otherAdmin: Caller;
const output: string[] = [];
const answers: string[] = [];
const real = { log: console.log, error: console.error };

before(async () => {
  google = await startGoogle();
  const youtube = { google: google.urls, timeoutMs: 1000 };
  server = await startServer({}, { youtube });
  other = await startServer({ AUTH_SECRET: 'another-secret-another-secret-another' }, { youtube });
  admin = await member(server, 'Admin', { admin: true });
  otherAdmin = await member(other, 'Other admin', { admin: true });
  for (const name of ['log', 'error'] as const) console[name] = (...args) => { output.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' ')); };
});
const defaults = { channels: [{ id: CHANNEL, snippet: { title: 'CNBC Africa - SPX' } }], scope: SCOPE, refresh: true,
  tracks: [track('auto', 'en', 'ASR')], files: { auto: vtt('Hello &amp; welcome.') } };
beforeEach(async () => {
  Object.assign(google, structuredClone(defaults), { fail: {}, calls: [], revoked: [] });
  await db.query('delete from youtube_connection');
  await db.query('delete from youtube_invites');
});
afterEach(() => {
  const seen = [...answers.splice(0), ...output].join('\n');
  for (const secret of [...google.secrets, 'SECRET-GOOGLE-TEXT', 'test-only']) assert.ok(!seen.includes(secret), `leaked: ${secret.slice(0, 12)}`);
});
after(async () => {
  Object.assign(console, real);
  await google.close();
  await cleanUp(server, other);
});

/** The owner's browser: no account, own cookies, and the headers that a real one sends for the page's form. */
class Owner extends Caller {
  constructor(at = server) { super(at, null); }
  async go(method: string, url: string, headers: Record<string, string> = {}) {
    const result = await this.send(method, url, undefined, headers);
    answers.push(String(result.data), ...result.headers.getSetCookie());
    return result;
  }
  /** Presses the button; returns Google's address. */
  async start(link: string): Promise<string> {
    const res = await this.go('POST', `${link}/start`, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(res.status, 303);
    return res.headers.get('location')!;
  }
  /** Approves at Google without following the way back. */
  async approve(link: string): Promise<string> {
    const res = await fetch(await this.start(link), { redirect: 'manual' });
    return res.headers.get('location')!;
  }
  back = (url: string) => this.go('GET', url, { 'Sec-Fetch-Site': 'cross-site' });
  finish = async (link: string) => this.back(await this.approve(link));
}
const invite = async (by = admin): Promise<string> => (await by.call('POST', '/api/admin/youtube/invites')).url;
const connection = (by = admin) => by.call('GET', '/api/admin/youtube/connection');
const draft = (by = admin) => by.call('POST', '/api/admin/youtube/transcript', { youtubeId: VIDEO });
const row = async () => (await db.query('select * from youtube_connection')).rows[0];
const connect = async (by = admin) => {
  const page = await new Owner(by.server).finish(await invite(by));
  assert.equal(page.status, 200, page.data);
};

test('from link to transcript', async () => {
  assert.deepEqual(await connection(), { status: 'not_connected', channelTitle: null, connectedAt: null });
  await rejects(draft(), 'invalid', /not connected/);
  const counts = async () => (await db.query('select (select count(*) from "user") u, (select count(*) from session) s, (select count(*) from account) a')).rows[0];
  const people = await counts();

  const made = await admin.call('POST', '/api/admin/youtube/invites');
  assert.match(made.url, new RegExp(`^${server.url}/api/youtube/invite/[\\w-]{43}$`));
  assert.ok(Math.abs(Date.parse(made.expiresAt) - Date.now() - 7 * 864e5) < 60_000);
  const token = made.url.split('/').pop()!;
  assert.ok(!JSON.stringify((await db.query('select * from youtube_invites')).rows).includes(token), 'only a hash is stored');

  const owner = new Owner();
  const page = await owner.go('GET', made.url);
  assert.equal(page.status, 200);
  assert.match(page.data, /CNBC-SPX video site/);
  assert.match(page.data, /only reads captions/);
  assert.match(page.data, /managing your YouTube account/);
  assert.match(page.data, /at any time/);
  assert.match(page.data, /#112241/);
  assert.doesNotMatch(page.data, /<script/i);
  assert.match(page.headers.get('content-security-policy')!, /^default-src 'none'; style-src 'sha256-[^']+'; form-action 'self' http:\/\/127\.0\.0\.1:\d+; base-uri 'none'; frame-ancestors 'none'$/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(page.headers.get('x-robots-tag')!, /noindex/);
  assert.equal(page.headers.get('cache-control'), 'no-store');

  const start = await owner.go('POST', `${made.url}/start`, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' });
  assert.match(start.headers.getSetCookie()[0]!, /HttpOnly; SameSite=Lax$/i);
  assert.match(start.headers.getSetCookie()[0]!, /Max-Age=900; Path=\/api\/youtube;/);
  const back = (await fetch(start.headers.get('location')!, { redirect: 'manual' })).headers.get('location')!;
  const asked = Object.fromEntries(google.asked!);
  assert.deepEqual([asked.scope, asked.access_type, asked.response_type, asked.code_challenge_method, asked.redirect_uri, asked.include_granted_scopes],
    [SCOPE, 'offline', 'code', 'S256', `${server.url}/api/youtube/callback`, 'false']);
  assert.match(asked.prompt!, /\bconsent\b/);

  const done = await owner.back(back);
  assert.equal(done.status, 200);
  assert.match(done.data, /all done/);
  assert.equal(owner.cookies.size, 0, 'no session and no leftover cookie');
  assert.deepEqual(await counts(), people);
  const now = await connection();
  assert.deepEqual([now.status, now.channelTitle], ['connected', 'CNBC Africa - SPX']);
  assert.ok(Date.now() - Date.parse(now.connectedAt) < 60_000);
  assert.deepEqual(Object.keys(now).sort(), ['channelTitle', 'connectedAt', 'status']);
  assert.ok(google.secrets.every((s) => !JSON.stringify([now]).includes(s)));
  const stored = JSON.stringify(await row());
  assert.ok(google.secrets.every((s) => !stored.includes(s)), 'encrypted');

  assert.deepEqual(await draft(), { text: 'Hello & welcome.', language: 'en', automatic: true });
  await draft();
  assert.equal(google.calls.filter((c) => c === 'refresh').length, 1, 'the access token is reused');
  assert.deepEqual([...new Set(google.calls)].sort(), ['authorize', 'channels', 'code', 'download', 'list', 'refresh']);

  assert.equal((await new Owner().go('GET', made.url)).status, 410, 'works once');
  assert.equal((await new Owner().go('POST', `${made.url}/start`)).status, 410);
});

test('previews do not use up a link; a new link, time or nonsense ends it', async () => {
  const first = await invite();
  for (let i = 0; i < 3; i++) assert.equal((await new Owner().go('GET', first)).status, 200);
  assert.equal((await new Owner().go('HEAD', first)).status, 200);
  const waiting = new Owner();
  const back = await waiting.approve(first);
  const second = await invite();
  assert.equal((await new Owner().go('GET', first)).status, 410);
  assert.equal((await waiting.back(back)).status, 400, 'also when Google was already open');
  assert.equal(await row(), undefined);
  assert.equal((await new Owner().go('GET', second)).status, 200);
  await db.query("update youtube_invites set expires_at = now() - interval '1 second'");
  assert.equal((await new Owner().go('GET', second)).status, 410);
  assert.equal((await new Owner().go('POST', `${second}/start`)).status, 410);
  for (const bad of ['x', 'A'.repeat(43), '%00', '%ZZ', "'%20or%201=1", '%3Cscript%3E']) {
    const res = await new Owner().go('GET', `/api/youtube/invite/${bad}`);
    assert.ok([400, 410].includes(res.status), bad);
    assert.match(res.headers.get('content-type')!, /html/);
  }
  await Promise.all(Array.from({ length: 5 }, () => invite()));
  assert.equal((await db.query('select * from youtube_invites')).rowCount, 1);
});

test('the start button answers only to its own page', async () => {
  const link = await invite();
  for (const headers of [{ Origin: 'https://evil.test' }, { Origin: 'http://localhost:8081' }, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    const res = await new Owner().go('POST', `${link}/start`, headers as Record<string, string>);
    assert.deepEqual([res.status, res.headers.getSetCookie()], [403, []]);
  }
  assert.equal((await new Owner().go('POST', `${link}/start`, { Origin: server.url })).status, 303);
  assert.equal((await new Owner().go('GET', `${link}/start`)).status, 404, 'a GET cannot start it');
  const secure = await startServer({ API_URL: 'https://api.example.test', APP_URL: 'https://www.example.test' }, { youtube: { google: google.urls } });
  try {
    const res = await new Owner(secure).go('POST', `${new URL(link).pathname}/start`);
    assert.match(res.headers.getSetCookie()[0]!, /; Secure/);
  } finally {
    await secure.close();
  }
});

test('the state works once, for a while, and only in the browser that started', async () => {
  const link = await invite();
  const owner = new Owner();
  const attacker = new Owner();
  const back = await owner.approve(link);
  assert.equal((await attacker.back(back)).status, 400, 'no cookie');
  const attackersOwn = await attacker.approve(link);
  assert.equal((await attacker.back(back)).status, 400, 'another cookie');
  assert.equal((await owner.back(attackersOwn)).status, 400);
  for (const query of ['', '?state=x&code=x', `?state=${'A'.repeat(43)}&code=x`, '?state[]=a&code[]=b', '?error=access_denied']) {
    assert.equal((await owner.back(`${server.url}/api/youtube/callback${query}`)).status, 400);
  }
  assert.equal(await row(), undefined);
  const cookies = new Map(owner.cookies);
  assert.equal((await owner.back(back)).status, 200, 'none of that disturbed the owner');
  const saved = await row();
  owner.cookies = cookies;
  assert.equal((await owner.back(back)).status, 400, 'replayed');
  assert.deepEqual(await row(), saved);

  const late = new Owner();
  const lateBack = await late.approve(await invite());
  await db.query("update youtube_states set expires_at = now() - interval '1 second'");
  assert.equal((await late.back(lateBack)).status, 400);
  assert.deepEqual(await row(), saved);
});

test('cancelling, the wrong channel and half an approval save nothing and can be tried again', async () => {
  const link = await invite();
  const owner = new Owner();
  const tryAgain = `${new URL(link).pathname}/start`;

  const state = new URL(await owner.start(link)).searchParams.get('state');
  const cancelled = await owner.back(`${server.url}/api/youtube/callback?error=access_denied&state=${state}`);
  assert.deepEqual([cancelled.status, cancelled.data.includes(`action="${tryAgain}"`)], [400, true]);
  assert.match(cancelled.data, /cancelled/);

  const cases: [Partial<Google>, RegExp][] = [
    [{ channels: [{ id: `UC${'x'.repeat(22)}`, snippet: { title: '<script>alert(1)</script>' } }] }, /You chose the channel <strong>&#60;script&#62;/],
    [{ channels: [] }, /has no YouTube channel/],
    [{ fail: { channels: refusal(401, 'youtubeSignupRequired') } }, /has no YouTube channel/],
    [{ channels: [...defaults.channels, { id: `UC${'x'.repeat(22)}`, snippet: { title: 'x' } }] }, /only for/],
    [{ scope: 'openid' }, /incomplete/],
    [{ refresh: false }, /incomplete/],
    [{ fail: { channels: refusal(403, 'accessNotConfigured') } }, /YouTube Data API v3 must be enabled/],
    [{ fail: { channels: 'hang' } }, /could not complete/],
    [{ fail: { channels: [200, 'not json refresh-token'] } }, /could not complete/],
  ];
  for (const [change, message] of cases) {
    Object.assign(google, structuredClone(defaults), { fail: {}, revoked: [] }, change);
    const res = await owner.finish(link);
    assert.ok(res.status >= 400);
    assert.match(res.data, message);
    assert.ok(res.data.includes(`action="${tryAgain}"`));
    assert.equal(google.revoked.length, 1, 'given back');
    assert.equal(await row(), undefined);
  }
  Object.assign(google, structuredClone(defaults), { fail: { code: [400, { error: 'invalid_grant', error_description: 'SECRET-GOOGLE-TEXT' }] }, revoked: [] });
  assert.match((await owner.finish(link)).data, /could not complete/);
  assert.deepEqual(google.revoked, []);
  google.fail = {};
  assert.equal((await owner.finish(link)).status, 200, 'the link still worked');
});

test('two approvals of one link at once: one counts, and it keeps working', async () => {
  const link = await invite();
  const owners = Array.from({ length: 4 }, () => new Owner());
  const backs = await Promise.all(owners.map((o) => o.approve(link)));
  const statuses = await Promise.all(owners.map(async (o, i) => (await o.back(backs[i]!)).status));
  assert.deepEqual(statuses.sort(), [200, 410, 410, 410]);
  assert.deepEqual(google.revoked, []);
  assert.equal((await draft()).text, 'Hello & welcome.');

  const again = new Owner();
  const back = await again.approve(await invite());
  const twice = await Promise.all([again.back(back), again.back(back)]);
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 400]);
});

test('replacing the approval never revokes, and neither does a wrong channel while one is in use', async () => {
  await connect();
  const before = await row();
  await connect();
  assert.notEqual((await row()).refresh_token, before.refresh_token);
  google.channels = [{ id: `UC${'x'.repeat(22)}`, snippet: { title: 'x' } }];
  assert.equal((await new Owner().finish(await invite())).status, 400);
  assert.deepEqual(google.revoked, [], 'Google would end the working approval of the same account');
  await draft();
});

test('disconnecting gives the approval back and deletes it, even when Google does not answer', async () => {
  await connect();
  assert.equal(await admin.call('DELETE', '/api/admin/youtube/connection'), '');
  assert.equal(google.revoked.length, 1);
  assert.match(google.revoked[0]!, /^refresh-/);
  assert.equal((await connection()).status, 'not_connected');
  await admin.call('DELETE', '/api/admin/youtube/connection');
  google.revoked = [];
  await connect();
  google.fail = { revoke: 'hang' };
  await admin.call('DELETE', '/api/admin/youtube/connection');
  assert.equal(await row(), undefined);
  await rejects(draft(), 'invalid', /not connected/);
});

test('a server with another AUTH_SECRET cannot use the approval and never harms it', async () => {
  await connect();
  const saved = await row();
  await rejects(draft(otherAdmin), 'invalid', /different AUTH_SECRET/);
  await rejects(otherAdmin.call('DELETE', '/api/admin/youtube/connection'), 'invalid', /different AUTH_SECRET/);
  assert.equal((await connection(otherAdmin)).status, 'connected');
  assert.deepEqual([await row(), google.revoked], [saved, []]);
  await draft();
  await connect(otherAdmin);
  await draft(otherAdmin);
  await db.query("update youtube_connection set refresh_token = 'damaged'");
  await rejects(draft(), 'invalid', /AUTH_SECRET/);
});

test('YouTube\'s refusals become clear messages and leave the approval alone', async () => {
  await connect();
  const cases: [Google['fail'], string, RegExp][] = [
    [{ list: refusal(403, 'forbidden') }, 'not_found', /on the connected channel/],
    [{ list: refusal(404, 'videoNotFound') }, 'not_found', /on the connected channel/],
    [{ download: refusal(403, 'forbidden') }, 'not_found', /on the connected channel/],
    [{ list: refusal(403, 'quotaExceeded') }, 'rate_limited', /midnight Pacific/],
    [{ list: refusal(403, 'rateLimitExceeded') }, 'rate_limited', /wait a minute/],
    [{ list: refusal(403, 'accessNotConfigured') }, 'unknown', /not enabled/],
    [{ list: refusal(403, 'x', [{ reason: 'SERVICE_DISABLED' }]) }, 'unknown', /not enabled/],
    [{ list: refusal(403, 'insufficientPermissions') }, 'invalid', /new link/],
    [{ list: refusal(503, 'backendError') }, 'unknown', /try again/],
    [{ list: refusal(401, 'authError') }, 'unknown', /try again/],
    [{ list: [200, '<html>'] }, 'unknown', /did not answer properly/],
    [{ list: [302, ''] }, 'unknown', /YouTube/],
    [{ list: 'hang' }, 'unknown', /did not answer properly/],
    [{ download: [200, 'x'.repeat(6 * 1024 * 1024)] }, 'unknown', /did not answer properly/],
  ];
  for (const [fail, code, message] of cases) {
    google.fail = fail;
    await rejects(draft(), code, message);
  }
  google.fail = {};
  google.tracks = [];
  await rejects(draft(), 'not_found', /no captions/);
  google.tracks = [track('auto', 'en', 'ASR')];
  google.files = { auto: vtt('[Music]') };
  await rejects(draft(), 'not_found', /no captions/);
  for (const youtubeId of ['', 'short', '../../../etc', `${VIDEO}x`, 5, null]) {
    await rejects(admin.call('POST', '/api/admin/youtube/transcript', { youtubeId }), 'invalid');
  }
  assert.equal((await connection()).status, 'connected');
});

test('only invalid_grant expires the approval, and a new link repairs it', async () => {
  await connect(otherAdmin); // Its first refresh has not happened yet.
  for (const fail of [[401, { error: 'invalid_client' }], [400, { error: 'unauthorized_client' }], [500, 'oops'], 'hang'] as const) {
    google.fail = { refresh: fail as Google['fail'][string] };
    await rejects(draft(otherAdmin), 'unknown');
    assert.equal((await connection()).status, 'connected');
  }
  google.fail = {};
  await draft(otherAdmin);
  google.revokeAll(); // The owner removed it at Google: the access token stops, then the refresh token.
  await rejects(draft(otherAdmin), 'invalid', /no longer accepts/);
  assert.deepEqual([(await connection()).status, (await connection()).channelTitle], ['expired', 'CNBC Africa - SPX']);
  google.calls = [];
  await rejects(draft(otherAdmin), 'invalid', /new link/);
  assert.deepEqual(google.calls, []);
  await connect();
  assert.equal((await connection()).status, 'connected');
  await draft();
});

test('requests at the same time share one refresh', async () => {
  await connect();
  google.calls = [];
  await Promise.all(Array.from({ length: 8 }, () => draft()));
  assert.equal(google.calls.filter((c) => c === 'refresh').length, 1);
});

test('without Google settings everything is off; other settings and limits hold', async () => {
  const off = await startServer({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' });
  const limited = await startServer({}, { youtube: { google: google.urls }, limits: { youtubePage: 2, youtubeAdmin: 2 } });
  try {
    const offAdmin = await member(off, 'Off', { admin: true });
    assert.deepEqual(await connection(offAdmin), { status: 'off', channelTitle: null, connectedAt: null });
    await rejects(invite(offAdmin), 'invalid', /not set up/);
    await rejects(draft(offAdmin), 'invalid', /not set up/);
    assert.equal((await new Owner(off).go('GET', `/api/youtube/invite/${'A'.repeat(43)}`)).status, 503);

    const busy = await member(limited, 'Busy', { admin: true });
    await connection(busy);
    await connection(busy);
    await rejects(connection(busy), 'rate_limited');
    const visitor = new Owner(limited);
    for (const status of [410, 410, 429]) assert.equal((await visitor.go('GET', `/api/youtube/invite/${'A'.repeat(43)}`)).status, status);
  } finally {
    await off.close();
    await limited.close();
  }
});

test('a database failure on the approval page does not log the link', async () => {
  const link = await invite();
  output.length = 0;
  await db.query('alter table youtube_invites rename to youtube_invites_gone');
  try {
    const res = await new Owner().go('GET', link);
    assert.equal(res.status, 500);
    assert.match(res.data, /Something went wrong/);
  } finally {
    await db.query('alter table youtube_invites_gone rename to youtube_invites');
  }
  assert.equal(output.length, 1);
  assert.ok(!output[0]!.includes(link.split('/').pop()!));
});
