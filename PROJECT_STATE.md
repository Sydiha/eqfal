# EQFAL Project State

**Last updated:** 2026-12-31
**Repository:** Sydiha/eqfal
**Branch:** main

## Current Baseline
- **Reconciled against main:** `4bd5bf4d7c9a00e2f6c993325af3cf9b83f254c7` (PR #684, squash of reviewed head `c69d9b4`; CI of the PR head green, main CI to be read on GitHub). Sections below that carry an older date are history from that date. Open old PRs #464 and #600 are untouched. GitHub `main` is the source of truth.
- **Wave 02 (B1–B6): DEVELOPMENT-COMPLETE, CONDITIONALLY ACCEPTED by the Owner.** Merged: #633 B1, #634 B2, #635 B3, #636 B4, #638 B5, #639 B6, #637 (CI flake fixes), #640 (acceptance fixes #3 cut-over messages, #4 reversed journal range). Client-only; no server, schema, accounting, or permission change. Not deployed.
- **Owner manual UAT (stated by Owner, not repository evidence):** reversed journal date-range validation; monthly P&L scope; VAT missing-match; VAT manual selection; VAT quarterly matching; company switch in VAT UI.
- **Wave 01 (#632):** localization integrity merged. **ADVANCE-PLAN-01:** #626 (PR-A, mig 138), #627, #628, #629 (installments UI) merged.
- Vocabulary: Implemented / Verified / Partial / Deferred / Pending UAT / Unknown. Code merged + CI green is NOT functional UAT.

## Accounting remediation (EQFAL-GAP-AUDIT-001 / EQFAL-REMEDIATION-001)
- Gap audit of `cc742d2` (2026-12-31): **NO-GO for real accounting**; experimental use continues. Accepted by the Owner.
- Package 1 = three PRs, one after the other. **PR-1 = #682: merged, updated on Replit and accepted for the experimental environment (Owner).**
- **PR-2 = #683, merged 2026-12-31 (migration 151), experimental operation only.** Policies and limits: `docs/FIXED_ASSETS_DISPOSAL_AND_CASH_FLOW.md`.
- **PR-3 = #684, merged 2026-12-31 (migration 152) after independent review, experimental operation only; Package 1 is complete (PR-1 #682, PR-2 #683, PR-3 #684).** VAT against the ledger and correction entries (G-04), tax period coverage (G-05), payroll and completeness (G-06, G-15), settlement accounts and sub-ledger warning (G-07), self-review of privileged roles (G-17), revalidation after carry-forward. Policies and limits: `docs/VAT_AND_CLOSING_CONTROLS.md`.
- **Replit stays on PR-1 (deferred by the Owner).** One later update applies 151 and 152; instructions: `docs/REPLIT_PACKAGE_1_UPDATE.md`. After it, VAT-registered companies must map the three VAT accounts, and existing VAT differences block closing until corrected.
- **Qualified accountant confirmation of every policy is mandatory before real accounting operations.** Open after Package 1: depreciation of the disposal month; G-08 and reverse charge / import VAT (Package 3); VAT correction other-account restriction (Package 3: limit it to accounts used by the original entry); PostgreSQL test concurrency/deadlock risks (Package 4; audit-log test now isolated in its own database); mobile Arabic fiscal-year select shows a clipped label (next low-risk UI improvement); sub-ledger differences are still only a warning; VAT timing differences after year end are a warning, not a blocker. Package 2 not started.

## Phase Status (A–F)
| Phase | Status |
|-------|--------|
| A Current-state audit | Partial: audit delivered; operational verification not done |
| B Users/Permissions | Implemented; Pending UAT |
| C Company setup & import | Implemented in part; Pending UAT; mode 3 (098) and extended reconciliation Deferred |
| D Operational cycle | Implemented (G1–G3, G5, G8, R9, Q5, payroll, advances incl. installments, bonuses); Pending UAT |
| E Reporting/Closing | Partial (see Remaining Functional Requirements) |
| F Final readiness | Not started |
Note: `TODO.md`/`docs/EXECUTION_ROADMAP.md` use a separate 1–15 numbering (last reconciled 2026-10-06); they are not restated here.

## Remaining Functional Requirements (missing implementation)
- **G6 Zakat calculation:** only isolated engine, preview and approval flow exist (#594–#602). `payable_amount` stays null until accountant gates B0/B3/B4/B7/B9 are decided.
- **G7 concurrency/versions:** `version` only in VAT returns/adjustments, fiscal year, company; module inventory not done.
- **External auditor access (Q4):** not inspected.
- **R3 historical years rebuild:** historical-records foundation exists (mig 096); completeness not assessed.
- **Mode 3 external accounting (098), extended opening reconciliation, CoA import navigation:** Deferred.

## Migration Inventory (repo: 001–097, 099–152; **098 intentionally absent**, reserved, NOT authorized)
Verified = Owner-confirmed as recorded in `_schema_migrations`. Historical report = a past report, not re-verified. Unknown = no evidence.
| Mig | Feature | Status |
|-----|---------|--------|
| 088 | Bank statement reconciliation | Verified on Replit TEST (2026-10-18, historical report) |
| 096–097 | Historical records; opening-balance evidence exceptions | Verified on TEST (Owner, 2026-10-30) |
| 099–103 | G5, R9, Q5, monthly close policy, G8 | Verified on TEST (Owner, 2026-10-30) |
| 089–095 | Personal payments … user display_name | Unknown |
| 104–137 | Drafts, Zakat, bank/cash, employee cost, payroll, authorization, advances, bonuses | Unknown (files present) |
| 138 | Employee advance installments (ADVANCE-PLAN-01 PR-A) | Current application status unverified; last historical report says not applied. |
| 148–149 | Custody payments + reversal (148, #670); custody balance rule on every date (149, #671) | Applied on Replit (Owner, 2026-12-28). |
| 150–152 | Audit log append-only (150, #679); asset disposal, cost corrections, cash flow exemptions (151, #683); VAT accounts and corrections, month revalidation (152, PR-3) | 150: not recorded here. 151–152: merged on main (#683, #684), NOT applied on Replit (deferred by the Owner); apply together later. |
| 139–143 | Banking/partners/related parties (139–140), corrections (141), group reporting (142), eliminations/restatements (143) | Applied only on disposable local/CI databases; NOT applied on any shared environment. |
Other environments (Production/Staging): Unknown for all. Server start applies pending migrations, so applying anywhere needs Owner approval. The historical 059/060 failure on an empty DB no longer occurs: all 146 files apply to an empty PostgreSQL 16 and re-run as a no-op (2026-12-25, `tools/verify/with-temp-postgres.js`).

## Release Blockers (pending verification)
- PostgreSQL integration verification (Replit Shell, dev DB only; commands in project files `audits/wave02-final-acceptance-2026-12-06/`).
- Full AR/EN desktop (1440) and mobile (390) UAT for Wave 02.
- Manual Cutover error verification.
- Functional UAT checklist below, at one SHA on Replit TEST.
- **Monthly-close concurrency flake (EQFAL-CLOSE-CONCURRENCY-001, 2026-12-27, test-only PR, not merged):** cause = test synchronisation, not an application race. The test detected "close is waiting" by statement text over all of `pg_stat_activity`, which a parallel test file could satisfy, so creation could take the FY row lock first and succeed (valid order). Reproduced deterministically on a temp DB (decoy waiter + delayed close); fixed by binding the wait check to each operation's own backend pid. Both orders under `required`/`optional` verified; app logic unchanged (close re-reads readiness after the lock; `optional` leaves open months by approved policy). Unverified: which query tripped the one CI failure. `cutover-activation.postgres.test.ts` (same pattern, HTTP path) now matches only a Lock wait blocked by its own closer backend (`pg_blocking_pids`).

## Deferred Features
Mode 3 (098); extended opening reconciliation; CoA import navigation; Phase 13 (inventory, e-invoicing, paid integrations); bank ownership activation (#578, mig 119 staging only); localization remainder (Home, Obligations, PersonalPayments tables); WHT mobile table.

## Owner Approval Gates
Merge to main; applying any migration in any environment (incl. 138); Zakat policy and accountant gates; mode 3/098; backup/restore and environment separation (cost or Production/Staging); any deployment; scope expansion.

## Pending UAT Checklist (functional, not performed)
1. G1/G2 personal payment → approval → bank reimbursement.
2. G3 statement balance vs ledger; close integration.
3. G5 government reference/period.
4. R9 one bank tx → several documents.
5. Q5 custody controls and closed-period errors.
6. G8 labor-relationship set/clear/filter.
7. Monthly close policy; closed-FY write rejection.
8. Phase B identity, roles, company isolation, authorization policy.
9. Phase C opening balances, cash verification, cutover, historical records.
10. Payroll draft → approval → posting → settlement.
11. Salary advances incl. installment plans and payroll recovery.
12. Employee cost center cost → reconciliation → correction.
13. Bonuses: partial UAT passed (creation, approval, posting, two-installment settlement); pending partial refund/balance, repeat bank-use rejection, closed-date block, take-home net, exact-SHA check.
14. Zakat preview and approval (no calculation).

## Next Exact Step
- Package 1 is merged. Wait for the Owner's instruction: Replit update (`docs/REPLIT_PACKAGE_1_UPDATE.md`) when they choose, or the next package. Do not start Package 2 unasked. Older Phase F note:
- Owner decides whether to approve applying migrations 104–138 to Replit TEST. After that, run UAT on Replit TEST at one SHA (payroll and bonuses first), together with the PostgreSQL verification and the Wave 02 AR/EN desktop/mobile and Cutover checks. No new features.

## CI and PostgreSQL coverage (read from `.github/workflows/ci.yml`)
- CI job `verify` starts a `postgres:16` service, sets `DATABASE_URL` and `REQUIRE_POSTGRES_TESTS=true`, runs typecheck, `migrate-cli.ts`, `npm test` and build. PostgreSQL-dependent tests therefore DO run in CI (older notes saying otherwise are wrong).

## C4/C5, group and corrections: implemented vs unsupported (after #647, #648, #649)
- Implemented: post-closing correction cases (C1–C3); group aggregation, evidence-backed eliminations, group statements, group comparatives and approved restatement overlays (company scope only with an approved correction case; group scope on an approved run).
- Unsupported / needs accountant policy: company-level comparative restatement policy, cumulative-effect entries, FX translation, associates/joint arrangements, goodwill/NCI, unrealized intercompany profit, carry-forward of prior-period adjustments. Group statements stay blocked unless complete and exactly reconciled.

## External auditor access + audit package (2026-12-10, PR open, not merged; base ef2e048, migration 144 NOT applied anywhere)
- Auditor = membership with the restricted External Auditor role (exactly `external_audit.access`) + revocable/expiring per-fiscal-year grant (`external_audit_grants`); manage via `external_audit.grant.manage`. Re-checked on every request; role is immutable via generic access APIs.
- `/api/external-audit/*`: grants, options, years, package (live assembly of existing TB/GL/statements/readiness/package lifecycle), evidence file download (in-scope only). Access is audit-logged.
- Review fixes: package read in one REPEATABLE READ snapshot; `meta.package_complete`; bounded paging (`/ledger`, `/documents`); exports embed TB, statements and full ledger via existing builders; later pages carry a content token (409 EXTERNAL_AUDIT_SOURCE_CHANGED if data moved; client disables export); Company Manager holds `external_audit.grant.manage` (mig 144). Downloaded files cannot be revoked.
- Package is LIVE data, never an immutable snapshot; V2 fingerprint detects drift only. Payroll/salary advances, credentials and other companies/years are excluded.
