// SQL has already folded case and trimmed outer whitespace in all text fields.
export type Evidence = {
  label: string | null;
  reference: string | null;
  remote_id: string | null;
  invoice_number: string | null;
  supplier_name: string | null;
  unique_number: boolean;
  requires_reference: boolean;
  plausible_suppliers?: (string | null)[];
};

export function matchReason(row: Evidence): string | null {
  const number = row.invoice_number;
  if (!row.label || !row.supplier_name || (number && number === row.remote_id)) return null;
  const reference = row.reference === row.remote_id ? null : row.reference;
  if (reference && (reference !== number || !row.unique_number)) return null;

  const words = row.label.split(' ');
  const merchant = (excluded: (string | null)[]) => words.filter(word => !excluded.includes(word))
    .join(' ').replace(/^(?:(?:vir|prlv|sepa|cb|transfert)(?: +|$))+/, '');
  const suppliers = row.plausible_suppliers ?? [row.supplier_name];
  // Prefer a complete merchant reading, even if a word resembles a bank ID.
  const literal = [merchant([]), merchant([row.remote_id])].find(name => suppliers.includes(name));
  if (literal !== undefined) {
    if (literal !== row.supplier_name) return null;
    if (reference) return 'remittance';
    const competingReading = words.some(word => /\d/u.test(word) &&
      merchant([word, row.remote_id]) !== literal && suppliers.includes(merchant([word, row.remote_id])));
    return row.requires_reference || competingReading ? null : 'supplier';
  }
  if (!number || !row.unique_number || (!reference && !/\d/u.test(number))) return null;
  if (merchant([row.remote_id, number]) !== row.supplier_name || !words.includes(number)) return null;
  if (!reference && words.some(word => word !== number && /\d/u.test(word) &&
    suppliers.includes(merchant([row.remote_id, word])))) return null;
  return reference ? 'remittance' : 'label_number';
}

export function corroboratesInvoice(row: Evidence): boolean {
  return matchReason(row) !== null;
}
