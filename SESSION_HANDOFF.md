# EQFAL Session Handoff

**Date:** 2026-12-27
**Session:** EQFAL-CUSTODY-003 (branch `claude/project-thread-7oo6u2`, base `98c453f`)

## Current Objective
Custody balance must be sufficient on every accounting date, not only today (defect found in PR #670). Owner approved D1, D2, D3 and migration 149 on 2026-12-27.

## Completed This Session
- Migration 149 (148 untouched): `custody_balance_events`, `custody_min_balance_from`, `custody_first_negative_date` (read-only diagnostic) and triggers on payments, returns, legacy allocations, document date, bank transaction date/amount, funding delete, custody journal dates. Reversal, unlinking and removals are never blocked. NOTICE reports custodies already negative; no row is changed.
- Services: `custody-history.ts` check in payment create, `addReturn` and `allocate`; allocate needs a dated document; deadlock retry in custody service.
- Tests: `custody-historical-balance.postgres.test.ts` (10 scenarios, independent ledger from posted journals); three older fixtures updated (`helpers/custody-fixture.ts`).

## Current Decisions
Same-day movements net at end of day. Undated legacy rows count from the start. Older invoices stay payable through the obligation path with a later payment date.

## Open Item
Raw document-date or bank-date updates can deadlock with the service (service retries; raw side aborts). Existing negative histories are reported only, not repaired. A real bank transaction dated before a reversal still cannot settle the same invoice (unchanged).

## Next Exact Step
Owner review and merge decision on the CUSTODY-003 PR. Migration 149 needs Owner approval before any shared environment (server start applies pending migrations).

## Do Not Repeat
Do not re-plan the rule or modify migration 148.
