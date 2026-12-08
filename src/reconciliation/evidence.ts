// SQL has already folded case and trimmed outer whitespace in all text fields.
export type Evidence = {
  label: string | null;
  reference: string | null;
  remote_id: string | null;
  invoice_number: string | null;
  supplier_name: string | null;
  unique_number: boolean;
  requires_reference: boolean | null;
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

function invoiceIdentifiers(row: Evidence) {
  const number = row.invoice_number;
  if (!number || number === row.remote_id || !/[^\p{White_Space}\uFEFF]/u.test(number)) return null;
  return { number, reference: row.reference === row.remote_id ? null : row.reference };
}

function supplierEvidence(row: Evidence, read: ReturnType<typeof supplierReader>, number: string,
  explicitNumber: boolean): 'supplier' | 'label_number' | null {
  if (!row.label || !row.supplier_name) return null;
  const words = row.label.split(' ');
  const literal = read(words, row.remote_id);
  const uniqueReference = explicitNumber && row.unique_number;
  const tokens = [...new Set(words.filter(word => word !== row.remote_id &&
    (/\d/u.test(word) || (explicitNumber && word === number))))];
  if (literal.length) {
    if (literal.length !== 1 || literal[0] !== row.supplier_name) return null;
    // A known full merchant name takes precedence over a shortened reading.
    const competing = !uniqueReference && tokens.some(token => read(words, row.remote_id, token).some(
      name => name !== row.supplier_name && row.plausible_suppliers?.includes(name)));
    return competing ? null : 'supplier';
  }
  if (!words.includes(number) || (!explicitNumber && !tokens.includes(number))) return null;
  const named = read(words, row.remote_id, number);
  if (named.length !== 1 || named[0] !== row.supplier_name) return null;
  if (!uniqueReference && tokens.some(token => token !== number && read(words, row.remote_id, token).length)) return null;
  return 'label_number';
}

export function automaticReason(row: Evidence, read: ReturnType<typeof supplierReader>): string | null {
  const identifiers = invoiceIdentifiers(row);
  if (!identifiers) return null;
  const { number, reference } = identifiers;
  if (reference && (reference !== number || !row.unique_number)) return null;
  const evidence = supplierEvidence(row, read, number, !!reference);
  if (!evidence || (evidence === 'label_number' && !row.unique_number)) return null;
  if (reference) return 'remittance';
  if (evidence === 'supplier' && row.requires_reference) return null;
  return evidence;
}

export function reviewEvidence(row: Evidence, read: ReturnType<typeof supplierReader>, knownReferences: ReadonlySet<string>) {
  const identifiers = invoiceIdentifiers(row);
  if (!identifiers) return null;
  const { number, reference } = identifiers;
  const identifiesBill = reference === number;
  if (reference && !identifiesBill && knownReferences.has(reference)) return null;
  if (!supplierEvidence(row, read, number, identifiesBill)) return null;
  if (identifiesBill && !row.unique_number) return 'shared_reference';
  if (reference && !identifiesBill) return 'opaque_reference';
  return 'supplier';
}

export function corroboratesInvoice(row: Evidence): boolean {
  return automaticReason(row, supplierReader(row.plausible_suppliers ?? [row.supplier_name])) !== null;
}
