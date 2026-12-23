import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

import { connectionConfig, type Db } from './db.ts';

// The same relative place from src/ and dist/.
const FOLDER = new URL('../migrations/', import.meta.url);

async function readMigrations() {
  const names = (await readdir(FOLDER)).filter((n) => /^\d{3}_\w+\.sql$/.test(n)).sort();
  return Promise.all(names.map(async (name) => {
    // Git may change line endings between Windows and Linux; that is not a change to the migration.
    const sql = (await readFile(new URL(name, FOLDER), 'utf8')).replaceAll('\r\n', '\n');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));
}

/** Applies what is missing, all or nothing. Safe to run again, and by several servers at once. */
export async function migrate(databaseUrl: string): Promise<string[]> {
  const files = await readMigrations();
  const client = new pg.Client(connectionConfig(databaseUrl));
  await client.connect();
  try {
    await client.query('begin');
    await client.query("select pg_advisory_xact_lock(hashtext('cnbc-spx-migrations'))");
    await client.query(`create table if not exists schema_migrations (
      name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    const { rows } = await client.query<{ name: string; checksum: string }>('select name, checksum from schema_migrations');
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));
    const done: string[] = [];
    for (const { name, sql, checksum } of files) {
      const before = applied.get(name);
      if (before === checksum) continue;
      if (before) throw new Error(`${name} was changed after it was applied. Add a new migration instead.`);
      await client.query(sql);
      await client.query('insert into schema_migrations (name, checksum) values ($1, $2)', [name, checksum]);
      done.push(name);
    }
    await client.query('commit');
    return done;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

export async function pendingMigrations(db: Db): Promise<string[]> {
  const files = await readMigrations();
  const { rows: [table] } = await db.query("select to_regclass('public.schema_migrations') is not null as there");
  if (!table.there) return files.map((f) => f.name);
  const { rows } = await db.query<{ name: string }>('select name from schema_migrations');
  return files.map((f) => f.name).filter((name) => !rows.some((r) => r.name === name));
}
