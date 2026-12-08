import type { PoolClient } from 'pg';
import type { AssessedCandidate } from '../reconciliation/candidate';
import { reviewGroups } from '../reconciliation/suggestions';

/** Refresh pending choices from the complete assessed company snapshot in the caller’s transaction. Return groups with durable choice IDs, preserving human decisions. */
export async function syncSuggestions(client: PoolClient, company: string, rows: AssessedCandidate[]) {
  const groups = reviewGroups(rows);
  const proposed = groups.flatMap(group => group.choices.map(choice => ({
    payment: group.payment.id, invoice: choice.invoice, revision: group.revision, explanation: choice.explanation,
  })));
  await client.query(`
    -- Refresh open choices in place so their IDs survive future reviews.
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
