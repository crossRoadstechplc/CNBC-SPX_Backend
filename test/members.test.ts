// Superadmins, and managing people.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, mock, test } from 'node:test';
import { promisify } from 'node:util';

import { loadConfig } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { applySuperAdmins, startSuperAdmins } from '../src/members.ts';
import { migrate } from '../src/migrations.ts';
import { Caller, cleanUp, member, ownDatabase, rejects, startServer, type TestServer } from './helpers.ts';

let own: { url: string; pool: Db };
let pool: Db;
let server: TestServer;
let boss: Caller, second: Caller, admin: Caller, person: Caller;
before(async () => {
  own = await ownDatabase('members');
  pool = own.pool;
  server = await startServer({}, {}, pool);
  boss = await member(server, 'Boss', { admin: true });
  second = await member(server, 'Second', { admin: true });
  admin = await member(server, 'Admin', { admin: true });
  person = await member(server, 'Person');
  await applySuperAdmins(pool, [boss.email, second.email]);
});
beforeEach(async () => {
  await pool.query('update profiles set is_banned = false, is_superadmin = id = any($1), is_admin = id = any($2)', [[boss.id, second.id], [boss.id, second.id, admin.id]]);
  await pool.query('delete from member_changes');
});
after(async () => {
  await cleanUp(server);
  await pool.end();
});

const route = (id: string, what = '') => `/api/admin/members/${id}${what && `/${what}`}`;
const setAdmin = (who: Caller, id: string, isAdmin: boolean) => who.call('PUT', route(id, 'admin'), { isAdmin });
const setBanned = (who: Caller, id: string, isBanned: boolean) => who.call('PUT', route(id, 'banned'), { isBanned });
const list = (query: Record<string, string> = {}, who = boss) => who.call('GET', `/api/admin/members?${new URLSearchParams(query)}`);
const names = async (query: Record<string, string>) => (await list(query)).items.map((m: any) => m.displayName);
const changes = async () => (await pool.query('select actor_id, member_id, action from member_changes order by id')).rows.map((r) => [r.actor_id, r.member_id, r.action]);
const flags = async (id: string) => {
  const { rows: [row] } = await pool.query('select is_admin, is_superadmin, is_banned from profiles where id = $1', [id]);
  return row && [row.is_admin, row.is_superadmin, row.is_banned];
};
/** Holds the lock that every change waits for, while `run` starts requests; then does `meanwhile` and lets go. */
async function whileWaiting<T>(waiting: number, run: () => Promise<T>, meanwhile: (client: any) => Promise<unknown>): Promise<T> {
  const client = await pool.connect();
  await client.query('begin');
  await client.query("select pg_advisory_xact_lock(hashtext('cnbc-spx-delete-account'))");
  const result = run();
  result.catch(() => {});
  for (let i = 0; ; i++) {
    const { rowCount } = await pool.query("select 1 from pg_locks l join pg_database d on d.oid = l.database where l.locktype = 'advisory' and not l.granted and d.datname = current_database()");
    if (rowCount === waiting) break;
    assert.ok(i < 200, 'nobody waits');
    await new Promise((r) => setTimeout(r, 20));
  }
  await meanwhile(client);
  await client.query('commit');
  client.release();
  return result;
}

test('the session says who is a superadmin, and only they may use these routes', async () => {
  const session = async (who: Caller) => { const { user } = await who.call('GET', '/api/session'); return user && [user.isAdmin, user.isSuperAdmin]; };
  assert.deepEqual(await Promise.all([boss, admin, person, new Caller(server)].map(session)), [[true, true], [true, false], [false, false], null]);
  for (const [who, status] of [[new Caller(server), 401], [person, 403], [admin, 403]] as const) {
    for (const [method, path, body] of [['GET', '/api/admin/members'], ['PUT', route(person.id, 'admin'), { isAdmin: true }],
      ['PUT', route(person.id, 'banned'), { isBanned: true }], ['DELETE', route(person.id)], ['GET', '/api/admin/members/x/y']] as const) {
      assert.equal((await who.send(method, path, body)).status, status, `${method} ${path}`);
    }
  }
  assert.deepEqual([await flags(person.id), await changes()], [[false, false, false], []]);
});

