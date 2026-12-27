# CNBC-SPX API

Express 5 and Better Auth on Neon Postgres. This is the only program that talks to the database and the video storage.
The web, Android and iOS apps call it over HTTP. This folder is a complete project and can be the root of its own repository.

## Run it on this computer

Needs Node 24. Docker is needed only for the tests.

1. `npm ci`
2. Copy `.env.example` to `.env` and fill it in. Make `AUTH_SECRET` with
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
3. `npm run migrate`
4. `npm run dev`, or `npm run build` and then `npm start`. Open http://localhost:4000/health; it should say `ok`.

| Command | What it does |
| --- | --- |
| `npm run migrate` | Applies missing files from `migrations/`, all or nothing. Safe to repeat. Never edit an applied file; add a new one. |
| `npm run make-admin -- <email>` | Makes an existing account an admin, in the database that `DATABASE_URL` points to. |
| `npm run accept-rate` | Only after a real, large change of the official exchange rate; see Exchange rates. |
| `npm run preview` | A local copy with invented content on http://localhost:4100, in its own throwaway Postgres (`cnbc-spx-preview-db`, port 55433). Logins: `test/PREVIEW.md`. Stop it with `node test/preview.ts stop`. |
| `npm test` | Starts a throwaway Postgres 18 in Docker (`cnbc-spx-test-db`, port 55432), tests over real HTTP, removes it. Never uses any other database. |
| `npm run typecheck` | Type check, tests included. |

## The first admin

1. Create an account in the app, preferably with **Continue with Google**.
2. Run `npm run make-admin -- you@example.com` on your computer. Render's free plan has no shell, but your computer
   uses the same Neon database.
3. Reload the app.

The command refuses password accounts unless you add `--unverified`: anyone can register any address with a password,
so check that the account it shows (name and creation time) is really yours.

## Superadmins and members

Superadmins are admins who also manage people on the app's Members page: make somebody an admin or take that away, ban from commenting or
lift a ban, and delete accounts. Only the setting `SUPERADMIN_EMAILS` decides who they are; nothing in the app or the API can.

1. Log in to the app once with the account, preferably with **Continue with Google**.
2. In Render: **cnbc-spx-api > Environment**, set `SUPERADMIN_EMAILS` to its address (more of them separated by commas), and save. Render restarts the
   service, which applies the list.
3. Reload the app.

- At each start the superadmins become exactly those on the list. Somebody who is taken off stays an ordinary admin, and a superadmin can then change that.
- Anybody can register any address with a password, so an address counts only when the account uses Google, or is an admin already
  (`npm run make-admin`). Otherwise the log says how many addresses were not used, without naming them.
- An account made after the start gets the role when it logs in with Google.
- A server on your computer without the setting changes nothing. **With** the setting it applies its own list to the database it uses, so keep
  it equal to Render's, or leave it out.
- Superadmins cannot change themselves or each other. An admin has to lose that role before being banned or deleted, and a banned person has to
  be freed before becoming an admin. Changes count from the person's next request.
- The table `member_changes` keeps who did what to whom and when, with account ids only. It also holds bans from the comments page, `make-admin`
  and changes through the setting (both without an `actor_id`). The app does not show it yet. Lines about deleted accounts stay.

## Google sign-in

In the Google Cloud console, under Google Auth Platform > Clients, open the web client and add:

| Setting | Local | Render |
| --- | --- | --- |
| Authorized JavaScript origins | `http://localhost:8081` | the web app's address, once it has one |
| Authorized redirect URIs | `http://localhost:4000/api/auth/callback/google` | `https://<service>.onrender.com/api/auth/callback/google` |

Accounts are never joined by email address alone. If a password account already uses the address, Google sign-in is
refused (`error=account_not_linked` on the log in page) and the person logs in with the password. Otherwise somebody could
register your address first and share the account with you later. The reverse is refused too: an address that uses
Google cannot be registered with a password.

## Transcripts from YouTube captions

An admin makes a link in the app and sends it to the owner of the YouTube channel. The owner opens it, approves at Google, and
from then on admins can fill the transcript field from a video's captions. The server only reads: `channels.list`, `captions.list`
and `captions.download`.

Set this up once in the Google Cloud console, in the project of the sign-in client:

