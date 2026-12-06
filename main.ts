import { randomUUID } from 'node:crypto';
import { db } from './src/db';
import { correctLink, runAutoMatching } from './src/matcher';

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'correct' && args.length === 5) {
    console.log(await correctLink(args[1], args[2], args[3], args[4]));
  } else if (args.length <= 1 && args[0] !== 'correct') {
    const run = randomUUID();
    console.log(`Starting run ${run}`);
    const count = await runAutoMatching(args[0] ?? '900997767', run);
    console.log(`Matched ${count} new transactions (run ${run})`);
  } else {
    throw new Error('Usage: npm start -- [SIREN] | correct SIREN RUN TRANSACTION INVOICE');
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.end());
