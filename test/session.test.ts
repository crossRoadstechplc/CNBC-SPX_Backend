import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';

import { Caller, cleanUp, db, GOOGLE_ID, makeContent, member, ORIGIN, rejects, startServer, stored, track, type TestServer } from './helpers.ts';

let server: TestServer; // Web app on the same site: cookies.
let remote: TestServer; // Web app on another site: tokens.
let publicId: string;
before(async () => {
  [server, remote] = await Promise.all([startServer(), startServer({ SESSION_TRANSPORT: 'bearer' })]);
  publicId = await makeContent();
});
after(() => cleanUp(server, remote));

test('sign up, sign in and sign out with a cookie that scripts cannot read', async () => {
  const caller = new Caller(server);
  const input = { email: `test-${randomUUID()}@Local.Test`, password: randomUUID(), displayName: '  Grace  ' };
  const { data, headers } = await caller.send('POST', '/api/session/sign-up', input);
  assert.deepEqual(data, { ok: true }, 'the token is not shown to the page');
  assert.equal(headers.get('set-auth-token'), null);
  const cookie = headers.getSetCookie().find((c) => c.includes('session_token'))!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.doesNotMatch(cookie, /Domain=/i);
  const { user } = await caller.call('GET', '/api/session');
  track.user(user.id);
  assert.deepEqual(user, { id: user.id, isGuest: false, isAdmin: false, isSuperAdmin: false, displayName: 'Grace', email: input.email.toLowerCase() });

  const old = new Map(caller.cookies);
  await caller.call('POST', '/api/session/sign-out');
  assert.equal((await caller.call('GET', '/api/session')).user, null);
  caller.cookies = old;
  assert.equal((await caller.call('GET', '/api/session')).user, null, 'the old cookie is worthless');

  await rejects(caller.call('POST', '/api/session/sign-in', { email: input.email, password: 'wrong-password' }), 'unauthorized', /incorrect/);
  await rejects(caller.call('POST', '/api/session/sign-in', { email: 'test-nobody@local.test', password: 'wrong-password' }), 'unauthorized', /incorrect/);
  await caller.call('POST', '/api/session/sign-in', { email: input.email, password: input.password });
  assert.equal((await caller.call('GET', '/api/session')).user.id, user.id);
  const signUp = (over: object) => caller.call('POST', '/api/session/sign-up', { ...input, ...over });
  await rejects(signUp({}), 'invalid', /already exists/);
  await rejects(signUp({ email: 'x' }), 'invalid', /email/);
  await rejects(signUp({ email: 'test-new@local.test', password: 'short' }), 'invalid', /password/);
  await rejects(signUp({ displayName: ' ' }), 'invalid', /display name/);
  await rejects(signUp({ displayName: 'x'.repeat(51) }), 'invalid', /display name/);
});

test('an https address gets Secure cookies', async () => {
  const secure = await startServer({ API_URL: 'https://api.example.test', APP_URL: 'https://www.example.test' });
  try {
    const caller = new Caller(secure, 'https://www.example.test');
    const email = `test-${randomUUID()}@local.test`;
    const { headers } = await caller.send('POST', '/api/session/sign-up', { email, password: randomUUID(), displayName: 'S' });
    track.user((await stored('"user"', 'email', email))[0].id);
    assert.match(headers.getSetCookie().find((c) => c.includes('session_token'))!, /^__Secure-.*; Secure/i);
  } finally {
    await secure.close();
  }
});

test('only listed websites get CORS access, with or without a session', async () => {
  const person = await member(server, 'Person');
  for (const origin of ['https://evil.test', 'null', 'http://localhost:8082', 'http://localhost:8081.evil.test', 'https://localhost:8081']) {
    const preflight = await person.send('OPTIONS', '/api/session', undefined, { Origin: origin, 'Access-Control-Request-Method': 'POST' });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    const read = await person.send('GET', '/api/session', undefined, { Origin: origin });
    assert.equal(read.headers.get('access-control-allow-origin'), null);
    assert.equal(read.data.user ?? null, null, 'the cookie does not count either');
    for (const target of [server, remote]) {
      const write = await new Caller(target, origin).send('POST', `/api/content/${publicId}/shares`);
      assert.deepEqual([write.status, write.data.code], [403, 'forbidden']);
    }
  }
  const allowed = await person.send('OPTIONS', '/api/admin/content', undefined, { 'Access-Control-Request-Method': 'PATCH' });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  assert.match(allowed.headers.get('vary')!, /Origin/);
});

