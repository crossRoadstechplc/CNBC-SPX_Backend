// The outlets: finding out how each can be read, and remembering the stories that were seen.
import type { Db } from '../db.ts';
import { feedLinks, headlineLinks, readFeed, readStory, sameSite, type Entry } from './html.ts';
import { Problem, type Web } from './web.ts';

/** The time frames of a round, in hours, and how many stories the AI may look at in each. */
const MOST_ITEMS = { 24: 60, 36: 90, 72: 120 } as const;
export type Hours = keyof typeof MOST_ITEMS;
const HOUR_MS = 3_600_000;
/** Everything that some round could still want is remembered when it is seen. */
const KEEP_MS = 72 * HOUR_MS;
/** When a story appeared, as far as we know. A date in the future cannot make it newer than the moment it was seen. */
const APPEARED = 'least(i.published_at, i.seen_at)';

export interface Outlet { id: string; name: string; url: string; read_by: 'feed' | 'page' | null; feed_url: string | null }
interface Reading { readBy: 'feed' | 'page'; feedUrl: string | null; entries: Entry[] }

/** Stories may only be on the outlet's own website, or the one its feed is on (Fana's moved). */
const own = (entries: Entry[], ...sites: URL[]) => entries.filter((e) => sites.some((s) => sameSite(new URL(e.url), s)));

async function tryFeed(web: Web, address: string, outlet: URL, signal: AbortSignal): Promise<Reading | null> {
  const page = await web(address, signal);
  const entries = readFeed(page.text, page.url);
  const mine = entries && own(entries, outlet, page.url);
  return mine?.length ? { readBy: 'feed', feedUrl: page.url.href, entries: mine } : null;
}

