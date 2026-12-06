import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { beforeAll, afterAll, beforeEach, expect, it } from 'vitest';

const database = 'matcher_test_' + randomUUID().replaceAll('-', '');
const connection = {
  host: process.env.PGHOST ?? 'localhost', port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres', password: process.env.PGPASSWORD ?? 'postgres',
};
const admin = new Client({ ...connection, database: 'postgres' });
const fixture = new Client({ ...connection, database });
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const run = (tz = 'UTC', siren = '900997767') => promisify(execFile)('npm', ['start','--',siren], {
  env: { ...process.env, PGDATABASE: database, TZ: tz, PGOPTIONS: '-c timezone=' + tz, PGAPPNAME: database },
  timeout: 10000,
});

beforeAll(async () => {
  await admin.connect();
  await admin.query('create database ' + database);
  await fixture.connect();
  for (const file of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) {
    await fixture.query(readFileSync('migrations/' + file, 'utf8'));
  }
  await fixture.query(`create table writes (invoice uuid);
    create function audit_link() returns trigger language plpgsql as $$
    begin insert into writes values (new.matched_invoice_id); return new; end $$;
    create trigger audit after update of matched_invoice_id on transaction
    for each row execute function audit_link()`);
});
afterAll(async () => {
  await fixture.end();
  await admin.query('drop database if exists ' + database);
  await admin.end();
});
beforeEach(async () => {
  await fixture.query('truncate writes, transaction, account, company, buying_invoice');
  await fixture.query("insert into company values ($1,'900997767','Company')",[id(1)]);
  await fixture.query('insert into account values ($1,$2,null)',[id(2),id(1)]);
});
async function bill(n: number, amount: number, number = 'A-' + n, supplier: string | null = 'SFR', due = '2026-01-15') {
  await fixture.query("insert into buying_invoice values ($1,$2,$3,$4,$5,0,$6,'ToPay',null)",
    [id(n),id(1),supplier,number,amount,due]);
}
async function payment(n: number, amount: number, label: string | null = 'SFR', reference: string | null = null, manual: number | null = null) {
  await fixture.query("insert into transaction values ($1,$2,$3,$4,$5,$6,'Booked','2026-01-15',$7,null)",
    [id(n),id(2),'BNK-'+n,amount,label,reference,manual && id(manual)]);
}
async function links() {
  return (await fixture.query('select matched_invoice_id from transaction order by id')).rows.map(r => r.matched_invoice_id);
}
async function writeCount() {
  return (await fixture.query('select count(*)::int as n from writes')).rows[0].n;
}

it('links only the eligible debit and performs no repeat writes', async () => {
  await bill(11,10); await bill(12,20); await bill(13,30); await bill(14,40);
  await payment(21,-10); await payment(22,20); await payment(23,-30,'SFR',null,14);
  const first = await run();
  expect.soft(await links()).toEqual([id(11),null,id(14)]);
  expect.soft(first.stdout).toMatch(/Matched 1\b/);
  expect.soft(await writeCount()).toBe(1);
  expect.soft((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await writeCount()).toBe(1);
});

it('preserves the invoice chosen while the CLI is waiting', async () => {
  await bill(11,10); await bill(12,20); await payment(21,-10);
  await fixture.query('begin');
  await fixture.query('update transaction set matched_invoice_id=$1',[id(12)]);
  const job = run();
  try {
    let blocked = false;
    for (let attempt=0; attempt<100 && !blocked; attempt++) {
      const result = await admin.query('select 1 from pg_stat_activity where application_name=$1 and cardinality(pg_blocking_pids(pid))>0',[database]);
      blocked = result.rowCount === 1;
      if (!blocked) await delay(30);
    }
    expect(blocked).toBe(true);
  } finally { await fixture.query('commit'); }
  expect.soft((await job).stdout).toMatch(/Matched 0\b/);
  expect.soft(await links()).toEqual([id(12)]);
  expect(await writeCount()).toBe(1);
});

it.each(['UTC','Europe/Paris'])('compares cents and calendar boundaries in %s', async tz => {
  const dates = ['2026-01-11','2026-01-12','2026-02-14','2026-02-15'];
  for (const [index, date] of dates.entries()) {
    await bill(11+index, 10+index, 'A-'+index, 'SFR', date);
    await payment(21+index, -(10+index));
  }
  await bill(15,0.10); await payment(25,-0.30);
  await fixture.query('update buying_invoice set vat_amount=0.20 where id=$1',[id(15)]);
  await bill(16,262144.01); await payment(26,-262144.00);
  await bill(17,19); await payment(27,-19);
  await fixture.query('update buying_invoice set vat_amount=null where id=$1',[id(17)]);
  expect((await run(tz)).stdout).toMatch(/Matched 3\b/);
  expect(await links()).toEqual([null,id(12),id(13),null,id(15),null,null]);
});

it('leaves contested bills, ambiguous debits, prior claims and partial payments alone', async () => {
  await bill(11,10); await payment(21,-10); await payment(22,-10);
  await bill(12,20); await bill(13,20,'A-13',null); await payment(23,-20);
  await bill(14,30); await payment(24,-30); await payment(25,-30,'manual',null,14);
  await bill(15,50); await payment(26,-25);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null,null,null,null,id(14),null]);
});