test('CSRF: no state-changing route accepts the cookie from anywhere but the app', async () => {
  const admin = await member(server, 'Admin', { admin: true });
  const id = await makeContent();
  const comment = await admin.comment(id, 'mine');
  const routes: [string, string, unknown?][] = [
    ['PUT', `/api/content/${id}/like`, { liked: true }], ['POST', `/api/content/${id}/shares`], ['POST', `/api/content/${id}/comments`, { body: 'x' }],
    ['DELETE', `/api/comments/${comment.id}`], ['POST', `/api/comments/${comment.id}/reports`, { reason: 'x' }],
    ['POST', `/api/comments/${comment.id}/block-author`], ['POST', '/api/session/sign-out'],
    ['POST', '/api/session/delete-account', { password: admin.password }],
    ['POST', '/api/session/sign-in', { email: admin.email, password: admin.password }],
    ['POST', '/api/session/sign-up', { email: 'test-csrf@local.test', password: 'long-enough', displayName: 'x' }],
    ['POST', '/api/admin/content', {}], ['PATCH', `/api/admin/content/${id}`, { title: 'x' }], ['DELETE', `/api/admin/content/${id}`],
    ['POST', '/api/admin/videos?fileName=a.mp4'], ['PUT', `/api/admin/comments/${comment.id}/hidden`, { hidden: true }],
    ['DELETE', `/api/admin/comments/${comment.id}/reports`], ['POST', `/api/admin/comments/${comment.id}/ban-author`],
  ];
  const before = [await stored('content', 'id', id), await stored('comments', 'content_id', id)];
  for (const origin of ['https://evil.test', 'null', null]) {
    const attacker = new Caller(server, origin);
    attacker.cookies = new Map(admin.cookies);
    for (const [method, route, body] of routes) {
      const { status } = await attacker.send(method, route, body);
      assert.equal(status, 403, `${origin} ${method} ${route}`);
    }
    // Reading: the answer would be unreadable to another site, and is given as if logged out.
    assert.equal((await attacker.send('GET', '/api/admin/content')).status, 401);
  }
  // A simple form post, which needs no preflight.
  const form = await fetch(`${server.url}/api/content/${id}/shares`, {
    method: 'POST', body: 'a=b', headers: { 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(form.status, 403);
  assert.deepEqual([await stored('content', 'id', id), await stored('comments', 'content_id', id)], before);
  assert.equal((await admin.call('GET', '/api/session')).user.isAdmin, true, 'still signed in');
});

test('with token sessions a cookie never counts, and none is set', async () => {
  const person = await member(remote, 'Remote');
  assert.ok(person.token);
  assert.equal(person.cookies.size, 0);
  await person.like(publicId);
  const attacker = new Caller(remote);
  attacker.cookies.set('cnbc-spx.session_token', person.token!);
  assert.equal((await attacker.call('GET', '/api/session')).user, null);
  await rejects(attacker.like(publicId), 'unauthorized');
});

test('the mobile app gets a token whichever way the web app signs in', async () => {
  const phone = await member(server, 'Phone', { origin: null });
  assert.ok(phone.token && phone.cookies.size === 0);
  phone.cookies.set('__cf_bm', 'set-by-the-host');
  assert.equal((await phone.comment(publicId, 'from my phone')).authorName, 'Phone');
});

test('an expired session is refused', async () => {
  const person = await member(server, 'Late');
  await db.query(`update session set "expiresAt" = now() - interval '1 second' where "userId" = $1`, [person.id]);
  assert.equal((await person.call('GET', '/api/session')).user, null);
  await rejects(person.like(publicId), 'unauthorized');
});

// ---------------------------------------------------------------- Google

const realFetch = globalThis.fetch;
/** Stands in for Google's token endpoint. Everything else is a real request. */
function googleAnswers(profile: Record<string, unknown>) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const idToken = `${part({ alg: 'RS256', kid: 'x' })}.${part({ iss: 'https://accounts.google.com', aud: GOOGLE_ID, iat: now, exp: now + 600, ...profile })}.x`;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input?.url ?? input);
    if (url.startsWith('http://localhost:')) return realFetch(input, init);
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    return Response.json({ access_token: 'google-access', refresh_token: 'google-refresh', id_token: idToken, expires_in: 3600, token_type: 'Bearer', scope: 'openid' });
  }) as typeof fetch;
}
after(() => { globalThis.fetch = realFetch; });