/** Finds the feed of an address that an admin entered, or else the headlines on that page. */
export async function lookAt(web: Web, address: string, signal: AbortSignal): Promise<Reading> {
  const start = new URL(address);
  let page: { url: URL; text: string } | null = null;
  let failure: Problem | null = null;
  try {
    page = await web(start, signal);
    const entries = readFeed(page.text, page.url);
    if (entries) {
      const mine = own(entries, start, page.url);
      if (!mine.length) throw new Problem('This feed has no stories of this website.', true);
      return { readBy: 'feed', feedUrl: page.url.href, entries: mine };
    }
  } catch (error) {
    // Some websites have a broken page and a working feed. A website that says no is left alone.
    if (!(error instanceof Problem) || error.refused) throw error;
    failure = error;
  }
  const at = page?.url ?? start;
  const under = at.href.replace(/[?#].*$/, '').replace(/\/$/, '');
  const named = page ? feedLinks(page.text, at) : [];
  // The feed of the section that was entered is better than that of the whole website.
  const inSection = named.filter((f) => f.startsWith(`${under}/`));
  const candidates = [...new Set([...inSection, `${under}/feed/`, ...named, `${at.origin}/feed/`])].slice(0, 5);
  for (const candidate of candidates) {
    try {
      const found = await tryFeed(web, candidate, start, signal);
      if (found) return found;
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
    }
  }
  if (failure) throw failure;
  const entries = headlineLinks(page!.text, at);
  if (entries.length < 3) throw new Problem('No news feed and no list of stories was found at this address.');
  return { readBy: 'page', feedUrl: null, entries };
}

async function readAgain(web: Web, outlet: Outlet, signal: AbortSignal): Promise<Reading> {
  if (outlet.read_by === 'feed' && outlet.feed_url) {
    try {
      const found = await tryFeed(web, outlet.feed_url, new URL(outlet.url), signal);
      if (found) return found;
    } catch (error) {
      if (!(error instanceof Problem) || error.refused) throw error;
      // The feed may have moved. If the website is simply away, the next look says so.
    }
  }
  return lookAt(web, outlet.url, signal);
}

/**
 * Reads one outlet, remembers its new stories and notes how it went. Problems with the website end in its row and are returned.
 * Stories without a date cannot be told from old ones, so those that are there at the first reading only count as seen.
 */
export async function readOutlet(db: Db, web: Web, outlet: Outlet, signal: AbortSignal): Promise<string | null> {
  try {
    const { readBy, feedUrl, entries } = await readAgain(web, outlet, signal);
    const first = outlet.read_by === null;
    const now = Date.now();
    const seen = entries.filter((e) => e.published === null || (e.published > now - KEEP_MS && e.published < now + 86_400_000));
    if (seen.length) {
      await db.query(
        `insert into news_items (outlet_id, url, title, text, published_at, status, maybe_old)
         select $1, x.url, x.title, x.text, x.published, case when x.published is null and $6 then 'skipped' else 'new' end, x.published is null and $6
         from unnest($2::text[], $3::text[], $4::text[], $5::timestamptz[]) as x (url, title, text, published)
         on conflict (url) do nothing`,
        [outlet.id, seen.map((e) => e.url), seen.map((e) => e.title), seen.map((e) => e.text.slice(0, 60_000)), seen.map((e) => (e.published === null ? null : new Date(Math.min(e.published, now)))), first]);
    }
    await db.query(
      `update news_outlets set read_by = $2, feed_url = $3, last_checked_at = now(), last_success_at = now(), problem = null where id = $1 and url = $4`,
      [outlet.id, readBy, feedUrl, outlet.url]);
    return null;
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    await db.query('update news_outlets set last_checked_at = now(), problem = $2 where id = $1 and url = $3', [outlet.id, error.message, outlet.url]);
    return error.message;
  }
}

export interface Item { id: string; outlet_id: string; outlet: string; outlet_url: string; url: string; title: string; text: string; published_at: Date | null; seen_at: Date; maybe_old: boolean }

/**
 * The stories of a time frame that may become a draft, newest first. With `again` also those that an earlier round did not choose,
 * after the new ones. When there are too many, every outlet gives its newest, so that a busy one does not push out the others.
 */
export const freshItems = async (db: Db, hours: Hours, again: boolean): Promise<Item[]> => (await db.query<Item>(
  `select id, outlet_id, outlet, outlet_url, url, title, text, published_at, seen_at, maybe_old from (
     select i.*, o.name as outlet, o.url as outlet_url, ${APPEARED} as appeared,
       row_number() over (partition by i.outlet_id order by i.status, ${APPEARED} desc, i.id) as turn
     from news_items i join news_outlets o on o.id = i.outlet_id and o.enabled
     where i.status in ('new', 'skipped') and (i.status = 'new' or $2) and ${APPEARED} > now() - $1 * interval '1 hour'
     order by turn, appeared desc limit $3) as chosen
   order by appeared desc, id`, [hours, again, MOST_ITEMS[hours]])).rows;

/** Texts of outlets and notes about finished drafts are kept only as long as somebody may need them. */
export async function forgetOldTexts(db: Db) {
  await db.query(`update news_items set text = '' where text <> '' and seen_at < now() - interval '30 days'`);
  await db.query(
    `delete from draft_notes n using content k where k.id = n.article_id and not k.awaiting_review and n.created_at < now() - interval '30 days'`);
}

/** Long enough to be the whole story and not only its beginning. */
const WHOLE = 1200;

/** Fetches the whole story when the feed had only its beginning. Returns null when its page shows that it is older than the time frame, or may be. */
export async function completeItem(db: Db, web: Web, found: Item, hours: Hours, signal: AbortSignal): Promise<Item | null> {
  const item = await readWhole(db, web, found, signal);
  if (item.published_at === null) return item.maybe_old ? null : item;
  return item.published_at.getTime() > Date.now() - hours * HOUR_MS ? item : null;
}

async function readWhole(db: Db, web: Web, item: Item, signal: AbortSignal): Promise<Item> {
  if (item.text.length >= WHOLE && !(item.maybe_old && item.published_at === null)) return item;
  const problem = (text: string) => db.query('update news_outlets set problem = $2 where id = $1', [item.outlet_id, `Some stories could not be read. ${text}`]);
  try {
    const page = await web(item.url, signal);
    if (!sameSite(page.url, new URL(item.url)) && !sameSite(page.url, new URL(item.outlet_url))) return item;
    const story = readStory(page.text);
    const published_at = item.published_at ?? (story.published === null ? null : new Date(Math.min(story.published, item.seen_at.getTime())));
    if (story.forSubscribers) {
      await problem('They are only for subscribers.');
      return { ...item, published_at };
    }
    const text = (story.text.length > item.text.length ? story.text : item.text).slice(0, 60_000);
    await db.query('update news_items set text = $2, published_at = $3 where id = $1', [item.id, text, published_at]);
    return { ...item, text, published_at };
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    await problem(error.message);
    return item;
  }
}
