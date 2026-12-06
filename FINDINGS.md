# Findings, ranked by accounting harm

1. An unconditional UPDATE can erase a person's reconciliation. The original CLI overwrote a manual invoice ID even after waiting for its row lock in the review's two-session experiment.
2. Absolute amounts admit incoming receipts. Independent choices can allocate two full payments to one bill. Both occurred in controlled fixtures. The seed includes a second €360 OVH debit against an already claimed invoice.
3. The score rewards a substring of either supplier or number, ignores remittance and always chooses a winner. Empty strings can beat meaningful evidence and ties depend on row order. BNK-2026-000054 names Onet F-2026-00033. A proposed ToPay filter removes that Paid bill and leaves La Poste at €82.94. This is a counterexample to trusting a unique eligible amount, not an observed La Poste assignment by the original job.
4. Nullable evidence can throw or coerce missing VAT to zero. REAL can collapse distinct cents, and millisecond arithmetic across local and UTC midnights moved both calendar boundaries in the Paris review fixture.
5. The original CLI swallowed a PostgreSQL write failure and exited successfully after committing part of its run. A retry counted existing links again.
6. Interpolated SIREN lookup takes the first company on duplicate input. An orphaned bank account silently drops its transaction from the join.
7. For the default company the repeated SELECTs return 1,200 × 35,017 = 42,020,400 invoice rows. This count describes database traffic, not elapsed time or matching accuracy.

## Decisions and limits

The forward migration installs decimal amounts and SQL dates. It assumes one EUR ledger and source amounts with at most two fraction digits. NULL VAT means unknown. Populated starter databases can upgrade in place. The migration rejects values outside the range where adjacent cents remain distinct in REAL, values that fail a cent round-trip, and invalid ISO dates. It reports the first affected row and rolls back. Recover suspect amounts from source. Historical REAL cannot establish whether the feed originally had sub-cent precision.

Booked and ToPay are provisional eligibility rules. Paid may be an invoice workflow state rather than proof of a bank settlement. Haz should confirm the lifecycle and the currency contract with product. The job preserves every existing pointer, including claims on deleted rows pending a reversal policy. Partial payments need a separate allocation amount and outstanding-balance model. There is no global unique invoice constraint.

With no invoice reference, exactly one eligible bill and one eligible payment must fit, and the complete supplier name must agree. Even with only one eligible target, another nondeleted bill of the same company and canonical supplier that fits the debit’s amount and due-date window requires an exact, unique invoice reference. Paid, Pending and previously claimed bills count toward this check. A trusted reference can choose between multiple numbered eligible bills for one debit. If *any* of its candidate bills also fits another debit, the job leaves that debit open. Removing an accepted debit therefore cannot resolve a rival's ambiguity on retry.

The bank fields and invoice numbers share PostgreSQL case folding and outer-whitespace removal. Punctuation and leading zeros remain significant. In this feed the remittance holds a whole identifier or a copy of the bank row's remote ID. For supplier comparison and rival grouping PostgreSQL also folds interior runs of POSIX whitespace to one space. Supplier digits and punctuation remain meaningful. The matcher checks complete merchant names known from nondeleted invoices of the same company before treating digit-bearing label tokens as an invoice number. A separate exact remittance must agree with the supplier and identify a unique eligible bill. Supported whole embedded numbers still resolve unambiguous labels. The journal distinguishes supplier-only, separate remittance and embedded-number decisions.

The matcher takes table locks before selection under READ COMMITTED. This includes ordinary manual writers that use no matcher-specific lock. A previously started writer finishes first. Once acquired, the locks stabilize account ownership, company lookup, invoices, claims and competing payments through the guarded update and commit. Jobs for different tenants also serialize and can delay ingestion. Measure contention before deployment. For greater concurrency, coordinate all claim writers on shared per-invoice and per-payment locks. Consider structured exception reporting for orphan accounts and abstentions. The seed contains no ground truth for measuring accuracy.

## Item 55 verification history