it('vetoes the Onet reference when ToPay leaves only La Poste', async () => {
  await bill(11,82.94,'F-2026-00033','Onet');
  await bill(12,82.94,'F-2026-15623','La Poste');
  await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(11)]);
  await payment(54,-82.94,'VIR ONET PROPRETE F-2026-00033','F-2026-00033');
  await payment(55,-9,'SFR A-001');
  await bill(13,9,'A-001'); await bill(14,18,'A-001');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null,null]);
});

it('isolates both endpoints and rejects absent or ambiguous companies', async () => {
  await fixture.query("insert into company values ($1,'123456789','Other')",[id(3)]);
  await fixture.query('insert into account values ($1,$2,null)',[id(4),id(3)]);
  await bill(11,10); await payment(21,-10); await payment(22,-10);
  await fixture.query('update buying_invoice set company_id=$1',[id(3)]);
  await fixture.query('update transaction set account_id=$1 where id=$2',[id(4),id(22)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  await expect(run('UTC',"' OR 1=1")).rejects.toThrow();
  await fixture.query("update company set siren='900997767'");
  await expect(run()).rejects.toThrow();
  expect(await links()).toEqual([null,null]);
});

it('rolls back a rejected write, then retries once the fault clears', async () => {
  await bill(11,10); await bill(12,20); await payment(21,-10); await payment(22,-20);
  await fixture.query(`alter table transaction add constraint reject_link check (matched_invoice_id <> '${id(12)}')`);
  try {
    await expect(run()).rejects.toThrow(/reject_link/);
    expect(await links()).toEqual([null,null]);
    expect(await writeCount()).toBe(0);
  } finally { await fixture.query('alter table transaction drop constraint reject_link'); }
  expect((await run()).stdout).toMatch(/Matched 2\b/);
  expect(await links()).toEqual([id(11),id(12)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await writeCount()).toBe(2);
});

it('serializes overlapping jobs before either decides', async () => {
  await bill(11,10); await payment(21,-10);
  await fixture.query('begin');
  await fixture.query('lock table transaction in row exclusive mode');
  const jobs = Promise.all([run(),run()]);
  try {
    await expect.poll(async () => (await admin.query(
      'select count(*)::int as n from pg_stat_activity where application_name=$1 and wait_event_type=$2',
      [database,'Lock'])).rows[0].n, { timeout: 3000 }).toBe(2);
  } finally { await fixture.query('commit'); }
  const summaries = (await jobs).map(result => result.stdout.match(/Matched (\d+)/)?.[1]).sort();
  expect(summaries).toEqual(['0','1']);
  expect(await links()).toEqual([id(11)]);
  expect(await writeCount()).toBe(1);
});

it('skips missing dates and evidence, inactive bills and unbooked or deleted debits', async () => {
  for (let n=1; n<=8; n++) {
    await bill(10+n,n);
    await payment(20+n,-n);
  }
  await fixture.query("update transaction set status='Pending' where id=$1",[id(21)]);
  await fixture.query('update transaction set deleted_at=now() where id=$1',[id(22)]);
  await fixture.query('update buying_invoice set deleted_at=now() where id=$1',[id(13)]);
  await fixture.query("update buying_invoice set invoice_status='Pending' where id=$1",[id(14)]);
  await fixture.query('update buying_invoice set due_date=null where id=$1',[id(15)]);
  await fixture.query('update buying_invoice set supplier_name=null where id=$1',[id(16)]);
  await fixture.query('update transaction set label=null where id=$1',[id(27)]);
  await expect(fixture.query("update buying_invoice set due_date='2026-02-31'")).rejects.toThrow();
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([null,null,null,null,null,null,null,id(18)]);
});

it('uses the whole referenced number to choose between two bills, once', async () => {
  await bill(11,120,'A-42'); await bill(12,120,'A-420');
  await payment(21,-120,'SFR A-42','A-42');
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(11)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await writeCount()).toBe(1);
});

it('keeps a debit open when the referenced bill is ineligible', async () => {
  await bill(11,120,'A-42'); await bill(12,120,'A-420');
  await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(11)]);
  await payment(21,-120,'SFR A-42','A-42');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null]);
});

