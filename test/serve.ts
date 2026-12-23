// A test server that stays up, for trying the web app's client against the real API without Neon or Google.
//   node test/serve.ts <port> <cookie|bearer> <web app address> [more addresses]
// YouTube is a stand-in too: every link is approved as the right channel, and every video has the same captions.
// Prints "ready" and stops, removing its database, when its input closes. "Google" always signs in the same person.
import { createServer, type ServerResponse } from 'node:http';

import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createPool } from '../src/db.ts';
import { startFakeRates } from './fake-rates.ts';
import { startGoogle } from './google.ts';
import { requireLocal, startDatabase, stopDatabase, TEST_DATABASE_URL } from './database.ts';

const [port = '4100', transport = 'cookie', appUrl = 'http://localhost:8081', ...more] = process.argv.slice(2);
const googlePort = Number(port) + 1;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any) => {
  if (String(input?.url ?? input) !== 'https://oauth2.googleapis.com/token') return realFetch(input, init);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iss: 'https://accounts.google.com', aud: 'test', sub: '1', email: 'test-google@local.test', email_verified: true, name: 'Google Person', exp: Date.now() / 1000 + 600 };
  return Response.json({ access_token: 'x', token_type: 'Bearer', expires_in: 3600, id_token: `${part({ alg: 'RS256' })}.${part(claims)}.x` });
}) as typeof fetch;

const google = createServer((req, res) => {
  const asked = new URL(req.url!, 'http://x').searchParams;
  res.writeHead(302, { Location: `${asked.get('redirect_uri')}?${new URLSearchParams({ state: asked.get('state')!, code: 'x' })}` }).end();
}).listen(googlePort, '127.0.0.1');

const youtube = await startGoogle();
const rates = await startFakeRates();
await startDatabase();
const db = createPool(requireLocal(TEST_DATABASE_URL));
const app = await createApp(loadConfig({
  DATABASE_URL: TEST_DATABASE_URL, AUTH_SECRET: 'only-for-tests-on-this-computer-0000', API_URL: `http://localhost:${port}`,
  APP_URL: appUrl, WEB_ORIGINS: more.join(','), SESSION_TRANSPORT: transport, UPLOADS_DIR: 'uploads/test',
  GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', RATES_URL: rates.url,
}), db, { youtube: { google: youtube.urls } });
const server = createServer((req, res: ServerResponse) => {
  const setHeader = res.setHeader.bind(res);
  res.setHeader = (name, value) => setHeader(name, name.toLowerCase() === 'location'
    ? String(value).replace('https://accounts.google.com/o/oauth2/v2/auth', `http://127.0.0.1:${googlePort}/`) : value);
  app(req, res);
}).listen(Number(port), () => console.log('ready'));

process.stdin.resume().on('end', async () => {
  server.closeAllConnections();
  server.close();
  google.close();
  rates.close();
  await youtube.close();
  await db.end();
  stopDatabase();
  process.exit(0);
});