1. **APIs & Services > Library**: enable **YouTube Data API v3**.
2. **Google Auth Platform > Clients**, the same web client: add the authorized redirect URI `<API_URL>/api/youtube/callback`, for
   example `https://<service>.onrender.com/api/youtube/callback`, and `http://localhost:4000/api/youtube/callback` to try it locally.
3. **Google Auth Platform > Data Access**: add the scope `https://www.googleapis.com/auth/youtube.force-ssl`. Google has no
   narrower one that allows reading captions, so its screen mentions managing the YouTube account.
4. **Google Auth Platform > Audience**: while the status is **Testing**, add the Google account that will approve as a test user.
   Approvals made while in Testing **stop after 7 days**. For a lasting one, publish the app (**In production**) first and approve
   after that. Until Google has verified the app for this scope, its screen shows a warning.

Then make a link **in the live app**, not in one that uses the API on your computer: the link and the stored approval belong to
the server that made them. A link works once, for 7 days, and a new one cancels the one before. Opening it does not use it up.
The approval must come from the channel's own account. Google does not let people who were invited to manage a channel use this.

The approval ends when the owner removes it in their Google Account, when an admin disconnects, when it is not used for 6 months,
or after 7 days in Testing. The app then says so; send a new link. It is stored encrypted with a key made from `AUTH_SECRET`, so
after changing `AUTH_SECRET` a new link is needed too. A server with another `AUTH_SECRET` on the same database, such as your
computer next to Render, cannot use or remove it, and leaves it as it is.

Google ends *everything* an account has given this project when one approval is revoked. So an approval that is replaced, or a
wrong channel chosen while another approval is in use, is not revoked, only forgotten. After disconnecting, Google may ask that
person for consent again when signing in.

Each draft uses about 250 of the 10,000 units that Google gives a project per day, so about 40 drafts. They reset at midnight Pacific time.

## Go live on Render

1. Push this folder as the root of its own repository. `.gitignore` keeps `.env`, uploads and logs out; check with `git status` first.
2. In Render: **New > Blueprint**, and choose the repository. Render reads `render.yaml`.
3. Fill in the values it asks for (table below) and create the service. Each start runs the migrations first, then the server.
4. Copy the service's address, such as `https://cnbc-spx-api.onrender.com`, and open `/health` there.
5. Add the redirect URI from the Google table above, with that address, and the one for YouTube captions.
6. In the web app's `.env.local`, set `EXPO_PUBLIC_API_URL` to that address and restart Expo. The mobile app uses the same value.
7. Check that visitors are told apart, which the per-address limits depend on. While logged out, share a video 11 times
   within a minute: the 11th must be refused. From another network (a phone on mobile data) sharing must still work.

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Neon dashboard > Connect, pooled address (host contains `-pooler`) |
| `DATABASE_URL_UNPOOLED` | The same page with pooling switched off; used by migrations |
| `AUTH_SECRET` | Render generates it. Changing it signs everybody out |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google Cloud console, the web client |
| `YOUTUBE_CHANNEL_ID` | Optional: the only channel whose captions are read and whose new videos are added. Default: CNBC Africa - SPX |
| `YOUTUBE_NEW_VIDEOS` | `private` (default on Render), `public` or `off`; see New videos from YouTube |
| `SUPERADMIN_EMAILS` | Optional: who manages people and admins; see Superadmins and members |
| `SITE_PASSWORD` | Optional: locks the whole site; see Password for the whole site |
| `GEMINI_API_KEY` | Optional: lets an AI draft articles from news outlets; see Newsroom |
| `AI_MODEL` | Optional: another Gemini model than `gemini-helium` |
| `RATES_URL` | Optional: another address for exchange rates, or `off` |
| `APP_URL` | The web app's address. `http://localhost:8081` while testing |
| `WEB_ORIGINS` | Optional: more web addresses, separated by commas |
| `SESSION_TRANSPORT` | `bearer` while the web app is on another site than the API |
| `TRUST_PROXY` | `cloudflare`, because Render's `onrender.com` addresses are served through Cloudflare |
| `API_URL` | Only with your own domain. Otherwise Render's address is used |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Neon Object Storage or Cloudflare R2. Leave out until you need uploads |
| `PORT`, `RENDER`, `RENDER_EXTERNAL_URL`, `NODE_ENV` | Set by Render |

