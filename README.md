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
- `src/matcher.ts`: the matching job. A colleague shipped this first implementation under
  time pressure. It works and produces matches.
- `main.ts`: the entry point. It runs the job for one company and prints a summary.

Here's how the job is meant to work. It goes through every unmatched outgoing transaction of a
company and looks for the supplier invoice that transaction pays. That's the invoice whose
total equals the transaction amount, with a due date between 3 days before and 30 days after
the transaction date. When it finds one, it records the match. When there's no convincing
candidate, it leaves the transaction unmatched.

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

From the checkout root, apply the forward migration **once** to the populated PostgreSQL 16 database before running the revised CLI. The example uses the compose database named `matching`.

```sh
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d matching < migrations/20260102000000_matching_types.sql
```

With a local PostgreSQL client, use `psql -v ON_ERROR_STOP=1 -d "$PGDATABASE" -f migrations/20260102000000_matching_types.sql` against the intended database. The upgrade rewrites the money and date columns under table locks, so schedule it when writes can wait. NULLs and existing links survive. It accepts valid YYYY-MM-DD dates and assumes legacy money came from cent-valued inputs. Below 131,072 in absolute value, the nearest cent must round-trip to the original REAL. At larger magnitudes distinct cents can share a REAL. An invalid date or unsafe amount aborts all changes with the field and row ID. Reconcile that row against the original bank or invoice record. For legitimate large amounts, stage the verified source decimals and use them directly for the affected rows in a reviewed migration.
