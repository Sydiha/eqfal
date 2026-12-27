# EQFAL Session Handoff

**Date:** 2026-12-27
**Session:** EQFAL-CUSTODY-002 (branch `claude/project-thread-eiuxf7`, base `5c0bedc`)

## Current Objective
Custody payments of expense obligations and their reversal (accrual model B), approved by the Owner on 2026-12-26. Server and migration 148 only; UI is a separate task.

## Completed This Session
- Migration 148: `custody_obligation_payments`, shared document cap (bank + custody), custody cap, exclusivity with legacy allocations, obligation cancellation guard, reversal guard.
- API: `POST /custodies/:id/payments`, `POST /custodies/:id/payments/:paymentId/reverse`, `DELETE /custodies/:id/payments/:paymentId` (unposted only; deletes the draft journal in the same transaction, which also needs `accounting.journal.delete`). Journal source `custody_payment`: Dr payable / Cr custody.
- Review blocker B1 fixed: bank settlements, active custody payments and approved personal payments share one outstanding balance (service and database, obligation row locked); bank candidates, settlement summary, purchases and personal payment lookups show it.
- Database hardening in 148: a personal payment inserted already approved obeys the cap; `obligation_settlements` rows on document obligations are refused; the cap holds on every date, so a payment dated before the reversal of the payment it replaces is refused.
- As-of readers (aging, annual closing) count a payment from its date until its reversal date.

## Current Decisions
Expense and input VAT are recognised once, in full, by the obligation journal; payments and reversals never touch them. Legacy allocations are unchanged. No generic or automatic suppliers.

## Open Item (not fixed)
1. An asset purchase can be paid from custody only when the custody ledger account is classified as cash; otherwise it is refused (`CUSTODY_PAYMENT_ASSET_UNSUPPORTED`). Legacy custody allocations of assets are unchanged and are not covered by this rule.
2. The custody balance cap uses today's balance: after a reversal, the same custody can pay another invoice with a date before the reversal, so the custody account can be in credit between the two dates.
3. Older: Home "recent transactions" amount cut off on mobile; Obligations English filters arrow; `opening-balance-exceptions.migration.postgres.test.ts` race under load; `created_at::date` in the audit package and home alerts follows the database zone.

## Next Exact Step
Owner review and merge decision on the EQFAL-CUSTODY-002 PR. Then the UI task for custody payments. Migration 148 needs Owner approval before any shared environment (server start applies pending migrations).

## Do Not Repeat
Do not re-plan the accounting model. Migration 147 is merged (PR #662).
