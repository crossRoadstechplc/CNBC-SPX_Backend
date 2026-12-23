// Throwaway Postgres databases in Docker: one for the tests, one for the preview. Tests can never reach any other
// database: the addresses are fixed here, nothing is read from the environment, and requireLocal() is checked again
// before every connection.
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

import { migrate } from '../src/migrations.ts';

const LABEL = 'cnbc-spx-throwaway=1';
interface Throwaway { name: string; port: string }
const TEST: Throwaway = { name: 'cnbc-spx-test-db', port: '55432' };
export const PREVIEW: Throwaway = { name: 'cnbc-spx-preview-db', port: '55433' };

export const databaseUrl = ({ port }: Throwaway) => `postgresql://postgres:test@127.0.0.1:${port}/postgres`;
export const TEST_DATABASE_URL = databaseUrl(TEST);

export function requireLocal(url: string, { port: expected } = TEST): string {
  const { hostname, port } = new URL(url);
  if (hostname !== '127.0.0.1' || port !== expected) throw new Error(`This only runs against the throwaway database on 127.0.0.1:${expected}.`);
  return url;
}

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function stopDatabase({ name } = TEST) {
  // The label makes sure that only a container made by this file is removed.
  const ids = docker('ps', '-aq', '--filter', `name=^${name}$`, '--filter', `label=${LABEL}`);
  if (ids) docker('rm', '-f', '-v', ...ids.split(/\s+/));
}

export async function startDatabase(which = TEST) {
  stopDatabase(which);
  const url = databaseUrl(which);
  docker('run', '-d', '--name', which.name, '--label', LABEL, '-p', `127.0.0.1:${which.port}:5432`, '-e', 'POSTGRES_PASSWORD=test',
    '--tmpfs', '/var/lib/postgresql', 'postgres:18', '-c', 'fsync=off', '-c', 'max_connections=200', '-c', 'timezone=Asia/Tokyo');
  for (let attempt = 0; ; attempt++) {
    const client = new pg.Client(requireLocal(url, which));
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
  await migrate(requireLocal(url, which));
}
