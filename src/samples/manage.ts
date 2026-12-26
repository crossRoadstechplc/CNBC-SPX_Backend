// Items marked as a sample. Everything here goes by the is_sample mark, which editors can also set or remove themselves.
import { transaction, type Db } from '../db.ts';

const TABLES = ['content', 'figures', 'terms', 'writers'] as const;

export async function countSamples(db: Db): Promise<number> {
  const { rows: [row] } = await db.query(
    `select (${TABLES.map((t) => `(select count(*) from ${t} where is_sample)`).join(' + ')})::integer as total`);
  return row.total;
}

/**
 * All or nothing. Real items that used a sample stay, without it. The homepage needs no change: it skips what is gone
 * and shows the newest real items instead. Returns the uploaded files that are no longer used.
 */
export async function deleteSamples(db: Db): Promise<{ deleted: number; files: string[] }> {
  return transaction(db, async (client) => {
    let deleted = 0;
    const files: string[] = [];
    for (const table of TABLES) {
      const { rows } = await client.query(
        `delete from ${table} where is_sample returning ${table === 'content' ? 'video_path' : 'null as video_path'}`);
      deleted += rows.length;
      files.push(...rows.map((r) => r.video_path).filter((f) => f !== null));
    }
    return { deleted, files };
  });
}
