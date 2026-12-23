// Deleting one's own account.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createPool } from '../src/db.ts';
import { migrate } from '../src/migrations.ts';
import { requireLocal, TEST_DATABASE_URL } from './database.ts';
import { Caller, cleanUp, db, makeComment, makeContent, member, rejects, startServer, stored, type TestServer } from './helpers.ts';

let server: TestServer;
let remote: TestServer;
before(async () => { [server, remote] = await Promise.all([startServer(), startServer({ SESSION_TRANSPORT: 'bearer' })]); });
after(() => cleanUp(server, remote));

const remove = (caller: Caller, body: object = {}) => caller.call('POST', '/api/session/delete-account', body);
const age = (caller: Caller) => db.query(`update session set "createdAt" = now() - interval '11 minutes' where "userId" = $1`, [caller.id]);
const counts = async (id: string) => {
  const [row] = await stored('content', 'id', id);
  return [row.like_count, row.comment_count, row.share_count];
};

test('everything of the account goes, and nothing of anybody else', async () => {
  for (const [target, origin] of [[server, undefined], [server, null], [remote, undefined]] as const) {
    const leaver = await member(target, 'Leaver', { origin });
    const other = await member(target, 'Stayer', { origin });
    const [one, two] = [await makeContent(), await makeContent()];
    for (const id of [one, two]) {
      await leaver.like(id);
      await other.like(id);
    }
    await leaver.share(one);
    const mine = await leaver.comment(one, 'mine');
    const hidden = await makeComment(one, leaver, { hidden: true });
    const theirs = await other.comment(one, 'theirs');
    await other.report(mine.id, 'x');
    await other.block(mine.id);
    await leaver.report(theirs.id, 'y');
    await leaver.block(theirs.id);
    assert.deepEqual(await counts(one), [2, 2, 1]);

    assert.equal(await remove(leaver), '');
    assert.deepEqual([await counts(one), await counts(two)], [[1, 1, 1], [1, 0, 0]]);
    for (const [table, column] of [['"user"', 'id'], ['profiles', 'id'], ['session', '"userId"'], ['account', '"userId"'], ['likes', 'user_id'],
      ['comments', 'author_id'], ['comment_reports', 'reporter_id'], ['blocks', 'blocker_id'], ['blocks', 'blocked_id'], ['private.rate_limits', 'user_id']] as const) {
      assert.deepEqual(await stored(table, column, leaver.id), [], table);
    }
    assert.deepEqual([await stored('comments', 'id', hidden), await stored('comment_reports', 'comment_id', mine.id)], [[], []]);
    assert.deepEqual((await other.comments(one)).items.map((c: any) => c.id), [theirs.id]);
    assert.equal(await other.hasLiked(two), true);
    assert.equal(leaver.cookies.size, 0, 'the cookie is cleared');
    assert.equal((await leaver.call('GET', '/api/session')).user, null);
    await rejects(remove(leaver), 'unauthorized');
    await rejects(leaver.call('POST', '/api/session/sign-in', { email: leaver.email, password: leaver.password }), 'unauthorized');
  }
});

test('it needs the password or a recent login', async () => {
  const person = await member(server, 'Person');
  const account = () => person.call('GET', '/api/session/account');
  assert.deepEqual(await account(), { hasPassword: true, recentLogin: true });
  await rejects(remove(person, { password: 'wrong' }), 'invalid', /incorrect/);
  await rejects(remove(person, { userId: 'x' }), 'invalid');
  await age(person);
  assert.deepEqual(await account(), { hasPassword: true, recentLogin: false });
  await rejects(remove(person), 'forbidden', /enter your password/);
  await rejects(remove(person, { password: '' }), 'invalid');
  // As with an account made with Google.
  const { rows: [{ password }] } = await db.query(`select password from account where "userId" = $1`, [person.id]);
  await db.query(`update account set "providerId" = 'google', password = null where "userId" = $1`, [person.id]);
  assert.deepEqual(await account(), { hasPassword: false, recentLogin: false });
  await rejects(remove(person), 'forbidden', /log in again/);
  await rejects(remove(person, { password: person.password }), 'invalid');
  await db.query(`update account set "providerId" = 'credential', password = $2 where "userId" = $1`, [person.id, password]);
  assert.equal((await stored('profiles', 'id', person.id)).length, 1);
  await remove(person, { password: person.password });
  assert.deepEqual(await stored('profiles', 'id', person.id), []);

  await rejects(remove(new Caller(server)), 'unauthorized');
  await rejects(new Caller(server, null).call('GET', '/api/session/account'), 'unauthorized');
});

test('people who leave at the same moment leave the counters right', async () => {
  const [one, two] = [await makeContent(), await makeContent()];
  const people = await Promise.all(Array.from({ length: 8 }, (_, i) => member(server, `P${i}`)));
  const stayer = await member(server, 'Stayer');
  await Promise.all(people.map(async (p, i) => {
    for (const id of i % 2 ? [one, two] : [two, one]) {
      await p.like(id);
      await p.comment(id, 'x');
    }
  }));
  await Promise.all([...people.map((p) => remove(p)), stayer.like(one), stayer.comment(two, 'y')]);
  assert.deepEqual([await counts(one), await counts(two)], [[1, 0, 0], [0, 1, 0]]);
});

test('the last admin stays, also when two leave at once', async () => {
  // Other tests make admins at the same time, so this one has a database of its own in the same throwaway Postgres.
  await db.query('create database last_admin');
  const url = requireLocal(TEST_DATABASE_URL.replace(/postgres$/, 'last_admin'));
  await migrate(url);
  const own = createPool(url);
  const http = createServer((req, res) => app(req, res));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = `http://localhost:${(http.address() as AddressInfo).port}`;
  const app = await createApp(loadConfig({ DATABASE_URL: url, AUTH_SECRET: 'x'.repeat(40), API_URL: address, UPLOADS_DIR: server.uploads }), own);
  try {
    const target = { db: own, url: address, uploads: '', close: async () => {} };
    const join = async (name: string, admin: boolean) => {
      const caller = new Caller(target, null);
      await caller.call('POST', '/api/session/sign-up', { email: `${name}@local.test`, password: 'long-enough', displayName: name });
      if (admin) await own.query('update profiles set is_admin = true where display_name = $1', [name]);
      return caller;
    };
    const [a, b] = [await join('A', true), await join('B', true)];
    await join('C', false);
    const results = await Promise.allSettled([remove(a), remove(b)]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const refused = results.find((r) => r.status === 'rejected')!.reason;
    assert.deepEqual([refused.code, refused.status], ['invalid', 409]);
    assert.match(refused.message, /only admin/);
    const { rows } = await own.query('select display_name, is_admin from profiles order by 1');
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((r) => r.is_admin).length, 1);
  } finally {
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    await own.end();
    await db.query('drop database last_admin');
  }
});
