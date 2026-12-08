import { randomUUID } from 'node:crypto';
import { version } from '../../package.json';
import { withCompany } from '../postgres/company-transaction';
import { loadCandidates } from '../postgres/load-candidates';
import { syncSuggestions } from '../postgres/pending-suggestions';

/** Journal one run, refresh review choices and save eligible assignments together. Resolve to the number of new journalled links, including zero on a repeat run. */
export function runAutoMatching(siren: string, run = randomUUID()) {
  return withCompany(siren, async (client, company) => {
    await client.query('insert into match_run(id,company_id,matcher_version) values ($1,$2,$3)',
      [run, company, version]);
    const candidates = await loadCandidates(client, company);
    await syncSuggestions(client, company, candidates);
    const missingNumbers = new Set(candidates.filter(row => row.auto_eligible && row.invoice_number === null).map(row => row.invoice_id));
    for (const invoice of missingNumbers) console.warn(`Review invoice ${invoice}: missing invoice number`);
    const links = candidates.flatMap(row => {
      const reason = row.automatic;
      return reason ? [{ ...row, reason }] : [];
    });
    const result = await client.query(`
      -- Only assignments made by this update receive a journal entry.
      with assigned_payments as (
        update transaction t set matched_invoice_id = link.invoice_id
        from unnest($1::uuid[], $2::uuid[], $3::text[]) as link(transaction_id, invoice_id, reason)
        where t.id = link.transaction_id and t.matched_invoice_id is null
          and not exists (select from invoice_suggestion s where s.company_id=$5 and s.transaction_id=t.id
            and s.invoice_id=link.invoice_id and s.state='dismissed')
          and not exists (select from transaction claim where claim.matched_invoice_id = link.invoice_id)
        returning t.id, t.matched_invoice_id, t.assignment_version, link.reason
      )
      insert into match_link(run_id,transaction_id,previous_invoice_id,invoice_id,assignment_version,reason)
      select $4,id,null,matched_invoice_id,assignment_version,reason from assigned_payments
    `, [links.map(link => link.transaction_id), links.map(link => link.invoice_id),
      links.map(link => link.reason), run, company]);
    return result.rowCount ?? 0;
  });
}
