import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { loadCandidates, type Assessed } from './candidates';
import { withCompany } from './company';

function describeBill(row: Assessed) {
  return {invoice: row.invoice_id, supplier: row.supplier, number: row.original_number,
    due: row.due_date, amount: row.total, status: row.invoice_status, claimed: row.claimed};
}

function explainChoice(row: Assessed) {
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

function reviewGroups(rows: Assessed[]) {
  const payments = new Map<string, Assessed[]>();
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

export async function syncSuggestions(client: PoolClient, company: string, rows: Assessed[]) {
  const groups = reviewGroups(rows);
  const proposed = groups.flatMap(group => group.choices.map(choice => ({
    payment: group.payment.id, invoice: choice.invoice, revision: group.revision, explanation: choice.explanation,
  })));
  await client.query(`
    insert into invoice_suggestion(company_id,transaction_id,invoice_id,revision,explanation,state)
    select $1,payment,invoice,revision,explanation,'pending'
    from jsonb_to_recordset($2::jsonb) as p(payment uuid, invoice uuid, revision text, explanation text)
    on conflict(company_id,transaction_id,invoice_id) do update
      set revision=excluded.revision, explanation=excluded.explanation, state='pending'
      where invoice_suggestion.state='closed' or
        (invoice_suggestion.state='pending' and invoice_suggestion.revision<>excluded.revision)`, [company,JSON.stringify(proposed)]);
  await client.query(`update invoice_suggestion set state='closed'
    where company_id=$1 and state='pending' and not exists (
      select from jsonb_to_recordset($2::jsonb) as p(payment uuid, invoice uuid)
      where p.payment=transaction_id and p.invoice=invoice_id)`, [company,JSON.stringify(proposed)]);
  const records = await client.query<{id:string; transaction_id:string; invoice_id:string}>(
    "select id,transaction_id,invoice_id from invoice_suggestion where company_id=$1 and state='pending'", [company]);
  const ids = new Map(records.rows.map(r => [r.transaction_id + r.invoice_id, r.id]));
  return groups.flatMap(group => {
    const choices = group.choices.flatMap(choice => {
      const id = ids.get(group.payment.id + choice.invoice);
      return id ? [{id,...choice}] : [];
    });
    return choices.length ? [{...group,choices}] : [];
  });
}

export function listSuggestions(siren: string) {
  return withCompany(siren, async (client, company) =>
    syncSuggestions(client, company, await loadCandidates(client, company)));
}

export function decideSuggestion(action: 'confirm' | 'dismiss', siren: string, id: string, revision: string) {
  return withCompany(siren, async (client, company) => {
    await syncSuggestions(client, company, await loadCandidates(client, company));
    const result = await client.query('select * from invoice_suggestion where company_id=$1 and id=$2 for update',
      [company,id]);
    const suggestion = result.rows[0];
    if (!suggestion) return 'Unknown suggestion for this company';
    if (suggestion.state === 'closed') return 'Suggestion is closed. The payment or bill is no longer available for this choice.';
    if (suggestion.state !== 'pending') return 'Suggestion is ' + suggestion.state;
    if (suggestion.revision !== revision) return 'Evidence changed. List current choices before deciding.';
    if (action === 'confirm') {
      const assigned = await client.query(`update transaction set matched_invoice_id=$1 where id=$2
        and not matching_paused and matched_invoice_id is null
        and not exists (select from transaction where matched_invoice_id=$1)`,
      [suggestion.invoice_id,suggestion.transaction_id]);
      if (assigned.rowCount !== 1) return 'Assignment changed';
      await client.query(`update invoice_suggestion set state='closed' where state='pending' and id<>$1
        and company_id=$2 and (transaction_id=$3 or invoice_id=$4)`, [id,company,suggestion.transaction_id,suggestion.invoice_id]);
    }
    const state = action === 'confirm' ? 'confirmed' : 'dismissed';
    await client.query(`update invoice_suggestion set state=$2, decided_by=session_user, decided_at=clock_timestamp()
      where id=$1`, [id,state]);
    return 'Suggestion ' + state;
  });
}
