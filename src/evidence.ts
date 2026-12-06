// SQL has already folded case and trimmed outer whitespace in all text fields.
export type Evidence = {
  label: string | null;
  reference: string | null;
  remote_id: string | null;
  invoice_number: string | null;
  supplier_name: string | null;
  unique_number: boolean;
  requires_reference: boolean;
};

export function corroboratesInvoice(row: Evidence): boolean {
  const number = row.invoice_number;
  if (number && number === row.remote_id) return false;

  const identifiers = new Set<string>();
  const supplierWords: string[] = [];
  for (const token of (row.label ?? '').split(/\s+/)) {
    if (!token || token === row.remote_id) continue;
    if (/\d/u.test(token) || token === row.reference) identifiers.add(token);
    else supplierWords.push(token);
  }
  if (row.reference && row.reference !== row.remote_id) identifiers.add(row.reference);

  const supplier = supplierWords.join(' ').replace(/^(?:(?:vir|prlv|sepa|cb|transfert)\b\s*)+/, '');
  if (!supplier || supplier !== row.supplier_name) return false;
  if (!identifiers.size) return !row.requires_reference;
  return !!number && identifiers.size === 1 && identifiers.has(number) && row.unique_number;
}