test('a member as superadmins see it', async () => {
  await pool.query(`insert into account ("accountId", "providerId", "userId", "updatedAt") values ('SECRET-GOOGLE-ID', 'google', $1, now()), ('x', 'other', $1, now())`, [person.id]);
  const { rows: [{ id }] } = await pool.query(`insert into content (title, synopsis, transcript, source, youtube_id, visibility) values ('T', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'public') returning id`);
  await person.comment(id, 'one');
  await person.comment(id, 'two');
  const answer = await boss.send('GET', `/api/admin/members?search=${encodeURIComponent(person.email)}`);
  assert.match(answer.headers.get('cache-control')!, /no-store/);
  const { rows: [{ at }] } = await pool.query(`select "createdAt" as at from "user" where id = $1`, [person.id]);
  assert.deepEqual(answer.data, { items: [{
    id: person.id, displayName: 'Person', email: person.email, role: 'member', isBanned: false, logins: ['google', 'password'], commentCount: 2,
    createdAt: at.toISOString().replace('Z', '000Z') }], nextCursor: null });
  assert.deepEqual((await list()).items.map((m: any) => [m.displayName, m.role]).sort(),
    [['Admin', 'admin'], ['Boss', 'superadmin'], ['Person', 'member'], ['Second', 'superadmin']]);
  await pool.query(`delete from account where "providerId" <> 'credential'`);
  await pool.query('delete from content');
});

test('roles and bans count from the next request, without a new login', async () => {
  const promoted = await setAdmin(boss, person.id, true);
  assert.deepEqual([promoted.id, promoted.role], [person.id, 'admin'], 'an address nobody proved is allowed here');
  await person.call('GET', '/api/admin/content');
  await rejects(list({}, person), 'forbidden');
  await setAdmin(boss, person.id, true); // Again: no second line.
  assert.equal((await setAdmin(second, person.id, false)).role, 'member');
  await rejects(person.call('GET', '/api/admin/content'), 'forbidden');

  assert.equal((await setBanned(boss, person.id, true)).isBanned, true);
  const { rows: [{ id }] } = await pool.query(`insert into content (title, synopsis, transcript, source, youtube_id, visibility) values ('T', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'public') returning id`);
  await rejects(person.comment(id, 'x'), 'blocked');
  await rejects(setAdmin(boss, person.id, true), 'invalid', /Lift the ban first/);
  assert.equal((await setBanned(boss, person.id, false)).isBanned, false);
  await person.comment(id, 'x');
  assert.deepEqual(await changes(), [[boss.id, person.id, 'make_admin'], [second.id, person.id, 'remove_admin'], [boss.id, person.id, 'ban'], [boss.id, person.id, 'lift_ban']]);
  await pool.query('delete from content');
});

test('admins, superadmins and oneself are protected, and input is checked', async () => {
  for (const id of [boss.id, second.id, boss.id.toUpperCase()]) {
    const why = id === second.id ? /Superadmins cannot be changed/ : /your own account/;
    for (const attempt of [() => setAdmin(boss, id, false), () => setAdmin(boss, id, true), () => setBanned(boss, id, true), () => boss.call('DELETE', route(id))]) await rejects(attempt(), 'invalid', why);
  }
  await rejects(setBanned(boss, admin.id, true), 'invalid', /Take the admin role away first/);
  await rejects(boss.call('DELETE', route(admin.id)), 'invalid', /Take the admin role away first/);
  const missing = randomUUID();
  for (const attempt of [() => setAdmin(boss, missing, true), () => setBanned(boss, missing, true), () => boss.call('DELETE', route(missing))]) await rejects(attempt(), 'not_found');
  for (const [what, body] of [['admin', { isAdmin: 'true' }], ['admin', {}], ['admin', { isAdmin: true, isSuperAdmin: true }], ['admin', { isSuperAdmin: true }], ['banned', { isAdmin: true }], ['banned', undefined]] as const) {
    await rejects(boss.call('PUT', route(person.id, what), body), 'invalid');
  }
  await rejects(boss.call('PUT', route('not-an-id', 'admin'), { isAdmin: true }), 'invalid');
  await rejects(boss.call('DELETE', route('not-an-id')), 'invalid');
  // The database says no as well.
  await assert.rejects(pool.query('update profiles set is_superadmin = true where id = $1', [person.id]), { code: '23514' });
  assert.deepEqual([await flags(boss.id), await flags(second.id), await flags(admin.id), await flags(person.id), await changes()],
    [[true, true, false], [true, true, false], [true, false, false], [false, false, false], []]);
});

