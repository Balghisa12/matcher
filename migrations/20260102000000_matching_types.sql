-- Convert legacy money and due dates together. Invalid input aborts the upgrade so existing records can be reconciled.
begin;

-- A float4 below 2^17 has spacing less than one cent. Require the nearest
-- cent to reproduce the stored float, assuming the source feed used cents.
create function pg_temp.legacy_money(value real, row_id uuid, field text)
returns numeric language plpgsql strict as $$
declare
  cents numeric;
begin
  if abs(value) < 131072 then
    cents := round(value::double precision::numeric, 2);
    if cents::real = value then
      return cents;
    end if;
  end if;
  raise exception 'Reconcile %.% with source: REAL value % cannot safely identify cents',
    field, row_id, value;
end $$;

create function pg_temp.legacy_date(value text, row_id uuid)
returns date language plpgsql strict as $$
begin
  if value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' and pg_input_is_valid(value, 'date') then
    return value::date;
  end if;
  raise exception 'Reconcile buying_invoice.due_date for % with source: invalid ISO date %',
    row_id, value;
end $$;

alter table transaction alter column amount type numeric(18,2)
  using pg_temp.legacy_money(amount, id, 'transaction.amount');
alter table buying_invoice
  alter column tax_free_total type numeric(18,2)
    using pg_temp.legacy_money(tax_free_total, id, 'buying_invoice.tax_free_total'),
  alter column vat_amount type numeric(18,2)
    using pg_temp.legacy_money(vat_amount, id, 'buying_invoice.vat_amount'),
  alter column due_date type date using pg_temp.legacy_date(due_date, id);

drop function pg_temp.legacy_money(real, uuid, text), pg_temp.legacy_date(text, uuid);

-- The bank fields and the company's invoice-number collision check use
-- exactly the same case and outer-whitespace rules.
create function matching_text(value text) returns text
language sql immutable strict parallel safe as $$
  select nullif(lower(regexp_replace(value, '^[[:space:]]+|[[:space:]]+$', '', 'g')), '')
$$;

commit;
