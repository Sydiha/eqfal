# EQFAL Session Handoff

**Date:** 2026-12-10
**Session:** Remediation batch 1 (AUD-01..05, 07, 08 partial, 09 docs) on main `0d766e8`

## Current Objective
One consolidated PR: system-wide validation codes, display-time localization of generated journal text, period/scope consistency, browser-found UI fixes, docs reconciliation.

## Completed This Session
- Server: every 400 now carries a stable code and offending fields (`server/src/shared/validation-errors.ts`); explicit codes for report ranges, audit log, invoices.
- Client: shared field-error helper/component; Arabic/English messages; statements, Audit Log, Partners, Accruals wired; journal descriptions localized for display/export only; Home stale-response guard; scope notes (VAT, corrections, source authority).
- UI: contrast, mobile tab wrapping, Arabic date range and plural, annual-closing manifest collapsed.
- Docs: PROJECT_STATE.md and this file reconciled; CI PostgreSQL coverage confirmed from ci.yml.

## Current Decisions
- No migration, accounting rule, posted record, or financial-statements.ts change (it is bound to the Zakat engine digest).
- Primary button green (#0e8f7a) and avatar contrast left as brand decisions for the Owner.

## Open Items
- Owner UAT AR/EN on real data; applying migrations 104–143 on TEST still needs Owner approval.
- Messages for ~115 server sites are generic (VALIDATION_FAILED) when no field can be inferred.

## Next Exact Step
Owner reviews the PR; no merge by Claude.

## Do Not Repeat
- Do not redo the audit or the crawl; do not touch #464/#600.

## Batch 2 (same day)
- PR open on `claude/project-thread-ypnlzy` from main 953a689; awaiting Owner review, no merge/deploy.
- Deferred: brand green contrast, period-selector unification, remaining generic 400 sites, bank/bonus concurrency probes, human UAT.

## External auditor access (2026-12-10)
- PR open from main ef2e048 (branch claude/project-thread-93fdu0); awaiting Owner review; no merge/deploy. Migration 144 must be applied before use (additive).
- Next: Owner UAT AR/EN of the auditor workspace and grant screen; decide whether section details beyond status summaries are needed.

## External auditor UAT remediation (2026-12-11)
- Package sections changes_in_equity/cash_flow failed ("ERROR"): statement services call `db.connect()` but the package passes its single snapshot client. Fixed in external-audit-package.ts via savepoint-based `asSnapshotPool`; reason codes now stable/safe, AR/EN messages in client. No migration, no change to financial-statements.ts.
- Next: Owner reviews PR; no merge by Claude.

## Group consolidation Batch 1 (2026-12-11)
- PR on `claude/project-thread-r72umq` from main 211ca4d: migration 145 (ownership interests, policy versions, acquisition records, equity components), exact ownership math, readiness blockers, "Consolidation setup" tab. No consolidation figures yet.
- Next: Owner approval, then Batch 2 (NCI, investment elimination, goodwill, intercompany P&L/unrealized profit); accountant must confirm the policy matrix in `group-policy-rules.ts` first.
