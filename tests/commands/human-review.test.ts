import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { database, admin, fixture, id, run, bill, payment, links, writeCount } from '../database/fixture';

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
