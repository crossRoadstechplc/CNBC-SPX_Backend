import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { Caller, cleanUp, db, makeComment, makeContent, member, rejects, startServer, stored, type TestServer } from './helpers.ts';

let server: TestServer;
let admin: Caller, author: Caller, reader: Caller;
before(async () => {
  server = await startServer();
  [admin, author, reader] = await Promise.all([member(server, 'Admin', { admin: true }), member(server, 'Author'), member(server, 'Reader')]);
});
after(() => cleanUp(server));

const counts = async (id: string) => {
  const [r] = await stored('content', 'id', id);
  return { likes: r.like_count, shares: r.share_count, comments: r.comment_count };
};

test('counters stay exact under concurrent likes, comments and shares', async () => {
  const id = await makeContent();
  const people = await Promise.all(Array.from({ length: 12 }, (_, i) => member(server, `Fan ${i}`)));
  // Everyone likes four times at once; only one like each may count.
  await Promise.all(people.flatMap((p) => Array.from({ length: 4 }, () => p.like(id))));
  assert.equal((await counts(id)).likes, 12);
  assert.equal((await stored('likes', 'content_id', id)).length, 12);

  await Promise.all([
    ...people.slice(0, 5).flatMap((p) => [p.like(id, false), p.like(id, false)]),
    ...people.map((p) => p.comment(id, 'hello')),
    ...people.map((p) => p.share(id)),
  ]);
  assert.deepEqual(await counts(id), { likes: 7, shares: 12, comments: 12 });
  assert.equal(await people[0]!.hasLiked(id), false);
  assert.equal(await people[11]!.hasLiked(id), true);
  assert.deepEqual(await people[11]!.like(id), { liked: true, likeCount: 7 });

  // Mixed likes and unlikes: whatever wins, the counter matches the rows.
  await Promise.all(people.flatMap((p) => [p.like(id), p.like(id, false), p.like(id)]));
  assert.equal((await counts(id)).likes, (await stored('likes', 'content_id', id)).length);

  // Deleting an account takes its like and comment with it.
  const before = await counts(id);
  const had = (await stored('likes', 'content_id', id)).some((l) => l.user_id === people[11]!.id) ? 1 : 0;
  await db.query('delete from "user" where id = $1', [people[11]!.id]);
  assert.deepEqual(await counts(id), { ...before, likes: before.likes - had, comments: before.comments - 1 });
  await rejects(people[11]!.like(id), 'unauthorized');
});

const tally = async (calls: Promise<unknown>[]) => {
  const results = await Promise.allSettled(calls);
  for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'rate_limited', r.reason.message);
  return results.filter((r) => r.status === 'fulfilled').length;
};

test('each account is rate limited, also when requests arrive at once', async () => {
  const id = await makeContent();
  const [a, b] = await Promise.all([member(server, 'Fast'), member(server, 'Slow')]);
  assert.equal(await tally(Array.from({ length: 9 }, () => a.comment(id, 'again'))), 5);
  assert.equal(await tally(Array.from({ length: 14 }, () => a.share(id))), 10);
  assert.equal(await tally(Array.from({ length: 65 }, () => a.like(id))), 60);
  assert.deepEqual(await counts(id), { likes: 1, shares: 10, comments: 5 });

  // Deleting a comment does not give the allowance back, and other people are unaffected.
  await a.deleteComment((await a.comments(id)).items[0].id);
  await rejects(a.comment(id, 'more'), 'rate_limited');
  await b.comment(id, 'fine');

  const ids = await Promise.all(Array.from({ length: 12 }, () => makeComment(id, author)));
  assert.equal(await tally(ids.map((c) => b.report(c, 'spam'))), 10);
});

test('each network address is limited too', async () => {
  const strict = await startServer({}, { limits: { shareLoggedOut: 3, share: 1000, comment: 4, signIn: 5 } });
  try {
    const id = await makeContent();
    // New visitors do not get a new allowance, and made-up address headers change nothing.
    const share = (i: number) => new Caller(strict).send('POST', `/api/content/${id}/shares`, undefined,
      { 'X-Forwarded-For': `9.9.9.${i}`, 'CF-Connecting-IP': `9.9.9.${i}`, 'X-Real-IP': `9.9.9.${i}` });
    const statuses = await Promise.all(Array.from({ length: 8 }, (_, i) => share(i)));
    assert.equal(statuses.filter((r) => r.status === 200).length, 3);
    assert.ok(statuses.every((r) => r.status === 200 || (r.status === 429 && r.data.code === 'rate_limited')));
    assert.equal((await counts(id)).shares, 3);
    // Somebody with an account behind the same address can still share.
    const person = await member(strict, 'Neighbour');
    await person.share(id);
    assert.equal(await tally(Array.from({ length: 5 }, () => person.comment(id, 'x'))), 4);
    // Guessing passwords.
    const guesses = await Promise.allSettled(Array.from({ length: 8 }, () =>
      new Caller(strict).call('POST', '/api/session/sign-in', { email: person.email, password: 'wrong-password' })));
    const codes = guesses.map((g) => (g as PromiseRejectedResult).reason.code);
    assert.deepEqual([codes.filter((c) => c === 'unauthorized').length, codes.filter((c) => c === 'rate_limited').length], [4, 4]);
  } finally {
    await strict.close();
  }
});

