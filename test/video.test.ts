import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Caller, cleanUp, makeContent, member, rejects, startServer, stored, track, youtubeInput, type TestServer } from './helpers.ts';

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.from('....mp42isom not a real video, only test bytes ...................')]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('\x9fB\x86\x81\x01B\xf7\x81\x01B\x82\x84webm', 'latin1'), Buffer.alloc(80)]);
const MOV = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  '), Buffer.alloc(80)]);
const LIMIT = 300_000;

let server: TestServer;
let admin: Caller, reader: Caller;
before(async () => {
  server = await startServer({}, { maxUploadBytes: LIMIT });
  [admin, reader] = await Promise.all([member(server, 'Admin', { admin: true }), member(server, 'Reader')]);
});
after(() => cleanUp(server));

const send = (caller: Caller, body: unknown = new Uint8Array(MP4), fileName = 'My clip.MP4') =>
  caller.call('POST', `/api/admin/videos?${new URLSearchParams({ fileName })}`, body);
const upload = async (caller = admin): Promise<string> => (await send(caller)).videoPath;
const exists = (name: string) => existsSync(path.join(server.uploads, name));
const files = () => readdirSync(server.uploads, { recursive: true }).filter((f) => f !== '.partial').sort();
const uploadInput = (videoPath: string, over: object = {}) => youtubeInput({ source: 'upload', youtubeId: null, videoPath, ...over });

test('a video plays only while its content is public, or for admins', async () => {
  const videoPath = await upload();
  assert.match(videoPath, /^[0-9a-f-]{36}\.mp4$/);
  const content = await admin.create(uploadInput(videoPath, { visibility: 'private' }));
  track.content(content.id);
  const play = async (caller: Caller) => {
    const res = await fetch(await caller.videoUrl(content.id), { headers: { Range: 'bytes=4-7' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.equal(res.headers.get('content-range'), `bytes 4-7/${MP4.length}`);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(await res.text(), 'ftyp');
  };
  const everyone = [new Caller(server), reader];
  await play(admin);
  for (const p of everyone) await rejects(p.videoUrl(content.id), 'not_found');
  await admin.update(content.id, { visibility: 'public' });
  for (const p of [...everyone, admin]) await play(p);

  const url = new URL(await everyone[0]!.videoUrl(content.id));
  const left = Number(url.searchParams.get('expires')) - Date.now() / 1000;
  assert.ok(left > 3500 && left <= 3600, 'expires within the hour');
  assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), MP4);
  assert.equal((await fetch(url, { headers: { Range: 'bytes=99999-' } })).status, 416);

  // Links cannot be made up, extended or pointed at something else.
  const status = async (change: (u: URL) => void) => { const u = new URL(url); change(u); return (await fetch(u)).status; };
  const second = await upload();
  assert.equal(await status((u) => u.searchParams.set('expires', String(Number(u.searchParams.get('expires')) + 1))), 404);
  assert.equal(await status((u) => u.searchParams.delete('signature')), 404);
  assert.equal(await status((u) => u.searchParams.set('signature', 'AAAA')), 404);
  assert.equal(await status((u) => u.searchParams.append('expires', '99999999999')), 404);
  assert.equal(await status((u) => { u.pathname = `/media/${second}`; }), 404);
  assert.equal(await status((u) => { u.search = ''; }), 404);
  for (const name of ['..%2f..%2fpackage.json', '..%5c..%5cpackage.json', '%2e%2e%2fpackage.json', '.partial', 'C:%5cWindows%5cwin.ini', `${videoPath}%00`, `${videoPath}::$DATA`]) {
    assert.equal(await status((u) => { u.pathname = `/media/${name}`; }), 404, name);
  }

  await admin.update(content.id, { visibility: 'private' });
  for (const p of everyone) await rejects(p.videoUrl(content.id), 'not_found');
});

test('every answer keeps search engines away', async () => {
  const videoPath = await upload();
  const content = await admin.create(uploadInput(videoPath));
  track.content(content.id);
  const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' };
  for (const [url, status, init] of [
    [`${server.url}/live`, 200], [`${server.url}/api/content`, 200], [await admin.videoUrl(content.id), 200], [`${server.url}/media/x`, 404], [`${server.url}/nothing`, 404],
    [`${server.url}/api/session/sign-in`, 400, post], [`${server.url}/api/admin/content`, 401], [`${server.url}/api/youtube/connect/x`, 404],
  ] as [string, number, RequestInit?][]) {
    const res = await fetch(url, init);
    assert.deepEqual([res.status, res.headers.get('x-robots-tag')], [status, 'noindex, nofollow, noarchive, nosnippet'], url);
    await res.arrayBuffer();
  }
});

test('an expired link is refused', async (t) => {
  const videoPath = await upload();
  const content = await admin.create(uploadInput(videoPath));
  track.content(content.id);
  const url = await reader.videoUrl(content.id);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 3601_000);
  assert.equal((await fetch(url)).status, 404);
});

