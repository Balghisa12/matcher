# Auto-matching: bank transactions ↔ supplier invoices

## Context

Our customers' bank transactions and their supplier invoices come from different systems:
transactions from bank feeds, invoices from uploads and email ingestion. This job pairs them
automatically so the customer doesn't have to do it by hand. An incorrect pairing is worse
than no pairing at all. It writes an incorrect accounting record, and the customer is unlikely
to notice it.

## What's here

- `migrations/`: the database schema.
- `seeds/`: a deterministic dataset for two companies.
- `src/matcher.ts`: the revised matching job and guarded operator correction.
- `main.ts`: the entry point. It runs the job for one company and prints a summary.

Here's how the job is meant to work. It goes through every unmatched outgoing transaction of a
company and looks for the supplier invoice that transaction pays. That's the invoice whose
total equals the transaction amount, with a due date between 3 days before and 30 days after
the transaction date. When it finds one, it records the match. When there's no convincing
candidate, it leaves the transaction unmatched. A payable candidate with a missing or
whitespace-only invoice number stays open for review. The CLI writes its invoice ID
and the reason to stderr. A payment with no bank reference can still match a numbered
invoice on the full supplier name when the existing uniqueness checks pass.

## Setup

For a new disposable database, follow the reproduction commands below. For an existing starter database, use the in-place upgrade below. The reset script drops the entire public schema.

## What we'd like from you

Please do these in this order:

1. **`FINDINGS.md`**: your critique of this implementation, **ranked by how much each point
   would hurt us in production**. For each point, state the consequence concretely. We care more
   about the ranking and the reasoning than about how long the list is.
2. **A reworked implementation, with tests.** Keep the overall shape: a `tsx` entry point,
   raw SQL through `pg`, no ORM. Beyond that, use whatever you need, including **any libraries and any test
   runner you like**. If you think the schema needs to change, change it; a migration is fine. You
   don't have to keep the existing function signature.
3. **A short note.** A few paragraphs at the end of `FINDINGS.md` is fine. Tell us what you
   deliberately left undone, what you'd need from the product side to decide properly, and
   what you'd build next.

## Time

We think this takes about 3–4 hours. Please don't spend a full day on it. If you run out of
time, tell us what you'd have done next; that answer counts.

## Ground rules

You can use any tooling, any libraries and AI assistants. In the follow-up conversation,
though, you'll need to be able to explain and defend every line.

## Reproduce the solution

From this checkout, use Node 26 and PostgreSQL 16 (the compose service above supplies PostgreSQL). Install with `npm ci`. With the service running, the defaults are localhost:5432 and postgres/postgres. For a different service set PGHOST, PGPORT, PGUSER and PGPASSWORD. The suite connects to the postgres maintenance database and needs a role with CREATEDB. It creates and drops its own UUID-named database. PGDATABASE is ignored by the suite.

```sh
docker compose up -d --wait
npm test
./node_modules/.bin/tsc --noEmit
docker compose exec postgres createdb -U postgres matcher_demo
export PGDATABASE=matcher_demo
npm run db:reset
npm start
npm start
```

On the complete sample, the two runs report 29 new matches and then zero. The example reset targets the newly created disposable database. To choose another company use `npm start -- 123456789`. The default SIREN is 900997767. To measure candidate selection, run the following after a fresh disposable reset and before the first matcher run, from the checkout root.

```sh
{ echo 'ANALYZE; PREPARE candidates(uuid) AS'; cat src/candidates.sql; echo "; EXPLAIN (ANALYZE, BUFFERS) EXECUTE candidates('c0000000-0000-4000-8000-00000000000a');"; } | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d matcher_demo
```

## Upgrade an existing starter database

From the checkout root, apply the type migration **once**, followed by the decision migration below, to the populated PostgreSQL 16 database before running the revised CLI. The example uses the compose database named `matching`.

```sh
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d matching < migrations/20260102000000_matching_types.sql
```

