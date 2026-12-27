import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createApp, type AppOptions } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createPool, type Db } from '../src/db.ts';
import { migrate } from '../src/migrations.ts';
import { TEST_DATABASE_URL, requireLocal } from './database.ts';

export const ORIGIN = 'http://localhost:8081';
export const GOOGLE_ID = 'test-client.apps.googleusercontent.com';
const SECRET = randomBytes(32).toString('hex');
export const PLENTY = { all: 1e6, signIn: 1e6, sitePass: 1e6, like: 1e6, comment: 1e6, share: 1e6, shareLoggedOut: 1e6, view: 1e6, report: 1e6, search: 1e6, members: 1e6, memberChange: 1e6, ratesRefresh: 1e6, youtubeCheck: 1e6, newsroomRun: 1e6, outletSave: 1e6, pricesRun: 1e6, youtubePage: 1e6, youtubeAdmin: 1e6 };

/** Direct database access. Only for preparing data, checking stored values and cleaning up. */
export const db = createPool(requireLocal(TEST_DATABASE_URL));

/** An empty database of its own, for tests about things there is only one of, such as the homepage. */
export async function ownDatabase(name: string, migrated = true): Promise<{ url: string; pool: Db }> {
  await db.query(`create database ${name}`);
  const url = requireLocal(TEST_DATABASE_URL.replace(/\/postgres$/, `/${name}`));
  if (migrated) await migrate(url);
  return { url, pool: createPool(url) };
}

export interface TestServer { db: Db; url: string; close(): Promise<void>; uploads: string }

