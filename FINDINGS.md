# Which bill did the €29.99 pay?

On 14 January, a company sees `PRLV SEPA SFR` on its bank statement. €29.99 has left its account. Its supplier invoices arrive separately, by upload or email. Each invoice has the supplier’s own bill number. **Matching** means recording which bill that payment settled. The bank has already moved the money.

The company has two bills from SFR for exactly €29.99.

| Invoice number | Due date | What the accounts say |
| --- | --- | --- |
| `SFR-0126` | 13 January | Already paid |
| `SFR-0226` | 12 February | Still to pay |

February looks tempting. But this debit could be *why January is already marked paid*. The bank named the supplier and gave no clue about the month. Assigning it to February would make the books look settled and hide the mistake.

A **candidate** is a bill whose amount and date fit the payment. A **suggestion** is a bill the reviewer can choose. An **assignment** is the link saved on the payment. For this debit, the bank reference determines what happens.

| Bank reference | What happens to the €29.99 debit |
| --- | --- |
| Empty (supplier label alone) | The payment stays open. The reviewer can choose February and sees the paid January bill for context. |
| `SFR-0126` (January) | The payment stays open. The reference identifies the already-paid January bill, so the reviewer has no selectable suggestion. |
| `SFR-0226` (February) | The reference identifies the eligible February bill. The matcher assigns it automatically, exactly once. |