test('only admins can upload, and are checked before the file is read', async () => {
  const before = files();
  await rejects(send(new Caller(server)), 'unauthorized');
  await rejects(send(reader), 'forbidden');
  assert.deepEqual(files(), before);
});

test('type and size are limited, and refused files leave nothing behind', async () => {
  for (const [body, name] of [[WEBM, 'a.webm'], [MOV, 'a.mov'], [MP4, 'a.b.mp4']] as const) {
    assert.ok(exists((await send(admin, new Uint8Array(body), name)).videoPath));
  }
  const before = files();
  const html = Buffer.from('<!doctype html><script>alert(1)</script>'.padEnd(100));
  const bad: [Buffer, string][] = [
    [MP4, 'page.html'], [MP4, 'noextension'], [MP4, ''], [MP4, 'a.mp4.exe'], [html, 'a.mp4'], [html, 'a.webm'], [html, 'a.mov'],
    [MP4, 'a.webm'], [WEBM, 'a.mp4'], [MOV, 'a.mp4'], [Buffer.from('ftyp'), 'a.mp4'], [Buffer.alloc(0), 'a.mp4']];
  for (const [body, name] of bad) await rejects(send(admin, new Uint8Array(body), name), 'invalid', /MP4/);
  await rejects(send(admin, new Uint8Array(Buffer.concat([MP4, Buffer.alloc(LIMIT)]))), 'invalid', /500 MB/);
  // Without a declared size, the limit is found while reading.
  const endless = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(MP4)); },
    pull(c) { c.enqueue(new Uint8Array(50_000)); },
  });
  await assert.rejects(send(admin, endless));
  await sleep(300);
  assert.deepEqual(files(), before);
});

test('an interrupted upload is removed', async () => {
  const before = files();
  const req = request(`${server.url}/api/admin/videos?fileName=a.mp4`, {
    method: 'POST', headers: { Origin: admin.origin!, Cookie: [...admin.cookies].map(([k, v]) => `${k}=${v}`).join('; '), 'Content-Length': 200_000 } });
  req.on('error', () => {});
  req.write(Buffer.concat([MP4, Buffer.alloc(50_000)]));
  for (let i = 0; i < 50 && files().length === before.length; i++) await sleep(50);
  assert.equal(files().length, before.length + 1, 'part of the file is there');
  req.destroy();
  for (let i = 0; i < 50 && files().length > before.length; i++) await sleep(50);
  assert.deepEqual(files(), before);
});

test('replacing or deleting content removes its old file, and files cannot be shared', async () => {
  const [first, second] = [await upload(), await upload()];
  const content = await admin.create(uploadInput(first));
  track.content(content.id);
  await rejects(admin.create(uploadInput(first)), 'invalid', /already used/);
  assert.equal(exists(first), true);
  for (const missing of [`${randomUUID()}.mp4`, '../x.mp4', '..\\..\\package.json']) {
    await rejects(admin.create(uploadInput(missing)), 'invalid', /missing/);
  }
  await admin.update(content.id, { videoPath: second });
  assert.deepEqual([exists(first), exists(second)], [false, true]);
  await rejects(admin.update(content.id, { source: 'youtube', youtubeId: 'aqz-KE-bpKQ' }), 'invalid');
  assert.equal(exists(second), true);
  await admin.call('DELETE', `/api/admin/content/${content.id}`);
  assert.equal(exists(second), false);
  assert.deepEqual(await stored('content', 'id', content.id), []);
});

test('YouTube items have no video URL', async () => {
  await rejects(new Caller(server).videoUrl(await makeContent()), 'not_found');
});

test('leftovers from a stopped server are cleared when it starts', async () => {
  const folder = path.join(server.uploads, 'restart', '.partial');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'old.mp4'), 'x');
  const next = await startServer({ UPLOADS_DIR: path.join(server.uploads, 'restart') });
  assert.deepEqual(readdirSync(folder), []);
  await next.close();
});