**Free plan.** The service sleeps after 15 minutes without visits, and the next request takes about a minute while it wakes.
Opening `/live` first wakes it. The free plan has no pre-deploy step, so migrations run at start; on a paid plan move them to
`preDeployCommand` (see `render.yaml`). To keep the service awake, let an
uptime service open `/live` every 10 minutes. Do not use `/health` for that: it queries the database, so Neon would never
sleep, and its free compute hours would run out before the end of the month.

**Uploads.** Render's disk is wiped on every deploy, restart and sleep. Until the S3 settings are filled in, the API refuses
uploads with a clear message. YouTube items always work. The bucket must be private.

**When the web app gets its own address**, set `APP_URL` to it, so that `http://localhost:8081` is no longer allowed. If the web
app and the API then share a domain (`example.com` and `api.example.com`), set `API_URL` and `SESSION_TRANSPORT=cookie`.

**Search engines.** Every answer of the API has the header `X-Robots-Tag: noindex` (`src/app.ts`), also after the launch. So files that the API itself serves stay out of image and
video search, unless the header is lifted for them. Article pictures are links to other websites, which this does not reach.

## Password for the whole site

While the site is private, everybody needs one shared password. `SITE_PASSWORD` switches this on (`src/site-lock.ts`). It has nothing to do with accounts: members and admins need both.

- **Set.** Choose at least 10 characters, better a few random words. Put the same value in Render (**Environment**) and in Vercel (**Settings > Environment Variables**), and deploy both.
  Never write it into a file of the repository. Spaces at its ends do not count.
- **Change.** Replace it in both places and deploy both. Everybody has to enter the new one, because the old passes stop working at once. Do this when it has reached the wrong people.
- **Remove at launch.** First let the website run without its lock (`SITE_LOCKED=false` there), then delete the value in Render. Until then the website still needs it for its own calls.

`POST /api/site-pass` gives a pass for 30 days, at most 10 tries in 5 minutes for each network address. All other calls below `/api` need it in the header `X-Site-Pass`. Only these are open: `/live` and `/health`
(Render and keep-awake services), `/media` (links that are signed and expire), the pages for the YouTube channel's owner, and the browser's way to Google and back. The mobile apps cannot be used while
the lock is on, unless they send a pass too.

## How sessions work

- `cookie` (default): the browser gets an `HttpOnly`, `SameSite=Lax` cookie, `Secure` over https. Scripts never see the session.
- `bearer`: for a web app on another site. Browsers do not send `Lax` cookies there, and Safari and others also block
  `SameSite=None` cookies. The web app keeps a token in `localStorage` and sends it itself, and the server ignores
  cookies. A script injected into the web app could read that token, so prefer `cookie` once both share a domain.
- Mobile apps always get a token.
- Google sign-in in the mobile app opens `/api/google/start?next=<path>&challenge=<challenge>&app=1` in the phone's browser and always
  ends at `cnbcspx://login?code=<code>` or `cnbcspx://login?error=<short code>`. That address is fixed in `src/session.ts`. Another app
  can claim the same `cnbcspx:` scheme, so the code is useless without the secret of the app that started, works once and
  for one minute. The browser is given no session. No extra Google setting is needed.
- CSRF: requests that change something are refused unless they come from `APP_URL` or `WEB_ORIGINS`, or from a caller that
  is not a web page. A cookie counts only together with one of those origins.
- After Google sign-in in `bearer` mode, the web app receives a code that works once, for one minute, and only with a secret kept
  in the tab that started the sign-in.

## Deleting an account

`GET /api/session/account` answers `{ hasPassword, recentLogin }`, and `POST /api/session/delete-account` with `{ password }` or `{}`
deletes the caller's own account. It needs the password, or a login of less than 10 minutes ago. The profile, sessions, likes,
comments, reports and blocks go at once and for good, and the counters follow. Share counts stay, since they name nobody. The last
admin is refused. Nothing recognises a person who had an account, so a banned person can register again.

## Topics, articles and the homepage

`migrations/004_editorial.sql` adds them. Articles are rows of `content` with another `kind` than `video`, so likes, shares, comments
and reports work with their ids unchanged. Any new query about videos must say `kind = 'video'`.

- **Homepage.** An admin edits a draft, and publishing copies it. Empty places, and chosen items that are private or deleted, are filled
  with the newest public ones when the page is read. A headline and times chosen for one video are not used for another. The preview shows
  exactly what visitors would see, so private items are missing there too.
