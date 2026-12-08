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
  await fixture.query('truncate invoice_suggestion, match_link, match_run, writes, transaction, account, company, buying_invoice');
  await fixture.query("insert into company values ($1,'900997767','Company')",[id(1)]);
  await fixture.query('insert into account values ($1,$2,null)',[id(2),id(1)]);
});
async function bill(n: number, amount: number, number: string | null = 'A-' + n, supplier: string | null = 'SFR', due = '2026-01-15') {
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

it.each([
  ['missing', null], ['empty', ''], ['spaces', '   '], ['tabs and newline', '\t\n'],
  ['next line', '\u0085'], ['byte-order mark', '\ufeff'], ['nonbreaking space', '\u00a0'], ['mixed whitespace', ' \u00a0\t'],
])('leaves a bill with a %s invoice number for review', async (_, number) => {
  await bill(11,10,number); await payment(21,-10);
  await bill(12,20,'INV  42'); await payment(22,-20);
  const first = await run();
  expect.soft(await links()).toEqual([null,id(12)]);
  expect.soft(first.stderr).toContain(`Review invoice ${id(11)}: missing invoice number`);
  expect.soft(first.stdout).toMatch(/Matched 1\b/);
  expect.soft((await run()).stdout).toMatch(/Matched 0\b/);
  expect.soft(await writeCount()).toBe(1);
  expect((await fixture.query('select transaction_id, invoice_id from match_link')).rows)
    .toEqual([{transaction_id:id(22), invoice_id:id(12)}]);
});

it.each(['\u00a0', '\u0085'])('keeps a blank-number rival in the contest for a referenced payment (%#)', async number => {
  await bill(11,10,'INV-42'); await bill(12,10,number);
  await payment(21,-10,'SFR INV-42','INV-42');
  const result = await run();
  expect.soft(result.stdout).toMatch(/Matched 0\b/);
  expect.soft(result.stderr).toContain(`Review invoice ${id(12)}: missing invoice number`);
  expect(await links()).toEqual([null]);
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
    expect((await fixture.query('select * from match_run')).rowCount).toBe(0);
    expect((await fixture.query('select * from match_link')).rowCount).toBe(0);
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

it('reserves the digits in a plausible full merchant name', async () => {
  await bill(11,10,'54','Studio'); await bill(12,10,'INV-54','Studio 54');
  await payment(21,-10,'VIR Studio 54');
  expect.soft((await run()).stdout).toMatch(/Matched 0\b/);
  expect.soft(await links()).toEqual([null]);
  await fixture.query("update transaction set reference='54'");
  expect.soft((await run()).stdout).toMatch(/Matched 0\b/);
  await fixture.query("update transaction set reference='INV-54'");
  expect.soft((await run()).stdout).toMatch(/Matched 1\b/);
  expect.soft(await links()).toEqual([id(12)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
});

it.each([11,12])('groups equivalent supplier spacing with Paid bill %i', async paid => {
  for (const n of [11,12]) await bill(n,10,'A-'+n,n === paid ? 'Blue  Sky' : 'Blue Sky');
  await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(paid)]);
  await payment(21,-10,'Blue\tSky');
  expect.soft((await run()).stdout).toMatch(/Matched 0\b/);
  expect.soft(await links()).toEqual([null]);
  const eligible = 23-paid;
  await fixture.query('update transaction set reference=$1',['A-'+eligible]);
  expect.soft((await run()).stdout).toMatch(/Matched 1\b/);
  expect.soft(await links()).toEqual([id(eligible)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
});

it('corrects only the named, currently owned assignment and retains a durable hold', async () => {
  for (const n of [1,2,3,4]) {
    await bill(10+n,n); await payment(20+n,-n,'SFR',null,n === 4 ? 14 : null);
  }
  await fixture.query("insert into company values ($1,'123456789','Other')",[id(3)]);
  const result = await run();
  const runId = result.stdout.match(/run ([0-9a-f-]+)/)![1];
  const correct = (n: number, company = '900997767', invoice = n+10) =>
    promisify(execFile)('npm',['start','--','correct',company,runId,id(n+20),id(invoice)],
      { env: { ...process.env, PGDATABASE: database } });
  const logged = await fixture.query(`select company_id, matcher_version,transaction_id,previous_invoice_id,
    invoice_id,reason from match_run join match_link on run_id=id where run_id=$1 order by transaction_id`,[runId]);
  expect(logged.rows).toEqual([1,2,3].map(n => ({company_id:id(1),matcher_version:'1.1.1',
    transaction_id:id(20+n),previous_invoice_id:null,invoice_id:id(10+n),reason:'supplier'})));
  await fixture.query('update transaction set matched_invoice_id=$1 where id=$2',[id(13),id(21)]);
  await fixture.query('update transaction set matched_invoice_id=matched_invoice_id where id=$1',[id(22)]);
  for (const n of [1,2]) await expect(correct(n)).rejects.toThrow(/Assignment has changed/);
  await expect(correct(4)).rejects.toThrow(/No matching recorded/);
  await expect(correct(3,'123456789')).rejects.toThrow(/No matching recorded/);
  await expect(correct(3,'900997767',12)).rejects.toThrow(/No matching recorded/);
  expect((await correct(3)).stdout).toContain('Corrected');
  expect((await correct(3)).stdout).toContain('Already corrected');
  // Release the other claim so the corrected payment would qualify again.
  await fixture.query('update transaction set matched_invoice_id=$1 where id=$2',[id(15),id(21)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([id(15),id(12),null,id(14)]);
  expect((await fixture.query('select corrected_by from match_link where corrected_at is not null')).rows)
    .toEqual([{corrected_by:connection.user}]);
});

it.each(['queue','execute','idle'])('bounds other-company writer delay during %s', async mode => {
  await bill(11,10); await bill(12,20); await payment(21,-10); await payment(22,-20);
  await fixture.query("insert into company values ($1,'123456789','Other')",[id(3)]);
  await fixture.query('insert into account values ($1,$2,null)',[id(4),id(3)]);
  await payment(23,-30);
  await fixture.query('update transaction set account_id=$1 where id=$2',[id(4),id(23)]);
  await fixture.query('begin');
  await fixture.query('update transaction set matched_invoice_id=$1 where id=$2',[id(12),id(22)]);
  if (mode !== 'queue') {
    // Hold the matcher inside its write until the external writer is observed.
    await fixture.query('select pg_advisory_lock(1324678)');
    await fixture.query(`create function test_gate() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(1324678); return new; end $$;
      create trigger test_gate before insert on match_link for each row execute function test_gate()`);
  }
  const job = promisify(execFile)(process.execPath,['--import','tsx','main.ts','900997767'],{
    env:{...process.env,PGDATABASE:database,PGAPPNAME:database,MATCH_LOCK_MS:mode==='queue'?'700':'4000',
      MATCH_STATEMENT_MS:mode==='execute'?'900':'4000',MATCH_IDLE_MS:'700'},timeout:9000});
  const finished = job.then(() => '', (e: Error) => e.message);
  const writer = new Client({...connection,database,application_name:database+'_writer'});
  const blocked = async (name: string) => (await admin.query(
    'select 1 from pg_stat_activity where application_name=$1 and cardinality(pg_blocking_pids(pid))>0',
    [name])).rowCount === 1;
  let stopped = false;
  try {
    await writer.connect();
    await expect.poll(() => blocked(database)).toBe(true);
    if (mode !== 'queue') {
      await fixture.query('commit');
      await expect.poll(async () => (await admin.query(
        "select 1 from pg_stat_activity where application_name=$1 and wait_event='advisory'",[database])).rowCount).toBe(1);
    }
    const start = Date.now();
    const update = writer.query('update transaction set matched_invoice_id=$1 where id=$2',[id(33),id(23)]);
    await expect.poll(() => blocked(database+'_writer')).toBe(true);
    if (mode === 'idle') {
      job.child.kill('SIGSTOP'); stopped = true;
      await fixture.query('select pg_advisory_unlock(1324678)');
    }
    await update;
    expect(Date.now()-start).toBeLessThan(2600);
    if (stopped) { job.child.kill('SIGCONT'); stopped = false; }
    expect(await finished).toMatch(mode==='idle' ? /connection|timeout/i : /timeout/i);
  } finally {
    if (stopped) job.child.kill('SIGCONT');
    await fixture.query('commit');
    await fixture.query('select pg_advisory_unlock_all()');
    await writer.end();
    if (mode !== 'queue') await fixture.query('drop trigger test_gate on match_link; drop function test_gate()');
  }
  expect(await links()).toEqual([null,id(12),id(33)]);
  expect((await fixture.query('select * from match_run')).rowCount).toBe(0);
  expect((await fixture.query('select * from match_link')).rowCount).toBe(0);
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(11),id(12),id(33)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
});

it('rolls back the payment when the link journal rejects its entry', async () => {
  await bill(11,10); await payment(21,-10);
  await fixture.query("alter table match_link add constraint journal_fault check (reason <> 'supplier')");
  try {
    await expect(run()).rejects.toThrow(/journal_fault/);
    expect(await links()).toEqual([null]);
    expect(await writeCount()).toBe(0);
    expect((await fixture.query('select * from match_run')).rowCount).toBe(0);
  } finally { await fixture.query('alter table match_link drop constraint journal_fault'); }
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
});

it('preserves supplier punctuation and interior invoice-number spacing', async () => {
  await bill(11,10,'Inv  001','CB-54 & Co.');
  await payment(21,-10,'VIR CB-54 &  Co.','inv 001');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  await fixture.query("update transaction set reference=E' INV  001\\t'");
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(11)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
});

it('sees a concurrent manual reconfirmation before correcting', async () => {
  await bill(11,10); await payment(21,-10);
  const runId = (await run()).stdout.match(/run ([0-9a-f-]+)/)![1];
  await fixture.query('begin');
  await fixture.query('update transaction set matched_invoice_id=matched_invoice_id where id=$1',[id(21)]);
  const correction = promisify(execFile)('npm',['start','--','correct','900997767',runId,id(21),id(11)],
    { env: {...process.env,PGAPPNAME:database,PGDATABASE:database} }).then(() => '', (e: Error) => e.message);
  try {
    await expect.poll(async () => (await admin.query(
      'select 1 from pg_stat_activity where application_name=$1 and cardinality(pg_blocking_pids(pid))>0',
      [database])).rowCount).toBe(1);
  } finally { await fixture.query('commit'); }
  expect(await correction).toContain('Assignment has changed');
  expect(await links()).toEqual([id(11)]);
  expect((await fixture.query('select corrected_at from match_link')).rows).toEqual([{corrected_at:null}]);
});

it('preserves a historical full supplier name when only the shortened supplier is payable', async () => {
  await bill(11,120,'54','Studio','2026-01-31');
  await bill(12,120,'S54-82','Studio 54','2025-11-30');
  await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(12)]);
  await payment(3,-120,'SEPA Studio 54');
  await fixture.query("update transaction set date='2026-01-31'");
  const first = await run();
  const saved = await fixture.query(`select t.matched_invoice_id, i.supplier_name from transaction t
    left join buying_invoice i on i.id=t.matched_invoice_id`);
  expect.soft(saved.rows).toEqual([{matched_invoice_id:null,supplier_name:null}]);
  expect.soft(first.stdout).toMatch(/Matched 0\b/);
  expect.soft(await writeCount()).toBe(0);
  await fixture.query("update transaction set reference='54'");
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null]);
  expect((await fixture.query('select * from match_link')).rowCount).toBe(0);
});

it.each(['unknown','other company','deleted'])('allows embedded references with a longer name %s', async scope => {
  await bill(11,120,'54','Studio');
  if (scope !== 'unknown') {
    await bill(12,120,'S54-82','Studio 54');
    if (scope === 'deleted') await fixture.query('update buying_invoice set deleted_at=now() where id=$1',[id(12)]);
    else {
      await fixture.query("insert into company values ($1,'123456789','Other')",[id(4)]);
      await fixture.query('update buying_invoice set company_id=$1 where id=$2',[id(4),id(12)]);
    }
  }
  await payment(3,-120,'SEPA Studio 54');
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(11)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
});

it('checks full supplier readings around bank IDs and other embedded references', async () => {
  await bill(11,120,'54','Studio'); await bill(12,10,'OLD',' Studio\t 54 ');
  await payment(3,-120,'SEPA Studio 54 BNK-3');
  expect.soft((await run()).stdout).toMatch(/Matched 0\b/);
  expect.soft(await links()).toEqual([null]);
  // Removing 54 reads "Studio A-9". Removing A-9 reads the known "Studio 54".
  await bill(13,60,'54-X','Studio A-9');
  await bill(14,22,'A-9','Studio 54-X');
  await payment(4,-60,'SEPA Studio 54-X A-9');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null,null]);
});

it('reserves the merchant digit when the same token also occurs separately', async () => {
  await bill(11,120,'54','Studio'); await bill(12,10,'OLD','Studio 54');
  await payment(3,-120,'SEPA Studio 54 54','54');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null]);
});