test('in production, uploads are refused until S3 is set up; YouTube items still work', async () => {
  const live = await startServer({ NODE_ENV: 'production', API_URL: 'https://api.example.test', APP_URL: 'https://www.example.test' });
  try {
    const caller = new Caller(live, 'https://www.example.test');
    await caller.call('POST', '/api/session/sign-in', { email: admin.email, password: admin.password });
    const { status, data } = await caller.send('POST', '/api/admin/videos?fileName=a.mp4', new Uint8Array(MP4));
    assert.deepEqual([status, data.code], [503, 'invalid']);
    assert.match(data.message, /not set up/);
    assert.deepEqual(readdirSync(live.uploads), []);
    const item = await caller.create(youtubeInput());
    track.content(item.id);
    assert.equal((await caller.call('GET', `/api/content/${item.id}`)).youtubeId, 'aqz-KE-bpKQ');
  } finally {
    await live.close();
  }
});

/** The few S3 requests we use, kept in memory. */
async function fakeS3() {
  const objects = new Map<string, { type: string; body: Buffer }>();
  const parts = new Map<string, Buffer[]>();
  const log: string[] = [];
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const chunks: Buffer[] = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    const body = Buffer.concat(chunks);
    const id = url.searchParams.get('uploadId');
    log.push(`${req.method}${id || url.searchParams.has('uploads') ? ' multipart' : ''}`);
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      parts.set('u1', []);
      return res.end('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>');
    }
    if (req.method === 'PUT' && id) {
      parts.get(id)![Number(url.searchParams.get('partNumber')) - 1] = body;
      return res.setHeader('ETag', '"e"').end();
    }
    if (req.method === 'POST' && id) {
      objects.set(url.pathname, { type: '', body: Buffer.concat(parts.get(id)!) });
      parts.delete(id);
      return res.end('<CompleteMultipartUploadResult><ETag>"e"</ETag></CompleteMultipartUploadResult>');
    }
    if (req.method === 'DELETE') {
      if (id) parts.delete(id); else objects.delete(url.pathname);
      return res.writeHead(204).end();
    }
    if (req.method === 'PUT') {
      objects.set(url.pathname, { type: String(req.headers['content-type']), body });
      return res.setHeader('ETag', '"e"').end();
    }
    const found = objects.get(url.pathname);
    if (!found) return res.writeHead(404).end();
    res.end(req.method === 'HEAD' ? undefined : found.body);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  return { objects, parts, log, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, close: () => { http.closeAllConnections(); http.close(); } };
}

test('the S3 driver stores, signs, removes, and cleans up failed uploads', async () => {
  const s3 = await fakeS3();
  const live = await startServer({ S3_BUCKET: 'videos', S3_ENDPOINT: s3.url, S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' });
  try {
    const caller = new Caller(live);
    await caller.call('POST', '/api/session/sign-in', { email: admin.email, password: admin.password });
    const small = await upload(caller);
    assert.deepEqual(s3.objects.get(`/videos/${small}`), { type: 'video/mp4', body: MP4 });
    const content = await caller.create(uploadInput(small));
    track.content(content.id);
    const url = new URL(await new Caller(live).videoUrl(content.id));
    assert.equal(url.origin + url.pathname, `${s3.url}/videos/${small}`);
    assert.equal(url.searchParams.get('X-Amz-Expires'), '3600');
    assert.ok(url.searchParams.get('X-Amz-Signature'));
    assert.ok(!url.href.includes('secret'));
    await caller.call('DELETE', `/api/admin/content/${content.id}`);
    assert.equal(s3.objects.size, 0);

    const large = Buffer.concat([MP4, Buffer.alloc(20 * 1024 * 1024, 7)]);
    const { videoPath } = await send(caller, new Uint8Array(large));
    assert.ok(s3.objects.get(`/videos/${videoPath}`)!.body.equals(large));
    assert.ok(s3.log.includes('PUT multipart'));

    // Cut off halfway: the parts already stored are deleted.
    s3.log.length = 0;
    const req = request(`${live.url}/api/admin/videos?fileName=a.mp4`, {
      method: 'POST', headers: { Origin: caller.origin!, Cookie: [...caller.cookies].map(([k, v]) => `${k}=${v}`).join('; '), 'Content-Length': 50_000_000 } });
    req.on('error', () => {});
    req.write(large);
    for (let i = 0; i < 100 && !s3.log.includes('PUT multipart'); i++) await sleep(50);
    assert.ok(s3.log.includes('PUT multipart'));
    req.destroy();
    for (let i = 0; i < 100 && s3.parts.size; i++) await sleep(50);
    assert.deepEqual([s3.parts.size, s3.objects.size], [0, 1]);
  } finally {
    await live.close();
    s3.close();
  }
});