test('deleting an account takes everything along but the record of it', async () => {
  const leaver = await member(server, 'Leaver');
  const { rows: [{ id }] } = await pool.query(`insert into content (title, synopsis, transcript, source, youtube_id, visibility) values ('T', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'public') returning id`);
  await leaver.like(id);
  await leaver.comment(id, 'x');
  await setBanned(boss, leaver.id, true);
  assert.equal((await boss.send('DELETE', route(leaver.id))).status, 204);
  assert.equal((await leaver.call('GET', '/api/session')).user, null);
  const { rows: [item] } = await pool.query('delete from content returning like_count, comment_count');
  assert.deepEqual([item.like_count, item.comment_count, await flags(leaver.id)], [0, 0, undefined]);
  await rejects(boss.call('DELETE', route(leaver.id)), 'not_found');
  assert.deepEqual(await changes(), [[boss.id, leaver.id, 'ban'], [boss.id, leaver.id, 'delete']]);
});

test('banning from the comments page is recorded, and cannot touch admins', async () => {
  const { rows: [{ id }] } = await pool.query(`insert into content (title, synopsis, transcript, source, youtube_id, visibility) values ('T', 's', 't', 'youtube', 'aqz-KE-bpKQ', 'public') returning id`);
  const ban = async (author: Caller) => admin.call('POST', `/api/admin/comments/${(await author.comment(id, 'x')).id}/ban-author`);
  await rejects(ban(boss), 'invalid', /Admins cannot be banned/);
  await rejects(ban(second), 'invalid', /Admins cannot be banned/);
  await rejects(ban(admin), 'invalid', /Admins cannot be banned/);
  await ban(person);
  assert.deepEqual([await flags(person.id), await changes()], [[false, false, true], [[admin.id, person.id, 'ban']]]);
  await pool.query('delete from content');
});

test('two at once: each request sees what the one before it did', async () => {
  // One promotes while the other bans: never a banned admin.
  for (let i = 0; i < 5; i++) {
    const results = await whileWaiting(2, () => Promise.allSettled([setAdmin(boss, person.id, true), setBanned(second, person.id, true)]), async () => {});
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const now = await flags(person.id);
    assert.ok(now[0] !== now[2]);
    await pool.query('update profiles set is_admin = false, is_banned = false where id = $1', [person.id]);
  }
  // Promoted while the deletion waits: the new admin stays.
  await rejects(whileWaiting(1, () => boss.call('DELETE', route(person.id)), (c) => c.query('update profiles set is_admin = true where id = $1', [person.id])), 'invalid', /admin role/);
  await pool.query('update profiles set is_admin = false where id = $1', [person.id]);
  // Both delete the same account.
  const leaver = await member(server, 'Leaver');
  const results = await Promise.allSettled([boss.call('DELETE', route(leaver.id)), second.call('DELETE', route(leaver.id))]);
  assert.deepEqual(results.map((r) => (r.status === 'rejected' ? r.reason.code : 'done')).sort(), ['done', 'not_found']);
});

test('a superadmin who loses the role while a request waits changes nothing', async () => {
  const lose = (c: any) => c.query('update profiles set is_superadmin = false where id = $1', [boss.id]);
  for (const act of [() => setAdmin(boss, person.id, true), () => setBanned(boss, person.id, true), () => boss.call('DELETE', route(person.id))]) {
    await rejects(whileWaiting(1, act, lose), 'forbidden');
    await rejects(list(), 'forbidden');
    await pool.query('update profiles set is_superadmin = true where id = $1', [boss.id]);
  }
  assert.deepEqual([await flags(person.id), await changes()], [[false, false, false], []]);
});

