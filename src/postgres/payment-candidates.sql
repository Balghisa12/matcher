-- Given one company ID ($1), return payment/invoice pairs and their rivals in stable review order.
-- Count number reuse across the entire company before filtering by amount or availability.
with company_invoices as (
  select i.*,
         -- Unicode White_Space plus the byte-order mark, independent of the database locale.
         case when invoice_number collate "C" ~ U&'[^[:space:]\0085\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
              then matching_text(invoice_number) end as number,
         count(*) over (partition by matching_text(invoice_number)) as number_uses
  from buying_invoice i
  where company_id = $1
),
-- Paid, pending and claimed invoices can explain a debit even when they cannot receive an assignment.
amount_date_pairs as (
  select t.id as transaction_id, i.id as invoice_id, t.matching_paused, t.label, t.reference,
         t.remote_id, t.label as bank_label, t.amount, t.date::text as payment_date,
         t.assignment_version, t.account_id, i.invoice_number as original_number,
         i.due_date::text as due_date, i.supplier_name as supplier, i.tax_free_total + i.vat_amount as total,
         exists (select from transaction claim where claim.matched_invoice_id=i.id) as claimed,
         i.number, matching_supplier(i.supplier_name) as supplier_name, i.number_uses,
         i.invoice_status,
         array_agg(matching_supplier(i.supplier_name)) over (partition by t.id order by i.id rows between unbounded preceding and unbounded following) as plausible_suppliers,
         count(*) over (partition by t.id, matching_supplier(i.supplier_name)) as supplier_bill_count
  from transaction t
  join account a on a.id = t.account_id
  join company_invoices i on i.company_id = a.company_id
    and i.tax_free_total + i.vat_amount = -t.amount
    and i.due_date between t.date - 3 and t.date + 30
  where a.company_id = $1 and t.status = 'Booked' and t.amount < 0
    and t.deleted_at is null and t.matched_invoice_id is null
    and i.deleted_at is null
),
-- Count competing payments before dropping holds. A paused payment can still explain this invoice.
payable_pairs as (
  select amount_date_pairs.*, count(*) over (partition by invoice_id) as payments_per_bill
  from amount_date_pairs
  where invoice_status = 'ToPay'
    and not claimed
),
-- Keep unnumbered payable rivals here so a malformed bill cannot make another candidate look unique.
payment_competition as (
  select payable_pairs.*, count(*) over payment as bill_count,
         max(payments_per_bill) over payment as most_competing_payments,
         bool_and(number is not null) over payment as all_bills_numbered
  from payable_pairs window payment as (partition by transaction_id)
)
-- Return rivals alongside selectable bills. Unnumbered candidates reach the CLI for a warning.
select p.transaction_id, p.invoice_id, p.number as invoice_number, p.number_uses = 1 as unique_number,
       (c.bill_count > 1 or p.supplier_bill_count > 1) as requires_reference, matching_supplier(p.label) as label,
       matching_text(p.reference) as reference, matching_text(p.remote_id) as remote_id,
       p.supplier_name, p.plausible_suppliers, p.claimed, p.invoice_status, p.original_number,
       p.reference as bank_reference, p.bank_label, p.amount, p.payment_date, p.assignment_version, p.account_id, p.due_date, p.supplier, p.total,
       c.payments_per_bill,
       c.invoice_id is not null and (p.number is null or
         (c.most_competing_payments = 1 and c.all_bills_numbered)) as auto_eligible
from amount_date_pairs p left join payment_competition c using (transaction_id, invoice_id)
where not p.matching_paused
order by p.transaction_id, p.invoice_id
