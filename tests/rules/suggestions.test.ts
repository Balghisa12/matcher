import { expect, it } from 'vitest';
import { assessCandidate, type Candidate } from '../../src/reconciliation/candidate';
import { supplierReader } from '../../src/reconciliation/evidence';
import { reviewGroups } from '../../src/reconciliation/suggestions';

it('offers the available SFR bill and explains why its paid rival matters', () => {
  const february: Candidate = {
    transaction_id: 'payment', invoice_id: 'feb', invoice_number: 'sfr-0226', unique_number: true,
    requires_reference: true, label: 'prlv sepa sfr', reference: null, remote_id: 'bank-id',
    supplier_name: 'sfr', plausible_suppliers: ['sfr', 'sfr'], claimed: false, invoice_status: 'ToPay',
    original_number: 'SFR-0226', bank_reference: null, bank_label: 'PRLV SEPA SFR', amount: '-29.99',
    payment_date: '2026-01-14', assignment_version: '1', account_id: 'account', due_date: '2026-02-12',
    supplier: 'SFR', total: '29.99', payments_per_bill: '1', auto_eligible: true,
  };
  const january = { ...february, invoice_id: 'jan', invoice_number: 'sfr-0126', original_number: 'SFR-0126',
    due_date: '2026-01-13', invoice_status: 'Paid', auto_eligible: false, payments_per_bill: null };
  const [payment] = reviewGroups([february, january].map(row =>
    assessCandidate(row, supplierReader(['sfr']), new Set())));
  expect(payment.choices).toHaveLength(1);
  expect(payment.choices[0]).toMatchObject({ number: 'SFR-0226', explanation:
    'Supplier, amount and dates fit several bills. The bank did not uniquely identify one by invoice number.' });
  expect(payment.context).toMatchObject([{ number: 'SFR-0126', status: 'Paid' }]);
});
