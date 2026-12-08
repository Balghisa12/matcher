import { expect, it } from 'vitest';
import { fixture, id, run, bill, payment, links, writeCount } from './database';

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
