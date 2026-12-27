// A local copy of the whole API with sample content, for working on the web pages and the CMS.
//   node test/preview.ts         starts it on http://localhost:4100 and keeps running; test/PREVIEW.md has the logins
//   node test/preview.ts real-rates   the same, with exchange rates from the real service instead of a copy of one answer
//   SITE_PASSWORD=practice-password-1 node test/preview.ts   the same, with the password for the whole site on
//   node test/preview.ts stop    stops it and removes its database
// It has its own throwaway Postgres and reads no other settings, so it cannot reach the live database or Google.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createPool, type Db } from '../src/db.ts';
import { createNewsroom } from '../src/newsroom/newsroom.ts';
import { createPrices } from '../src/prices/prices.ts';
import { createRates } from '../src/rates.ts';
import { makePass } from '../src/site-lock.ts';
import { applySuperAdmins } from '../src/members.ts';
import { createYouTubeFeed } from '../src/youtube-feed.ts';
import { addSamples } from './samples/add.ts';
import { databaseUrl, PREVIEW, requireLocal, startDatabase, stopDatabase } from './database.ts';
import { addWaiting, startFakeNewsroom } from './fake-newsroom.ts';
import { addPrices, startFakePrices } from './fake-price-outlets.ts';
import { startFakeRates } from './fake-rates.ts';
import { feedXml, startFakeYouTubeFeed } from './fake-youtube-feed.ts';

const PORT = 4100;
const URL_ = `http://localhost:${PORT}`;
const ORIGINS = ['http://localhost:8082', 'http://localhost:8081', 'http://localhost:8096'];
const NOTES = new URL('./PREVIEW.md', import.meta.url);
const PID = new URL('../uploads/preview.pid', import.meta.url);
const ADMIN = { displayName: 'Preview Admin', email: 'admin@preview.test', password: 'preview-admin-only-here' };
const SUPER = { displayName: 'Preview Superadmin', email: 'super@preview.test', password: 'preview-super-only-here' };
const BANNED = { displayName: 'Preview Banned', email: 'banned@preview.test', password: 'preview-banned-only-here' };
const MEMBER = { displayName: 'Preview Member', email: 'member@preview.test', password: 'preview-member-only-here' };

/** Public videos of the channel, as the live API lists them. */
const VIDEOS: [string, string, string, string][] = [
  ['c575528d-cffd-4d4e-9129-863e17f07058', 'mOqqJUZpqxY', '2026-12-23', 'Unlocking Private -Sector in Ethiopian Capital Market with Awash Investment Bank CEO Dr. Andualem'],
  ['00000000-0000-4000-8000-000000000229', 'KhjgE8BJ2YI', '2026-12-18', "IFC Commits $17 Million To Ethiopia's First Private Fertilizer Plant"],
  ['00000000-0000-4000-8000-000000000228', '_VptrJE6zXA', '2026-12-17', 'Ethiopian Investment Banks Preparing Firms for Public Listings'],
  ['00000000-0000-4000-8000-000000000225', 'l9pQPh3QEeA', '2026-11-19', 'Ethiopia Coffee Exports Top $1.16BN In Four Months'],
  ['00000000-0000-4000-8000-000000000224', '5GKJVyi1fm0', '2026-11-19', 'Ethiopia Capital Market Licenses for Two New Investment Banks'],
  ['00000000-0000-4000-8000-000000000222', '8A8Qvl_Ws4Q', '2026-11-12', 'Ethiopian Airlines Expands West African Connectivity'],
  ['00000000-0000-4000-8000-000000000221', '620vOAxshwo', '2026-11-11', 'Ethiopia Seek $543MN World Bank Funding Shift'],
  ['00000000-0000-4000-8000-000000000220', '51Un0C2o1B0', '2026-11-09', "Ethiopia's Treasury Bill Yields Fall as Demand Strengthens"],
  ['00000000-0000-4000-8000-000000000215', '8rDsljMu8P0', '2026-10-27', "Ethiopia's Export Rises 25.8%"],
  ['00000000-0000-4000-8000-000000000214', 'EpV-c4BO9G8', '2026-10-23', 'Ethiopia Inter Bank Market Tops 4 Trillion Birr'],
  ['00000000-0000-4000-8000-000000000213', 'k01bfBVpvxo', '2026-10-13', 'Ethiopia Targets 1 Trillion Birr In Agricultural Finance'],
  ['00000000-0000-4000-8000-000000000209', 'xGSOv45pbJA', '2026-10-08', "Ethiopia\u2019s Capital Market: New Opportunities for Investors"],
  ['00000000-0000-4000-8000-000000000208', 'mfbb8UTy6S4', '2026-10-08', 'Ethiopia Tracks Reforms To Boost AFCFTA Trade'],
];

