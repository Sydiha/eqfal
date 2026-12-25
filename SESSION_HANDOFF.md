# EQFAL Session Handoff

**Date:** 2026-12-25
**Session:** EQFAL-SELF-VERIFICATION-001, branch `claude/project-thread-4taws1`, base `51fd94f`

## Current Objective
Owner reviews the verification-tooling PR (no product code, schema or UI change) and decides on the date-defect repair plan below.

## Completed This Session
- Temporary PostgreSQL runner, disposable-database guard for the server and backup suites, visual check tool (`tools/verify/`), skill and CLAUDE.md reconciled.
- The two recurring-invoice failures were a test defect (DATE read through `toISOString()`); fixed without changing expectations.

## Open Item (sensitive, NOT fixed, needs Owner approval and a separate PR)
1. Node running in a zone east of UTC: DATE columns shift one day back. A draft journal dated the 1st of a closed month can be edited/deleted, and one dated the 1st of an open month is refused; some API dates are a day early. Latent: does not occur while the server runs in UTC. `calendar-date-boundaries` fails 1 test under `--tz Asia/Riyadh` until fixed.
2. "Today" from `CURRENT_DATE` or browser UTC lags Riyadh from 00:00 to 03:00: a manual journal dated today is refused as future.
3. On the last day of a fiscal year the UI preselects the next year if it exists (`DateContext`).
4. UI: Home "recent transactions" amount is cut off on mobile, Arabic and English.

## Next Exact Step
Owner merge decision; then approve or change the repair plan for items 1-3 (and item 4 as a low-risk UI task).

## Do Not Repeat
Do not re-diagnose the items above; evidence is in project files `audits/self-verification-001-2026-12-25/`. Migration 147 is merged (PR #662); not verified on any shared environment.
