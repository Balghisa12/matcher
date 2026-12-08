import { expect, it } from 'vitest';
import { corroboratesInvoice } from '../../src/reconciliation/evidence';

it.each([
  ['VIR SFR A-42', 'A-42', 'A-42', true],
  ['SFR A-420', null, 'A-42', false],
  ['SFR A-42', 'A-420', 'A-42', false],
  ['SFR A/0042', null, 'A/0042', true],
  ['SFR A/0042', null, 'A-0042', false],
  ['SFR A/0042', null, 'A/42', false],
  ['SFR A-42 A-43', null, 'A-42', false],
  ['SFR', 'BNK-42', 'A-42', true],
  ['SFR', 'BNK-43', 'A-42', false],
  ['SFRI', null, 'A-42', false],
  ['SFR SARL', null, 'A-42', false],
  ['Other A-42', null, 'A-42', false],
  [null, null, null, false],
  ['   ', '', '', false],
  ['SFR', null, '\u0085', false],
] as const)('checks %s with remittance %s against %s', (label, reference, invoice_number, expected) => {
  expect(corroboratesInvoice({ label: label?.trim().toLowerCase() || null,
    reference: reference?.trim().toLowerCase() || null,
    invoice_number: invoice_number?.toLowerCase() || null, remote_id: 'bnk-42',
    unique_number: true, requires_reference: false, supplier_name: 'sfr' })).toBe(expected);
});
