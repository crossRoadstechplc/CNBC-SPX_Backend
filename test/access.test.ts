// Who can do what, over real HTTP.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { EDITORIAL_ADMIN_ROUTES } from './editorial-routes.ts';
import { Caller, cleanUp, db, makeComment, makeContent, member, rejects, startServer, stored, youtubeInput, type TestServer } from './helpers.ts';

let server: TestServer;
let callers: Record<string, Caller>;
let admin: Caller, author: Caller, other: Caller;
let publicId: string, privateId: string, publicComment: string, privateComment: string;
const missing = '99999999-9999-4999-8999-999999999999';

before(async () => {
  server = await startServer();
  [admin, author, other] = await Promise.all([
    member(server, 'Admin', { admin: true }), member(server, 'Author'), member(server, 'Other', { origin: null })]);
  callers = { visitor: new Caller(server), member: author, 'member in the mobile app': other };
  [publicId, privateId] = await Promise.all([makeContent(), makeContent({ visibility: 'private' })]);
  [publicComment, privateComment] = await Promise.all([makeComment(publicId, author), makeComment(privateId, author)]);
});
after(() => cleanUp(server));

const each = (name: string, run: (caller: Caller, who: string) => Promise<void>) =>
  test(name, async (t) => {
    for (const [who, caller] of Object.entries(callers)) await t.test(who, () => run(caller, who));
  });

describe('non-admins', () => {
  each('see public but not private content, even by ID', async (caller) => {
    assert.equal((await caller.call('GET', `/api/content/${publicId}`)).id, publicId);
    const hidden = await caller.send('GET', `/api/content/${privateId}`);
    const absent = await caller.send('GET', `/api/content/${missing}`);
    const malformed = await caller.send('GET', '/api/content/nope');
    assert.deepEqual([hidden.status, hidden.data], [404, absent.data]);
    assert.deepEqual([malformed.status, malformed.data], [404, absent.data]);
    const { items } = await caller.call('GET', '/api/content');
    assert.ok(items.every((i: any) => i.visibility === 'public'));
  });

  each('get the same answer for private and missing items', async (caller, who) => {
    const calls: [string, (id: string) => [string, string, unknown?], string][] = [
      ['comments', (id) => ['GET', `/api/content/${id}/comments`], privateId],
      ['video', (id) => ['GET', `/api/content/${id}/video-url`], privateId],
      ['share', (id) => ['POST', `/api/content/${id}/shares`], privateId],
      ['like', (id) => ['PUT', `/api/content/${id}/like`, { liked: true }], privateId],
      ['comment', (id) => ['POST', `/api/content/${id}/comments`, { body: 'hello' }], privateId],
      ['report', (id) => ['POST', `/api/comments/${id}/reports`, { reason: 'spam' }], privateComment],
      ['block', (id) => ['POST', `/api/comments/${id}/block-author`], privateComment],
    ];
    for (const [name, make, id] of calls) {
      const hidden = await caller.send(...make(id));
      const absent = await caller.send(...make(missing));
      assert.deepEqual([hidden.status, hidden.data], [absent.status, absent.data], name);
      const open = ['comments', 'video', 'share'].includes(name);
      assert.equal(hidden.status, who === 'visitor' && !open ? 401 : 404, name);
    }
    assert.equal(await caller.hasLiked(privateId), false);
    const [row] = await stored('content', 'id', privateId);
    assert.deepEqual([row.like_count, row.share_count, row.comment_count], [0, 0, 1]);
  });

  each('cannot use any admin route', async (caller, who) => {
    const before = [await stored('content', 'id', publicId), await stored('content', 'id', privateId)];
    const calls: [string, string, unknown?][] = [
      ['GET', '/api/admin/content'], ['GET', `/api/admin/content/${privateId}`], ['GET', `/api/admin/content/${missing}`],
      ['POST', '/api/admin/content', youtubeInput()], ['PATCH', `/api/admin/content/${publicId}`, { title: 'hacked' }],
      ['DELETE', `/api/admin/content/${publicId}`], ['POST', '/api/admin/videos?fileName=a.mp4', new Uint8Array(100)],
      ['GET', '/api/admin/reports'], ['PUT', `/api/admin/comments/${publicComment}/hidden`, { hidden: true }],
      ['DELETE', `/api/admin/comments/${publicComment}/reports`], ['POST', `/api/admin/comments/${publicComment}/ban-author`],
      ['GET', '/api/admin/youtube/connection'], ['DELETE', '/api/admin/youtube/connection'],
      ['POST', '/api/admin/youtube/invites'], ['POST', '/api/admin/youtube/transcript', { youtubeId: 'aqz-KE-bpKQ' }],
      ['GET', '/api/admin/youtube/feed'], ['PUT', '/api/admin/youtube/feed', { enabled: false }], ['POST', '/api/admin/youtube/feed/check'],
      ['GET', '/api/admin/members'], ['PUT', `/api/admin/members/${author.id}/admin`, { isAdmin: true }],
      ['PUT', `/api/admin/members/${author.id}/banned`, { isBanned: true }], ['DELETE', `/api/admin/members/${author.id}`],
      ['GET', '/api/admin/nothing-here'],
      ['GET', '/api/admin/rates-feed'], ['POST', '/api/admin/rates-feed/refresh'],
      ...EDITORIAL_ADMIN_ROUTES,
    ];
    for (const [method, route, body] of calls) {
      const { status, data } = await caller.send(method, route, body);
      assert.deepEqual([status, data.code], who === 'visitor' ? [401, 'unauthorized'] : [403, 'forbidden'], `${method} ${route}`);
    }
    assert.deepEqual([await stored('content', 'id', publicId), await stored('content', 'id', privateId)], before);
    assert.equal((await stored('comments', 'id', publicComment))[0].hidden, false);
    assert.equal((await stored('profiles', 'id', author.id))[0].is_banned, false);
  });

  each('never receive an author ID', async (caller) => {
    const { items } = await caller.comments(publicId);
    assert.equal(items.length, 1);
    assert.deepEqual(Object.keys(items[0]).sort(),
      ['authorName', 'body', 'contentId', 'createdAt', 'hidden', 'id', 'isGuest', 'isMine']);
    assert.ok(!JSON.stringify(items).includes(author.id));
    assert.deepEqual([items[0].isMine, items[0].isGuest], [caller === author, false]);
    assert.ok(!JSON.stringify(await caller.call('GET', '/api/content')).includes(author.id));
  });
});