/** For the search: "Berbera" is in no title and in no other text. */
const LONG_TRANSCRIPT = `${'This is an invented transcript for the preview, and nobody said it. '.repeat(60)}
One buyer sent the first containers through the port of Berbera, because the road there was open. ${'The rest of it is invented as well. '.repeat(60)}`;

const NOT_READY = 'NOT RUNNING. Start it with: node test/preview.ts (in the server folder)\n';

if (process.argv[2] === 'stop') {
  writeFileSync(NOTES, NOT_READY);
  // The process number is only trusted while the preview really answers, since numbers are used again.
  const answers = await fetch(`${URL_}/live`).then((r) => r.ok, () => false);
  if (answers && existsSync(PID)) process.kill(Number(readFileSync(PID, 'utf8')));
  rmSync(PID, { force: true });
  stopDatabase(PREVIEW);
  console.log('The preview is stopped.');
  process.exit(0);
}

async function fill(db: Db) {
  for (const [id, youtubeId, date, title] of VIDEOS) {
    await db.query(
      `insert into content (id, title, synopsis, transcript, source, youtube_id, visibility, created_at, published_at)
       values ($1, $2, $2, $5, 'youtube', $3, 'public', $4, $4)`,
      [id, title, youtubeId, `${date}T09:00:00Z`, youtubeId === 'l9pQPh3QEeA' ? LONG_TRANSCRIPT : 'The transcript of this video is not part of the preview.']);
  }
  await db.query(
    `insert into content (title, synopsis, source, youtube_id) values ('Private video, only for admins', 'Not public yet.', 'youtube', '_HumeUBj2Ls')`);
  for (const person of [ADMIN, MEMBER, SUPER, BANNED]) {
    const answer = await fetch(`${URL_}/api/session/sign-up`, {
      method: 'POST', headers: {
        'Content-Type': 'application/json', Origin: ORIGINS[0]!,
        ...(config.sitePassword ? { 'X-Site-Pass': makePass(config.sitePassword, Math.floor(Date.now() / 1000) + 600) } : {}) }, body: JSON.stringify(person) });
    if (!answer.ok) throw new Error(`Could not make ${person.email}: ${await answer.text()}`);
  }
  await db.query('update profiles set is_admin = true where id in (select id from "user" where email = any($1))', [[ADMIN.email, SUPER.email]]);
  await applySuperAdmins(db, [SUPER.email]);
  await db.query('update profiles set is_banned = true where id = (select id from "user" where email = $1)', [BANNED.email]);
  // Invented people, enough for two pages of members.
  await db.query(`with people as (
      insert into "user" (name, email, "emailVerified", "createdAt")
      select 'Invented Person ' || n, 'person' || n || '@preview.test', n % 2 = 0, now() - n * interval '7 hours' from generate_series(1, 70) n returning id, "emailVerified")
    insert into account ("accountId", "providerId", "userId", "updatedAt") select id::text, case when "emailVerified" then 'google' else 'credential' end, id, now() from people`);
  await addSamples(db);
  await addWaiting(db);
  await addPrices(db);
  await db.query(`update content set view_count = (random() * 3000)::integer where kind = 'video' and visibility = 'public'`);
  // Sample numbers, so that the counters and the comment screens show something.
  await db.query(
    `insert into comments (content_id, author_id, author_name, body)
     select k.id, p.id, p.display_name, 'This is a comment from the preview.' from content k, profiles p
     where p.display_name = $1 and k.visibility = 'public' order by k.published_at desc limit 6`, [MEMBER.displayName]);
}

