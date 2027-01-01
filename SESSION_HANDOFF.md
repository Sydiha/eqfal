# EQFAL Session Handoff

**Date:** 2027-01-01
**Session:** fix of the confirmed defects D-01 and D-02

## Current Objective
One PR on the Owner's approval: a clear refusal (409, Arabic and English) when a posted settlement is deleted or a posted document is removed from a custody.

## Completed This Session
- #694 (automated defect detection) merged on the Owner's approval.
- D-01 and D-02 fixed: 409 with `SETTLEMENT_JOURNAL_POSTED` and `CUSTODY_ALLOCATION_JOURNAL_POSTED`, texts on both screens. Database guards unchanged; both tests are normal regression tests now.
- Read-only structure check prepared for the Owner's Replit Shell (`npm run db:drift`).

## Current Decisions
- Confirmed defects are reported and covered by `it.fails` tests; a fix is a separate task.
- Qualified accountant confirmation is mandatory before real accounting operations.
- G-11 (paid infrastructure, restore drill) stays deferred and is a production-readiness requirement.
- Locked by the Owner: `AccountingApproved.css`, `AccountClassificationPanel.tsx`, `Accounting.tsx`.

## Open Items
- Result of the structure check on the Replit database.
- Approved Zakat B9 decisions made before #688 need a new review.
- Screens that pick from every record (settlement, balances of a party) still read the whole list when they are opened.

## Next Exact Step
Read the state of the D-01/D-02 PR on GitHub, then wait for the Owner's merge decision.

## Do Not Repeat
Gap audits, the final acceptance run, and the work of the merged PRs above.
