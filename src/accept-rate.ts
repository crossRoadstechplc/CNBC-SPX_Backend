// For a real, large change of the official rate, which the server does not publish by itself.
import { loadRatesUrl } from './config.ts';
import { createPool } from './db.ts';
import { createRates } from './rates.ts';

const yes = process.argv.includes('--yes');
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Usage: npm run accept-rate [-- --yes]   (DATABASE_URL must be set)');
  process.exit(1);
}
const db = createPool(url);
try {
  const { problem } = await createRates({ ratesUrl: loadRatesUrl(process.env.RATES_URL) }, db).refresh({ acceptJump: yes });
  console.log(problem ?? 'The official rate and the bank rates are up to date.');
  if (problem && !yes) console.log('If the new official rate is right, run: npm run accept-rate -- --yes');
  if (yes) console.log('Now press refresh for the exchange rates in the CMS, so that the running server knows.');
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