it('keeps historical shortened names outside the amount/date contest', async () => {
  await bill(11,10,'54','Studio'); await bill(12,120,'NEW','Studio 54');
  await payment(3,-120,'SEPA Studio 54');
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(12)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
});

const review = async (...args: string[]) => (await promisify(execFile)(process.execPath,
  ['--import','tsx','main.ts', ...args], {env:{...process.env, PGDATABASE:database, PGAPPNAME:database}})).stdout;
const list = async () => JSON.parse(await review('review','900997767'));
async function sfrReview() {
  await bill(11,29.99,'SFR-0126','SFR','2026-01-13');
  await bill(12,29.99,'SFR-0226','SFR','2026-02-12');
  await payment(21,-29.99,'PRLV SEPA SFR');
  await run();
}
it('lists two selectable SFR bills under the open payment and reuses their IDs', async () => {
  await sfrReview();
  const [group] = await list();
  expect(group.payment.label).toBe('PRLV SEPA SFR');
  expect(group.choices.map((c: {number:string}) => c.number)).toEqual(['SFR-0126','SFR-0226']);
  await run();
  expect(await list()).toEqual([group]);
  expect(await writeCount()).toBe(0);
});

it("refreshes paid context and refuses confirmation using stale evidence or another company's SIREN", async () => {
  await sfrReview();
  const [before] = await list();
  await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(11)]);
  const [after] = await list();
  expect(after.choices.map((c: {number:string}) => c.number)).toEqual(['SFR-0226']);
  expect(after.context[0]).toMatchObject({number:'SFR-0126',status:'Paid'});
  const choice = after.choices[0].id;
  expect(choice).toBe(before.choices[1].id);
  expect(await review('confirm','900997767',choice,before.revision)).toContain('Evidence changed');
  await fixture.query("insert into company values ($1,'123456789','Other')",[id(3)]);
  expect(await review('confirm','123456789',choice,after.revision)).toContain('Unknown suggestion');
  expect(await writeCount()).toBe(0);
  expect(await review('confirm','900997767',choice,after.revision)).toContain('confirmed');
  expect(await links()).toEqual([id(12)]);
  expect((await fixture.query('select * from match_link')).rows).toEqual([]);
});

