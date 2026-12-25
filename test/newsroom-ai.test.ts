// The connection to Google Gemini, against a stand-in for it. The real service needs a key and is never called here.
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';

import { loadConfig } from '../src/config.ts';
import { AiBadAnswer, AiUnavailable, createAi, createGemini, nextQuotaDay, type GeminiOptions } from '../src/newsroom/ai.ts';
import { draftAnswer, picks } from '../src/newsroom/prompts.ts';

const KEY = 'secret-key-123';
let url = '';
let handler: RequestListener;
const calls: { headers: IncomingHttpHeaders; body: any; at: number }[] = [];
const server = createServer((req, res) => {
  let text = '';
  req.on('data', (d) => { text += d; }).on('end', () => {
    calls.push({ headers: req.headers, body: JSON.parse(text), at: Date.now() });
    handler(req, res);
  });
});
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta/interactions`;
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { calls.length = 0; });

const reply = (status: number, body: unknown): RequestListener => (_q, res) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
/** As in Google's documentation. */
const done = (value: unknown, status = 'completed') => ({ id: 'v1_x', object: 'interaction', status, model: 'm', usage: {},
  steps: [{ type: 'thought', content: [{ type: 'text', text: 'hm' }] }, { type: 'model_output', content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }] });
const ask = (options: GeminiOptions = {}, signal = new AbortController().signal) =>
  createGemini(KEY, 'gemini-helium', { url, pauseMs: 0, retryMs: 1, timeoutMs: 1000, ...options }).answer({ system: 'S', prompt: 'P', schema: picks, signal });

test('asks for JSON in Google\'s way, with the key only in its header', async () => {
  const answer = { stories: [{ items: [1, 2], reason: 'r' }] };
  handler = reply(200, done(answer));
  assert.deepEqual(await ask(), answer);
  const [{ headers, body }] = calls as [(typeof calls)[number]];
  assert.deepEqual([headers['x-goog-api-key'], headers['content-type']], [KEY, 'application/json']);
  assert.ok(!JSON.stringify(body).includes(KEY));
  assert.deepEqual([body.model, body.system_instruction, body.input, body.store, body.response_format.type, body.response_format.mime_type],
    ['gemini-helium', 'S', 'P', false, 'text', 'application/json']);
  const { schema } = body.response_format;
  assert.deepEqual([schema.type, schema.required, schema.properties.stories.type, schema.properties.stories.items.properties.items.items.type], ['object', ['stories'], 'array', 'integer']);
});

test('the schema of a draft uses only what Google documents', async () => {
  handler = reply(200, done('{}'));
  await assert.rejects(createGemini(KEY, 'm', { url, pauseMs: 0 }).answer({ system: '', prompt: '', schema: draftAnswer, signal: new AbortController().signal }), AiBadAnswer);
  const known = new Set(['type', 'title', 'description', 'properties', 'required', 'additionalProperties', 'enum', 'format', 'minimum', 'maximum', 'items', 'prefixItems', 'minItems', 'maxItems', 'anyOf']);
  const check = (schema: any) => {
    for (const key of Object.keys(schema)) assert.ok(known.has(key), key);
    if (schema.anyOf) assert.ok(!schema.type, 'anyOf beside a type is ignored by Google');
    for (const part of [...Object.values(schema.properties ?? {}), ...(schema.anyOf ?? []), ...(schema.items ? [schema.items] : [])]) check(part);
  };
  check(calls[0]!.body.response_format.schema);
});

test('failures are named in plain words, without the key or Google\'s own text', async () => {
  const cases: [RequestListener, any, RegExp, number][] = [
    [reply(429, { error: { message: `quota ${KEY}` } }), AiUnavailable, /429.*later round/, 1],
    [reply(400, { error: { message: `API key not valid ${KEY}` } }), AiUnavailable, /check GEMINI_API_KEY/, 1],
    [reply(403, 'leaked'), AiUnavailable, /check GEMINI_API_KEY/, 1],
    [reply(404, 'x'), AiUnavailable, /check AI_MODEL/, 1],
    [reply(400, 'bad schema'), AiUnavailable, /refused the request \(400\)/, 1],
    [reply(503, 'busy'), AiUnavailable, /problem of its own \(503\)/, 2],
    [(_q, res) => res.destroy(), AiUnavailable, /could not be reached/, 2],
    [() => {}, AiUnavailable, /could not be reached/, 2],
    [(_q, res) => res.writeHead(302, { Location: 'http://127.0.0.1:9/' }).end(), AiUnavailable, /could not be reached/, 2],
    [reply(200, 'not json'), AiBadAnswer, /cannot be read/, 1],
    [reply(200, done('{"stories": [', 'incomplete')), AiBadAnswer, /did not finish/, 1],
    [reply(200, done('Sorry, no')), AiBadAnswer, /cannot be read/, 1],
    [reply(200, done({ stories: 'none' })), AiBadAnswer, /something other/, 1],
    [reply(200, 'x'.repeat(2_200_000)), AiBadAnswer, /far more/, 1],
  ];
  for (const [answer, kind, message, count] of cases) {
    handler = answer;
    calls.length = 0;
    await assert.rejects(ask({ timeoutMs: 300 }), (e: any) => {
      assert.ok(e instanceof kind, String(e?.stack));
      assert.match(e.message, message);
      assert.doesNotMatch(e.message, /secret|quota|127\.0/);
      return true;
    });
    assert.equal(calls.length, count, String(message));
  }
});

test('a reached limit: when requests are accepted again', async () => {
  const limited = async (value?: string) => {
    handler = (_q, res) => res.writeHead(429, value === undefined ? {} : { 'Retry-After': value }).end('Please retry in 2h32m33s, limit: 20 requests per day');
    const error = await ask().then(() => assert.fail('no error'), (e: unknown) => e);
    assert.ok(error instanceof AiUnavailable);
    assert.match(error.message, /429.*later round/);
    assert.doesNotMatch(error.message, /2h32|20 requests/);
    return { seconds: error.readyAt && (error.readyAt.getTime() - Date.now()) / 1000, day: /Today's requests .* used up/.test(error.message) };
  };
  const near = (value: number | null, wanted: number) => assert.ok(value !== null && Math.abs(value - wanted) < 3, `${value} is not ${wanted}`);
  const day = await limited('9153');
  near(day.seconds, 9153);
  assert.equal(day.day, true);
  const date = await limited(new Date(Date.now() + 7_200_000).toUTCString());
  near(date.seconds, 7200);
  assert.equal(date.day, true);
  const short = await limited('30');
  near(short.seconds, 30);
  assert.equal(short.day, false);
  near((await limited(String(26 * 3600))).seconds, 26 * 3600);
  for (const value of [undefined, '', '0', '-5', 'soon', '1e3', 'NaN', String(26 * 3600 + 60), '9'.repeat(400), 'Tue, 01 Jan 2019 00:00:00 GMT', 'Tue, 01 Jan 2999 00:00:00 GMT', 'x GMT']) {
    assert.deepEqual(await limited(value), { seconds: null, day: false }, String(value));
  }
});

test('the day of the free plan starts at midnight in California, in summer and winter', () => {
  for (const [now, next] of [
    ['2026-12-25T07:59:59.999Z', '2026-12-25T08:00:00.000Z'], ['2026-12-25T08:00:00Z', '2026-12-26T08:00:00.000Z'], ['2026-12-31T20:30:00Z', '2027-01-01T08:00:00.000Z'],
    ['2026-07-01T06:30:00Z', '2026-07-01T07:00:00.000Z'], ['2026-07-01T07:00:00Z', '2026-07-02T07:00:00.000Z'],
    // The clocks change on 8 March and 1 November 2026, at 2 in the morning: those days have 23 and 25 hours.
    ['2026-03-08T07:30:00Z', '2026-03-08T08:00:00.000Z'], ['2026-03-08T08:00:00Z', '2026-03-09T07:00:00.000Z'],
    ['2026-11-01T06:30:00Z', '2026-11-01T07:00:00.000Z'], ['2026-11-01T07:00:00Z', '2026-11-02T08:00:00.000Z']] as const) {
    assert.equal(nextQuotaDay(new Date(now)).toISOString(), next, now);
  }
});

test('requests keep their distance, and stop when asked to', async () => {
  handler = reply(200, done({ stories: [] }));
  const ai = createGemini(KEY, 'm', { url, pauseMs: 150 });
  const job = { system: '', prompt: '', schema: picks, signal: new AbortController().signal };
  await ai.answer(job);
  await ai.answer(job);
  assert.ok(calls[1]!.at - calls[0]!.at >= 140);
  const stop = new AbortController();
  const reason = new Error('stop');
  handler = () => stop.abort(reason);
  await assert.rejects(ask({}, stop.signal), reason);
});

test('settings', () => {
  const good = { DATABASE_URL: 'x', AUTH_SECRET: 'x'.repeat(32), RATES_URL: 'off' };
  const none = loadConfig(good);
  assert.deepEqual([none.geminiApiKey, none.aiModel, createAi(none)], [null, 'gemini-helium', null]);
  const set = loadConfig({ ...good, GEMINI_API_KEY: ` ${KEY} `, AI_MODEL: 'gemini-3.5-flash-lite' });
  assert.deepEqual([set.geminiApiKey, set.aiModel, createAi(set) !== null], [KEY, 'gemini-3.5-flash-lite', true]);
  assert.throws(() => loadConfig({ ...good, AI_MODEL: '../x' }), /AI_MODEL/);
  assert.throws(() => loadConfig({ ...good, GEMINI_API_KEY: 'two words' }), (e: any) => /GEMINI_API_KEY/.test(e.message) && !/two words/.test(e.message));
});
