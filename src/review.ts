import type { PoolClient } from 'pg';
import { loadCandidates } from './candidates';
import type { AssessedCandidate } from './reconciliation/candidate';
import { reviewGroups } from './reconciliation/suggestions';
import { withCompany } from './company';

/** Refresh pending choices from the complete assessed company snapshot in the caller’s transaction. Return groups with durable choice IDs, preserving human decisions. */
export async function syncSuggestions(client: PoolClient, company: string, rows: AssessedCandidate[]) {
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

/** Refresh one company’s suggestions and return the pending choices with the revision needed to act on each group. */
export function listSuggestions(siren: string) {
  return withCompany(siren, async (client, company) =>
    syncSuggestions(client, company, await loadCandidates(client, company)));
}

/** Recheck a saved choice under lock and return its outcome as text. Confirmation assigns the bill and closes competing choices. Both accepted actions record the database login and time. */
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
