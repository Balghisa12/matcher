# Follow a payment through the matcher

Start with the command in [main.ts](main.ts), read the [candidate query](src/candidates.sql) to see which bills fit, then follow one pair through the [text rules](src/reconciliation/evidence.ts). The last step depends on who can identify the bill. The [automatic job](src/matcher.ts) records clear links, and the [review commands](src/review.ts) let a person settle an uncertain payment.

## Which SFR bill did the €29.99 settle?

On 14 January, Atelier has a booked debit labelled `PRLV SEPA SFR`. The tests use two €29.99 SFR bills, one due 13 January and one due 12 February. Suppose January is marked paid and February is still payable. A **candidate** is a bill that could explain the debit. An **assignment** is the invoice ID actually saved on the bank entry. [Worked CLI case](src/cli-tests/human-review.test.ts#L26)

1. `npm start -- 900997767` passes the company's registration number (SIREN) to `main`. It prints a run ID and calls `runAutoMatching`. Inside `withCompany`, the job locks the source records and resolves the SIREN to exactly one company.
2. `loadCandidates` reads same-company pairs. Both SFR bills have the right total and fall inside the due-date window. January remains evidence even though only February can receive the link. With the label alone, `assessCandidate` finds supplier evidence but no number that distinguishes February. The job refreshes suggestions and leaves this debit open.
3. `npm start -- review 900997767` refreshes the choices again. January appears as context. February has a suggestion ID, an explanation and a revision shared by the payment's choices. Picking February's ID identifies a proposal. Closing the terminal at this point leaves the debit open.
4. From the current review output, copy the selected February choice's `id` and the same payment group's `revision`. The revision identifies the evidence you saw. Replace the placeholders in `npm start -- confirm 900997767 '<suggestion-id>' '<revision>'` with those values and keep the quotes. Confirmation recomputes the evidence inside the lock. A changed rival or even a manual assignment followed by its removal can invalidate the revision. The reviewer must then list the choices again. On success the command sets `transaction.matched_invoice_id`, closes competing choices and records the database login and decision time in `invoice_suggestion`. The invoice's status is a separate field.
5. Change just the bank reference to `SFR-0226` before matching and a unique February number corroborates the supplier. The job can now assign February and insert a `match_link` with reason `remittance` in the same commit. A reference to the paid January bill instead rules February out even for review. [Automatic case](src/cli-tests/automatic.test.ts#L149) · [Unavailable referenced bill](src/cli-tests/human-review.test.ts#L172)

## Command and database boundary

| File | What runs and what the caller receives |
| --- | --- |
| [main.ts](main.ts) | At startup, `main` dispatches no arguments or a single SIREN to `runAutoMatching` (default Atelier), `review` to `listSuggestions` (JSON), `confirm` and `dismiss` to `decideSuggestion` (status text), and `correct` to `correctLink` (status text). Invalid command shapes throw. The outer handlers log failures, set the exit code and close the pool. |
| [src/db.ts](src/db.ts) | Importing this module constructs the shared PostgreSQL connection pool from PG environment settings with local defaults. Its idle-error listener reports lost connections. |
| [src/company.ts](src/company.ts) | `timeout` validates each wait limit. `withCompany` gives the callback a client and a company ID inside one transaction. It locks transaction, account, company and buying_invoice tables across companies, refuses absent or duplicate SIRENs, and returns the callback result after commit. Its nested `onError` remembers backend disconnects so a failed connection is discarded. |

## From possible bills to evidence

[src/candidates.sql](src/candidates.sql) takes the company ID. It counts normalized invoice numbers across that company, then pairs undeleted booked, unassigned debits with undeleted bills whose tax-inclusive total equals the debit and whose due date is between payment day −3 and +30 inclusive. It counts payable unclaimed alternatives and competing payments before dropping paused payments from the output. A held payment can therefore still make a bill contested. Paid, pending and claimed rivals survive as context. Rows are ordered by payment ID and invoice ID.

[src/candidates.ts](src/candidates.ts) reads the SQL file at import time. `loadCandidates` takes the caller's client and company ID and returns an array of assessed pairs. It builds a supplier dictionary from company history and checks which bank references are real invoice numbers anywhere in the company's books. A reference that only identifies the bank entry is excluded from that lookup.

[src/reconciliation/candidate.ts](src/reconciliation/candidate.ts) defines the row shared by SQL and TypeScript. IDs, amounts and dates travel as strings. `assessCandidate` retains the source fields and adds the automatic reason (or null, or false for an ineligible row) and the human-review evidence. Their serialized representation matters because a pending decision may be reopened by a later CLI process.

[src/reconciliation/evidence.ts](src/reconciliation/evidence.ts) reads text already normalized by SQL.

| Function | Rule |
| --- | --- |
| `supplierReader` | Indexes known supplier names and their prefixes. Its returned function reads label words, allowing leading payment markers and bank or invoice identifiers to be skipped while keeping possible full names such as Studio 54. |
| `invoiceIdentifiers` | Requires a usable bill number distinct from the bank tracking ID and suppresses a reference equal to that ID. |
| `supplierEvidence` | Checks whether the complete label can identify this supplier, literally or with a separate invoice token. Ambiguous rival readings can veto the result. |
| `automaticReason` | Returns the text to journal (`supplier`, `label_number` or `remittance`), or null. A supplied remittance must identify this number uniquely. Where multiple bills fit, a supplier reading alone is insufficient. |
| `reviewEvidence` | Accepts supplier evidence with a shared bill number or an unknown bank reference, distinguishing each for display. A reference naming another known company bill vetoes the choice. |
| `corroboratesInvoice` | Convenience predicate used by the text tests. Builds a reader from the row's possible suppliers and reports whether an automatic reason exists. |

## Saving and revisiting decisions

[src/matcher.ts](src/matcher.ts) owns the automatic journal.

- `runAutoMatching` takes a SIREN and an optional run UUID. It creates a run header, refreshes choices, warns once per eligible bill ID with a missing number, then saves corroborated assignments and journal rows together. Final write guards check for dismissed pairs, newly claimed bills and occupied payments. It resolves to the number of new links. Even a zero-link success has a header.
- `correctLink` takes the SIREN and the run, payment and invoice IDs of a recorded automatic link. It checks ownership and assignment version, restores the prior pointer, pauses the payment and stamps the journal with the login and time. It returns “Corrected” or “Already corrected”. An unknown record or intervening assignment edit throws.

[src/reconciliation/suggestions.ts](src/reconciliation/suggestions.ts) builds the view in memory. `describeBill` selects the original number, supplier, amount, due date, status, claim flag and ID for display. `explainChoice` turns evidence into a reason the reviewer should compare bills. `reviewGroups` groups assessed rows by payment, skips automatic winners, and offers only unclaimed payable bills with review evidence. It includes other bills from the first choice's supplier as context. Hashing the entire ordered group ties the revision to all rivals, including their availability and the payment's assignment version.

[src/review.ts](src/review.ts) connects those groups to durable records.

- `syncSuggestions` takes the complete assessed company snapshot and the transaction's client. It creates or refreshes pending rows, closes vanished choices, preserves confirmations and dismissals, and attaches stored IDs to the remaining choices. It returns only groups with pending choices.
- `listSuggestions` takes a SIREN, loads fresh evidence under lock and returns those groups. Listing can update suggestion records while leaving assignments alone.
- `decideSuggestion` takes an action, SIREN, suggestion ID and displayed revision. It refreshes first and returns status text for unknown, closed, already decided or stale choices. Confirmation rechecks that payment and bill are available, saves the link and closes competing choices. Dismissal records a decision for just that pair, leaving rival bills in the evidence. Both decisions store the database login and time.

## Schema and sample data

Apply migrations in filename order. For an existing installation, see the [upgrade procedure](USAGE.md#upgrade-an-existing-starter-database).

| File | What it creates or changes |
| --- | --- |
| [Initial schema](migrations/20260101000000_initial_schema.sql) | Creates company, account, transaction and buying_invoice. A payment belongs to a company through its account. Its nullable matched_invoice_id holds the assignment. |
| [Matching types](migrations/20260102000000_matching_types.sql) | Temporary `pg_temp.legacy_money` accepts recoverable legacy cents under the migration's float precision bound. `pg_temp.legacy_date` accepts valid ISO calendar dates. Both preserve nulls and identify the offending row on conversion failure. The type changes commit together. The permanent `matching_text` lowercases, trims outer whitespace and turns empty text into null. |
| [Match decisions](migrations/20260103000000_match_decisions.sql) | `matching_supplier` also collapses interior whitespace. Adds run headers, link history, a hold flag and an assignment revision sequence. The `assignment_changed` trigger calls `stamp_assignment` before insert or update of the invoice pointer, stamping a new version even when someone writes back the same ID. |
| [Invoice review](migrations/20260104000000_invoice_review.sql) | One suggestion per company/payment/bill triple, with a durable ID, evidence revision, explanation and state. Constraints require a login and time for human decisions. |
| [seeds/seed.sql](seeds/seed.sql) | Inserts the deterministic source accounts, invoices, companies and bank entries for Atelier Lumière and Boulangerie Delorme, including a manual OVH assignment. |
| [scripts/reset.ts](scripts/reset.ts) | At startup `reset` drops and recreates the connected database's public schema. `runSqlFiles` filters for SQL files, sorts names and executes each in order, first migrations then seeds. Reset refreshes planner statistics and closes the pool. Its error handler logs the failure, closes the pool and exits unsuccessfully. |

## Where the expectations come from

The two-bill SFR tests construct their own records. The full sample regression loads the seed file and runs each company twice. Atelier adds 29 links then zero, and Boulangerie adds zero both times. The expected output has **30 assignments** because the manual OVH link was already present. Only the 29 automatic assignments have journal rows. The comparison checks the exact sorted IDs and reasons, so swapping two bills would fail even if the totals stayed the same. [Expected rows](src/fixtures/sample-assignments.txt) · [Sample regression and upgrade test](src/cli-tests/upgrades-sample.test.ts)

Each test module registers its named cases when Vitest loads it. The inline test bodies set up the evidence, call the domain function or CLI and check the returned choices, messages or stored rows. Parameterized cases repeat that body with different inputs.

| File | What to look for |
| --- | --- |
| [src/cli-tests/database.ts](src/cli-tests/database.ts) | On import, chooses a random database name, constructs admin and fixture clients and registers three hooks. `beforeAll` creates the database, migrates it and installs the `audit` trigger, whose SQL function `audit_link` counts assignment updates by inserting rows into writes. `beforeEach` clears the tables and inserts one company and account. `afterAll` closes the fixture client, drops the database and disconnects. |
| Helpers in [database.ts](src/cli-tests/database.ts#L15) | `id` turns a number into a reproducible UUID. `run` launches npm start for the fixture database with a chosen time zone and SIREN. `bill` inserts a payable invoice. `payment` inserts a booked entry with optional reference or existing assignment. `links` reads assigned IDs in payment order, including nulls. `writeCount` counts audit rows to catch repeat writes. |
| [src/cli-tests/automatic.test.ts](src/cli-tests/automatic.test.ts) | Exercises automatic links and abstentions through the CLI, including repeated runs, missing numbers, contested bills, same-supplier rivals, calendar boundaries and historical supplier names. |
| [src/cli-tests/human-review.test.ts](src/cli-tests/human-review.test.ts) | `review` runs a CLI command in the suite database and returns stdout. `list` parses the review JSON. `sfrReview` inserts the two SFR bills and their debit and runs matching. Nested `approve` confirms one choice at a captured revision so concurrent approvals can be tested. Cases check stale evidence, context, attribution, company scope and repeat decisions. |
| [src/cli-tests/corrections-concurrency.test.ts](src/cli-tests/corrections-concurrency.test.ts) | Nested `correct` invokes correction for a selected journalled run. `blocked` checks whether a named session has blocking database processes. The test-only `test_gate` trigger calls the SQL function also named `test_gate` before a journal insert to hold the matcher on an advisory lock. Polling, suspension and cleanup in the writer-delay test exercise timeouts and verify rollback. |
| [src/cli-tests/continuity.test.ts](src/cli-tests/continuity.test.ts) | `cli` runs a fresh process in a chosen checkout. `list` parses its review groups. `savedDecisions` reads attributed decisions and `journal` reads automatic links. Nested `decision` repeats confirmation with the same ID and revision to verify one write. MATCHER_BASE_CHECKOUT can supply an older build for the first half. |
| [src/cli-tests/upgrades-sample.test.ts](src/cli-tests/upgrades-sample.test.ts) | One case rehearses conversion failures, rollback and preservation of a manual assignment in a separate schema. The other compares seeded results with the fixed capture described above. |
| [src/reconciliation/evidence.test.ts](src/reconciliation/evidence.test.ts) | A table feeds normalized labels, references and invoice numbers to the predicate, covering punctuation, digit boundaries and missing evidence. |
| [src/reconciliation/suggestions.test.ts](src/reconciliation/suggestions.test.ts) | Assesses both SFR rows in memory and checks the February choice, its explanation and January context. |

## Running and reading the project

| File | Purpose |
| --- | --- |
| [README.md](README.md) | The exercise brief, accounting objective and quick start. |
| [USAGE.md](USAGE.md) | Commands for setup, matching, human review, correction, upgrades and tests. |
| [FINDINGS.md](FINDINGS.md) | Production risks in the starter, decisions behind the current rules and unresolved accounting questions. |
| [CODE_GUIDE.md](CODE_GUIDE.md) | This file maps each command, rule, database change and test helper to its source. |
| [package.json](package.json) | Defines npm start, db:reset and test, the release version journalled during matching, and runtime and development dependencies. |
| [package-lock.json](package-lock.json) | Pins the npm dependency tree used by npm ci. |
| [docker-compose.yml](docker-compose.yml) | Local PostgreSQL 16 service, connection defaults, port and readiness check. |
| [tsconfig.json](tsconfig.json) | Strict ES2022 TypeScript checking of TS and MTS files with no emitted build by default. |
| [vitest.config.mts](vitest.config.mts) | Exports the configuration at load time. Vitest runs src/**/*.test.ts in Node. |
| [.gitignore](.gitignore) | Excludes installed dependencies, the local grading file and TypeScript seed scripts. |
