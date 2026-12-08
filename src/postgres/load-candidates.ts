import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { assessCandidate, type Candidate } from '../reconciliation/candidate';
import { supplierReader } from '../reconciliation/evidence';

const candidatesSql = readFileSync(join(__dirname, 'payment-candidates.sql'), 'utf8');
/** Read the ordered payment/bill pairs for one company and assess them against its supplier history and known invoice numbers. */
export async function loadCandidates(client: PoolClient, company: string) {
  const candidates = await client.query<Candidate>(candidatesSql, [company]);
  // Check merchant identity across the company's history, once per run.
  // Amount, date, claims and status still govern which bills can compete.
  const names = await client.query<{ name: string | null }>(`
    select distinct matching_supplier(supplier_name) as name from (
      select distinct supplier_name from buying_invoice
      where company_id=$1 and deleted_at is null and supplier_name is not null
    ) suppliers
  `, [company]);
  const readSupplier = supplierReader(names.rows.map(row => row.name));
  // An ineligible bill can still explain a reference in this company's books.
  const references = [...new Set(candidates.rows.flatMap(row =>
    row.reference && row.reference !== row.remote_id ? [row.reference] : []))];
  const knownReferences = new Set<string>();
  if (references.length) {
    const known = await client.query<{number: string}>(`
      select distinct matching_text(invoice_number) as number from buying_invoice
      where company_id=$1 and matching_text(invoice_number) = any($2::text[])`, [company,references]);
    for (const row of known.rows) knownReferences.add(row.number);
  }
  return candidates.rows.map(row => assessCandidate(row, readSupplier, knownReferences));
}
