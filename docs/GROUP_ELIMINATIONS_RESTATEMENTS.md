# Group eliminations, group statements, comparatives and restatements (migration 143)

SAR only. Builds on PR #648 (group aggregation, migration 142) and PR #647 (post-closing corrections, migration 141).
Migration order: 139, 140, 141, 142 are still unapplied on shared environments; 143 depends on 141 and 142 and must be applied after them (the server applies pending migrations in order at start-up; deploying needs separate Owner approval).

## What it does
**Eliminations (group runs).** At capture, proposals are built from the *posted ledger journals* of related-party transactions between two member companies (loan, current account, dividend), per ordered pair, using the accountant's related-party account mappings and the group account mappings. Each proposal stores both sides' amounts, the difference, the accounts and the evidence. Status: `proposed` (matched, mapped), `unresolved` (difference, missing reciprocal record, unmapped, negative balance), `applied`, `dismissed`.
- Applying needs `group.elimination.decide` + `group.adjustment.approve`, a reason and an evidence reference, and creates an *approved group adjustment journal* (never touches a company ledger). Only a matched proposal can be applied. `UNIQUE(run_id, source_key)` and `UNIQUE(adjustment_journal_id)` prevent duplicates.
- A run cannot be approved while any proposal is `proposed` or `unresolved`; dismissing needs a reason and evidence, and the difference stays visible.
- Investment/equity elimination, acquisition adjustments, goodwill and non-controlling interest are **accountant inputs**: ordinary evidenced, approved group adjustment journals with their own categories. Nothing is computed or inferred.

**Group statements (from the immutable run snapshot).** Company changes-in-equity and cash-flow statements of each closed year are captured with the run.
- *Changes in equity*: opening + direct movements + earnings + approved group adjustments = closing, reconciled exactly to the adjusted balance sheet; otherwise blocked.
- *Cash flow*: sum of company statements, only when every company's statement is complete, there is no related-party activity between members in the period and no approved adjustment of a type that could change cash classification.
- *Comparative*: current run vs an earlier approved run with the same company perimeter, shown as current / prior original / restatement / prior restated / change.
- Blocked statements return `status: blocked` with codes; they are never shown with partial totals. Runs captured before 143 have no statement snapshot and are blocked (`GROUP_STATEMENTS_NOT_CAPTURED`).

**Restatements.** A documented overlay on comparative figures; it never posts, edits ledgers, reopens a closed year, or changes an approved run or auditor package.
- Company scope: requires an *approved* correction case assessed as `restatement_deferred`, a closed fiscal year, balanced lines on classified accounts, treatment, basis, evidence and the accountant's materiality conclusion. Capabilities `restatement.view/create/approve` (no default role holds them; Full Access has the wildcard). One live restatement per case.
- Group scope: on an approved run, with `group.restatement.create/approve`.
- Comparative reports: `GET /api/financial-statements/comparative` (company), `GET /api/groups/:g/runs/:r/statements/comparative?prior_run_id=` (group).

## Boundaries (not supported; accountant decisions)
- Foreign currency translation; associates / joint arrangements (equity method); automatic acquisition accounting, goodwill, NCI measurement; mid-period structure changes (blocked since #648).
- Intercompany revenue/expense, unrealized profit and balances not recorded through the related-party module are not detected; they need evidenced manual adjustments.
- Group cash flow with intercompany cash movements, and group equity when the prior approved run has equity/profit adjustments (carry-forward policy).
- Whether a restatement also needs a cumulative-effect entry in the open period (opening balance) is not decided or posted here; materiality and regulatory treatment are never determined by the system.
- Output is labelled preliminary group aggregation, never compliant consolidated financial statements.
