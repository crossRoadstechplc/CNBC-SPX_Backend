import { createApp } from './app.ts';
import { loadConfig, type Config } from './config.ts';
import { createPool } from './db.ts';
import { startSuperAdmins } from './members.ts';
import { pendingMigrations } from './migrations.ts';
import { createNewsroom } from './newsroom/newsroom.ts';
import { createPrices } from './prices/prices.ts';
import { createRates } from './rates.ts';
import { createYouTubeFeed } from './youtube-feed.ts';

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  stop((error as Error).message);
}

const db = createPool(config.databaseUrl);
const pending = await pendingMigrations(db).catch((error: Error) => stop(`The database cannot be reached: ${error.message}`));
if (pending.length) stop(`The database is missing ${pending.join(', ')}. Run "npm run migrate" first.`);

// Before the first request, so that nobody keeps a role that was taken off the list.
await startSuperAdmins(config, db);
const rates = createRates(config, db);
const youtubeFeed = createYouTubeFeed(config, db);
const newsroom = createNewsroom(config, db);
const prices = createPrices(config, db, newsroom.ai);
const app = await createApp(config, db, { rates, youtubeFeed, newsroom, prices });
const server = app.listen(config.port, '0.0.0.0', (error) => {
  if (error) stop(`Could not listen on port ${config.port}: ${error.message}`);
  console.log(`API ready on port ${config.port} (public address ${config.apiUrl}, ${config.sessionTransport} sessions, `
    + `Google ${config.google ? 'on' : 'off'}, exchange rates ${config.ratesUrl ? 'on' : 'off'}, new YouTube videos ${config.youtubeNewVideos}, article drafts ${config.geminiApiKey ? `with ${config.aiModel}` : 'off'}, uploads ${config.s3 ? 'to S3' : config.production ? 'off' : 'to local disk'}).`);
  rates.start();
  youtubeFeed.start();
  newsroom.start();
  prices.start();
});
// Long enough for a 500 MB upload on a slow line. Stalled uploads are cut off much earlier (admin.ts).
server.requestTimeout = 2 * 60 * 60 * 1000;

let stopping = false;
function shutDown(signal: string) {
  if (stopping) return;
  stopping = true;
  rates.stop();
  youtubeFeed.stop();
  const roundsStopped = Promise.all([newsroom.stop(), prices.stop()]).catch(() => {});
  console.log(`${signal}: finishing open requests.`);
  // Hosts usually allow 30 seconds before they end the process by force.
  setTimeout(() => {
    console.error('Some requests did not finish in time.');
    process.exit(1);
  }, 25_000).unref();
  server.close(async () => {
    await roundsStopped;
    await db.end().catch(() => {});
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on('SIGTERM', () => shutDown('SIGTERM'));
process.on('SIGINT', () => shutDown('SIGINT'));
