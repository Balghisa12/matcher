# Which invoice did this payment settle?

On 14 January, €29.99 leaves a company’s bank account. The bank labels the
payment `PRLV SEPA SFR`. The company has two bills from SFR.

| Invoice number | Amount | Due date | Status |
| --- | ---: | --- | --- |
| `SFR-0126` | €29.99 | 13 January | Paid |
| `SFR-0226` | €29.99 | 12 February | ToPay |

If we look only at bills marked `ToPay`, February seems the obvious choice.
Yet this debit could be the reason January is marked `Paid`. Assigning it to
February would make one payment appear to account for two months.

The matcher leaves the payment open. Give it the exact February invoice number
and it links February once. Give it the January number and it leaves the payment
open because that bill is already marked paid. All three outcomes come from the
same test. [SFR example in the integration suite](src/cli.test.ts)

## Where the starter could go wrong

These findings are ranked by their cost to the accounts. A missing link is
visible to the person reconciling the books. An incorrect one can look finished.

1. **It could erase an accountant’s work.** In a test with two database
   connections, a person selected an invoice while the matcher waited. When the
   edit finished, the matcher replaced the person’s choice with its own.
2. **It could link two bank entries to one bill.** The starter compared amounts
   after dropping the sign. In one test it linked both a €29.99 debit and a
   €29.99 incoming receipt to the same SFR bill. Two outgoing payments could
   also claim the same bill because each was decided independently.
3. **Part of a number could pass for the whole number.** The starter gave
   `A-42` credit for appearing inside `A-420`. It ignored the bank’s separate
   reference field. When two bills scored equally, the first row returned won.
4. **Cents and calendar days could change the result.** The database’s old
   number type could round two amounts a cent apart to the same value. Date
   calculations crossed the wrong calendar boundary in Paris. Missing VAT could
   be treated as zero, and one missing supplier name could skip a whole payment.
5. **The reported total could hide a failure.** A write could fail after earlier
   links had been saved, and the command still reported success. A rerun could
   count old links again. Even an update that changed zero rows could count.
6. **It could select the wrong company.** When two companies shared a
   registration number, the starter used the first one returned. A payment with
   a missing account silently disappeared from the search.
7. **Every payment caused a fresh read of every company invoice.** As both lists
   grew, database traffic grew with their product. On the sample, this meant
   fetching the same 35,017 invoice rows 1,200 times.

The original matching loop is short enough to follow these decisions in order.
[Starter implementation](https://github.com/Balghisa12/legalplace-matcher/blob/afc9c8bf757961a3ffe05bcedafc7f8a100f54ca/src/matcher.ts)

## How a payment moves through the revised matcher

**Find the bills that fit.** The command selects exactly one company by its
registration number. For each booked, unmatched debit, PostgreSQL compares the
amount with the bill total including VAT, using exact decimals. The due date
must fall between three calendar days before the payment and 30 days after it,
including both endpoints. The migration rejects old values it cannot convert
safely. [Money and date migration](migrations/20260102000000_matching_types.sql)

**Count the possible explanations.** Only an unclaimed `ToPay` bill can receive
a new link. A paid, pending or already linked bill from the same supplier can
still explain the debit. Two payable bills, or two plausible bills from the
same supplier, require an exact, unique invoice number. If any candidate
also fits another eligible debit, the matcher leaves the payment open. [Candidate query](src/candidates.sql)

**Read the supplier’s whole name.** With one clear candidate and no invoice
reference, the full supplier name can support a match. Extra spaces in a
supplier name are harmless. Digits can be meaningful. An old bill from
`Studio 54` helps the matcher recognize that merchant on a new payment and avoid
reading `54` as an invoice from a different supplier called `Studio`. Invoice
numbers themselves ignore case and outer spaces but keep punctuation, leading
zeros and interior spacing. `A/0042` and `A/42` are distinct. [Text matching rules](src/evidence.ts)

**Record what happened.** The matcher saves the invoice ID on the payment and
logs the run, payment, invoice and reason together. The bill keeps its own
workflow status. A failed write rolls back the run. An operator can undo a
recorded link while it is still current. A later manual confirmation takes
precedence, even if it chose the same invoice. A corrected payment stays on
hold for review. [Correction procedure](README.md#inspect-and-correct-an-automatic-assignment)

## What the tests and sample show

On the sample company, the starter returned **42,020,400 invoice rows** across
its repeated reads. The revised candidate query returned **169 payment–invoice
pairs**. A separate query returned **55 supplier names** from the company’s
history. Each query scanned the invoice table once. The two new indexes support
the log tables’ primary keys, `match_run(id)` and `match_link(run_id, transaction_id)`.
The repeated reads disappeared because SQL now finds the candidates together.

The starter had two tests for text trimming and date subtraction. The matcher
now has **14 text cases and 35 PostgreSQL integration cases** covering the
command and migrations. On a fresh sample the first run made **29 new links**,
preserved the existing manual link, and the next run made **zero**. That is a
check on repeat runs. Measuring accuracy requires a sample in which an accountant
has identified the correct invoice for each payment. [Run the checks](README.md#reproduce-the-solution)

## What I would settle before deployment

**Enforce the naming rule at import.** In a separate check, an invoice whose
number contained only spaces still received a supplier-only match. Agree the
permitted formats with the invoice source, flag invalid numbers on import, and
keep those bills out of automatic matching. This is the first fix I would make.

**Establish what the bank and invoice feeds guarantee.** An amount or a date in
a bank label can itself look like an invoice number. A new merchant may be
absent from invoice history. And if the January SFR bill arrives tomorrow, a
decision made today can see only February. The earlier link stays in place.
Accounting examples and the bank’s definition of its reference field would help
decide when to wait.

**Define how a balance is settled.** Two €50 payments can settle a €100 bill.
The matcher handles a single full-value payment in a EUR ledger. Supporting
installments requires an amount allocated from each payment and a remaining
balance. Accounting also needs to define when a refund or deleted payment
releases a link and what marking a bill `Paid` guarantees.

Before enabling live writes, I would review proposed matches with accounting,
rehearse the database upgrade and restore with the intended permissions, and
measure waits while two companies import payments at once. The matcher locks
shared tables. That measurement can also tell us whether an index on previously
linked payments is worth its cost on each write. [Database wait limits](README.md#writer-wait-limits-on-postgresql-16)