it('ignores identifier case and outer whitespace and vetoes canonical duplicates', async () => {
  await bill(11,120,' A-75\t');
  await payment(21,-120,'SFR a-75',' a-75 ');
  await bill(12,20,'D-001');
  await bill(13,25,' d-001\t');
  await payment(22,-20,'SFR D-001','D-001');
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(11),null]);
});

it('abstains when a referenced payment shares even an alternative bill', async () => {
  await bill(11,120,'A-42','SFR','2026-01-12');
  await bill(12,120,'A-420','SFR','2026-02-14');
  await payment(21,-120,'SFR A-42','A-42'); await payment(22,-120);
  await fixture.query("update transaction set date='2026-02-14' where id=$1",[id(22)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null,null]);
});

it('requires a verifiable supplier and numbered alternatives to break a tie', async () => {
  await bill(11,120,'A-42'); await bill(12,120,'');
  await payment(21,-120,'SFR A-42','A-42');
  await bill(13,80,'A-75'); await payment(22,-80,'A-75','A-75');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null,null]);
});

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

it('requires a reference when a Paid SFR bill also fits the debit', async () => {
  await bill(11,29.99,'SFR-0126','SFR','2026-01-13');
  await bill(12,29.99,'SFR-0226','SFR','2026-02-12');
  await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(11)]);
  await payment(21,-29.99,'PRLV SEPA SFR');
  await fixture.query("update transaction set date='2026-01-14' where id=$1",[id(21)]);
  expect.soft((await run()).stdout).toMatch(/Matched 0\b/);
  expect.soft(await links()).toEqual([null]);
  expect(await writeCount()).toBe(0);

  await fixture.query("update transaction set reference='SFR-0126' where id=$1",[id(21)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null]);
  expect(await writeCount()).toBe(0);

  await fixture.query("update transaction set reference='SFR-0226' where id=$1",[id(21)]);
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(12)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await writeCount()).toBe(1);
});

it('counts Pending and claimed same-supplier bills but ignores irrelevant alternatives', async () => {
  await fixture.query("insert into company values ($1,'123456789','Other')",[id(3)]);
  for (let n = 1; n <= 7; n++) {
    await bill(10+n,n);
    await bill(30+n,n,'ALT-'+n,' sfr ');
    await payment(20+n,-n);
  }
  await fixture.query("update buying_invoice set invoice_status='Pending' where id=$1",[id(31)]);
  await payment(40,-2,'manual',null,32);
  await fixture.query('update buying_invoice set deleted_at=now() where id=$1',[id(33)]);
  await fixture.query('update buying_invoice set company_id=$1 where id=$2',[id(3),id(34)]);
  await fixture.query("update buying_invoice set supplier_name='Onet', invoice_status='Paid' where id=$1",[id(35)]);
  await fixture.query("update buying_invoice set due_date='2026-02-15' where id=$1",[id(36)]);
  await fixture.query('update buying_invoice set vat_amount=0.01 where id=$1',[id(37)]);
  expect((await run()).stdout).toMatch(/Matched 5\b/);
  expect(await links()).toEqual([null,null,id(13),id(14),id(15),id(16),id(17),id(32)]);
  expect(await writeCount()).toBe(5);
});
