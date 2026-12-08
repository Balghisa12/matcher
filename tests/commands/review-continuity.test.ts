import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { bill, database, fixture, id, links, payment, writeCount } from '../database/fixture';

const siren = '900997767';
function cli(cwd: string, ...args: string[]) {
  return execFileSync(process.execPath, ['--import', 'tsx', 'main.ts', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, PGDATABASE: database },
  }).trim();
}

type Group = { payment: { id: string }, revision: string, choices: { id: string, invoice: string }[] };
function list(cwd: string): Group[] {
  return JSON.parse(cli(cwd, 'review', siren));
}
async function savedDecisions() {
  return (await fixture.query(`select id, transaction_id, invoice_id, revision, state, decided_by, decided_at::text
    from invoice_suggestion where decided_at is not null order by transaction_id`)).rows;
}
async function journal() {
  return (await fixture.query('select * from match_link order by transaction_id')).rows;
}

it('retains saved decisions and rechecks pending evidence across CLI sessions', async () => {
  const current = process.cwd();
  const previous = process.env.MATCHER_BASE_CHECKOUT ?? current;
  // Each pair fits just one payment. A fifth payment has an unambiguous automatic link.
  for (const n of [1, 2, 3, 4]) {
    await bill(10*n, n); await bill(10*n+1, n); await payment(100+n, -n);
  }
  await bill(50, 5); await payment(105, -5);
  await fixture.query("insert into company values ($1,'123456789','Other')", [id(6)]);
  expect(cli(previous, siren)).toMatch(/Matched 1\b/);
  const [pending, dismissed, confirmed, stale] = list(previous);
  expect(cli(previous, 'dismiss', siren, dismissed.choices[0].id, dismissed.revision)).toBe('Suggestion dismissed');
  expect(cli(previous, 'confirm', siren, confirmed.choices[0].id, confirmed.revision)).toBe('Suggestion confirmed');
  const before = { groups: list(previous), decisions: await savedDecisions(), links: await links(), journal: await journal() };
  expect(before.decisions).toHaveLength(2);
  expect(before.journal).toHaveLength(1);
  expect(before.links).toEqual([null, null, id(30), null, id(50)]);

  expect(list(current)).toEqual(before.groups);
  expect(cli(current, 'confirm', '123456789', pending.choices[0].id, pending.revision)).toBe('Unknown suggestion for this company');
  const decision = () => cli(current, 'confirm', siren, pending.choices[0].id, pending.revision);
  const writes = await writeCount();
  expect(decision()).toBe('Suggestion confirmed');
  expect(decision()).toBe('Suggestion is confirmed');
  expect(await writeCount()).toBe(writes + 1);
  // A manual assignment and removal leave the displayed pointer empty but advance its version.
  await fixture.query('update transaction set matched_invoice_id=$1 where id=$2', [id(40), stale.payment.id]);
  await fixture.query('update transaction set matched_invoice_id=null where id=$1', [stale.payment.id]);
  expect(cli(current, 'confirm', siren, stale.choices[0].id, stale.revision)).toContain('Evidence changed');
  expect(cli(current, siren)).toMatch(/Matched 0\b/);
  const after = await savedDecisions();
  expect(after.slice(1)).toEqual(before.decisions);
  expect(after[0]).toMatchObject({ id: pending.choices[0].id, revision: pending.revision,
    state: 'confirmed', decided_by: before.decisions[0].decided_by, decided_at: expect.any(String) });
  expect(await links()).toEqual([id(10), null, id(30), null, id(50)]);
  expect(await journal()).toEqual(before.journal);
  if (process.env.MATCHER_BASE_CHECKOUT) console.log(JSON.stringify({ before, after }));
}, 20000);