- Nothing on these pages is cached, so an item that is made private is gone at once.
- **Search.** `GET /api/search?q=...&scope=all` looks in stories, videos with their transcripts, lessons, words, prices and topics (`src/search.ts`) and answers in
  groups. Every word has to occur, a part of a word is enough. Without `scope` it gives the answer from before. It reads all public texts each time:
  measured on a laptop with 500 articles and 500 videos of 30,000 characters, 0.05 to 0.1 seconds for common words and about 0.3 for a rare one.
  If that ever becomes too slow, a trigram index (`pg_trgm`) on `transcript` helps rare words.
- Lists of videos on the homepage, on topic pages and in search leave `transcript` empty, because transcripts can be very long.
- Article text is plain text with the few marks described in the app's `src/lib/types.ts`. HTML and links without `https://` are refused.
- Hidden figures are left out of every public answer. Only admins can read their history.

**Samples.** Nothing adds sample content any more, and migration 011 deleted what was there. An item can still carry the sample mark, and
`DELETE /api/admin/samples` still removes everything that has it. The invented content in `test/samples/` is only for the tests and the preview.

## Exchange rates

The server asks one outside service for US dollar rates at start and every 30 minutes (`src/rates.ts`). It needs no key and no setting.
When nothing is new, the database is not touched, so Neon can sleep.

- The official rate of the National Bank of Ethiopia fills the market figure "US dollar", with one value for each day. Admins can rename,
  move and hide it. Its values, unit, group and source cannot be changed by hand, and it cannot be deleted. It appears with its first value.
- What banks pay and ask is stored by its own date and compared with the set before it. After 3 days it is marked as outdated.
- Everything is checked first. A bank row that makes no sense is left out. When more is wrong, the last good values stay, and
  `GET /api/admin/rates-feed` says in plain words what happened. That status is kept in memory and starts empty after a restart.
- A change of more than 20% in the official rate is not published automatically. When it is real, run `npm run accept-rate` on your computer to
  see it and `npm run accept-rate -- --yes` to publish it, then press refresh in the CMS.

## New videos from YouTube

The server reads the public feed of the channel in `YOUTUBE_CHANNEL_ID` at start and every 30 minutes (`src/youtube-feed.ts`), and adds
videos it has not seen before. It needs no key and no approval by the channel's owner. The feed holds the newest 15 videos.

- `YOUTUBE_NEW_VIDEOS` decides how they arrive. `private` (default in production): an editor adds the transcript and topic and publishes them.
  `public`: visitors see them at once, with "Transcript to be added." as transcript, because public videos need one. `off` (default
  elsewhere): never, whatever the switch says.
- Admins have a switch in the app. It is kept in the database, starts on, and counts for every server. While it is off nothing is
  read or added. Turning it on starts a check at once. **Videos published on YouTube while it was off are then added too**, when
  they are still among the newest 15 and were not in the app before.
- The synopsis is the description on YouTube. When that is empty, a private video gets none and a public one gets its title.
- `youtube_seen` remembers every YouTube video that was ever in the app, also those added by hand. So a deleted video does not come back,
  and none is added twice. To let one come back, delete its row there and restart the server.
- YouTube answers most requests with an error for no clear reason, so each check tries up to 8 times within 20 seconds, and still fails
  now and then. After a failed check the next one comes in 5 minutes instead of 30. A failed check only shows in the app; twenty in a row are logged.
- When nothing is new, the database is not touched, so Neon can sleep. With several servers, one that did not handle the change of the switch
  may still read the feed until it finds something new, but it adds nothing: the switch is checked again with every video it saves.

## Newsroom: article drafts from news outlets

Every 4 hours the server can read a list of news outlets, let an AI choose stories about business and Ethiopia, and write drafts of them (`src/newsroom/`).
**It never publishes.** A draft is a private article that waits in `/admin/review` until an admin publishes or rejects it. The database refuses a
public item that still waits.

- **Settings.** `GEMINI_API_KEY`: a key of Google Gemini from https://aistudio.google.com/apikey. Without it nothing is drafted; outlets and the review work.
  `AI_MODEL` is optional (default `gemini-helium`). The switch, off at first, and the daily limit (5 drafts, by the day in Addis Ababa; rejected ones
  count) are in the app. "Fetch now" does one round, also while the switch is off.
