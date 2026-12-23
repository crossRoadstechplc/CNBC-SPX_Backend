import { spawn } from 'node:child_process';

import { startDatabase, stopDatabase } from './database.ts';

const env = { ...process.env };
// Nothing from a real setup may leak into the tests.
for (const name of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'RENDER', 'RENDER_EXTERNAL_URL', 'NODE_ENV']) delete env[name];

let code = 1;
try {
  await startDatabase();
  code = await new Promise<number>((resolve) => {
    const files = process.argv.slice(2);
    spawn(process.execPath, ['--test', '--test-concurrency=4', ...(files.length ? files : ['test/*.test.ts'])], { env, stdio: 'inherit' })
      .on('exit', (exit) => resolve(exit ?? 1));
  });
} finally {
  stopDatabase();
}
process.exit(code);
