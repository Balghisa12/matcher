import { createHash } from 'node:crypto';
import type { AssessedCandidate } from './candidate';

function describeBill(row: AssessedCandidate) {
  return {invoice: row.invoice_id, supplier: row.supplier, number: row.original_number,
    due: row.due_date, amount: row.total, status: row.invoice_status, claimed: row.claimed};
}

/** Describe the ambiguity for the reviewer, giving shared or unrecognized references precedence over competing payments. */
function explainChoice(row: AssessedCandidate) {
  if (row.reviewEvidence === 'shared_reference')
    return 'Supplier, amount and dates fit. Multiple bills share this invoice number. Compare their due dates before choosing.';
  if (row.reviewEvidence === 'opaque_reference')
    return 'Supplier, amount and dates fit. The bank reference does not identify a known invoice for this company.';
  if (Number(row.payments_per_bill) > 1)
    return 'Supplier, amount and dates fit. Other payments also fit this bill.';
  if (row.requires_reference && !row.reference)
    return 'Supplier, amount and dates fit several bills. The bank did not uniquely identify one by invoice number.';
  return 'Supplier, amount and dates fit. Competing records prevent an automatic assignment.';
}

/** Group ordered assessed pairs by payment. Return selectable bills, same-supplier context and a revision covering every rival for payments without an automatic winner. */
export function reviewGroups(rows: AssessedCandidate[]) {
  const payments = new Map<string, AssessedCandidate[]>();
  for (const row of rows) {
    const group = payments.get(row.transaction_id);
    if (group) group.push(row);
    else payments.set(row.transaction_id, [row]);
  }
  return [...payments.values()].flatMap(group => {
    if (group.some(row => row.automatic)) return [];
    const choices = group.filter(row => row.reviewEvidence && row.invoice_status === 'ToPay' && !row.claimed);
    if (!choices.length) return [];
    const first = choices[0];
    // Hash the full ordered group, including unavailable rivals and assignment versions.
    const revision = createHash('sha256').update(JSON.stringify(group)).digest('hex');
    const context = group.filter(row => row.supplier_name === first.supplier_name && !choices.includes(row));
    return [{
      payment: {id:first.transaction_id, label:first.bank_label, amount:first.amount, date:first.payment_date,
        reference:first.bank_reference},
      revision,
      choices: choices.map(row => ({...describeBill(row), explanation: explainChoice(row)})),
      context: context.map(describeBill),
    }];
  });
}
