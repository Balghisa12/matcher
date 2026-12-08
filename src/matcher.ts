import { randomUUID } from 'node:crypto';
import { version } from '../package.json';
import { withCompany } from './company';
import { loadCandidates } from './candidates';
import { syncSuggestions } from './review';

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
      with changed as (
        update transaction t set matched_invoice_id = link.invoice_id
        from unnest($1::uuid[], $2::uuid[], $3::text[]) as link(transaction_id, invoice_id, reason)
        where t.id = link.transaction_id and t.matched_invoice_id is null
          and not exists (select from invoice_suggestion s where s.company_id=$5 and s.transaction_id=t.id
            and s.invoice_id=link.invoice_id and s.state='dismissed')
          and not exists (select from transaction claim where claim.matched_invoice_id = link.invoice_id)
        returning t.id, t.matched_invoice_id, t.assignment_version, link.reason
      )
      insert into match_link(run_id,transaction_id,previous_invoice_id,invoice_id,assignment_version,reason)
      select $4,id,null,matched_invoice_id,assignment_version,reason from changed
    `, [links.map(link => link.transaction_id), links.map(link => link.invoice_id),
      links.map(link => link.reason), run, company]);
    return result.rowCount ?? 0;
  });
}

/** Restore the previous assignment and pause matching only while the journalled version is current. Repeating a completed correction returns its status. */
export function correctLink(siren: string, run: string, payment: string, invoice: string) {
  return withCompany(siren, async (client, company) => {
    const result = await client.query(`
      select l.* from match_link l join match_run r on r.id=l.run_id
      join transaction t on t.id=l.transaction_id join account a on a.id=t.account_id
      join buying_invoice i on i.id=l.invoice_id
      where r.company_id=$1 and a.company_id=$1 and i.company_id=$1
        and l.run_id=$2 and l.transaction_id=$3 and l.invoice_id=$4
      for update of l
    `, [company, run, payment, invoice]);
    const link = result.rows[0];
    if (!link) throw new Error('No matching recorded automatic assignment');
    if (link.corrected_at) return 'Already corrected';
    const changed = await client.query(`update transaction set matched_invoice_id=$1, matching_paused=true
      where id=$2 and matched_invoice_id=$3 and assignment_version=$4`,
    [link.previous_invoice_id, payment, invoice, link.assignment_version]);
    if (changed.rowCount !== 1) throw new Error('Assignment has changed');
    await client.query(`update match_link set corrected_at=clock_timestamp(), corrected_by=session_user
      where run_id=$1 and transaction_id=$2`, [run, payment]);
    return 'Corrected';
  });
}