test('logged out: actions that need an account are refused and leave no trace', async () => {
  const mine = await makeContent();
  const comment = await makeComment(mine, author);
  for (const origin of ['http://localhost:8081', null]) {
    const visitor = new Caller(server, origin);
    const calls: [string, string, unknown?][] = [
      ['PUT', `/api/content/${mine}/like`, { liked: true }], ['PUT', `/api/content/${mine}/like`, { liked: false }],
      ['POST', `/api/content/${mine}/comments`, { body: 'hello' }], ['DELETE', `/api/comments/${comment}`],
      ['POST', `/api/comments/${comment}/reports`, { reason: 'spam' }], ['POST', `/api/comments/${comment}/block-author`],
      ['PUT', '/api/content/nope/like', { liked: true }], ['PUT', `/api/content/${mine}/like`, { nonsense: 1 }],
    ];
    for (const [method, route, body] of calls) {
      const { status, data, headers } = await visitor.send(method, route, body);
      assert.deepEqual([status, data.code], [401, 'unauthorized'], route);
      assert.deepEqual(headers.getSetCookie(), []);
    }
    // These stay open, and do not start a session either.
    assert.equal(await visitor.hasLiked(mine), false);
    assert.equal((await visitor.comments(mine)).items.length, 1);
    assert.ok((await visitor.share(mine)).shareCount > 0);
    assert.deepEqual(await visitor.call('GET', '/api/session'), { user: null });
    assert.deepEqual([visitor.cookies.size, visitor.token], [0, null]);
  }
  const [row] = await stored('content', 'id', mine);
  assert.deepEqual([row.like_count, row.share_count, row.comment_count], [0, 2, 1]);
  assert.deepEqual([await stored('likes', 'content_id', mine), await stored('comment_reports', 'comment_id', comment)], [[], []]);
  // Other test files make accounts at the same time, always with a test- address. There must be no others.
  const { rows } = await db.query(`select u.email from "user" u where u.email not like 'test-%'`);
  assert.deepEqual(rows, []);
  assert.equal((await new Caller(server).send('POST', '/api/session/guest', {})).status, 404);
});

