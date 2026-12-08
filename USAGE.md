# Match bank payments to supplier invoices

A bank statement tells a company how much it paid. Supplier invoices tell it what it owed. This TypeScript command compares the two in PostgreSQL, one company at a time. When the evidence is clear, it records the invoice ID on the payment. When several bills look plausible, it can offer them for human review. Otherwise the payment stays open.

Consider a €29.99 debit labelled `PRLV SEPA SFR`. January’s SFR bill is already marked paid. February’s bill is open for exactly the same amount. With the label alone, the matcher shows January for context and lets a reviewer choose February. If the bank explicitly names January’s bill, the payment stays open with no suggestion. If it names February’s bill, the matcher can link it automatically. [Follow the example in the findings](FINDINGS.md)

## Reproduce the solution

Use Node.js 26 with npm and Docker Compose. From the repository root, install the dependencies and start PostgreSQL 16.

```sh
npm ci
docker compose up -d --wait
```

Choose an unused name for a **disposable database**. The reset drops its entire public schema and loads two sample companies. The commands below run the reset only if database creation succeeds.

```sh
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=postgres
export PGDATABASE=matcher_demo SIREN=900997767

docker compose exec -T postgres createdb -U postgres "$PGDATABASE" &&
  npm run db:reset &&
  npm start -- "$SIREN" &&
  npm start -- "$SIREN"
```

The SIREN is a company’s nine-digit French registration number. On this sample, the first run for Atelier Lumière records **29 new matches**. The second records **zero**. The manual OVH assignment is still in place. To try the other company, run `npm start -- 812345678`. Boulangerie Delorme adds zero matches on the sample.

## Review an uncertain payment

In the same terminal, list the payments that have plausible choices.

```sh
npm run --silent start -- review "$SIREN"
```

The JSON groups choices by payment. Each choice has a bill, an explanation and a suggestion `id`. The group’s `revision` identifies the evidence you saw. Listing refreshes the suggestions and leaves the payment open. You can return to it later.

Copy the **suggestion ID** and **revision** from the same group. Replace the placeholders below and choose one action.

| Decision | Command |
| --- | --- |
| This bill settles the payment | `npm start -- confirm "$SIREN" '<suggestion-id>' '<revision>'` |
| Dismiss this bill for this payment | `npm start -- dismiss "$SIREN" '<suggestion-id>' '<revision>'` |

Confirmation checks the payment and bill again, then saves the link, the database login and the decision time together. If the evidence changed, list the choices again. Dismissal leaves the payment open. Use individual PostgreSQL logins when decisions need to identify a specific reviewer.

## What qualifies as a match

