import pg from 'pg';

export type Db = pg.Pool;

export function connectionConfig(url: string): pg.ClientConfig {
  // `require` currently means full certificate checks in pg, but a later version will weaken it. Say what we mean.
  return { connectionString: url.replace('sslmode=require', 'sslmode=verify-full'), connectionTimeoutMillis: 15_000 };
}

export function createPool(url: string): Db {
  // query_timeout is enforced here, not by the server: Neon's pooled address refuses session settings.
  const pool = new pg.Pool({ ...connectionConfig(url), max: 10, idleTimeoutMillis: 30_000, query_timeout: 20_000 });
  // An idle connection can be closed by the server at any time. The pool replaces it.
  pool.on('error', (error) => console.error('Idle database connection closed:', error.message));
  return pool;
}

/** Full precision, unlike a JavaScript Date. Page cursors depend on it. */
export const isoTime = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function transaction<T>(db: Db, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let failure: Error | undefined;
  try {
    await client.query('begin');
    const result = await run(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch((e: Error) => { failure = e; });
    throw error;
  } finally {
    client.release(failure);
  }
}
