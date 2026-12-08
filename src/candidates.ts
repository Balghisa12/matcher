import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { matchReason, reviewEvidence, supplierReader, type Evidence } from './evidence';

const candidatesSql = readFileSync(join(__dirname, 'candidates.sql'), 'utf8');
type Candidate = Evidence & {
  transaction_id: string; invoice_id: string;
  claimed: boolean; invoice_status: string; original_number: string | null; bank_label: string; bank_reference: string | null;
  amount: string; payment_date: string; assignment_version: string | null; account_id: string;
  due_date: string; supplier: string; total: string; payments_per_bill: string | null; auto_eligible: boolean;
};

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
  // Check only references present on these payments. A known number on a bill
  // outside the eligible set (even in another company) still vetoes a mismatch.
  const references = [...new Set(candidates.rows.flatMap(row =>
    row.reference && row.reference !== row.remote_id ? [row.reference] : []))];
  const knownReferences = new Set<string>();
  if (references.length) {
    const known = await client.query<{number: string}>(`
      select distinct matching_text(invoice_number) as number from buying_invoice
      where matching_text(invoice_number) = any($1::text[])`, [references]);
    for (const row of known.rows) knownReferences.add(row.number);
  }
  return candidates.rows.map(row => ({
    ...row,
    automatic: row.auto_eligible && matchReason(row, readSupplier),
    reviewEvidence: reviewEvidence(row, readSupplier, knownReferences),
  }));
}
export type Assessed = Awaited<ReturnType<typeof loadCandidates>>[number];