The CLI tests check the saved assignments and the choices shown to the reviewer. [Automatic assignments](tests/commands/match-payments.test.ts) · [Paid January context](tests/commands/human-review.test.ts#L26) · [Review with a reference to a paid bill](tests/commands/human-review.test.ts#L172)

## From bank payment to invoice

The **label** is the description on the bank statement, such as `PRLV SEPA SFR`. The **reference** is an optional note or code sent with the payment. In the example above, `SFR-0226` identifies February’s invoice. A collection code like `COLLECTION-803` tells us which debit the bank processed but leaves the invoice unclear.

### How the matcher chooses

Start with a booked debit that has no invoice link or hold. The matcher looks in the same company’s books for bills with the exact total, down to the cent. A bill’s due date can fall anywhere from three days before the payment to 30 days after it.

```mermaid
flowchart TD
    accTitle: How a bank payment gets an invoice match
    accDescr: A clear match is saved. Plausible bills go to a reviewer. A payment with no eligible suggestion stays open.
    debit["One outgoing<br/>bank payment"]
    bills["Check exact total<br/>and date window"]
    clear{"One clear,<br/>eligible match?"}
    link["Link bill to payment.<br/>Record why."]
    choices{"Any eligible bills<br/>to review?"}
    review["Offer choices.<br/>Keep payment open."]
    open["Keep payment open.<br/>No suggestion."]

    debit --> bills --> clear
    clear -->|Yes| link
    clear -->|No| choices
    choices -->|Yes| review
    choices -->|No| open
```

An **eligible bill** has an invoice number, is still to pay and is available to claim. If two bills from the same supplier fit, an automatic link needs the supplier name and an exact invoice number that occurs once for the company. That number can appear in the reference or in the label.

### Who does what when the reference is empty

Read this sequence from top to bottom. January and February both fit the €29.99 debit. January is already marked paid. The reviewer can choose February if they have evidence that the payment was for that bill.

```mermaid
sequenceDiagram
    accTitle: Reviewing the SFR debit with an empty bank reference
    accDescr: January is already paid. A reviewer can choose February. The matcher checks the evidence again before saving the decision.
    autonumber
    actor R as Reviewer
    participant M as Matcher
    participant DB as Accounts database

    M->>DB: Look up bills for the €29.99 SFR debit
    DB-->>M: January is paid. February is still to pay.
    Note over M,DB: Both bills fit. The payment stays open.
    R->>M: List payments to review
    M-->>R: January for context. February can be chosen.
    R->>M: Confirm February from this list
    M->>DB: Read the payment and bills again
    DB-->>M: Return their current details
    alt The choice is still valid
        M->>DB: Save the link, reviewer login and time together
        M-->>R: February is linked to the payment
    else The evidence for this choice changed
        M-->>R: Reopen the list before choosing again
    end
```

The reviewer can also dismiss February and leave the debit open, or close the review and keep the choice for later. If an automatic link turns out to be wrong, an operator can undo it. That puts the payment on hold. [Try the review commands](USAGE.md#review-an-uncertain-payment) · [Correct an automatic link](USAGE.md#inspect-and-correct-an-automatic-assignment)

## Reviewing an uncertain payment

A suggestion ID identifies one payment and invoice. The revision identifies the evidence displayed for the entire payment, including its rivals. Listing choices refreshes pending suggestions. Confirmation reads the evidence again under lock. A new rival or a manual edit to the assignment can invalidate the revision, even if the payment looks open again. On success the matcher links the payment, closes competing choices and records the database login and decision time together. Dismissal records the decision for that pair and leaves the payment open. [Review commands and JSON](USAGE.md#review-an-uncertain-payment)

### When the bank supplies a reference

An unknown collection code still allows human review. A reference identifying a different bill in the company rules out a conflicting suggestion. If two bills share the referenced number, the reviewer sees why the number is ambiguous and can compare their due dates. [Human review tests](tests/commands/human-review.test.ts)

## Where the first matcher went wrong

The starter filtered bills by amount and date, then scored them for timing and familiar text. A bill could win on date alone. We ranked these findings by the harm they could cause to the accounts. [Original implementation](https://github.com/Balghisa12/matcher/blob/afc9c8bf757961a3ffe05bcedafc7f8a100f54ca/src/commands/match-payments.ts)

1. **It could erase an accountant’s work.** A person chose an invoice while the job was running. The job then saved its earlier choice over theirs.
2. **It could use one bill twice.** It dropped the sign from the bank amount. A €29.99 debit and a €29.99 incoming receipt both claimed the SFR bill in a test. Two outgoing payments could also claim it.
3. **Part of a number could pass for the whole number.** `A-42` matched inside `A-420`. The bank’s separate reference field was ignored. On a tie, the first row returned by the database won.
4. **A cent or a day could change the winner.** The old amount type could round distinct cent values to the same number. Missing tax could count as zero. Measuring days as elapsed hours moved a cutoff date in Paris.
5. **The reported total could hide unfinished work.** A failure halfway through left earlier links in place. A later run could count them again. An operator could not tell what had actually changed.
6. **A company lookup could pick the wrong books.** If two companies shared a registration number, the starter used the first. A payment with a missing account could disappear from the search.
7. **It fetched every invoice for every bank entry.** For the sample company, 35,017 invoice rows fetched 1,200 times meant **42,020,400 rows** sent from PostgreSQL to the program.

## How a payment gets a decision today

**Start with one company.** The command takes its nine-digit French registration number, called a SIREN, and requires exactly one company to match. It looks for booked debits, meaning money recorded as leaving that company’s accounts. Only an open, unassigned payment can receive a new link. [Command entry point](main.ts) · [Database connection](src/postgres/pool.ts)

**Find the bills that fit.** SQL is the language the program uses to ask PostgreSQL which bills could explain the debit. Each possible bill is a candidate. Its total including tax must equal the debit, down to the cent. The due date can fall from three calendar days before the payment to 30 days after it, including both ends. Both SFR bills fit. Only an unclaimed bill marked `ToPay` can receive the link. Paid, pending and already claimed bills from the same supplier still count when judging whether the payment is ambiguous. If another payment could claim the same candidate bill, the job leaves the decision open. [Candidate query](src/postgres/payment-candidates.sql)

**Read the whole name and number.** In `SEPA Studio 54`, the digits belong to a possible supplier name. An older bill from `Studio 54` helps prevent a link to a supplier called `Studio` whose invoice number is `54`. Supplier names tolerate extra spaces. Invoice numbers ignore case and outer spaces but keep punctuation, leading zeros and interior spaces.

When several bills fit, the matcher needs supplier evidence and an exact invoice number that occurs once for the company. That number can appear in the bank’s reference field or as a separate number in the label. The bank’s own tracking ID identifies the payment and is excluded as invoice evidence. [Text matching rules](src/reconciliation/evidence.ts)

**Check whose number is missing.** A candidate bill with a missing, empty or whitespace-only invoice number stays open. The command prints the bill’s internal database ID and `missing invoice number` for review. A blank payable bill still counts as a rival, so its presence cannot make another bill look like the only choice. A *payment* with an empty bank reference can still match a properly numbered bill on the full supplier name when there is one clear candidate. [Blank-number tests](tests/commands/invoice-eligibility.test.ts)

**Save a link a person can trace.** The matcher puts the invoice ID on the payment. The invoice’s paid status is a separate field. In the same database transaction the matcher records the run, payment, invoice and reason in a journal. PostgreSQL saves both changes together or rolls them back. An operator can undo a specific automatic link while it is current. A later human choice takes precedence, even if it confirms the same invoice. After a correction the payment stays on hold for review. [Automatic matching](src/commands/match-payments.ts) · [Correction](src/commands/correct-assignment.ts) · [How to inspect a run](USAGE.md#inspect-and-correct-an-automatic-assignment)

## What changed underneath

A **migration** updates a database that already contains records. We moved money to `numeric(18,2)` for exact cents and due dates to `date` for calendar days. If the migration cannot recover the cents or read a valid date, it stops and identifies the row. Another migration adds the decision journal and tracks later edits to a payment’s link. [Money and date migration](migrations/20260102000000_matching_types.sql) · [Journal migration](migrations/20260103000000_match_decisions.sql)

An **index** helps the database find a row by a key. The four original tables each had a primary-key index. The two journal tables and the review table each add a primary-key index. Review also has a unique index on company, payment and invoice, for eight indexes in total. An extra index for searches by company or amount is still an option to measure on a larger dataset. The reduction in repeated reads came from finding possible pairs in one query.

On the fresh Atelier sample the candidate query returned **2,754 pairs**, including one invoice flagged for a blank number. A separate lookup returned 55 supplier names. Only 29 pairs became new links. [Original tables](migrations/20260101000000_initial_schema.sql) · [Candidate query](src/postgres/payment-candidates.sql)

The shipped command runs with only the packages it needs in production. For local practice, the reset script builds a disposable database from the migrations and the two-company sample. An existing database has its own upgrade procedure. [Sample data](seeds/seed.sql) · [Reset script](scripts/reset.ts) · [Install and upgrade](USAGE.md#install-the-matcher)

## Upgrade a populated database

The migrations convert legacy amounts and dates, add the automatic assignment journal, then add human review records. Existing assignments carry forward. The deterministic seed supplies both sample companies for disposable resets. [Migration order and upgrade commands](USAGE.md#upgrade-an-existing-starter-database) · [Sample seed](seeds/seed.sql)

## Following the rules in code

| Follow a payment | Source |
| --- | --- |
| Dispatch the command and select one company under lock | [CLI](main.ts) · [Company transaction](src/postgres/company-transaction.ts) |
| Find candidates and compare them with supplier names and known invoice references in the company’s books | [Candidate query](src/postgres/payment-candidates.sql) · [Candidate loader](src/postgres/load-candidates.ts) |
| Read supplier and number evidence, assess each pair, then group choices and calculate the evidence revision | [Text evidence](src/reconciliation/evidence.ts) · [Candidate and assessed candidate types](src/reconciliation/candidate.ts) · [Suggestion rules](src/reconciliation/suggestions.ts) |
| Save clear links and journal exactly the assignments made by the run | [Match payments](src/commands/match-payments.ts) |
| Refresh durable suggestions, preserving IDs and earlier decisions, then list, confirm or dismiss | [Pending suggestions](src/postgres/pending-suggestions.ts) · [Review commands](src/commands/review-suggestions.ts) |
| Undo a recorded automatic assignment if its version still matches and place the payment on hold | [Correct assignment](src/commands/correct-assignment.ts) |

## What we checked

All 83 cases exercise the same behavior before and after the move. The rule tests run in memory. Each CLI or database suite creates its own PostgreSQL database. [Supplier and invoice evidence](tests/rules/evidence.test.ts) · [Suggestion rules](tests/rules/suggestions.test.ts) · [Fixture setup](tests/database/fixture.ts)

- Payment tests cover eligible debits and invoices, exact cents and dates, conflicting supplier names, and repeated runs. [Invoice eligibility](tests/commands/invoice-eligibility.test.ts) · [Matching payments](tests/commands/match-payments.test.ts)
- Human decisions survive separate CLI sessions. A pending ID and revision from the older checkout can confirm the same choice once. Correction tests exercise concurrent writers, later edits and rollback. [Review](tests/commands/human-review.test.ts) · [Continuity](tests/commands/review-continuity.test.ts) · [Corrections and concurrency](tests/commands/corrections-concurrency.test.ts)
- Atelier adds 29 automatic links, then zero. Boulangerie adds zero both times. The 30 assignments include a pre-existing manual OVH link. The sample test checks every payment ID, invoice ID and automatic reason. [Upgrade and sample tests](tests/database/upgrade-and-sample.test.ts) · [Expected rows](tests/database/sample-assignments.txt)

## What I would settle before live use

**When is the invoice list complete?** In a four-month example, bills fell due on the 10th and payments arrived on the 14th. The three-day lookback hid each month’s own bill. January’s payment linked to February, February’s to March, and March’s to April. I would ask the invoice provider how we know the month’s bills are complete, which invoice-number formats it guarantees, and what its “paid” status means. I would ask the bank which fields identify an invoice. A year in a label can look exactly like an invoice number.

**How should accounting handle returns and instalments?** A rejected €100 debit kept its bill even after the bank retried the payment. In another example, €50 intended as half of a €100 bill claimed a different €50 bill. The matcher currently handles one full payment for one bill. We need a rule for releasing a returned payment’s claim and a way to record how much of each bill has been paid. An operator also needs to see when a payment on hold, a deleted payment or a reused invoice number blocks a match.

**What would make a rollout convincing?** I would first compare proposed links on a copy of the data with an accountant’s answers. Older links need their own review. One upgrade rehearsal preserved 508 links. Eight belonged to incoming credits, and 13 invoices appeared twice. A two-company test also showed a job delaying another company’s writer because it locks four shared tables. I would test narrower locks and rehearse the upgrade, restore and correction on the deployment host. The exercise is ready to run and explain. Those checks come before unattended writes to customer accounts. [Database wait limits](USAGE.md#writer-wait-limits-on-postgresql-16)