test('sign-up cannot set flags, and names are cleaned', async () => {
  const base = () => ({ email: `test-${crypto.randomUUID()}@local.test`, password: crypto.randomUUID() });
  for (const extra of [{ isAdmin: true }, { is_admin: true }, { role: 'admin' }, { emailVerified: true }, { name: 'x' }, { image: 'x' }]) {
    const input = { ...base(), displayName: 'Sneaky', ...extra };
    const { status } = await new Caller(server).send('POST', '/api/session/sign-up', input);
    assert.equal(status, 400);
    assert.deepEqual(await stored('"user"', 'email', input.email), []);
  }
  const cases: [string, string][] = [
    ['  Grace  ', 'Grace'], ['Ada\n Lovelace', 'Ada Lovelace'], ['seed phrase', 'Member'], ['\u0001\u0002', 'Member'], ['x'.repeat(50), 'x'.repeat(50)]];
  for (const [given, expected] of cases) {
    const person = await member(server, given);
    const [profile] = await stored('profiles', 'id', person.id);
    assert.deepEqual([profile.display_name, profile.is_admin, profile.is_banned], [expected, false, false]);
  }
});

test('nothing lets a signed-in person change their account or reach Better Auth directly', async () => {
  const routes = ['update-user', 'change-email', 'change-password', 'link-social', 'delete-user', 'sign-up/email', 'sign-in/email',
    'sign-in/social', 'sign-in/anonymous', 'get-session', 'list-sessions', 'callback/github', 'unlink-account', 'error', 'ok'];
  for (const route of routes) {
    for (const method of ['GET', 'POST']) {
      const { status } = await author.send(method, `/api/auth/${route}`, method === 'POST' ? { name: 'Boss', isAdmin: true } : undefined);
      assert.equal(status, 404, `${method} ${route}`);
    }
  }
  const [profile] = await stored('profiles', 'id', author.id);
  assert.deepEqual([profile.display_name, profile.is_admin], ['Author', false]);
});

test('nobody, not even an admin, can write counters, dates or unknown fields', async () => {
  const before = await stored('content', 'id', publicId);
  for (const field of ['likeCount', 'viewCount', 'like_count', 'shareCount', 'commentCount', 'createdAt', 'publishedAt', 'id', 'title = \'x\', like_count']) {
    await rejects(admin.update(publicId, { [field]: 99 }), 'invalid');
    await rejects(admin.create(youtubeInput({ [field]: 99 })), 'invalid');
  }
  assert.deepEqual(await stored('content', 'id', publicId), before);
});

test('a forged, altered or signed-out token is refused', async () => {
  const token = other.token!;
  const [id, signature] = decodeURIComponent(token).split('.');
  const flipped = (signature![0] === 'A' ? 'B' : 'A') + signature!.slice(1);
  for (const bad of [id!, `${id}.`, `${id}.${flipped}`, `x${id}.${signature}`, 'nonsense', '']) {
    const caller = new Caller(server, null);
    caller.token = bad;
    assert.equal((await caller.call('GET', '/api/session')).user, null, bad.slice(0, 5));
    await rejects(caller.like(publicId), 'unauthorized');
  }
  const person = await member(server, 'Leaver', { origin: null });
  await person.call('POST', '/api/session/sign-out');
  assert.equal((await person.call('GET', '/api/session')).user, null);
});

test('database constraints hold for admins too', async () => {
  const bad: [string, object][] = [
    ['blank title', { title: '   ' }], ['long title', { title: 'x'.repeat(201) }],
    ['bad YouTube ID', { youtubeId: 'nope' }], ['no YouTube ID', { youtubeId: null }],
    ['upload with YouTube ID', { source: 'upload' }], ['upload without file', { source: 'upload', youtubeId: null }],
    ['unknown source', { source: 'vimeo' }], ['unknown visibility', { visibility: 'secret' }],
    ['public without synopsis', { visibility: 'public', synopsis: ' ' }], ['public without transcript', { visibility: 'public', transcript: '' }],
    ['a null byte', { synopsis: 'a\u0000b' }],
  ];
  for (const [name, change] of bad) await rejects(admin.create(youtubeInput({ visibility: 'private', ...change })), 'invalid').catch((e) => { throw new Error(name, { cause: e }); });
  // The same rules without the API in front.
  await assert.rejects(makeContent({ title: ' ' }), { code: '23514' });
  await assert.rejects(makeContent({ video_path: 'a.mp4' }), { code: '23514' });
  await assert.rejects(makeContent({ synopsis: '' }), { code: '23514' });
  await assert.rejects(makeContent({ like_count: -1 }), { code: '23514' });
});