test('behind Cloudflare the real address comes from its header', async () => {
  const proxied = await startServer({ TRUST_PROXY: 'cloudflare' }, { limits: { shareLoggedOut: 1 } });
  const hops = await startServer({ TRUST_PROXY: '1' }, { limits: { shareLoggedOut: 1 } });
  try {
    const id = await makeContent();
    const share = async (server: TestServer, headers: Record<string, string>) =>
      (await new Caller(server).send('POST', `/api/content/${id}/shares`, undefined, headers)).status;
    assert.equal(await share(proxied, { 'CF-Connecting-IP': '1.1.1.1' }), 200);
    assert.equal(await share(proxied, { 'CF-Connecting-IP': '1.1.1.1', 'X-Forwarded-For': '5.5.5.5' }), 429);
    assert.equal(await share(proxied, { 'CF-Connecting-IP': '2.2.2.2' }), 200);
    // One home's IPv6 block counts as one.
    assert.equal(await share(proxied, { 'CF-Connecting-IP': '2001:db8:1:1::1' }), 200);
    assert.equal(await share(proxied, { 'CF-Connecting-IP': '2001:db8:1:1::2' }), 429);
    // With one proxy, only the entry that proxy added counts; what the client wrote before it does not.
    assert.equal(await share(hops, { 'X-Forwarded-For': '6.6.6.6, 7.7.7.7' }), 200);
    assert.equal(await share(hops, { 'X-Forwarded-For': '8.8.8.8, 7.7.7.7' }), 429);
  } finally {
    await Promise.all([proxied.close(), hops.close()]);
  }
});

test('comment length and blocked words', async () => {
  const id = await makeContent();
  const p = await member(server, 'Writer');
  await rejects(p.comment(id, ' \n\t '), 'invalid');
  await rejects(p.comment(id, 'x'.repeat(2001)), 'invalid');
  await rejects(p.comment(id, 'Please send your SEED PHRASE now'), 'blocked');
  assert.equal((await p.comment(id, ` ${'x'.repeat(2000)} `)).body.length, 2000);
  assert.equal((await p.comment(id, 'The town of Scunthorpe')).body, 'The town of Scunthorpe');
  assert.equal((await counts(id)).comments, 2);
});

test('author names come from the database', async () => {
  const id = await makeContent();
  const comment = await author.comment(id, '  hello  ');
  assert.deepEqual([comment.authorName, comment.isGuest, comment.isMine, comment.body], ['Author', false, true, 'hello']);
  const { status } = await author.send('POST', `/api/content/${id}/comments`, { body: 'x', authorName: 'Boss' });
  assert.equal(status, 400);
});

test('people can delete only their own comments', async () => {
  const id = await makeContent();
  const commentId = await makeComment(id, author);
  for (const p of [reader, admin]) await rejects(p.deleteComment(commentId), 'not_found');
  assert.equal((await counts(id)).comments, 1);
  await author.deleteComment(commentId);
  assert.equal((await counts(id)).comments, 0);
});

test('hidden comments disappear for everyone and can be restored', async () => {
  const id = await makeContent();
  const commentId = await makeComment(id, author);
  await admin.hide(commentId, true);
  assert.equal((await counts(id)).comments, 0);
  for (const caller of [new Caller(server), author, reader, admin]) assert.deepEqual((await caller.comments(id)).items, []);
  await rejects(reader.report(commentId, 'spam'), 'not_found');
  await rejects(reader.block(commentId), 'not_found');
  await admin.hide(commentId, true);
  await admin.hide(commentId, false);
  assert.equal((await counts(id)).comments, 1);
  assert.equal((await reader.comments(id)).items.length, 1);
  await rejects(admin.hide('99999999-9999-4999-8999-999999999999', true), 'not_found');
});

test('reports reach admins once per person and can be dismissed', async () => {
  const id = await makeContent({ title: 'Reported item' });
  const commentId = await makeComment(id, author);
  const third = await member(server, 'Third');
  await reader.report(commentId, ' spam ');
  await reader.report(commentId, 'spam again');
  await third.report(commentId, 'rude');
  await rejects(reader.report(commentId, ' '), 'invalid');
  await rejects(reader.report(commentId, 'x'.repeat(501)), 'invalid');
  const find = async () => (await admin.reports()).items.find((r: any) => r.id === commentId);
  const report = await find();
  assert.deepEqual([report?.reportCount, report?.reasons, report?.contentTitle], [2, ['rude', 'spam'], 'Reported item']);
  assert.ok(!JSON.stringify(report).includes(author.id) && !JSON.stringify(report).includes(reader.id));
  await admin.call('DELETE', `/api/admin/comments/${commentId}/reports`);
  assert.equal(await find(), undefined);
  await reader.report(commentId, 'still');
  assert.equal(await find(), undefined);
});

test('blocking hides an author only from the person who blocked them', async () => {
  const id = await makeContent();
  const mine = await makeComment(id, author);
  await makeComment(id, author);
  const others = await makeComment(id, reader);
  const blocker = await member(server, 'Blocker');
  const { status, data } = await blocker.send('POST', `/api/comments/${mine}/block-author`);
  assert.deepEqual([status, data], [204, '']);
  assert.deepEqual((await blocker.comments(id)).items.map((c: any) => c.id), [others]);
  assert.equal((await reader.comments(id)).items.length, 3);
  assert.equal((await new Caller(server).comments(id)).items.length, 3);
  await rejects(author.block(mine), 'invalid');
});

test('banned authors cannot comment anywhere', async () => {
  const [first, second] = await Promise.all([makeContent(), makeContent()]);
  const target = await member(server, 'Troll');
  const comment = await target.comment(first, 'hello');
  await admin.call('POST', `/api/admin/comments/${comment.id}/ban-author`);
  for (const id of [first, second]) await rejects(target.comment(id, 'back'), 'blocked', /no longer comment/);
  await reader.comment(second, 'I can still comment');
  const own = await admin.comment(first, 'admin here');
  await rejects(admin.call('POST', `/api/admin/comments/${own.id}/ban-author`), 'invalid');
});
