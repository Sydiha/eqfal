# EQFAL Session Handoff

**Date:** 2026-12-22
**Session:** Final operational blockers, PR #662, branch `claude/project-thread-cn0j80`, base `b128ccf`

## Current Objective
Owner decides on merging PR #662. Migration 147 (schema change) is an Owner Gate and is not applied to any shared environment.

## Completed This Session
- 13 requested items fixed or confirmed intentional (matrix in the PR), plus defects found in UAT: bank transaction selector on manual journal lines, invoice-carried documents on the VAT page, adjusted return totals, raw source types and dates.
- Full FY2025 through the UI on an isolated PostgreSQL DB: closed months and year, approved package, FY2026 opening balances; five statements match.

## Open Item
- Asset capitalised from a document must equal the gross document total, including recoverable VAT (owner/accountant decision; not changed).

## Next Exact Step
Owner merge decision; then approve applying 147 to an environment; then update user guide chapters listed in the PR.

## Do Not Repeat
Do not redo the UAT or the item-by-item investigation. Do not regenerate the guide before the Owner asks.