const challengeFor = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

/** Visits the sign-in pages like a browser does: page loads, so there is no Origin header. */
async function visitGoogle(target: TestServer, next: string, challenge?: string) {
  const browser = new Caller(target, null);
  const start = await browser.send('GET', `/api/google/start?${new URLSearchParams({ next, ...(challenge ? { challenge } : {}) })}`);
  const google = start.status === 302 ? new URL(start.headers.get('location')!) : null;
  return { browser, start, google };
}
async function returnFromGoogle(browser: Caller, google: URL, over: Record<string, string> = {}) {
  let step = await browser.send('GET', `/api/auth/callback/google?${new URLSearchParams({ state: google.searchParams.get('state')!, code: 'abc', ...over })}`);
  let location = new URL(step.headers.get('location')!);
  if (location.pathname === '/api/google/finish') {
    step = await browser.send('GET', location.href);
    location = new URL(step.headers.get('location')!);
  }
  return location;
}
const googleProfile = (over: object = {}) => ({
  sub: randomBytes(8).toString('hex'), email: `test-${randomUUID()}@local.test`, email_verified: true, name: 'Ada Lovelace', picture: 'https://x.test/a.png', ...over });

test('Google sign-in with cookies: address, new account, and signing in again', async () => {
  const profile = googleProfile();
  googleAnswers(profile);
  const next = '/watch/1?tab=a&b=//x#c';
  const { browser, google } = await visitGoogle(server, next);
  assert.equal(google!.origin + google!.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(google!.searchParams.get('redirect_uri'), `${server.url}/api/auth/callback/google`);
  assert.equal(google!.searchParams.get('client_id'), GOOGLE_ID);
  assert.equal(google!.searchParams.get('code_challenge_method'), 'S256');
  const back = await returnFromGoogle(browser, google!);
  assert.equal(back.origin + back.pathname, `${ORIGIN}/login`);
  assert.deepEqual([...back.searchParams], [['next', next]]);

  const page = new Caller(server);
  page.cookies = browser.cookies;
  const { user } = await page.call('GET', '/api/session');
  track.user(user.id);
  assert.deepEqual(user, { id: user.id, isGuest: false, isAdmin: false, isSuperAdmin: false, displayName: 'Ada Lovelace', email: profile.email });
  const [account] = await stored('account', '"userId"', user.id);
  assert.deepEqual([account.accessToken, account.refreshToken, account.idToken], [null, null, null], 'no Google keys are kept');
  assert.equal((await stored('"user"', 'id', user.id))[0].image, null);

  const again = await visitGoogle(server, '/');
  await returnFromGoogle(again.browser, again.google!);
  const second = new Caller(server);
  second.cookies = again.browser.cookies;
  assert.equal((await second.call('GET', '/api/session')).user.id, user.id);
  // A password cannot be added to it by registering the same address.
  await rejects(new Caller(server).call('POST', '/api/session/sign-up', { email: profile.email, password: 'long-enough', displayName: 'Thief' }), 'invalid', /already exists/);
});

test('Google sign-in across sites hands over a code that works once, for the page that started it', async () => {
  googleAnswers(googleProfile());
  const attempt = async () => {
    const verifier = randomBytes(32).toString('base64url');
    const { browser, google } = await visitGoogle(remote, '/watch/1', challengeFor(verifier));
    const back = await returnFromGoogle(browser, google!);
    assert.deepEqual([...back.searchParams.keys()], ['next', 'code']);
    assert.ok(![...browser.cookies.keys()].some((k) => k.includes('session_token')), 'no session cookie stays behind');
    return { verifier, code: back.searchParams.get('code')! };
  };
  const { verifier, code } = await attempt();
  const page = new Caller(remote);
  await page.call('POST', '/api/session/exchange', { code, verifier });
  const { user } = await page.call('GET', '/api/session');
  track.user(user.id);
  assert.equal(user.displayName, 'Ada Lovelace');
  await rejects(new Caller(remote).call('POST', '/api/session/exchange', { code, verifier }), 'invalid', /expired/);

  // A stolen code is useless without the secret, and is spent by the attempt.
  const stolen = await attempt();
  await rejects(new Caller(remote).call('POST', '/api/session/exchange', { code: stolen.code, verifier: randomBytes(32).toString('base64url') }), 'invalid');
  await rejects(new Caller(remote).call('POST', '/api/session/exchange', stolen), 'invalid');

  const late = await attempt();
  await db.query("update login_codes set expires_at = now() - interval '1 second'");
  await rejects(new Caller(remote).call('POST', '/api/session/exchange', late), 'invalid');
  assert.equal((await visitGoogle(remote, '/')).start.status, 400, 'a challenge is required');
  assert.equal((await new Caller(server).send('GET', '/api/google/finish?next=/')).status, 404, 'cookie servers have no such page');
});

/** Like expo-web-browser on a phone: the system browser opens the start page, and the app gets the last address. */
async function visitForApp(target: TestServer, verifier: string, browser = new Caller(target, null)) {
  const start = await browser.send('GET', `/api/google/start?${new URLSearchParams({ next: '/watch/1', challenge: challengeFor(verifier), app: '1' })}`);
  return { browser, google: new URL(start.headers.get('location')!) };
}
const random = () => randomBytes(32).toString('base64url');

test('Google sign-in for the mobile app, whichever way the web app signs in', async () => {
  for (const target of [server, remote]) {
    googleAnswers(googleProfile());
    const verifier = random();
    // Somebody may already use the website in the phone's browser.
    const browser = new Caller(target, null);
    browser.cookies.set('cnbc-spx.session_token', 'the-website');
    const { google } = await visitForApp(target, verifier, browser);
    assert.equal(google.searchParams.get('redirect_uri'), `${target.url}/api/auth/callback/google`);
    const step = await browser.send('GET', `/api/auth/callback/google?${new URLSearchParams({ state: google.searchParams.get('state')!, code: 'abc' })}`);
    assert.equal(step.status, 302);
    const back = step.headers.get('location')!;
    assert.match(back, /^cnbcspx:\/\/login\?code=[\w-]{43}$/);
    assert.ok(!step.headers.getSetCookie().some((c) => c.includes('session_token')), 'the browser gets no session');
    assert.equal(browser.cookies.get('cnbc-spx.session_token'), 'the-website', 'and keeps its own');

    const code = new URL(back).searchParams.get('code')!;
    const phone = new Caller(target, null);
    assert.match((await phone.call('POST', '/api/session/exchange', { code, verifier })).token, /./);
    assert.equal(phone.cookies.size, 0);
    const { user } = await phone.call('GET', '/api/session');
    track.user(user.id);
    assert.equal(user.displayName, 'Ada Lovelace');
    await phone.like(publicId);
    await rejects(new Caller(target, null).call('POST', '/api/session/exchange', { code, verifier }), 'invalid', /expired/);
  }
});

test('a code caught by another app is useless, and ends after a minute', async () => {
  googleAnswers(googleProfile());
  for (const target of [server, remote]) {
    const attempt = async () => {
      const verifier = random();
      const { browser, google } = await visitForApp(target, verifier);
      const back = await returnFromGoogle(browser, google);
      return { verifier, code: back.searchParams.get('code')! };
    };
    const exchange = (input: object, origin: string | null = null) => new Caller(target, origin).call('POST', '/api/session/exchange', input);
    const caught = await attempt();
    await rejects(exchange({ code: caught.code, verifier: random() }), 'invalid');
    await rejects(exchange({ code: caught.code }), 'invalid');
    await rejects(exchange(caught), 'invalid');
    // Login CSRF: somebody else's code does not fit the secret of the sign-in that this app started.
    const [mine, theirs] = [await attempt(), await attempt()];
    await rejects(exchange({ code: theirs.code, verifier: mine.verifier }), 'invalid');
    const late = await attempt();
    await db.query("update login_codes set expires_at = now() - interval '1 second'");
    await rejects(exchange(late), 'invalid');
  }
  const verifier = random();
  const { browser, google } = await visitForApp(server, verifier);
  const code = (await returnFromGoogle(browser, google)).searchParams.get('code')!;
  await rejects(new Caller(server).call('POST', '/api/session/exchange', { code, verifier }), 'invalid');
  await new Caller(server, null).call('POST', '/api/session/exchange', { code, verifier });
  track.user((await stored('"user"', 'name', 'Ada Lovelace')).at(-1)!.id);
});

test('the app sign-in cannot be sent elsewhere, and failures go to the app', async () => {
  const start = (query: object, target = server) => new Caller(target, null).send('GET', `/api/google/start?${new URLSearchParams({ next: '/', ...query })}`);
  const challenge = challengeFor(random());
  for (const query of [{ app: '1' }, { app: '1', challenge: 'short' }, { app: 'cnbcspx://evil', challenge }, { app: '', challenge }, { app: 'https://evil.test', challenge }]) {
    for (const target of [server, remote]) assert.equal((await start(query, target)).status, 400);
  }
  for (const target of [server, remote]) {
    const denied = await visitForApp(target, random());
    const evil = { callbackURL: 'https://evil.test', redirect: 'evil://x' };
    assert.equal((await returnFromGoogle(denied.browser, denied.google, { error: 'access_denied', ...evil })).href, 'cnbcspx://login?error=access_denied');
    const odd = await visitForApp(target, random());
    assert.equal((await returnFromGoogle(odd.browser, odd.google, { error: 'a&code=<b>' })).href, 'cnbcspx://login?error=failed');
    const elsewhere = await visitForApp(target, random());
    const mismatch = await returnFromGoogle(new Caller(target, null), elsewhere.google);
    assert.ok(mismatch.searchParams.get('error') && !mismatch.searchParams.get('code'), 'needs the browser that started');

    const squatter = await member(target, 'Squatter');
    googleAnswers(googleProfile({ email: squatter.email }));
    const { browser, google } = await visitForApp(target, random());
    assert.equal((await returnFromGoogle(browser, google)).href, 'cnbcspx://login?error=account_not_linked');
  }
  const off = await startServer({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' });
  try {
    assert.equal((await start({ app: '1', challenge }, off)).headers.get('location'), 'cnbcspx://login?error=google_unavailable');
  } finally {
    await off.close();
  }
});

test('a native app, without an Origin header, can do everything with its token', async () => {
  for (const target of [server, remote]) {
    const phone = await member(target, 'Phone', { origin: null });
    const first = phone.token;
    const comment = await phone.comment(publicId, 'native');
    assert.ok((await phone.comments(publicId)).items.find((c: any) => c.id === comment.id).isMine);
    await phone.deleteComment(comment.id);
    assert.equal((await phone.like(publicId)).liked, true);
    assert.equal(await phone.hasLiked(publicId), true);
    assert.equal((await phone.like(publicId, false)).liked, false);
    assert.ok((await phone.share(publicId)).shareCount > 0);
    await phone.call('POST', '/api/session/sign-out');
    assert.equal((await phone.call('GET', '/api/session')).user, null);
    phone.token = null;
    await phone.call('POST', '/api/session/sign-in', { email: phone.email, password: phone.password });
    assert.ok(phone.token && phone.token !== first);
    await phone.like(publicId);
    assert.equal(phone.cookies.size, 0);
  }
});

test('Google sign-in only returns to a page inside the app', async () => {
  for (const next of ['//evil.test', '/\\evil.test', '\\\\evil.test', 'https://evil.test', 'evil.test', '', 'javascript:alert(1)',
    '/\t/evil.test', '/\n/evil.test', '/a\u0000', '/a//evil.test', ' /a']) {
    for (const target of [server, remote]) {
      const { start } = await visitGoogle(target, next, 'x'.repeat(43));
      assert.equal(start.status, 400, JSON.stringify(next));
    }
  }
  assert.equal((await new Caller(server, null).send('GET', '/api/google/start?next=/a&next=//evil.test')).status, 400);
});

test('an answer from Google needs the browser that asked, and works once', async () => {
  googleAnswers(googleProfile());
  const { browser, google } = await visitGoogle(server, '/');
  const other = await returnFromGoogle(new Caller(server, null), google!);
  assert.equal(other.origin + other.pathname, `${ORIGIN}/login`);
  assert.ok(other.searchParams.get('error'));
  const fresh = await visitGoogle(server, '/');
  const wrongState = await returnFromGoogle(fresh.browser, new URL('https://x.test/?state=made-up'));
  assert.ok(wrongState.searchParams.get('error'));
  const refused = await visitGoogle(server, '/watch/2');
  const denied = await returnFromGoogle(refused.browser, refused.google!, { error: 'access_denied' });
  assert.deepEqual([denied.origin, denied.searchParams.get('next'), denied.searchParams.get('error')], [ORIGIN, '/watch/2', 'access_denied']);
  assert.ok(![...browser.cookies.keys()].some((k) => k.includes('session_token')));
});

test('a password account cannot be used to take over, or be joined with, a Google login', async () => {
  const squatter = await member(server, 'Squatter');
  googleAnswers(googleProfile({ email: squatter.email }));
  const { browser, google } = await visitGoogle(server, '/');
  const back = await returnFromGoogle(browser, google!);
  assert.equal(back.searchParams.get('error'), 'account_not_linked');
  assert.ok(![...browser.cookies.keys()].some((k) => k.includes('session_token')));
  assert.deepEqual((await stored('account', '"userId"', squatter.id)).map((a) => a.providerId), ['credential']);
  assert.equal((await stored('"user"', 'id', squatter.id))[0].emailVerified, false);
});

test('names from Google are used safely, and its data grants nothing', async () => {
  const cases: [object, string][] = [
    [{ name: ' Ada\n Lovelace ' }, 'Ada Lovelace'], [{ name: 'x'.repeat(80) }, 'x'.repeat(50)],
    [{ name: 'seed phrase' }, 'Member'], [{ name: ' ' }, 'Member'], [{ name: undefined }, 'Member']];
  for (const [names, expected] of cases) {
    const profile = googleProfile({ isAdmin: true, is_admin: true, is_banned: true, role: 'admin', ...names });
    googleAnswers(profile);
    const { browser, google } = await visitGoogle(server, '/');
    await returnFromGoogle(browser, google!);
    const [user] = await stored('"user"', 'email', profile.email);
    track.user(user.id);
    const [row] = await stored('profiles', 'id', user.id);
    assert.deepEqual([row.display_name, row.is_admin, row.is_banned], [expected, false, false]);
  }
});

test('a listed superadmin gets the role with the first Google login, only when Google proved the address', async () => {
  for (const proved of [true, false]) {
    const profile = googleProfile({ email_verified: proved });
    googleAnswers(profile);
    const listed = await startServer({ SUPERADMIN_EMAILS: profile.email });
    const { browser, google } = await visitGoogle(listed, '/');
    await returnFromGoogle(browser, google!);
    const [user] = await stored('"user"', 'email', profile.email);
    track.user(user.id);
    const [row] = await stored('profiles', 'id', user.id);
    assert.deepEqual([row.is_admin, row.is_superadmin], [proved, proved]);
    await listed.close();
  }
});

test('without Google settings the option is off', async () => {
  const off = await startServer({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' });
  try {
    assert.deepEqual(await new Caller(off).call('GET', '/api/config'), { google: false });
    assert.deepEqual(await new Caller(server).call('GET', '/api/config'), { google: true });
    const { start } = await visitGoogle(off, '/watch/1');
    assert.equal(start.headers.get('location'), `${ORIGIN}/login?next=%2Fwatch%2F1&error=google_unavailable`);
  } finally {
    await off.close();
  }
});
