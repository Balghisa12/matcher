import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { database, connection, admin, fixture, id, run, bill, payment, links, writeCount } from '../database/fixture';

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