- **What a round looks at.** An automatic one: stories of the past 24 hours that no round has judged yet, only about business and Ethiopia. "Fetch now": the past 24, 36 or
  72 hours, and also the topics that admins added (at most 10). It looks again at stories that an earlier round did not choose, but never at drafted or
  rejected ones. Each request shows the AI at most 60, 90 or 120 stories, shared evenly between the outlets. An outlet's feed holds only its newest
  stories, often 10, so what appeared and left the feed while the server slept is never seen. Stories without a date count from when they were first seen; those
  that were there when a new outlet was first read are used only when their page shows a date.
- **Google's free plan.** Google may use what is sent to it on the free plan to improve its products, and allows 20 requests a day for `gemini-helium`: a round takes about 1, and each draft 1 or 2. Only text of public
  news and titles of our own articles, videos, words and figures are sent, never anything about people who use the app. When Google refuses, the status in the app says so and
  the stories wait for a later round. It also shows when Google accepts requests again, as far as Google said, and the best time to
  fetch: midnight in California, when the count starts again (10:00 in Addis Ababa in summer, 11:00 in winter). Another service needs only another implementation of `Ai` in `src/newsroom/ai.ts`.
- **Outlets.** An admin enters a website, a section or a feed. The server looks for a feed, or else for headlines on the page, and says what went wrong.
  It follows `robots.txt` (also `Content-Signal: ai-input=no`), names itself `NewsReader/1.0`, waits between requests, and works around no refusal, login or paywall.
  `robots.txt` is not the whole answer to what an outlet allows. **Addis Fortune, The Reporter and New Business Ethiopia** shut out several AI companies' readers by name (among them Google-Extended and ClaudeBot)
  and say `ai-train=no, use=reference`, and Addis Standard refuses automatic readers. They start switched off: ask them for permission before switching them on.
- **What is read is not trusted.** Only https on port 443 and only public addresses, checked at the moment of connecting and again after every redirect. The AI sees
  the stories as data. Sources and links come from the server's records. Numbers, quotations and long copied passages that
  do not fit the sources become warnings for the reviewer. The checks help a person; they do not replace one.
- **Memory.** Addresses of stories stay for good, so nothing is drafted twice. Their texts are deleted after 30 days.
- **One round at a time**, also with several servers, through a row with an end time in `newsroom`. A restart starts no extra round. On Render's free plan the
  server sleeps without visits and does nothing then; a round that is due starts when it wakes.
- **Sources.** News that is not a sample needs at least one source before it can be public. News that was public before this rule can still be edited without one.
- `GET /api/sitemap` lists every public article and video except samples, for the website's sitemap. It may be cached for 5 minutes.

## Prices: currencies, commodities and shares

Once a day the server reads the pages of price outlets, such as the exchange rates of banks (`src/prices/`): currencies and commodities after 9:00 in
Addis Ababa, shares after 17:00. When no outlet could be read, it tries again after an hour. An admin can also start a round at any time, and
manages outlets and items in `/admin/prices`.

- **Nothing is guessed.** Only a table row with the item's code or name counts, with the numbers below its headers. A currency needs buying and selling prices that
  fit together. Cash prices come before transaction prices, and an average or yesterday's price never counts. A price in another unit, on a page that is
  more than 10 days old, or with a date that can be read in two ways is left out, and the item says why. A page without any date counts as today's.
- **The AI only helps out.** It is asked for items that the page names outside a readable table, at most once for each outlet and round. Its number counts only
  when it stands in the page's text right behind the item's name. It uses the newsroom's key, pause and daily limit, and is not asked before the
  time that Google gave after a refusal. Without a key, tables are read all the same.
- **Later tries.** Many banks publish after 9:00. While a bank has no price of today for a visible currency, only its page is read again at 11:00, 13:00, 15:00 and 17:00.
  An outlet of commodities is read again only when it gave nothing at all. Later tries never use the AI, and never replace a price or a message by something worse.
- **What waits for a person.** The first price of an item from an outlet (again after the page, the code or the unit was changed), and a change of more than 10% (currencies) or
  15% (commodities, shares). Everything else goes live by itself. A rejected number is not offered again until the outlet gives another one.
- **What is shown.** The first enabled outlet in the order with a price of the last 3 days, or else the newest price there is. For commodities and shares a typed price
  wins until an outlet has a newer day, so an item that no outlet has keeps it, with its date. Such an item gets no note that it was not found. Deleting an outlet also deletes what it said; switching it off keeps that.
