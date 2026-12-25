# EQFAL Session Handoff

**Date:** 2026-12-25
**Session:** date-defect fix (PR #666, branch `claude/fix-calendar-dates-riyadh`), on top of merged PR #665 (`87f0c22`)

## Current Objective
Calendar-day accounting dates and the Riyadh day as "today", approved by the Owner on 2026-12-25.

## Completed This Session
- PR #665 merged: temporary PostgreSQL runner, proof-of-origin guard for the server and backup suites, visual check tool (`tools/verify/`).
- PR #666: DATE columns are read as `YYYY-MM-DD` text (`server/src/db/calendar-dates.ts`); "today" is `OPERATIONAL_TODAY_SQL` / `operationalDate()` on the server and `operationalToday()` in the client; the default fiscal year on its last day is that year.

## Open Item (not fixed)
1. UI, low risk: Home "recent transactions" amount is cut off on mobile (Arabic and English); Obligations in English, the select arrow covers the first letter of the filters.
2. Test race: `opening-balance-exceptions.migration.postgres.test.ts` sometimes ends the run with "terminating connection" under heavy load although its tests pass.
3. `created_at::date` in the external audit package and home alerts still follows the database zone.

## Next Exact Step
Owner merge decision on PR #666 if it is still open; then assign the next task. Nothing has been deployed.

## Do Not Repeat
Do not re-diagnose the items above; evidence is in project files `audits/self-verification-001-2026-12-25/`. Migration 147 is merged (PR #662); not verified on any shared environment.
