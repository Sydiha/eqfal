# EQFAL Session Handoff

**Date:** 2027-01-01
**Session:** final remediation batch (G-08, G-20, G-22, G-23, G-26)

## Current Objective
Two PRs for one Owner merge decision: technical (G-20, G-23, G-26), then accounting (G-08, G-22, migration 157). Experimental operation only.

## Completed This Session
- Merged on the Owner's approval: #686–#689 (batches A–D) and #691 (migration 154 on databases without the old index).
- G-20: the second factor is optional in private testing and mandatory for privileged accounts once the app is publicly exposed.
- G-23: documents, bank transactions, obligations, journals and waiting sources are filtered, counted and paged by the server.
- G-26: jsdom 31, i18next 26, react-i18next 17; `npm audit` reports nothing.
- G-08, G-22 (migration 157): linked corrections of the remaining posted sources; policies and limits in `docs/PAYMENT_CORRECTIONS.md`.

## Current Decisions
- The Owner approved six accounting policies for G-08 and G-22 with safeguards (IAS 8 and materiality for payroll; estimate changes apart from prior-period errors; eligible accounts only for a note after a disposal).
- Qualified accountant confirmation is mandatory before real accounting operations.
- G-11 (paid infrastructure, restore drill) stays deferred and is a production-readiness requirement.
- Locked by the Owner: `AccountingApproved.css`, `AccountClassificationPanel.tsx`, `Accounting.tsx`.

## Open Items
- Approved Zakat B9 decisions made before #688 need a new review.
- Screens that pick from every record (settlement, balances of a party) still read the whole list when they are opened.

## Next Exact Step
Read the state of the two PRs on GitHub, then wait for the Owner's merge decision.

## Do Not Repeat
Gap audits, and the work of the merged PRs above.
