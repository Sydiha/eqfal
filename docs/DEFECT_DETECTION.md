# Automated Defect Detection

Tests that look for defects nobody described yet, instead of confirming known behaviour. They use the existing tools: the temporary PostgreSQL (`tools/verify/with-temp-postgres.js`), the real HTTP API and synthetic data.

| Check | File in `server/test/` | What it looks for |
|---|---|---|
| Random operations on one company | `property-ledger.postgres.test.ts` | Entries, reversals, invoices, payments, corrections, month close and reopen in random order. Independent books (`helpers/expected-books.ts`, no product code) decide what must be accepted and what every report must show. |
| Pure calculations | `property-math.test.ts` | VAT, depreciation, periods, recurring dates, payroll limits, zakat, group shares. |
| Whole scenarios | `scenarios.postgres.test.ts` | A quarter and a full closed year, against balances worked out by hand. |
| The scenarios under attack | `adversarial.postgres.test.ts` | Before every change, another company (also mixing its own ids with foreign ones) and a view-only colleague send the same request. Every change is also sent three times at once. Every route is called with the records of another company, and with posted records by their own user. |
| Races | `races.postgres.test.ts` | Reversal, settlement, correction, month close, reopening and year close on the same records at the same moment. |
| Confirmed defects | `confirmed-defects.postgres.test.ts` | One test per confirmed defect. |
| Structure of a database | `tools/verify/schema-drift.js` | Differences between a database and its applied migrations, before new ones run. |

## When they run
- **Every pull request:** all of them through the normal CI job, with a fixed seed, so a pull request never fails by chance.
- **Every night (04:17 Riyadh) and on demand:** `.github/workflows/deep-checks.yml`, with a new seed and four times the inputs. Evidence is in the summary of the run. Standard GitHub runner, no cost for a public repository. GitHub starts scheduled runs only from `main`.

## When one fails
The failure holds the operation, the expected result, the actual result, the seed and the command that repeats it:
```
DEFECT EVIDENCE
operation: receivable at 2025-01-01: ledger, register and aging
expected:  {..."register":"0.05","aging":"0.05"}
actual:    {..."register":"0.05","aging":"0.10"}
seed:      20270101 (path 1:0:0, reduced 59 times)
input:     [...the few operations that are enough to show it...]
repeat:    DETECT_SEED=20270101 DETECT_PATH=1:0:0 node tools/verify/with-temp-postgres.js -- npm run test -w server -- property-ledger.postgres -t "..."
```
1. Run the `repeat` command. A race may need a few runs; the seed gives the same inputs and delays, not the same order inside the database.
2. Decide who is wrong: the product, or the expectation. Accounting and tax rules are never guessed (`AGENTS.md` section 4).
3. Product defect: add a test of the **correct** behaviour to `confirmed-defects.postgres.test.ts` as `it.fails`, and report it. Fixing it is a separate task, with the Owner's approval when it is sensitive.
4. When it is fixed, `it.fails` turns red. Change it to `it` and remove its route from `KNOWN_SERVER_ERRORS` in `adversarial.postgres.test.ts`.

Never raise a tolerance, skip an operation or narrow the inputs to get a green run.

Settings: `DETECT_SEED`, `DETECT_PATH`, `DETECT_SCALE` (default 1). Names that begin with `EQFAL_` are removed by the temporary database runner.

## Adding a scenario
Add it to `helpers/scenarios.ts`: the operations through the API, and checkpoints with balances computed by hand, with the arithmetic in a comment. The attacks then run on it without further work. Never copy a figure from the output of the system.

## Structure check before migrations
```
DATABASE_URL=... npm run db:drift
```
Read-only: one `READ ONLY` transaction on the system catalog and the list of applied migrations, never a business row. It needs no PostgreSQL programs. Exit code 0 = no drift, 1 = drift, 2 = it could not run. It lists missing, changed and unexpected tables, columns, constraints, indexes, triggers, functions and types, skipped or unknown migrations, and names the waiting migrations that mention a differing object (the cause of the stop at migration 154, PR #691).
It does not run by itself before migrations, and does not look at owners, grants, column order or data.

After adding a migration, refresh the expected structure and commit it (a test fails until then):
```
node tools/verify/with-temp-postgres.js --no-migrate -- node tools/verify/schema-drift.js --update-manifest
```

## Confirmed defects
None is open. Both below are fixed and stay covered by `confirmed-defects.postgres.test.ts`.
| Id | Defect | Fix |
|---|---|---|
| D-01 | `DELETE /documents/:id/settlements/:id` answered 500 instead of 409 when the entry of the settlement is posted (the database refused the deletion, the data stayed right) | 409 `SETTLEMENT_JOURNAL_POSTED`, with a text in both languages that leads to the correction of the entry. The database guard is unchanged. |
| D-02 | `DELETE /custodies/:id/documents/:id` did the same for a custody document whose entry is posted | 409 `CUSTODY_ALLOCATION_JOURNAL_POSTED`, the same way. |
