# EQFAL — Final Acceptance & Release Candidate Audit

Baseline: main `3de354e309f5e8e4536f1b9b9be0c31809a04c0a` (2026-12-08). Isolated disposable PostgreSQL 16 only (databases named `*_ci`). No shared DB, deploy, merge or paid service was touched.

## Verified (run in this audit)
| Item | Result |
|------|--------|
| typecheck (orchestrator, server, client) | passed |
| Server vitest with PostgreSQL (migrated DB) | 301 files passed, 3148 tests passed, 5 skipped, 9 todo, 0 failed |
| Client vitest | 163 files, 1469 passed (+4 new) |
| Orchestrator tests / backup tests | 12 / 31 passed |
| Production build (client + server) | passed |
| Migrations 139–143, from a DB at schema 138 with 2 companies, accounts and posted balanced journals | 5 applied in order; journal lines, totals (200.00/200.00), accounts unchanged; repeat run applied 0; server starts on the upgraded DB |
| Unauthenticated probe of all 534 registered routes | only `/health`, `/auth/login`, `/auth/logout` answer without 401/403 |
| Browser sweep: 28 pages x AR/EN x 1440/390 (Playwright, fresh bootstrapped company, empty data) | no JS errors, no API 4xx/5xx, no horizontal overflow, RTL correct; ONE defect found and fixed (below) |

## Defect fixed in this PR
- Corrections page showed raw keys `corrections.tabs.restatements` and `corrections.tabs.comparative` (tabs added by #649 without labels), in AR and EN. Added both labels and a guard test. Client-only; no accounting, schema or permission change.

## NOT verified (be explicit)
- Browser sweep used an empty company: screens with real data (reports with figures, dialogs, long tables, error states) were not visually inspected. Human UAT with representative data is still required.
- Tenant isolation, group permissions and revoked access were not re-tested; existing regression suites (tenant-isolation, tenant-id-tampering, group-accounting, group-eliminations-restatements, access tests) passed in the full PG run.
- Migrations were not tested against a copy of real data, nor with concurrent server instances starting together.
- Backup/restore was run only through the existing automated tests, not a real restore drill.
- GitHub CI on the PR: see PR checks (CI does run PG tests: `.github/workflows/ci.yml` starts postgres:16 with REQUIRE_POSTGRES_TESTS=true; corrected 2026-12-10).

## Release blockers vs deferred
Blockers (none are code defects found in this audit):
1. No human UAT with realistic data (Pending UAT checklist in PROJECT_STATE.md).
2. Migrations 089–137 are of unknown status on Replit TEST; a rehearsal on a copy of TEST data must precede any upgrade.
3. No Staging/Production environment exists yet (docs/ENVIRONMENTS.md); no real backup/restore drill.
Deferred: G6 Zakat payable calculation, mode 3 (098), FX and consolidation policies, comparative reporting (C4) and material-error restatement policy (C5), external auditor access, inventory/e-invoicing.

## Deployment prerequisites and recovery
- Server applies pending migrations at start-up (advisory lock). Deploying = migrating: needs Owner approval.
- With `NODE_ENV=production` the origin guard accepts only `APP_PUBLIC_ORIGINS`; if it is unset every login returns 403 INVALID_REQUEST_ORIGIN. In development the Host header is used (a Vite proxy on another port will also 403 unless `APP_PUBLIC_ORIGINS` is set). Also required: `DATABASE_URL`, `SESSION_SECRET`.
- Migrations are forward-only (no down scripts). Recovery = restore the pre-upgrade backup (tools/backup, docs/BACKUP_RESTORE.md) into a clean database; take and verify a backup before every upgrade.
- Environment isolation: separate DB, secrets and storage per environment; test DB names must contain `_ci`/`test`; never point tests at a shared DB.

## Unresolved accounting-policy decisions / unsupported scenarios
Zakat payable (gates B0/B3/B4/B7/B9); FX in group statements; associates, joint arrangements, goodwill/NCI; intercompany revenue/expense and unrealized profit; carry-forward of prior-period adjustments; cumulative-effect entry for restatements; creator≠approver rule; group reports for non-SAR or mismatched fiscal years (blocked by design); mode 3 external accounting.

## Production readiness checklist
- [ ] Owner reviews and merges this PR (Owner only)
- [ ] Backup taken and restore verified on an isolated DB
- [ ] Migration rehearsal on a copy of TEST data (089–143)
- [ ] `APP_PUBLIC_ORIGINS`, `SESSION_SECRET`, `DATABASE_URL` set per environment
- [ ] Human UAT AR/EN desktop/mobile with representative data
- [ ] Zakat and group-policy decisions recorded or those features kept disabled/labelled

## Recommendation
- **Supported scope as built: NO-GO for Production today** (process blockers above, not code defects).
- **GO for Staging/TEST rollout** after Owner approval and a verified backup, followed by UAT.
