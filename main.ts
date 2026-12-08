import { randomUUID } from 'node:crypto';
import { db } from './src/postgres/pool';
import { correctLink } from './src/commands/correct-assignment';
import { runAutoMatching } from './src/commands/match-payments';
import { decideSuggestion, listSuggestions } from './src/commands/review-suggestions';

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'review' && args.length === 2) {
    console.log(JSON.stringify(await listSuggestions(args[1]), null, 2));
  } else if ((args[0] === 'confirm' || args[0] === 'dismiss') && args.length === 4) {
    console.log(await decideSuggestion(args[0], args[1], args[2], args[3]));
  } else if (args[0] === 'correct' && args.length === 5) {
    console.log(await correctLink(args[1], args[2], args[3], args[4]));
  } else if (args.length <= 1 && !['correct','review','confirm','dismiss'].includes(args[0])) {
    const run = randomUUID();
    console.log(`Starting run ${run}`);
    const count = await runAutoMatching(args[0] ?? '900997767', run);
    console.log(`Matched ${count} new transactions (run ${run})`);
  } else {
    throw new Error('Usage: npm start -- [SIREN] | correct SIREN RUN TRANSACTION INVOICE | review SIREN | confirm/dismiss SIREN ID REVISION');
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.end());
