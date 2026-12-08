import { withCompany } from '../postgres/company-transaction';

/** Restore the previous assignment and pause matching only while the journalled version is current. Repeating a completed correction returns its status. */
export function correctLink(siren: string, run: string, payment: string, invoice: string) {
  return withCompany(siren, async (client, company) => {
    const result = await client.query(`
      -- Lock the journal row only after checking ownership of both endpoints.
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
