# EQFAL Session Handoff

**Date:** 2026-12-31
**Session:** EQFAL-REMEDIATION-001, Package 1, PR-3 (branch `claude/remediation-pr3-179873029428460`, base `92cb6e5`)

## Current Objective
Finish Package 1: VAT against the ledger, tax period coverage, payroll and completeness controls, settlement accounts, self-review of privileged roles, revalidation after carry-forward. Owner's GO on 2026-12-31, experimental operation only. No merge, deployment or change to an existing database.

## Completed This Session
- VAT ledger integrity in both directions, VAT correction entry (IAS 8 path included), VAT account mapping and posting rules.
- Coverage of every registered day, also over fiscal year ends and partial periods at registration and deregistration.
- Payroll, submitted invoices, related-party drafts, undated documents and a refused cash flow statement in the closing gates; restore of a cancelled run.
- Mandatory revalidation of months closed before the opening entry.
- Settlements on the recognising account; sub-ledger comparison as a temporary warning; G-17 in the application and the database.
- Migration 152 (additive) with an executable rollback. Screens in Arabic and English. Full acceptance of FY2026 and January 2027 by the company manager and by the finance manager.
- Policies and limits: `docs/VAT_AND_CLOSING_CONTROLS.md`.

## Current Decisions
- A VAT difference is never waived by a written reason. A tax period that crosses two years is never waived.
- The sub-ledger warning does not mean readiness for real accounting.
- `AccountingApproved.css`, `AccountClassificationPanel.tsx` and `Accounting.tsx` are locked by the Owner (hash test); extend `AccountingCore.tsx` instead.

## Open Items
- Independent review of PR-3. Accountant confirmation of the policies of PR-2 and PR-3 before real use.
- Replit stays on PR-1; one update applies 151 and 152 after the merge (the Owner runs it).
- G-08, reverse charge and import VAT: Package 3. Depreciation of the disposal month: accountant.

## Next Exact Step
Independent review of PR-3, fixes on the same branch, then the Owner's merge decision.

## Do Not Repeat
Do not re-plan Package 1. Do not start Package 2 before the Owner says so.
