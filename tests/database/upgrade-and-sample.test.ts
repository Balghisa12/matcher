import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { database, connection, fixture, id, run } from './fixture';

it('upgrades a populated starter schema atomically and preserves a manual claim', async () => {
  const legacy = new Client({ ...connection, database });
  const initialSql = readFileSync('migrations/20260101000000_initial_schema.sql','utf8');
  const upgradeSql = readFileSync('migrations/20260102000000_matching_types.sql','utf8');
  await legacy.connect();
  try {
    await legacy.query('create schema legacy; set search_path = legacy');
    await legacy.query(initialSql);
    await legacy.query(`insert into transaction (id, amount, matched_invoice_id)
                        values ($1, -82.94, $2)`,[id(21),id(11)]);
    await legacy.query(`insert into buying_invoice (id, tax_free_total, vat_amount, due_date)
                        values ($1, 262144.01, null, '2026-02-31')`,[id(11)]);
    await expect(legacy.query(upgradeSql)).rejects.toThrow(/Reconcile buying_invoice.tax_free_total/);
    await legacy.query('rollback');
    await legacy.query('update buying_invoice set tax_free_total=82.94');
    await expect(legacy.query(upgradeSql)).rejects.toThrow(/invalid ISO date/);
    await legacy.query('rollback');
    expect((await legacy.query('select pg_typeof(amount)::text as type from transaction')).rows)
      .toEqual([{type:'real'}]);

    await legacy.query("update buying_invoice set due_date='2026-01-15'");
    await legacy.query(upgradeSql);
    const result = await legacy.query(`
      select t.matched_invoice_id, t.amount, i.tax_free_total, i.vat_amount,
             i.due_date::text, pg_typeof(i.due_date)::text as date_type
      from transaction t join buying_invoice i on i.id=t.matched_invoice_id`);
    expect(result.rows).toEqual([{ matched_invoice_id: id(11), amount: '-82.94',
      tax_free_total: '82.94', vat_amount: null, due_date: '2026-01-15', date_type: 'date' }]);
  } finally { await legacy.end(); }
});

it('reproduces the published sample assignments and automatic journal for both companies', async () => {
  await fixture.query('truncate transaction, account, company, buying_invoice');
  await fixture.query(readFileSync('seeds/seed.sql','utf8'));
  await fixture.query('analyze transaction, account, company, buying_invoice');
  expect((await run()).stdout).toMatch(/Matched 29\b/);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  for (let i=0; i<2; i++) expect((await run('UTC','812345678')).stdout).toMatch(/Matched 0\b/);
  const links = await fixture.query({rowMode:'array', text:`select a.company_id,t.id,t.matched_invoice_id
    from transaction t join account a on a.id=t.account_id where matched_invoice_id is not null order by 1,2`});
  const journal = await fixture.query({rowMode:'array', text:`select r.company_id,l.transaction_id,
    l.invoice_id,l.reason,l.previous_invoice_id,l.corrected_at from match_link l
    join match_run r on r.id=l.run_id order by 1,2`});
  expect([...links.rows,...journal.rows].map(row => row.join('|')).join('\n')+'\n')
    .toBe(readFileSync('tests/database/sample-assignments.txt','utf8'));
}, 15000);
