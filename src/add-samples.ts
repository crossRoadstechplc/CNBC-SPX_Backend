import { createPool } from './db.ts';
import { pendingMigrations } from './migrations.ts';
import { addSamples } from './samples/add.ts';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const url = process.env.DATABASE_URL;
if (!url || args.some((a) => a !== '--dry-run')) {
  console.error('Usage: npm run add-samples [-- --dry-run]   (DATABASE_URL must be set)');
  process.exit(1);
}

const db = createPool(url);
try {
  const pending = await pendingMigrations(db);
  if (pending.length) throw new Error(`the database is missing ${pending.join(', ')}. Deploy the new API first; it adds them when it starts.`);
  const { added, alreadyThere, topicsWithNewFigures, fillsTodayInFive, videoTopics } = await addSamples(db, { dryRun });
  console.log(dryRun ? 'Dry run: nothing was changed. A real run would do this:' : 'Done:');
  console.log(`- Samples added: ${added.articles} articles, ${added.terms} words, ${added.figures} figures, ${added.writers} writers. Already there: ${alreadyThere}.`);
  console.log(`- Topics that show sample figures now, because they had none: ${topicsWithNewFigures.join(', ') || 'none'}.`);
  console.log(`- "Today in five" on the homepage, if it was empty: ${fillsTodayInFive ? 'filled with sample articles' : 'not changed'}.`);
  console.log(`- Real videos that get a topic, because they had none: ${videoTopics.length}.`);
  for (const { id, topic, title } of videoTopics) console.log(`    ${topic.padEnd(10)}  ${title}  (${id})`);
} catch (error) {
  console.error('Nothing was changed:', (error as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
