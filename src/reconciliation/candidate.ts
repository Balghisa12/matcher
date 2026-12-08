import { automaticReason, reviewEvidence, type supplierReader, type Evidence } from './evidence';

export type Candidate = Evidence & {
  transaction_id: string;
  invoice_id: string;
  claimed: boolean;
  invoice_status: string;
  original_number: string | null;
  bank_label: string | null;
  bank_reference: string | null;
  amount: string;
  payment_date: string;
  assignment_version: string | null;
  account_id: string;
  due_date: string;
  supplier: string | null;
  total: string;
  payments_per_bill: string | null;
  auto_eligible: boolean;
};

/** Attach automatic and review evidence to one SQL pair. The serialized result contributes to the saved review revision. */
export function assessCandidate(row: Candidate, read: ReturnType<typeof supplierReader>, knownReferences: ReadonlySet<string>) {
  // The key order and the false value for ineligible rows are part of saved review revisions.
  return {
    ...row,
    automatic: row.auto_eligible && automaticReason(row, read),
    reviewEvidence: reviewEvidence(row, read, knownReferences),
  };
}

export type AssessedCandidate = ReturnType<typeof assessCandidate>;