it('keeps dismissals across runs without promoting the remaining choice', async () => {
  await sfrReview();
  const [group] = await list();
  await review('dismiss','900997767',group.choices[0].id,group.revision);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  const [remaining] = await list();
  expect(remaining.choices).toEqual([group.choices[1]]);
  expect(await writeCount()).toBe(0);
  expect((await fixture.query("select decided_by=session_user as reviewer, decided_at is not null as timed from invoice_suggestion where state='dismissed'")).rows).toEqual([{reviewer:true,timed:true}]);
});

it('serializes competing approvals and a retry into one attributed assignment', async () => {
  await sfrReview();
  const [group] = await list();
  const approve = (id: string) => review('confirm','900997767',id,group.revision);
  await Promise.all(group.choices.map((c: {id:string}) => approve(c.id)));
  const winner = (await fixture.query("select *, decided_by=session_user as attributed from invoice_suggestion where state='confirmed'")).rows;
  expect(winner).toHaveLength(1);
  expect(winner[0].attributed).toBe(true);
  expect(winner[0].decided_at).toBeTruthy();
  expect(await approve(winner[0].id)).toContain('is confirmed');
  expect(await links()).toEqual([winner[0].invoice_id]);
  expect(await writeCount()).toBe(1);
  expect(await list()).toEqual([]);
});