mkdirSync(new URL('../uploads/', import.meta.url), { recursive: true });
writeFileSync(NOTES, NOT_READY);
await startDatabase(PREVIEW);
const url = requireLocal(databaseUrl(PREVIEW), PREVIEW);
const db = createPool(url);
const realRates = process.argv[2] === 'real-rates';
const config = loadConfig({
  RATES_URL: realRates ? '' : (await startFakeRates()).url,
  DATABASE_URL: url, AUTH_SECRET: 'only-for-the-preview-on-this-computer', API_URL: URL_, PORT: String(PORT),
  APP_URL: ORIGINS[0], WEB_ORIGINS: ORIGINS.slice(1).join(','), SESSION_TRANSPORT: 'bearer', SITE_PASSWORD: process.env.SITE_PASSWORD, UPLOADS_DIR: 'uploads/preview',
});
const rates = createRates(config, db);
// A stand-in for YouTube. Opening /new, /fail or /work on it changes what the next check finds.
const FEED_PORT = 4101;
const fakeFeed = await startFakeYouTubeFeed(FEED_PORT);
const feedVideos: { id: string; title: string; description: string; published: string }[] = [];
let feedFails = false;
function offerVideo() {
  const n = feedVideos.length + 1;
  feedVideos.unshift({
    id: `new-${String(n).padStart(7, '0')}`, title: `New video ${n} from the preview feed`,
    description: `Not a real video of the channel, so it cannot be played. Number ${n}.`, published: new Date().toISOString() });
  fakeFeed.xml = feedXml(feedVideos.slice(0, 15));
  return `The feed now also has "${feedVideos[0]!.title}".`;
}
offerVideo();
fakeFeed.handler = (req, res) => {
  const say = (text: string) => res.setHeader('Content-Type', 'text/plain').end(`${text}\n`);
  if (req.url === '/new') return say(offerVideo());
  if (req.url === '/fail' || req.url === '/work') {
    feedFails = req.url === '/fail';
    return say(feedFails ? 'The feed now refuses every request.' : 'The feed works again.');
  }
  if (req.url === '/ai-fail' || req.url === '/ai-work') {
    priceStand.aiFails = stand.fails = req.url === '/ai-fail';
    return say(stand.fails ? 'The AI now allows no requests.' : 'The AI works again.');
  }
  if (req.url === '/prices-jump' || req.url === '/prices-normal') {
    priceStand.jumps = req.url === '/prices-jump';
    return say(priceStand.jumps ? 'Every price now jumps by a fifth, so the next round holds them all.' : 'The prices move normally again.');
  }
  if (feedFails) return res.writeHead(503).end();
  res.setHeader('Content-Type', 'text/xml').end(fakeFeed.xml);
};
const youtubeFeed = createYouTubeFeed({ ...config, youtubeNewVideos: 'private' }, db, { url: fakeFeed.url });
// Stand-ins for the news outlets and the AI: no request leaves this computer.
const stand = startFakeNewsroom();
const newsroom = createNewsroom(config, db, stand.options);
const priceStand = startFakePrices();
const prices = createPrices(config, db, priceStand.ai, priceStand.options);
const app = await createApp(config, db, { rates, youtubeFeed, newsroom, prices });
// Localhost only: the logins are written down in a file.
const server = createServer(app);
await new Promise<void>((resolve, reject) => server.once('error', reject).listen(PORT, 'localhost', resolve));
await fill(db);
const { problem } = await rates.refresh();
if (problem) console.log(problem);
rates.start();
youtubeFeed.start();
newsroom.start();
prices.start();
writeFileSync(PID, String(process.pid));
writeFileSync(NOTES, `READY

The local preview API answers on ${URL_}. Everything in it is thrown away when it stops.

Start:  node test/preview.ts        (in the server folder; needs Docker)
Stop:   node test/preview.ts stop
Web app: start Expo with EXPO_PUBLIC_API_URL=${URL_} on port 8082, 8081 or 8096.

These logins exist only in this preview, on this computer:

| Who | Email | Password |
| --- | --- | --- |
| Superadmin | ${SUPER.email} | ${SUPER.password} |
| Admin | ${ADMIN.email} | ${ADMIN.password} |
| Member | ${MEMBER.email} | ${MEMBER.password} |
| Banned member | ${BANNED.email} | ${BANNED.password} |

Password for the whole site: ${config.sitePassword ? 'ON, with the SITE_PASSWORD that the preview was started with. Give the website the same value.' : 'off. To switch it on, start with SITE_PASSWORD set to at least 10 characters.'}

Good to know:
- 70 invented people without a login fill the list of members. Only the superadmin can open it.
- Lists of videos on the homepage, topic pages and in search have an empty \`transcript\`. getPublicContent and getArticle have it.
- TopicPage.articles holds news only. Load more with listArticles({ kind: 'news', topic }, cursor).
- getLearnPath always has all three levels. Homepage.start leaves out levels without explainers.
- Homepage.blocks lists the visible blocks. The data of hidden blocks is empty.
- For admins, getFigureHistory also works on hidden figures; its ids are the ones for adminDeleteFigureValue.
- The US dollar and the bank rates ${realRates ? 'come from the real service' : 'are a copy of one real answer from 2026-12-23, and never change here'}.
  The dollar is automatic: name, order, board and visibility can be changed, but not its values, unit, group or source.
- Google login and YouTube captions are off here.
- New YouTube videos come from a stand-in, checked as on the real server: at start, every 30 minutes, and 5 minutes after a failure.
  http://localhost:${FEED_PORT}/new offers one more video, /fail makes every request fail, /work ends that. Then press "check now".

Newsroom (outlets and the AI are stand-ins, all texts are invented, and no request leaves this computer):
- Three article drafts wait for review: a top story that is fine, one with warnings and a fact that was not found in its source, and an
  explainer. One video waits without a transcript, and the stand-in for YouTube adds another at start.
- Drafting is switched off at first. "Fetch now" works all the same: it takes about 10 seconds and each round finds one or two new stories.
  When it is switched on, a round starts within a minute and then every 4 hours. The daily limit is 5; raise it to try more rounds.
- Time frames: "Example Daily" has one story from 30 hours ago (found with 36 and 72 hours) and one from 60 hours ago (only with 72).
- Added topics: with one that contains "sport" or "football", "Fetch now" also finds a story about a football club. Without it, never.
- The outlets: "Example Daily" has a feed, "Example Weekly" only a page with headlines, and "Example Closed" refuses to be read.
- Addresses to add: https://new.example works, https://robots.example forbids AI readers in its robots.txt, https://empty.example has no stories.
  Every other address is not found. http:// and private addresses are refused.
- http://localhost:${FEED_PORT}/ai-fail makes the AI refuse every request and say that it works again in two and a half hours.
  Press "Fetch now" to see it. /ai-work ends that, and the next round that asks the AI clears the time.

Prices (outlets and the AI are stand-ins, all numbers are invented):
- Currencies, commodities and shares have live prices of the last days. "Practice Bank One" is shown, "Practice Bank Two" is there to compare.
- The homepage has the tabs "Bank One", "Bank Two", "Bank Four" and "Bank Six". Each has its own currencies there:
  One: USD EUR GBP AED CNY, Two: USD EUR SAR CAD, Four: USD GBP (and KES, which has no price), Six: GBP.
  "Practice Bank Five" is not chosen for the homepage, so it is only on the Market data page.
- "Practice Bank Six" has no page: its only price, the pound, is typed. The euro of Bank Two is typed too, in place of today's reading.
- Search: "berbera" is only in the transcript of the video about coffee exports.
- Two prices wait: a jump of the euro at Bank One, and the first price of the Swiss franc there. "Practice Bank Closed" cannot be read.
- The Kenyan shilling is in no outlet, so it says so. Gold is typed by an admin. Sidama Bank has no price yet.
- "Read now" takes a few seconds. The prices move a little with every round. Wheat is not in a table: the stand-in for the AI finds it.
- The automatic round is not due before tomorrow, so nothing changes unless you start a round.
- http://localhost:${FEED_PORT}/prices-jump makes every price jump, so that the next round holds them all. /prices-normal ends that.
  /ai-fail and /ai-work also count here.
- Addresses to add: https://bank-three.example/rates (currencies), https://market-two.example/list (shares), https://goods-two.example/list
  (commodities) work. Every other address is not found.
`);
console.log(`READY: ${URL_}, logins in test/PREVIEW.md`);
