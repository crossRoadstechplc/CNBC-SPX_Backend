import { migrate } from './migrations.ts';

// Migrations need the direct address; Neon's pooled one is for the running server.
const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL_UNPOOLED or DATABASE_URL is missing.');
  process.exit(1);
}
try {
  const done = await migrate(url);
  console.log(done.length ? `Applied: ${done.join(', ')}` : 'The database is up to date.');
} catch (error) {
  console.error('Migration failed, nothing was changed:', (error as Error).message);
  process.exit(1);
}
