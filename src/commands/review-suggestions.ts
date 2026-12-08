import { withCompany } from '../postgres/company-transaction';
import { loadCandidates } from '../postgres/load-candidates';
import { syncSuggestions } from '../postgres/pending-suggestions';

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