With a local PostgreSQL client, use `psql -v ON_ERROR_STOP=1 -d "$PGDATABASE" -f migrations/20260102000000_matching_types.sql` against the intended database. The upgrade rewrites the money and date columns under table locks, so schedule it when writes can wait. NULLs and existing links survive. It accepts valid YYYY-MM-DD dates and assumes legacy money came from cent-valued inputs. Below 131,072 in absolute value, the nearest cent must round-trip to the original REAL. At larger magnitudes distinct cents can share a REAL. An invalid date or unsafe amount aborts all changes with the field and row ID. Reconcile that row against the original bank or invoice record. For legitimate large amounts, stage the verified source decimals and use them directly for the affected rows in a reviewed migration.

## Install the matcher

Stop existing matcher jobs and back up the target database. Apply any missing migrations in order, starting with the money and date migration described above and then the decision log migration below. If both are already in place, go straight to installing the runtime dependencies.

Review role grants with the database owner. The migration needs schema ownership. The CLI needs the existing table locks, reads, pointer updates, sequence usage and journal writes. Give existing payment writers USAGE on assignment_revision so their inserts and pointer updates can fire the trigger. Operators also need permission to mark a decision corrected. Restrict direct modification of the journal, revision and hold columns to trusted roles.

Set the PostgreSQL client environment for the intended host, port, user, credentials and database. From the checkout root, apply the decision log migration only if it is pending.

```sh
psql -v ON_ERROR_STOP=1 -d "$PGDATABASE" -f migrations/20260103000000_match_decisions.sql
```

Once the database is ready, install the runtime dependencies and start the matcher for the company.

```sh
npm ci --omit=dev
npm start -- "$SIREN"
```

The install includes tsx, pg and the adjacent src/candidates.sql. The migration adds an assignment revision trigger, journal and automatic-matching hold, and refreshes planner statistics. Historical links retain their values and have no inferred decision entries. The sample command without arguments still selects 900997767. Use an explicit SIREN for operations.

## Inspect and correct an automatic assignment

The CLI prints its run UUID before starting. After a lost response, look up that UUID on the primary and reconcile the committed state before retrying. Successful zero-link runs have a header and no link entries. To inspect one run with psql:

```sh
psql -v ON_ERROR_STOP=1 -v run="$RUN_ID" -d "$PGDATABASE" <<'SQL'
select r.*, l.transaction_id, l.previous_invoice_id, l.invoice_id, l.assignment_version,
       l.reason, l.linked_at, l.corrected_at, l.corrected_by
from match_run r left join match_link l on r.id=l.run_id
where r.id=:'run' order by l.transaction_id;
SQL
npm start -- correct "$SIREN" "$RUN_ID" "$TRANSACTION_ID" "$INVOICE_ID"
```

Correction restores the previous pointer (automatic writes start from NULL) and pauses that payment for automatic matching. Manual reconciliation can still assign an invoice. The command checks both endpoints' current company, the recorded identities, invoice and assignment revision under the matcher locks. Every SQL assignment to matched_invoice_id, including setting the same value again, stamps a fresh revision. A human confirmation must issue that write to be visible. A repeated successful correction reports Already corrected and makes no write. The journal stores the correction time and database login. Use individual operator logins when individual attribution is required. Treat legacy links as manual review cases.

## Writer wait limits on PostgreSQL 16

```sh
MATCH_LOCK_MS=2000 MATCH_STATEMENT_MS=5000 MATCH_IDLE_MS=3000 npm start -- "$SIREN"
```

These positive integer millisecond values are the local defaults for matching and correction. Each lock acquisition has a lock timeout. Each statement, including lock acquisition, candidate selection and writing, also has a statement timeout. Idle-in-transaction timeout releases locks if the client stops between statements, including while interpreting candidates. The code uses a fixed number of round trips with no per-link SQL loop. From the start of the first lock through commit there are at most eight statements and seven idle gaps during matching (seven statements and six gaps for correction). With a responsive server, the conservative sum of the matching budgets is 61 seconds per invocation. A typical run ends sooner. This estimate covers one job; other queued jobs and independent blockers can extend a writer's wait. PostgreSQL cancellation, network I/O, commit durability, OS scheduling and backend cleanup depend on the host. This is neither a wall-clock watchdog for the process nor a production SLA.

On timeout the CLI exits unsuccessfully and discards its connection. PostgreSQL rolls back uncommitted changes. Inspect the printed run ID before a fresh retry, especially after response loss during commit.
