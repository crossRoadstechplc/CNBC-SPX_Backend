// A throwaway Postgres in Docker. Tests can never reach any other database: the address is fixed here, nothing is
// read from the environment, and requireLocal() is checked again before every connection.
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

import { migrate } from '../src/migrations.ts';

const NAME = 'cnbc-spx-test-db';
const LABEL = 'cnbc-spx-throwaway=1';
export const TEST_DATABASE_URL = 'postgresql://postgres:test@127.0.0.1:55432/postgres';

export function requireLocal(url: string): string {
  const { hostname, port } = new URL(url);
  if (hostname !== '127.0.0.1' || port !== '55432') throw new Error('Tests only run against the throwaway database on 127.0.0.1:55432.');
  return url;
}

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function stopDatabase() {
  // The label makes sure that only a container made by these tests is removed.
  const ids = docker('ps', '-aq', '--filter', `name=^${NAME}$`, '--filter', `label=${LABEL}`);
  if (ids) docker('rm', '-f', '-v', ...ids.split(/\s+/));
}

export async function startDatabase() {
  stopDatabase();
  docker('run', '-d', '--name', NAME, '--label', LABEL, '-p', '127.0.0.1:55432:5432', '-e', 'POSTGRES_PASSWORD=test',
    '--tmpfs', '/var/lib/postgresql', 'postgres:18', '-c', 'fsync=off', '-c', 'max_connections=200', '-c', 'timezone=Asia/Tokyo');
  for (let attempt = 0; ; attempt++) {
    const client = new pg.Client(requireLocal(TEST_DATABASE_URL));
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('select 1');
      await client.end();
      break;
    } catch (error) {
      if (attempt > 60) throw error;
      await sleep(500);
    }
  }
  await sleep(1000); // The image restarts Postgres once while setting up.
  await migrate(requireLocal(TEST_DATABASE_URL));
}