- **Several banks.** `outlets` of the currencies has one entry for each bank with a price of the last 3 days, in the outlets' order. `GET /api/prices` has every bank that is switched on and every visible currency. `GET /api/homepage` has only the banks with `on_home`,
  each with its own currencies. `short_name` is the bank's name in that small place.
- **Currencies of each bank on the homepage** are in `price_home`, at most 5 for each (`PUT /api/admin/prices/sources/:id/home`). A bank made with the form starts with those of the first bank.
  A bank without a page gets a currency when its first price is typed, while there is room. A currency's `onHome` is worked out: chosen at any bank. Sending another value adds it to every bank with room, or removes it everywhere.
  `price_items.on_home` is for commodities and shares. For currencies it only counts while there is no bank at all, and the first bank takes that choice over. Migration 013 gave every bank what the homepage had.
- **Currencies by hand** belong to a bank: `sourceId`, or the `sourceName` compared with the names and short names of the banks. An unknown name makes a new bank without a page,
  which is never read. A typed price takes the place of what was read that day, and another reading of that day does not change it. A newer day does.
  Migration 012 moved the older typed prices of currencies to their banks in the same way.
- **By hand.** `POST /api/admin/prices/items` takes the item and, if wanted, its first `price` in one step: both are saved, or neither. An item that is already
  in the list is refused.
- **Outlets** follow the same rules as those of the newsroom: https only, `robots.txt`, no private addresses. "Ethiopian Stock Market" starts switched off: its terms ask
  for permission first. Commodities have no outlet yet.
- **Prices under a label.** A commodity can also stand right under its label, such as "24 Karat (ETB per gram)" and then "18,000.50". The label needs money and amount as in the item's unit. The page's
  heading may complete the name, so an item "Gold 24 Karat" with the unit "birr per gram" is found on a page about gold.
- **Pages with cards.** Besides tables, a page can give each currency a card such as "USD/ETB, Cash, 162.10 / 165.30, Effective date: Dec 25, 2026" (buying / selling), like
  the bank pages `https://exchange.et/banks/<bank>/today`. Their data is under CC BY 4.0, which asks for the credit, so put it in the outlet's name: "Awash Bank, exchange.et".
  Use only these pages: `robots.txt` closes the site's API to automatic readers, and its free plan is not for commercial use.
- **One round at a time**, also with several servers, through a row with an end time in `prices`. Switching automatic reading off ends an automatic round at once.
- The board of figures and the Ankuaru dollar feed (Exchange rates, above) work as before.

## No em dashes

A rule of the owner: no text on any page has an em dash (U+2014, U+2015, or their HTML names). `withoutDashes` in `src/dashes.ts` puts a comma, a hyphen or nothing in its place, whatever fits.
It works in both directions, in `src/http.ts`: `parse` cleans every form before it is checked, and `sendJson` cleans every answer, so texts from before the rule need no migration.
Passwords, emails and tokens are never changed. An address keeps leading to the same page, so one can still contain the sign. Videos from the YouTube feed are cleaned when they are added, and
drafts of the AI before they are stored, there also from an en dash with spaces around it. New answers must go through `json` or `sendJson`, never `res.json`. `test/dashes.test.ts` also reads the sources for the sign.

## Views

`viewCount` is how often a public video was played on our own site and apps, not on YouTube. The app reports a play to
`POST /api/content/<id>/views` (`src/views.ts`), which needs no account.

- The same viewer and video count once in 30 minutes. A viewer is the account, or without one the network address together with the browser's
  description of itself. Many phones share one address on mobile networks, so people with the same phone and browser can count as one:
  the number is a little too low rather than too high. Plays by admins do not count.
- Only the total is stored. Repeats are recognised in the server's memory, by a hash with a key that is new at every start, so nobody can
  see who watched what. After a restart, and between several servers, a repeat can count once more.
- Somebody who wants to can still push the number up, up to the limit of 120 reports a minute for each address. Use it as an indication.

## Limits

Each account: 5 comments, 10 shares, 10 reports, 30 blocks and 60 likes a minute (`migrations/002_app.sql`). Each network address has
wider limits, 300 searches, and 10 shares a minute when logged out (`src/limits.ts`). Those are counted in memory, so with several
servers each counts separately.

## Local only

`scripts/local-only/` holds a one-off import from the old local Supabase database. Nothing else uses it.
