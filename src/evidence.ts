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

const paymentPrefixes = new Set(['vir', 'prlv', 'sepa', 'cb', 'transfert']);

// Build this lookup once per run. Only extend a reading if it is still the
// beginning of a known name, even when a repeated number could be part of it.
export function supplierReader(names: Iterable<string | null>) {
  const suppliers = new Set<string>();
  const prefixes = new Set<string>();
  for (const name of names) {
    if (!name) continue;
    suppliers.add(name);
    let prefix = '';
    for (const word of name.split(' ')) {
      prefix = prefix ? prefix + ' ' + word : word;
      prefixes.add(prefix);
    }
  }
  return (words: string[], remote: string | null, number: string | null = null) => {
    let readings = new Set(['']);
    for (const word of words) {
      const next = new Set<string>();
      for (const prefix of readings) {
        if (word === remote || word === number || (!prefix && paymentPrefixes.has(word))) next.add(prefix);
        const extended = prefix ? prefix + ' ' + word : word;
        if (prefixes.has(extended)) next.add(extended);
      }
      readings = next;
    }
    return [...readings].filter(name => suppliers.has(name));
  };
}

export function matchReason(row: Evidence, read: ReturnType<typeof supplierReader>): string | null {
  const number = row.invoice_number;
  if (!number || !/[^\p{White_Space}\uFEFF]/u.test(number)) return null;
  if (!row.label || !row.supplier_name || number === row.remote_id) return null;
  const reference = row.reference === row.remote_id ? null : row.reference;
  if (reference && (reference !== number || !row.unique_number)) return null;

  const words = row.label.split(' ');
  const literal = read(words, row.remote_id);
  const tokens = [...new Set(words.filter(word => /\d/u.test(word) && word !== row.remote_id))];
  if (literal.length) {
    if (literal.length !== 1 || literal[0] !== row.supplier_name) return null;
    if (reference) return 'remittance';
    if (row.requires_reference) return null;
    // A historical name can veto misreading the merchant, but only an
    // amount/date-plausible bill can compete with a literal supplier match.
    const competing = tokens.some(token => read(words, row.remote_id, token).some(
      name => name !== row.supplier_name && row.plausible_suppliers?.includes(name)));
    return competing ? null : 'supplier';
  }
  if (!row.unique_number || !words.includes(number) || (!reference && !tokens.includes(number))) return null;
  const named = read(words, row.remote_id, number);
  if (named.length !== 1 || named[0] !== row.supplier_name) return null;
  if (!reference && tokens.some(token => token !== number && read(words, row.remote_id, token).length)) return null;
  return reference ? 'remittance' : 'label_number';
}

export function corroboratesInvoice(row: Evidence): boolean {
  return matchReason(row, supplierReader(row.plausible_suppliers ?? [row.supplier_name])) !== null;
}
