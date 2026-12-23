// ONE-OFF, LOCAL ONLY. Copies the content items from the old Supabase database on this computer to Neon.
// Not needed to build, test or run the API; it can go when the old database does.
//   node --env-file=.env scripts/local-only/import-from-supabase.ts
// Can be run again: items already in Neon are never changed, and items deleted there after an import stay deleted.
// Likes, comments and accounts are not copied, so the counters start at 0.
import pg from 'pg';

import { connectionConfig } from '../../src/db.ts';

const SOURCE = 'postgresql://postgres:postgres@127.0.0.1:55322/postgres'; // The local stack's fixed, public default.
const target = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!target) throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL is missing.');

const COLUMNS = ['id', 'title', 'caption', 'synopsis', 'transcript', 'source', 'youtube_id', 'video_path', 'visibility', 'created_at', 'published_at'];
// As text, so dates keep every digit.
const read = `select ${COLUMNS.map((c) => `content.${c}::text as ${c}`).join(', ')} from public.content order by content.created_at, content.id`;

const from = new pg.Client(SOURCE);
const to = new pg.Client(connectionConfig(target));
await Promise.all([from.connect(), to.connect()]);
try {
  for (const client of [from, to]) await client.query("set time zone 'UTC'");
  await from.query('begin read only');
  const { rows: items } = await from.query(read);
  await from.query('commit');

  await to.query('begin');
  await to.query('create table if not exists private.imported_content (id uuid primary key)');
  let added = 0;
  for (const item of items) {
    const { rowCount: isNew } = await to.query('insert into private.imported_content (id) values ($1) on conflict do nothing', [item.id]);
    if (!isNew) continue;
    const { rowCount } = await to.query(
      `insert into public.content (${COLUMNS.join(', ')}) values (${COLUMNS.map((_, i) => `$${i + 1}`).join(', ')}) on conflict (id) do nothing`,
      COLUMNS.map((c) => item[c]));
    added += rowCount ?? 0;
  }
  await to.query('commit');

  const { rows: now } = await to.query(read);
  const same = (id: string) => JSON.stringify(now.find((n) => n.id === id)) === JSON.stringify(items.find((i) => i.id === id));
  const present = items.filter((i) => now.some((n) => n.id === i.id));
  console.log(`${items.length} items in Supabase; ${added} added now; ${present.length} are in Neon, ${present.filter((i) => same(i.id)).length} of them identical.`);
  for (const item of items.filter((i) => i.source === 'upload')) console.log(`Video file to copy by hand: ${item.video_path} (item ${item.id})`);
} catch (error) {
  await to.query('rollback').catch(() => {});
  throw error;
} finally {
  await Promise.all([from.end(), to.end()]);
}
