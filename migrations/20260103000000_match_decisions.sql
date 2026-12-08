-- Extend the matching schema with automatic assignment history, payment holds and a version for detecting later edits.
begin;
create function matching_supplier(value text) returns text
language sql immutable strict parallel safe as $$
  select regexp_replace(matching_text(value), '[[:space:]]+', ' ', 'g')
$$;

create table match_run (
  id uuid primary key,
  company_id uuid not null,
  matcher_version text not null,
  started_at timestamptz not null default clock_timestamp()
);
create table match_link (
  run_id uuid not null references match_run,
  transaction_id uuid not null,
  previous_invoice_id uuid,
  invoice_id uuid not null,
  assignment_version bigint not null,
  reason text not null,
  linked_at timestamptz not null default clock_timestamp(),
  corrected_at timestamptz,
  corrected_by text,
  primary key (run_id, transaction_id)
);

create sequence assignment_revision;
alter table transaction add column assignment_version bigint,
  add column matching_paused boolean not null default false;
create function stamp_assignment() returns trigger language plpgsql as $$
begin
  new.assignment_version := nextval('assignment_revision');
  return new;
end $$;
create trigger assignment_changed before insert or update of matched_invoice_id on transaction
for each row execute function stamp_assignment();
analyze transaction, account, company, buying_invoice;
commit;
