with bills as (
  select i.*, matching_text(invoice_number) as number,
         count(*) over (partition by matching_text(invoice_number)) as number_uses
  from buying_invoice i
  where company_id = $1
), pairs as (
  select t.id as transaction_id, i.id as invoice_id, t.label, t.reference,
         t.remote_id, i.number, i.supplier_name, i.number_uses,
         count(*) over (partition by i.id) as payments_per_bill
  from transaction t
  join account a on a.id = t.account_id
  join bills i on i.company_id = a.company_id
    and i.tax_free_total + i.vat_amount = -t.amount
    and i.due_date between t.date - 3 and t.date + 30
  where a.company_id = $1 and t.status = 'Booked' and t.amount < 0
    and t.deleted_at is null and t.matched_invoice_id is null
    and i.invoice_status = 'ToPay' and i.deleted_at is null
    and not exists (select from transaction claim where claim.matched_invoice_id = i.id)
), choices as (
  select pairs.*, count(*) over payment as bill_count,
         max(payments_per_bill) over payment as most_competing_payments,
         bool_and(number is not null) over payment as all_bills_numbered
  from pairs window payment as (partition by transaction_id)
)
select transaction_id, invoice_id, number as invoice_number, number_uses = 1 as unique_number,
       bill_count > 1 as requires_reference, matching_text(label) as label,
       matching_text(reference) as reference, matching_text(remote_id) as remote_id,
       matching_text(supplier_name) as supplier_name
from choices where most_competing_payments = 1 and (bill_count = 1 or all_bills_numbered)