test('pages, filters and a search that takes every character as it is', async () => {
  const site = await ownDatabase('members_list');
  const there = await startServer({}, {}, site.pool);
  try {
    const chief = await member(there, 'Chief', { admin: true });
    await applySuperAdmins(site.pool, [chief.email]);
    // Several with the same time, so that the order needs the id too.
    await site.pool.query(`insert into "user" (name, email, "emailVerified", "createdAt")
      select 'Person ' || n, 'p' || n || '@list.test', false, now() - (n / 10) * interval '1 day' - interval '1 hour' from generate_series(1, 120) n`);
    await site.pool.query(`insert into "user" (name, email, "emailVerified", "createdAt") select v, md5(v) || '@odd.test', false, now() - interval '1 year'
      from unnest(array['50% off', 'under_score', 'back\\slash', 'Ångström']) v`);
    await site.pool.query(`update profiles set is_banned = true where display_name in ('Person 7', '50% off')`);
    const find = (query: Record<string, string> = {}) => list(query, chief);
    const seen: any[] = [];
    let cursor: string | null = null;
    const sizes = [];
    do {
      const page: any = await find(cursor ? { cursor } : {});
      sizes.push(page.items.length);
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(sizes, [50, 50, 25]);
    assert.equal(new Set(seen.map((m) => m.id)).size, 125);
    assert.deepEqual(seen.map((m) => m.createdAt), seen.map((m) => m.createdAt).sort().reverse());
    const found = async (query: Record<string, string>) => (await find(query)).items.map((m: any) => m.displayName);
    assert.deepEqual(await found({ search: '%' }), ['50% off']);
    assert.deepEqual(await found({ search: '_' }), ['under_score']);
    assert.deepEqual(await found({ search: '\\' }), ['back\\slash']);
    assert.deepEqual(await found({ search: "' or 1=1 --" }), []);
    assert.deepEqual(await found({ search: ' PERSON 77 ' }), ['Person 77']);
    assert.deepEqual(await found({ search: 'P77@LIST' }), ['Person 77']);
    assert.deepEqual((await found({ filter: 'banned' })).sort(), ['50% off', 'Person 7']);
    assert.deepEqual(await found({ filter: 'banned', search: 'person' }), ['Person 7']);
    assert.deepEqual(await found({ filter: 'admins' }), ['Chief']);
    const first = await find({ search: 'person' });
    assert.equal(first.items.length, 50);
    assert.equal((await find({ search: 'person', cursor: first.nextCursor })).items.length, 50);
    for (const query of [{ filter: 'everyone' }, { search: 'x'.repeat(201) }, { cursor: 'nonsense' }]) await rejects(find(query as any), 'invalid');
    await rejects(chief.call('GET', '/api/admin/members?search=a&search=b'), 'invalid');
  } finally {
    await there.close();
    await site.pool.end();
  }
});

test('changes and lists are limited', async () => {
  const strict = await startServer({}, { limits: { members: 2, memberChange: 2 } }, pool);
  const caller = new Caller(strict);
  await caller.call('POST', '/api/session/sign-in', { email: boss.email, password: boss.password });
  const status = async (method: string, path: string, body?: object) => (await caller.send(method, path, body)).status;
  const lists = [], edits = [];
  for (let i = 0; i < 3; i++) {
    lists.push(await status('GET', '/api/admin/members'));
    edits.push(await status('PUT', route(person.id, 'banned'), { isBanned: false }));
  }
  assert.deepEqual([lists, edits], [[200, 200, 429], [200, 200, 429]]);
  await strict.close();
});

test('the setting', () => {
  const good = { DATABASE_URL: 'postgresql://x', AUTH_SECRET: 'x'.repeat(32) };
  const live = { ...good, RENDER: 'true', RENDER_EXTERNAL_URL: 'https://api.onrender.com', APP_URL: 'http://localhost:8081' };
  const read = (env: Record<string, string>) => loadConfig(env).superAdminEmails;
  assert.equal(read(good), null, 'a developer without the setting changes nothing');
  assert.deepEqual([read(live), read({ ...live, SUPERADMIN_EMAILS: ' , ' })], [[], []]);
  assert.deepEqual(read({ ...good, SUPERADMIN_EMAILS: ' A@x.test, b@x.test,a@X.TEST,,not an address' }), ['a@x.test', 'b@x.test', 'not an address']);
});

test('at the start: exactly the listed people whose address is proved or who are admins', async () => {
  const start = async (emails: string[] | null) => {
    const warn = mock.method(console, 'warn', () => {});
    await startSuperAdmins({ superAdminEmails: emails }, pool);
    warn.mock.restore();
    return warn.mock.calls.map((c) => String(c.arguments[0]));
  };
  // Nobody proved this address, so whoever registered it gets nothing, and the log does not name it.
  const [warning, ...rest] = await start([boss.email, person.email, 'nobody@local.test']);
  assert.match(warning!, /^2 of 3 superadmin addresses not used/);
  assert.ok(!warning!.includes('@') && !rest.length);
  assert.deepEqual([await flags(person.id), await flags(boss.id)], [[false, false, false], [true, true, false]]);
  assert.deepEqual(await flags(second.id), [true, false, false], 'off the list: still an admin');
  await rejects(list({}, second), 'forbidden');
  assert.deepEqual(await changes(), [[null, second.id, 'remove_superadmin']]);
  // Now an ordinary admin, who can be changed.
  assert.equal((await setAdmin(boss, second.id, false)).role, 'member');

  // Proved, in other capitals than the account, and banned before.
  await pool.query(`update "user" set "emailVerified" = true, email = 'Mixed-Case@local.test' where id = $1`, [person.id]);
  await pool.query('update profiles set is_banned = true where id = $1', [person.id]);
  assert.deepEqual(await start(['mixed-case@local.test', boss.email]), []);
  assert.deepEqual(await flags(person.id), [true, true, false]);
  const before = await changes();
  await Promise.all([start(['mixed-case@local.test', boss.email]), start(['mixed-case@local.test', boss.email])]);
  assert.deepEqual(await changes(), before, 'nothing new, nothing recorded');
  await start(null);
  assert.deepEqual(await flags(person.id), [true, true, false]);
  await start([]);
  assert.deepEqual([await flags(person.id), await flags(boss.id)], [[true, false, false], [true, false, false]]);
  await pool.query(`update "user" set "emailVerified" = false, email = $2 where id = $1`, [person.id, person.email]);

  // A failure does not stop the server.
  const log = mock.method(console, 'error', () => {});
  await startSuperAdmins({ superAdminEmails: ['a@x.test'] }, { connect: async () => { throw new Error('gone'); } } as unknown as Db);
  log.mock.restore();
  assert.equal(log.mock.callCount(), 1);
});

test('signing up or logging in with a password on a listed address proves nothing', async () => {
  const email = `test-${randomUUID()}@local.test`;
  const listed = await startServer({ SUPERADMIN_EMAILS: `${email}, ${admin.email}` }, {}, pool);
  try {
    const thief = new Caller(listed);
    await thief.call('POST', '/api/session/sign-up', { email, password: 'long-enough', displayName: 'Thief' });
    await thief.call('POST', '/api/session/sign-in', { email, password: 'long-enough' });
    const { user } = await thief.call('GET', '/api/session');
    assert.deepEqual([user.isAdmin, user.isSuperAdmin], [false, false]);
    await pool.query('delete from "user" where id = $1', [user.id]);
    // An admin already: counts at the next login, and takes the role from nobody.
    const again = new Caller(listed);
    await again.call('POST', '/api/session/sign-in', { email: admin.email, password: admin.password });
    assert.equal((await again.call('GET', '/api/session')).user.isSuperAdmin, true);
    assert.deepEqual([await flags(boss.id), await changes()], [[true, true, false], [[null, admin.id, 'make_superadmin']]]);
  } finally {
    await listed.close();
  }
});

test('make-admin is recorded', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['src/make-admin.ts', person.email, '--unverified'], { env: { ...process.env, DATABASE_URL: own.url } });
  assert.match(stdout, /now an admin/);
  assert.deepEqual([await flags(person.id), await changes()], [[true, false, false], [[null, person.id, 'make_admin']]]);
});