it('rechecks the assignment revision after waiting for a manual edit', async () => {
  await sfrReview();
  const [group] = await list();
  await fixture.query('begin');
  // Manual assignment and removal leaves the same visible value, but a new revision.
  await fixture.query('update transaction set matched_invoice_id=$1',[id(12)]);
  await fixture.query('update transaction set matched_invoice_id=null');
  const approval = review('confirm','900997767',group.choices[0].id,group.revision);
  try {
    await expect.poll(async () => (await admin.query('select 1 from pg_stat_activity where application_name=$1 and cardinality(pg_blocking_pids(pid))>0',[database])).rowCount).toBe(1);
  } finally { await fixture.query('commit'); }
  expect(await approval).toContain('Evidence changed');
  expect(await links()).toEqual([null]);
  expect(await writeCount()).toBe(2);
});

it('excludes unrelated suppliers and blank invoice numbers from review choices', async () => {
  await bill(11,29.99,'   '); await bill(12,29.99,'REAL','Unrelated');
  await payment(21,-29.99,'PRLV SEPA SFR');
  expect((await run()).stderr).toContain('missing invoice number');
  expect(await list()).toEqual([]);
});

it('preserves a dismissal when the competing bill is later removed', async () => {
  await sfrReview();
  const [group] = await list();
  await review('dismiss','900997767',group.choices[0].id,group.revision);
  await fixture.query('update buying_invoice set deleted_at=now() where id=$1',[id(12)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await links()).toEqual([null]);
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
    .toBe(readFileSync('src/fixtures/sample-assignments.txt','utf8'));
}, 15000);

it('closes choices on another payment when their shared bill is claimed', async () => {
  await bill(11,29.99); await payment(21,-29.99); await payment(22,-29.99);
  await run();
  const [first, second] = await list();
  const results = await Promise.all([first,second].map(group =>
    review('confirm','900997767',group.choices[0].id,group.revision)));
  expect(results.filter(result => result.includes('confirmed'))).toHaveLength(1);
  expect(results.filter(result => result.includes('closed'))).toHaveLength(1);
  expect(await writeCount()).toBe(1);
});

it('declines confirmation on a payment placed on hold', async () => {
  await sfrReview();
  const [group] = await list();
  await fixture.query('update transaction set matching_paused=true where id=$1',[id(21)]);
  expect(await review('confirm','900997767',group.choices[0].id,group.revision)).toContain('closed');
  expect(await list()).toEqual([]);
  expect(await writeCount()).toBe(0);
});

it.each([
  { company: 71, reference: null, shared: false, embedded: false },
  { company: 72, reference: 'COLLECTION-803', shared: false, embedded: false },
  { company: 73, reference: 'SFR-103', shared: true, embedded: false },
  { company: 74, reference: 'SFR-103', shared: true, embedded: true },
])('reviews both monthly bills for SFR fixture $company', async ({company, reference, shared, embedded}) => {
  const siren = String(900000000 + company);
  await fixture.query('update company set id=$1,siren=$2',[id(company),siren]);
  await fixture.query('update account set company_id=$1',[id(company)]);
  await bill(11,29.99,shared ? reference : 'SFR-0126','SFR','2026-01-13');
  await bill(12,29.99,shared ? reference : 'SFR-0226','SFR','2026-02-12');
  await fixture.query('update buying_invoice set company_id=$1',[id(company)]);
  await payment(21,-29.99,embedded ? 'PRLV SEPA SFR SFR-103' : 'PRLV SEPA SFR',reference);
  await fixture.query("update transaction set remote_id='BANK-00021'");
  expect((await run('UTC',siren)).stdout).toMatch(/Matched 0\b/);
  const pending = await fixture.query("select invoice_id from invoice_suggestion where state='pending' order by invoice_id");
  const groups: {payment:{reference:string | null}; revision:string;
    choices:{invoice:string; id:string; number:string; explanation:string}[]}[] = JSON.parse(await review('review',siren));
  expect.soft(pending.rows.map(r => r.invoice_id)).toEqual([id(11),id(12)]);
  expect(groups.flatMap(g => g.choices.map(c => c.invoice))).toEqual([id(11),id(12)]);
  const [group] = groups;
  expect(group.payment.reference).toBe(reference);
  const [january,february] = group.choices;
  if (shared) {
    expect(january.number).toBe(february.number);
    expect(february.explanation).toMatch(/share|same invoice number/i);
  } else if (reference) expect(february.explanation).toMatch(/does not identify|no known invoice/i);
  expect((await run('UTC',siren)).stdout).toMatch(/Matched 0\b/);
  expect(await writeCount()).toBe(0);
  expect(await review('confirm',siren,february.id,group.revision)).toContain('Suggestion confirmed');
  expect(await links()).toEqual([id(12)]);
  expect(await review('confirm',siren,february.id,group.revision)).toContain('is confirmed');
  expect((await run('UTC',siren)).stdout).toMatch(/Matched 0\b/);
  expect(await writeCount()).toBe(1);
  expect((await fixture.query('select * from match_link')).rows).toEqual([]);
});

it('requires a fresh review after the opaque reference changes', async () => {
  await sfrReview();
  const [before] = await list();
  await fixture.query("update transaction set reference='COLLECTION-803'");
  const choice = before.choices[1].id;
  expect(await review('confirm','900997767',choice,before.revision)).toContain('Evidence changed');
  const [after] = await list();
  expect(after.choices[1].id).toBe(choice);
  expect(await writeCount()).toBe(0);
  expect(await review('confirm','900997767',choice,after.revision)).toContain('Suggestion confirmed');
  expect(await links()).toEqual([id(12)]);
});

it.each(['Paid','claimed','outside date window'])('keeps a reference to a %s bill out of opaque-reference review', async kind => {
  await sfrReview();
  await bill(13,29.99,'COLLECTION-803','SFR');
  if (kind === 'Paid') await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(13)]);
  if (kind === 'claimed') await payment(22,-29.99,'manual',null,13);
  if (kind === 'outside date window') await fixture.query("update buying_invoice set due_date='2025-11-01' where id=$1",[id(13)]);
  await fixture.query("update transaction set reference=' collection-803 ' where id=$1",[id(21)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await list()).toEqual([]);
  expect(await writeCount()).toBe(0);
});

