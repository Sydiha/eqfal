# Replit: consolidated update for Package 1 (migrations 151 and 152)

Status: PREPARED, NOT RUN. The Owner chose to defer it. Run only in the Owner's manual Replit Shell (no Replit Agent). Experimental data only. Replit is currently on PR-1 (`a4561282`).
Target: the `main` SHA after PR #684 (`4bd5bf4d7c9a00e2f6c993325af3cf9b83f254c7` or a later one the Owner names). Starting the server applies pending migrations by itself, so do not start it before the checks in step 2.

## 1. Before (read-only)
```
set +H
cd ~/workspace 2>/dev/null || true
git status --short
git rev-parse HEAD
psql "$DATABASE_URL" -Atc "select count(*), max(filename) from _schema_migrations"
```
Expect HEAD `a4561282...`, clean tree, last migration `150_...` (151 and 152 absent).
Backup: the verified encrypted backup in `/home/runner/eqfal-backups` exists; its restore was never tested. The Owner decided an external backup is not needed for experimental data.

## 2. Update code without starting the server
```
git fetch origin main
git merge --ff-only origin/main
git rev-parse HEAD
npm ci
```
`HEAD` must equal the target SHA. If `--ff-only` fails, stop and report.
Optional read-only impact check (changes nothing): `npx tsx tools/verify/package1-impact-report.ts`

## 3. Apply migrations
Restart the backend workflow once (the server runs migrations 151 then 152, each in its own transaction; a failure stops startup with the file name). Then:
```
psql "$DATABASE_URL" -Atc "select filename from _schema_migrations where filename >= '151' order by filename"
psql "$DATABASE_URL" -Atc "select to_regclass('vat_accounts'), to_regclass('vat_corrections'), to_regclass('asset_disposals')"
psql "$DATABASE_URL" -Atc "select count(*) from vat_accounts"
```
Expect both filenames, the three tables present, and `vat_accounts` filled with the companies' current VAT input/output mappings.

## 4. Verify
- API health and the Preview open; log in as the company manager.
- For each VAT-registered company: map the third account `vat_settlement` (Invoice account mappings), then open VAT > ledger differences. Existing differences block month and year close until corrected by a VAT correction (expected, not a fault).
- Months closed before a year's opening entry show "needs revalidation": revalidate them in order.
- Cash flow: the six affected entries found by the earlier impact report (company Eissa had none) are the ones to look at.
- Record the final SHA, the two migration names and the checks in the thread.

## Rollback limits
Migration 152 rolls back only while no VAT correction exists; script in the header of `server/migrations/152_vat_close_and_settlement_controls.sql`, run before the rollback of 151. After corrections exist, roll back the code only; the previous version runs on the schema but does not count corrections. Do not delete journals.