The starter scored invoices by timing and text and could pick a bill on date alone. The current matcher starts with a booked, unassigned outgoing payment. It looks for bills from the same company whose total, including tax, equals the debit to the cent. The window includes bills due from three days before the payment date through thirty days after it. [Original findings](FINDINGS.md#where-the-first-matcher-went-wrong)

An unclaimed bill marked `ToPay` can receive the link. A paid, pending or already claimed bill can still explain the debit and make another bill ambiguous.

When two bills from the same supplier fit, an automatic match requires an exact invoice number that occurs once for the company. The CLI flags a payable candidate with a missing or whitespace-only invoice number by printing its ID and `missing invoice number`. An empty bank reference can still allow a match when the supplier name and other evidence identify one numbered bill. [Candidate query](src/postgres/payment-candidates.sql) · [Supplier and invoice-number rules](src/reconciliation/evidence.ts)

## Run the tests

With the development dependencies and sample server running, use a database login that can create databases. Each CLI test suite creates and removes its own. Run both commands from the repository root.

```sh
npm test
./node_modules/.bin/tsc --noEmit
```

The 83 cases cover the matching rules, human decisions, manual corrections, concurrent edits and upgrades. The sample regression compares the exact saved payment and invoice IDs and the reasons for automatic links. To check a pending suggestion across two builds, set `MATCHER_BASE_CHECKOUT` to the absolute path of a separately installed older checkout before running the suite. [Command tests](tests/commands) · [Expected sample records](tests/database/sample-assignments.txt)

## Upgrade an existing starter database

Back up the target database and pause matcher jobs. In a separate terminal, set the PostgreSQL connection variables for that database and use a role with permission to change the schema. The starter schema is the first migration. If it is the only one already installed, run the three remaining files in order with `psql` from the checkout root. [Starter schema](migrations/20260101000000_initial_schema.sql)

```sh
psql -X -v ON_ERROR_STOP=1 -d "$PGDATABASE" \
  -f migrations/20260102000000_matching_types.sql \
  -f migrations/20260103000000_match_decisions.sql \
  -f migrations/20260104000000_invoice_review.sql
```

On a partially upgraded database, apply only the missing files, in that order. The first file above moves amounts to exact cents and dates to calendar days. If it rejects a row, reconcile the value with its source record before retrying. The second adds the automatic decision journal and holds. The last creates the suggestion table used by both matching and human review. Existing assignments keep their values. [Migration guide](FINDINGS.md#upgrade-a-populated-database)

## Install the matcher

For a runtime-only installation, set the PostgreSQL connection variables for the target database and set `SIREN` to the company you intend to process.

```sh
npm ci --omit=dev
npm start -- "$SIREN"
```

The runtime role needs the table reads, locks and writes used by the command. Existing payment writers also need `USAGE` on the `assignment_revision` sequence so the database can track edits. Run the tests from a development installation.

## Inspect and correct an automatic assignment

Each automatic run prints a run ID. If the connection drops, look up that ID on the primary database before retrying. In `psql`, substitute the printed ID to see what the run saved. A successful run with zero new links still has a journal header.

```sql
SELECT r.id AS run_id, l.transaction_id, l.invoice_id, l.reason, l.corrected_at
FROM match_run AS r
LEFT JOIN match_link AS l ON l.run_id = r.id
WHERE r.id = '<run-id>'
ORDER BY l.transaction_id;
```

To undo a specific automatic link, take its three IDs from the same row.

```sh
npm start -- correct "$SIREN" '<run-id>' '<transaction-id>' '<invoice-id>'
```

A successful correction records who undid the link and puts the payment on hold for manual reconciliation. A later manual edit takes precedence. Human-confirmed assignments and historical links use the manual accounting process.

## Writer wait limits on PostgreSQL 16

Matching and review lock four tables shared by all companies. A writer for another company can wait while a decision completes. The defaults are `MATCH_LOCK_MS=2000` for each lock, `MATCH_STATEMENT_MS=5000` for each statement and `MATCH_IDLE_MS=3000` for an idle transaction. Each setting takes a positive number of milliseconds. PostgreSQL rolls back uncommitted changes when the connection ends. [Transaction and timeout handling](src/postgres/company-transaction.ts)

<details>
<summary>Inspect the sample query plan</summary>

On a fresh disposable sample, run this from the checkout root before the first matching run. PostgreSQL shows how it found candidate bills for Atelier, including the time spent and the data it read.

```sh
{
  printf '%s\n' 'ANALYZE;' 'PREPARE sample_candidates(uuid) AS'
  cat src/postgres/payment-candidates.sql
  printf '%s\n' ';' "EXPLAIN (ANALYZE, BUFFERS) EXECUTE sample_candidates('c0000000-0000-4000-8000-00000000000a');"
} | docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d "$PGDATABASE"
```

</details>

## Where to read the code

| To follow a payment | Start here |
| --- | --- |
| See which command runs and which company it selects | [CLI entry point](main.ts) · [Company lookup](src/postgres/company-transaction.ts) |
| Follow candidate bills from PostgreSQL into the rules | [Candidate loader](src/postgres/load-candidates.ts) · [Candidate assessment](src/reconciliation/candidate.ts) |
| See what makes a suggestion and how a person’s choice is saved | [Choice rules](src/reconciliation/suggestions.ts) · [Review and confirmation](src/commands/review-suggestions.ts) |
| Trace an automatic assignment or its correction | [Match payments](src/commands/match-payments.ts) · [Correct an assignment](src/commands/correct-assignment.ts) |

The findings explain why the database types and indexes matter and which accounting decisions remain open for late bills, returned debits and instalments. [Database changes](FINDINGS.md#what-changed-underneath) · [Open decisions](FINDINGS.md#what-i-would-settle-before-live-use) · [Original exercise brief](https://github.com/Balghisa12/matcher/blob/afc9c8bf757961a3ffe05bcedafc7f8a100f54ca/README.md)
