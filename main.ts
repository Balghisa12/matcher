import { db } from './src/db';
import { runAutoMatching } from './src/matcher';

async function main() {
  const count = await runAutoMatching(process.argv[2] ?? '900997767');
  console.log(`Matched ${count} new transactions`);
  await db.end();
}

main().catch(async (e) => {
  console.error(e);
  await db.end();
  process.exit(1);
});
