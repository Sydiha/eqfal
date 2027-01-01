# EQFAL Session Handoff

**Date:** 2027-01-01
**Session:** five objects of migration 017 missing on Replit

## Current Objective
One PR: forward-only migration 158 that restores the missing guards, with regression tests.

## Completed This Session
- #694 (defect detection) and #695 (D-01, D-02) merged on the Owner's approval; main = 780a3e7.
- The structure check on Replit (156 migrations applied, last 157) found two functions and three triggers of 017 missing. Cause: that database ran the first draft of 017 (commit 7e75a05 of PR #69), which ended before them and before the index that migration 154 restored. No later migration removes them, and they are still required.
- Effect without them: a bank transaction that settles an obligation can still be matched to a document. A second settlement is refused by 113/147.
- Migration 158 restores the definitions of 017 word for word, changes no row, and reports transactions explained twice.

## Current Decisions
- Historical migrations are not edited, and the structure check is not bypassed or weakened.
- Qualified accountant confirmation is mandatory before real accounting operations.
- G-11 (paid infrastructure, restore drill) stays deferred and is a production-readiness requirement.
- Locked by the Owner: `AccountingApproved.css`, `AccountClassificationPanel.tsx`, `Accounting.tsx`.

## Open Items
- The Replit update command for 158 must accept exactly these five differences before the migration, and require a clean check after it.
- Approved Zakat B9 decisions made before #688 need a new review.
- Screens that pick from every record (settlement, balances of a party) still read the whole list when they are opened.

## Next Exact Step
Read the state of the migration 158 PR on GitHub, then wait for the Owner's merge decision.

## Do Not Repeat
Gap audits, the final acceptance run, and the work of the merged PRs above.
