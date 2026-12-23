import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { Caller, cleanUp, db, makeComment, makeContent, member, rejects, startServer, track, youtubeInput, type TestServer } from './helpers.ts';

let server: TestServer;
let admin: Caller, author: Caller;
before(async () => {
  server = await startServer();
  [admin, author] = await Promise.all([member(server, 'Admin', { admin: true }), member(server, 'Ada')]);
});
after(() => cleanUp(server));

async function collect(load: (cursor?: string) => Promise<any>, between?: () => Promise<unknown>) {
  const items: any[] = [];
  let pages = 0;
  let cursor: string | undefined;
  do {
    const page = await load(cursor);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
    pages++;
    if (cursor) await between?.();
  } while (cursor);
  return { items, pages };
}
const list = (caller: Caller, route: string) => (cursor?: string) =>
  caller.call('GET', cursor ? `${route}?cursor=${encodeURIComponent(cursor)}` : route);

test('admin creates, edits, publishes, hides and deletes', async () => {
  const visitor = new Caller(server);
  const draft = await admin.create(youtubeInput({ title: '  Draft ', visibility: 'private', synopsis: '', transcript: '' }));
  track.content(draft.id);
  assert.deepEqual([draft.title, draft.visibility, draft.publishedAt, draft.likeCount], ['Draft', 'private', null, 0]);
  await rejects(admin.update(draft.id, { visibility: 'public' }), 'invalid', /synopsis/);
  const edited = await admin.update(draft.id, { synopsis: 'S', transcript: 'T' });
  assert.deepEqual([edited.title, edited.synopsis], ['Draft', 'S']);
  const live = await admin.update(draft.id, { visibility: 'public' });
  assert.ok(live.publishedAt);
  assert.equal((await visitor.call('GET', `/api/content/${draft.id}`)).id, draft.id);
  const hidden = await admin.update(draft.id, { visibility: 'private' });
  assert.equal(hidden.publishedAt, live.publishedAt);
  await rejects(visitor.call('GET', `/api/content/${draft.id}`), 'not_found');
  await rejects(admin.create(youtubeInput({ youtubeId: 'bad' })), 'invalid', /YouTube/);
  assert.deepEqual(await admin.update(draft.id, {}), hidden);
  await admin.call('DELETE', `/api/admin/content/${draft.id}`);
  await rejects(admin.call('GET', `/api/admin/content/${draft.id}`), 'not_found');
  await rejects(admin.call('DELETE', `/api/admin/content/${draft.id}`), 'not_found');
  await rejects(admin.update(draft.id, { title: 'x' }), 'not_found');
});

test('a long transcript is accepted, an endless one is not', async () => {
  const item = await admin.create(youtubeInput({ transcript: 'word '.repeat(60_000) }));
  track.content(item.id);
  assert.equal(item.transcript.length, 299_999);
  await rejects(admin.create(youtubeInput({ transcript: 'x'.repeat(6_000_000) })), 'invalid');
});

test('public routes hide private content even from an admin', async () => {
  const id = await makeContent({ visibility: 'private' });
  await makeComment(id, author);
  await rejects(admin.call('GET', `/api/content/${id}`), 'not_found');
  assert.equal((await admin.call('GET', `/api/admin/content/${id}`)).id, id);
  await rejects(admin.comments(id), 'not_found');
  await rejects(admin.like(id), 'not_found');
  await rejects(admin.comment(id, 'x'), 'not_found');
  await rejects(admin.share(id), 'not_found');
  await makeContent();
  const { items } = await collect(list(admin, '/api/content'));
  assert.ok(items.length > 0 && items.every((i) => i.visibility === 'public'));
});

test('content pages are stable when times are equal and items are added meanwhile', async () => {
  const time = '2002-02-02T02:02:02.123456+00:00';
  const ids = await Promise.all(Array.from({ length: 45 }, (_, i) => makeContent({ title: `Page ${i}`, created_at: time, published_at: time })));
  for (const load of [list(new Caller(server), '/api/content'), list(admin, '/api/admin/content')]) {
    const { items, pages } = await collect(load, () => makeContent());
    const mine = items.map((i) => i.id).filter((i) => ids.includes(i));
    assert.ok(pages >= 3);
    assert.equal(new Set(items.map((i) => i.id)).size, items.length, 'no duplicates');
    assert.deepEqual([...mine].sort(), [...ids].sort(), 'nothing skipped');
    assert.deepEqual(mine, [...mine].sort().reverse(), 'ordered by ID within one time');
    assert.equal(items.find((i) => i.id === ids[0]).createdAt, '2002-02-02T02:02:02.123456Z');
  }
  for (const cursor of ['1,visibility.eq.private', `2002-02-02T02:02:02.000000Z|${ids[0]}' or 1=1--`, `9999-99-99T99:99:99.000000Z|${ids[0]}`, 'x']) {
    await rejects(list(new Caller(server), '/api/content')(cursor), 'invalid');
  }
});

test('comment and report pages are stable', async () => {
  const id = await makeContent();
  const time = '2002-02-02T02:02:02.5+00:00';
  const ids = await Promise.all(Array.from({ length: 45 }, (_, i) => makeComment(id, author, { body: `c${i}`, created_at: time })));
  const { items, pages } = await collect((c) => new Caller(server).comments(id, c), () => makeComment(id, author));
  assert.equal(pages, 3);
  assert.equal(new Set(items.map((i) => i.id)).size, 45);
  assert.equal(items.length, 45);
  await db.query('insert into comment_reports (comment_id, reporter_id, reason) select unnest($1::uuid[]), $2, $3', [ids, admin.id, 'spam']);
  const reported = (await collect((c) => admin.reports(c))).items.map((r) => r.id).filter((r) => ids.includes(r));
  assert.deepEqual(reported, [...ids].sort().reverse());
});

test('malformed input gives clean errors', async () => {
  await rejects(new Caller(server).comments('nope'), 'invalid');
  await rejects(author.like('nope'), 'invalid');
  const caller = new Caller(server);
  const broken = await fetch(`${server.url}/api/session/sign-in`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: caller.origin! }, body: '{"email":' });
  assert.deepEqual([broken.status, (await broken.json() as any).code], [400, 'invalid']);
  // A form cannot be used instead of JSON.
  const form = await fetch(`${server.url}/api/session/sign-in`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: caller.origin! }, body: 'email=a&password=b' });
  assert.equal(form.status, 400);
  assert.equal((await caller.send('POST', '/api/session/sign-in', { email: 'a@b.c', password: 'x'.repeat(30_000) })).status, 413);
  assert.equal((await caller.send('GET', '/api/content/%E0%A4%A')).status, 400);
  for (const route of ['/', '/api', '/api/nothing', '/.env', '/media/x']) {
    const { status, data } = await caller.send('GET', route);
    assert.deepEqual([status, data.code], [404, 'not_found'], route);
  }
});