export async function startServer(env: Record<string, string> = {}, options: AppOptions = {}, pool: Db = db): Promise<TestServer> {
  const uploads = await mkdtemp(path.join(tmpdir(), 'cnbc-spx-test-'));
  let app: Awaited<ReturnType<typeof createApp>>;
  const server: Server = createServer((req, res) => app(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const config = loadConfig({
    DATABASE_URL: TEST_DATABASE_URL, AUTH_SECRET: SECRET, API_URL: url, APP_URL: ORIGIN, UPLOADS_DIR: uploads,
    GOOGLE_CLIENT_ID: GOOGLE_ID, GOOGLE_CLIENT_SECRET: 'test-only', RATES_URL: 'off', ...env,
  });
  requireLocal(config.databaseUrl);
  app = await createApp(config, pool, { ...options, limits: { ...PLENTY, ...options.limits } });
  return {
    db: pool, url, uploads,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(uploads, { recursive: true, force: true });
    },
  };
}

export interface Result { status: number; headers: Headers; data: any }

/** One browser (cookie jar and Origin header), or one mobile app (token, no Origin) when `origin` is null. */
export class Caller {
  id = '';
  email = '';
  password = '';
  name = '';
  cookies = new Map<string, string>();
  token: string | null = null;
  readonly server: TestServer;
  readonly origin: string | null;
  constructor(server: TestServer, origin: string | null = ORIGIN) {
    this.server = server;
    this.origin = origin;
  }

  async send(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
    const raw = body instanceof Uint8Array || body instanceof ReadableStream;
    const res = await fetch(route.startsWith('http') ? route : `${this.server.url}${route}`, {
      method, redirect: 'manual',
      headers: {
        ...(this.origin ? { Origin: this.origin } : {}),
        ...(this.cookies.size ? { Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body), duplex: 'half' } : {}),
    } as RequestInit);
    for (const cookie of res.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split('; ');
      const at = pair!.indexOf('=');
      if (attributes.some((a) => /^max-age=0$/i.test(a) || /^expires=thu, 01 jan 1970/i.test(a))) this.cookies.delete(pair!.slice(0, at));
      else this.cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    const text = await res.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (data?.token) this.token = data.token;
    return { status: res.status, headers: res.headers, data };
  }

  /** Like send, but a refusal is thrown as { code, message }. */
  async call(method: string, route: string, body?: unknown): Promise<any> {
    const { status, data } = await this.send(method, route, body);
    if (status >= 400) throw Object.assign(new Error(data.message), { code: data.code, status });
    return data;
  }

  like = (id: string, liked = true) => this.call('PUT', `/api/content/${id}/like`, { liked });
  hasLiked = async (id: string) => (await this.call('GET', `/api/content/${id}/like`)).liked;
  share = (id: string) => this.call('POST', `/api/content/${id}/shares`);
  comments = (id: string, cursor?: string) => this.call('GET', `/api/content/${id}/comments${query(cursor)}`);
  comment = (id: string, body: string) => this.call('POST', `/api/content/${id}/comments`, { body });
  deleteComment = (id: string) => this.call('DELETE', `/api/comments/${id}`);
  report = (id: string, reason: string) => this.call('POST', `/api/comments/${id}/reports`, { reason });
  block = (id: string) => this.call('POST', `/api/comments/${id}/block-author`);
  videoUrl = async (id: string): Promise<string> => (await this.call('GET', `/api/content/${id}/video-url`)).url;
  create = (input: object) => this.call('POST', '/api/admin/content', input);
  update = (id: string, input: object) => this.call('PATCH', `/api/admin/content/${id}`, input);
  hide = (id: string, hidden: boolean) => this.call('PUT', `/api/admin/comments/${id}/hidden`, { hidden });
  reports = (cursor?: string) => this.call('GET', `/api/admin/reports${query(cursor)}`);
}

const query = (cursor?: string) => (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '');

const users: string[] = [];
const contents: string[] = [];
export const track = { user: (id: string) => users.push(id), content: (id: string) => contents.push(id) };

export async function member(server: TestServer, name: string, options: { admin?: boolean; origin?: string | null } = {}): Promise<Caller> {
  const caller = new Caller(server, options.origin === undefined ? ORIGIN : options.origin);
  Object.assign(caller, { name, email: `test-${randomUUID()}@local.test`, password: randomUUID() });
  await caller.call('POST', '/api/session/sign-up', { email: caller.email, password: caller.password, displayName: name });
  caller.id = (await caller.call('GET', '/api/session')).user.id;
  track.user(caller.id);
  if (options.admin) await server.db.query('update profiles set is_admin = true where id = $1', [caller.id]);
  return caller;
}

export const youtubeInput = (over: object = {}) => ({
  title: 'Test item', caption: 'c', synopsis: 's', transcript: 't',
  source: 'youtube', youtubeId: 'aqz-KE-bpKQ', videoPath: null, visibility: 'public', ...over,
});

async function insert(table: string, values: Record<string, unknown>): Promise<string> {
  const names = Object.keys(values);
  const { rows: [row] } = await db.query(
    `insert into ${table} (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, Object.values(values));
  return row.id;
}
export async function makeContent(over: Record<string, unknown> = {}): Promise<string> {
  const id = await insert('content', {
    title: 'Test item', synopsis: 's', transcript: 't', source: 'youtube', youtube_id: 'aqz-KE-bpKQ', visibility: 'public', ...over });
  track.content(id);
  return id;
}
export const makeComment = (contentId: string, author: Caller, over: Record<string, unknown> = {}) =>
  insert('comments', { content_id: contentId, author_id: author.id, author_name: author.name, body: 'Test comment', ...over });

export const stored = async (table: string, column: string, value: string) =>
  (await db.query(`select * from ${table} where ${column} = $1`, [value])).rows;

export const rejects = (promise: Promise<unknown>, code: string, message?: RegExp) =>
  assert.rejects(promise, (e: any) => {
    assert.equal(e.code, code, String(e.stack));
    if (message) assert.match(e.message, message);
    return true;
  });

/** Removes only what this test file created, and closes the database. */
export async function cleanUp(...servers: TestServer[]) {
  await db.query('delete from content where id = any($1)', [contents]);
  await db.query('delete from "user" where id = any($1)', [users]);
  for (const server of servers) await server.close();
  await db.end();
}
