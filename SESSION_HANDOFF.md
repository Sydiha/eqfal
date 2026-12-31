# EQFAL Session Handoff

**Date:** 2026-12-31
**Session:** EQFAL-REMEDIATION-001, Package 1, PR-1 (branch `claude/project-thread-t3da6a`, base `cc742d2`)

## Current Objective
Correct the four wrong readings (G-01, G-03, G-16, G-18) without a migration, and list existing records that PR-2 and PR-3 will affect. Owner approved PR-1 on 2026-12-31; no merge, deployment or change to an existing database.

## Completed This Session
- G-01: the ledger side of the bank reconciliation starts at the latest year with a posted opening or cut-over journal (`bank-reconciliation-core.ts`).
- G-03: month close expects the recoverable VAT of a purchase or expense; undecided recoverability still blocks (`monthly-close.router.ts`).
- Decision 10: a month may close before carry-forward, with a visible notice and a mark in the audit record.
- G-16: Home operating figures count approved invoices and credit/debit notes; a linked document counts once.
- G-18: VAT workpaper and printed report: before adjustments, each adjustment, after adjustments; sums in halalas.
- `tools/verify/package1-impact-report.ts`: 15 read-only checks per company. CI limit 10 to 15 minutes.
- Regression tests fail on `cc742d2` and pass here.

## Current Decisions
Three-PR structure accepted. PR-2/PR-3 conditional: accounting confirmation of decisions 2, 3, 5, 6 before their sensitive parts; independent review required; every new control needs a supported way out.

## Open Item
- A document reviewed as non-recoverable but posted with a VAT line is now refused at month close (it was accepted before). If the review is wrong, correct the review while its VAT period is open. If the journal is wrong, there is no in-app correction yet (recognition journals with a VAT line cannot be reversed); the VAT correction journal comes in PR-3. The impact report lists these cases.
- Months closed before carry-forward need mandatory revalidation after it (later PR).

## Next Exact Step
Owner review and merge decision on PR-1. Then run the impact report on Replit, and send decisions 2, 3, 5, 6 to the accountant before PR-2.

## Do Not Repeat
Do not re-audit or re-plan Package 1. Do not start PR-2 before PR-1 is merged.