it("keeps local review choices when another company has the bank reference as an invoice number", async () => {
  await sfrReview();
  await fixture.query("update transaction set reference='COLLECTION-803'");
  const [before] = await list();
  expect(before.choices.map((choice: {invoice:string}) => choice.invoice)).toEqual([id(11),id(12)]);

  await fixture.query("insert into company values ($1,'123456789','Other')",[id(3)]);
  await fixture.query(`insert into buying_invoice values
    ($1,$2,'SFR','COLLECTION-803',29.99,0,'2026-01-13','ToPay',null)`,[id(13),id(3)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await list()).toEqual([before]);
  expect(await writeCount()).toBe(0);
  expect(await links()).toEqual([null]);

  const february = before.choices[1];
  expect(await review('confirm','900997767',february.id,before.revision)).toContain('Suggestion confirmed');
  expect(await links()).toEqual([id(12)]);
  expect((await fixture.query('select * from match_link')).rows).toEqual([]);
});

it('rejects a shared reference when the label also reads as another plausible merchant', async () => {
  await bill(11,29.99,'54','Studio 54');
  await bill(12,29.99,'54','Studio 54');
  await bill(13,29.99,'54','Studio');
  await payment(21,-29.99,'PRLV Studio 54','54');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  expect(await list()).toEqual([]);
  expect(await writeCount()).toBe(0);
});

it('offers only a numbered available bill from the named supplier with an opaque reference', async () => {
  await bill(11,29.99,'SFR-0126');
  await bill(12,29.99,'SFR-0226');
  await bill(13,29.99,' \u00a0');
  await bill(14,29.99,'OTHER-1','Other');
  await bill(15,29.99,'SFR-CLAIM');
  await payment(22,-29.99,'manual',null,15);
  await fixture.query("update buying_invoice set invoice_status='Paid' where id=$1",[id(11)]);
  await payment(21,-29.99,'PRLV SEPA SFR','COLLECTION-803');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  const [group] = await list();
  expect(group.choices.map((choice: {invoice:string}) => choice.invoice)).toEqual([id(12)]);
  expect(await writeCount()).toBe(0);
});
