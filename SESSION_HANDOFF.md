# EQFAL Session Handoff

**Date:** 2026-12-31
**Session:** EQFAL-REMEDIATION-001, batches A–D (remaining 14 gaps)

## Current Objective
One consolidated Owner approval to merge four PRs, in order: A #686, B #687, C #688, D (branch `claude/project-thread-iz7axb-d`). Experimental operation only.

## Completed This Session
- A: company binding of writes, approved roles and mandatory reconciliation, PDF preview, idle timeout, login log, TOTP, dependency patches.
- B: linked reversal and reposting, credit notes, advances and over-payments, government payments with a document.
- C: purchase lines with fixed assets, reverse-charge and import VAT, restricted other account of a VAT correction.
- D: month close with 5,000 records of each kind under 2 seconds, paged lists, compressed answers, follow-up alerts, Node 24 in CI, one database per PostgreSQL test file, clipped VAT filter labels.

## Current Decisions
- Qualified accountant confirmation is mandatory before real accounting operations.
- G-11 (paid infrastructure, restore drill) is deferred and stays a production-readiness requirement.
- Replit stays on PR-1 until the Owner chooses one update. No deployment, no change to existing data.
- Locked by the Owner: `AccountingApproved.css`, `AccountClassificationPanel.tsx`, `Accounting.tsx`.

## Open Items
- Approved Zakat B9 decisions become stale with C (presentation of prior-year VAT corrections) and need a new review.
- Major upgrades not done: jsdom/parse5 (test tools), i18next.
- Lists are paged on screen; the server still sends the whole list, except invoices.

## Next Exact Step
Wait for the Owner's merge approval.