test('007 on a database in use: everybody keeps their role, and nobody is a superadmin', async () => {
  const old = await ownDatabase('members_upgrade', false);
  try {
    await old.pool.query('create table schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
    for (const name of ['001_auth.sql', '002_app.sql', '003_youtube.sql', '004_editorial.sql', '005_rates.sql', '006_youtube_feed.sql']) {
      const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
      await old.pool.query(sql);
      await old.pool.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, createHash('sha256').update(sql).digest('hex')]);
    }
    await old.pool.query(`insert into "user" (name, email, "emailVerified") values ('A', 'a@x.test', true), ('B', 'b@x.test', false), ('C', 'c@x.test', false);
      update profiles set is_admin = true where display_name = 'A'; update profiles set is_banned = true where display_name = 'B'`);
    assert.deepEqual(await migrate(old.url), ['007_members.sql', '008_views.sql', '009_newsroom.sql', '010_prices.sql', '011_no_samples.sql', '012_banks_on_home.sql', '013_bank_currencies.sql']);
    assert.deepEqual((await old.pool.query('select display_name, is_admin, is_banned, is_superadmin from profiles order by 1')).rows.map((r) => Object.values(r)),
      [['A', true, false, false], ['B', false, true, false], ['C', false, false, false]]);
    assert.equal(await applySuperAdmins(old.pool, ['a@x.test', 'c@x.test']), 1);
  } finally {
    await old.pool.end();
  }
});
