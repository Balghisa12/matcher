-- Store one durable review choice per company, payment and invoice, with the evidence revision and human decision.
create table invoice_suggestion (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  transaction_id uuid not null,
  invoice_id uuid not null,
  revision text not null,
  explanation text not null,
  state text not null check (state in ('pending','closed','confirmed','dismissed')),
  decided_by text,
  decided_at timestamptz,
  unique (company_id, transaction_id, invoice_id),
  check ((state in ('confirmed','dismissed')) = (decided_by is not null)),
  check ((decided_by is null) = (decided_at is null))
);
