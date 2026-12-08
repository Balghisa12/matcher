import { expect, it } from 'vitest';
import { fixture, id, run, bill, payment, links, writeCount } from '../database/fixture';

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

it('preserves supplier punctuation and interior invoice-number spacing', async () => {
  await bill(11,10,'Inv  001','CB-54 & Co.');
  await payment(21,-10,'VIR CB-54 &  Co.','inv 001');
  expect((await run()).stdout).toMatch(/Matched 0\b/);
  await fixture.query("update transaction set reference=E' INV  001\\t'");
  expect((await run()).stdout).toMatch(/Matched 1\b/);
  expect(await links()).toEqual([id(11)]);
  expect((await run()).stdout).toMatch(/Matched 0\b/);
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
