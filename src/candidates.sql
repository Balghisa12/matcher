with bills as (
  select i.*,
         -- Unicode White_Space plus the byte-order mark, independent of the database locale.
         case when invoice_number collate "C" ~ U&'[^[:space:]\0085\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
              then matching_text(invoice_number) end as number,
         count(*) over (partition by matching_text(invoice_number)) as number_uses
  from buying_invoice i
  where company_id = $1
), plausible as (
  select t.id as transaction_id, i.id as invoice_id, t.matching_paused, t.label, t.reference,
         t.remote_id, i.number, matching_supplier(i.supplier_name) as supplier_name, i.number_uses,
         i.invoice_status,
         array_agg(matching_supplier(i.supplier_name)) over (partition by t.id) as plausible_suppliers,
         count(*) over (partition by t.id, matching_supplier(i.supplier_name)) as supplier_bill_count
  from transaction t
  join account a on a.id = t.account_id
  join bills i on i.company_id = a.company_id
    and i.tax_free_total + i.vat_amount = -t.amount
    and i.due_date between t.date - 3 and t.date + 30
  where a.company_id = $1 and t.status = 'Booked' and t.amount < 0
    and t.deleted_at is null and t.matched_invoice_id is null
    and i.deleted_at is null
), pairs as (
  select plausible.*, count(*) over (partition by invoice_id) as payments_per_bill
  from plausible
  where invoice_status = 'ToPay'
    and not exists (select from transaction claim where claim.matched_invoice_id = plausible.invoice_id)
), choices as (
  select pairs.*, count(*) over payment as bill_count,
         max(payments_per_bill) over payment as most_competing_payments,
         bool_and(number is not null) over payment as all_bills_numbered
  from pairs window payment as (partition by transaction_id)
)
select transaction_id, invoice_id, number as invoice_number, number_uses = 1 as unique_number,
       (bill_count > 1 or supplier_bill_count > 1) as requires_reference, matching_supplier(label) as label,
       matching_text(reference) as reference, matching_text(remote_id) as remote_id,
       supplier_name, plausible_suppliers
from choices
where not matching_paused
  and (number is null or (most_competing_payments = 1 and all_bills_numbered))