The pre-change CLI failed both new integration regressions. It wrote three links twice, including a receipt and a replacement for a manual claim. In the lock-controlled overlap it overwrote manual invoice 12 with 11. The revised CLI preserved 12 and reported zero new links. The suite also audits committed updates across two waiting jobs and injects a PostgreSQL constraint failure before retrying.

The suite passed 32 tests. On the January 14 SFR regression the previous solution wrote the February link. The revised CLI leaves the debit open without a reference or with the Paid January reference, and writes the February link once with SFR-0226. New CLI fixtures selected A-42 over A-420 once, kept A-420 unclaimed when A-42 was Paid, accepted case and outer-whitespace differences, and vetoed canonical number collisions. A populated-schema test rejected an unsafe amount and an impossible date, checked rollback, then verified decimal values, NULL VAT and the original manual invoice ID after upgrade.

On PostgreSQL 16.16, equivalent fresh sample resets produced 31 new links then zero with the previous solution and 29 then zero with the revised solution. The 29 transaction/invoice pairs and the prior manual link were identical. Only Atlassian BNK-2026-000368 and Bouygues BNK-2026-000804 stayed open.

After ANALYZE and before matching, the actual candidate SELECT scanned buying_invoice once, returning 35,017 bills for the company. The amount/date join produced 2,754 plausible pairs across statuses. Eligibility and claim checks left 792 pairs, and the query sent 169 rows to TypeScript. EXPLAIN (ANALYZE, BUFFERS) reported 74.438 ms execution, 581 shared buffer hits and 889/891 temporary blocks read/written. Sorts for canonical number reuse and the gross-amount merge join spilled to disk. This timing covers server-side selection on the sample only.

## Revision 1.1.0

The archived matcher assigned Studio 54's debit to Studio and failed to count an otherwise equivalent Paid supplier with repeated interior spaces. Both failures reproduced through the public CLI. The revised matcher abstains on the ambiguous debit and selects Studio 54 once with its separate matching reference. Both insertion orders of the Paid/ToPay spacing fixture abstain until confirmed.

The runtime install now includes tsx. Each automatic write and its minimum decision history commit together. Correction validates the exact recorded decision and assignment revision and leaves the payment on hold. Ordinary manual reconfirmation of the same invoice invalidates the old revision. Local PostgreSQL tests covered a queued lock, a blocked write, a suspended client, another company's writer and fresh retries. The full sample retained all 30 archived pairs including manual OVH, and both unreferenced seed cases remained open. The revised sample candidate query returned 169 rows in one observed 66 ms execution.

## Revision 1.1.1

A January payment labelled SEPA Studio 54 was assigned to Studio's invoice 54 when Studio 54's only bill was already Paid and due in November. The prior candidate used the amount/date window for both target selection and supplier identity. Version 1.1.1 looks up distinct names from the company's nondeleted invoice history once per run. It considers complete merchant readings with supported payment prefixes, bank IDs and standalone reference tokens. A separate reference cannot redirect a literal known merchant to a different supplier. Historical names do not add payable targets or expand the set of competing bills.

The public CLI now leaves that January payment and its journal empty of assignments. It still uses embedded number 54 when Studio is the only known reading, including when Studio 54 is known solely to another company. The full suite has 49 tests. On the full sample, candidate selection returned 169 rows and the separate identity lookup returned 55 canonical supplier names. Each query scanned the invoice table once.

## Open accounting and operating decisions

Three independent labelled scenarios still expose unsettled policy. A future recurring invoice can be chosen before the intended late invoice arrives. A date or amount in free text can exactly equal a unique invoice number. Confirm arrival guarantees and provider reference grammar with the accounting and feed owners. The seed cannot establish false-positive rates, acceptable operational latency, or approved aliases. Representative staging load, target permissions, backup restoration and review of proposed matches remain deployment decisions.

A merchant absent from the company’s nondeleted invoice history cannot be identified by this lookup. If the label can also mean a known supplier plus a valid invoice number, the existing embedded-reference policy can still assign it. Further discrimination would require provider evidence or an authoritative supplier identity source.
