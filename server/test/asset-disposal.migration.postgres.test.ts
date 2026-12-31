import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';

// Upgrade path 150 -> 151 on a database that already holds disposals, posted depreciation and a closed year, then the documented rollback and a second upgrade.
// Creates and drops its own temporary database; runs only against an explicitly approved disposable PostgreSQL instance.
const testDatabaseUrl = process.env['EQFAL_MIGRATION_TEST_DATABASE_URL'];
const describeDatabase = testDatabaseUrl && process.env['EQFAL_ALLOW_TEST_DATABASE_CREATE'] === '1' ? describe : describe.skip;
const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));
const FILE = '151_asset_disposal_and_cost_corrections.sql';

describeDatabase('asset disposal and cost corrections migration 151 (PostgreSQL)', () => {
  let admin: Pool; let db: Pool;
  const database = `eqfal_mig151_${randomUUID().replace(/-/g, '')}`;
  beforeAll(async () => {
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(testDatabaseUrl!); url.pathname = `/${database}`;
    db = new Pool({ connectionString: url.toString() });
    await db.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && Number(f.slice(0, 3)) < 151).sort()) {
      await db.query(readFileSync(`${migrationsDir}/${file}`, 'utf8'));
      await db.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
    }
  });
  afterAll(async () => { await db?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${database}`); await admin?.end(); });

  it('changes no existing record, marks only the years already closed, and the documented rollback restores the schema', async () => {
    const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
    const user = await one("INSERT INTO users(email,password_hash) VALUES('mig151@example.test','x') RETURNING id");
    const co = await one("INSERT INTO companies(slug,name) VALUES('mig151','mig151') RETURNING id");
    const year = (y: number) => one('INSERT INTO fiscal_years(company_id,name,start_date,end_date) VALUES($1,$2,$3,$4) RETURNING id', [co, `FY${y}`, `${y}-01-01`, `${y}-12-31`]);
    const closed = await year(2025), open = await year(2026);
    const account = (code: string, type: string, category: string) => one('INSERT INTO accounts(company_id,code,name,account_type,statement_category) VALUES($1,$2,$2,$3,$4) RETURNING id', [co, code, type, category]);
    const cost = await account('FA', 'asset', 'non_current_asset'), accumulated = await account('ACC', 'asset', 'non_current_asset'), charge = await account('DEP', 'expense', 'operating_expense');
    const category = await one("SELECT id FROM asset_categories WHERE company_id=$1 AND code='vehicles'", [co]);
    const asset = (name: string, status: string) => one(`INSERT INTO fixed_assets(company_id,asset_category_id,name,source_type,source_reference,manual_reason,acquisition_cost,acquisition_date,placed_in_service_date,depreciation_start_date,useful_life_months,status,created_by)
      VALUES($1,$2,$3,'manual_opening','r','r',1200,'2025-01-01','2025-01-01','2025-01-01',60,$4,$5) RETURNING id`, [co, category, name, status, user]);
    const post = async (fiscalYear: string, date: string, source: string, id: string, amount: string, debit: string, credit: string) => {
      const journal = await one("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,source_type,source_id,created_by) VALUES($1,$2,$3,'legacy',$4,$5,$6) RETURNING id", [co, fiscalYear, date, source, id, user]);
      await db.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,sequence) VALUES($1,$2,$3,$5,0,1),($1,$2,$4,0,$5,2)', [co, journal, debit, credit, amount]);
      await db.query("UPDATE journal_entries SET status='posted',posted_at=NOW(),posted_by=$2 WHERE id=$1", [journal, user]);
      return journal;
    };
    const kept = await asset('kept', 'active'), sold = await asset('sold', 'disposed'), scrapped = await asset('scrapped', 'disposed');
    const row = await one("INSERT INTO asset_depreciation_entries(company_id,asset_id,period_start,period_end,opening_nbv,depreciation_amount,accumulated_depreciation,closing_nbv) VALUES($1,$2,'2025-01-01','2025-01-31',1200,20,20,1180) RETURNING id", [co, kept]);
    const journal = await post(closed, '2025-01-31', 'asset_depreciation', row, '20', charge, accumulated);
    await db.query("UPDATE asset_depreciation_entries SET status='posted',journal_entry_id=$2 WHERE id=$1", [row, journal]);
    const disposal = (id: string, type: string, proceeds: string) => one("INSERT INTO asset_disposals(company_id,asset_id,disposal_type,disposal_date,disposal_proceeds,reason,nbv_at_disposal,calculated_gain_loss,created_by) VALUES($1,$2,$3,'2025-06-30',$4,'legacy',1200,$4::numeric-1200,$5) RETURNING id", [co, id, type, proceeds, user]);
    const posted = await disposal(sold, 'sale', '1500.00'); await disposal(scrapped, 'scrap_write_off', '0');
    await post(closed, '2025-06-30', 'asset_disposal', posted, '1200', charge, cost); // the two-line entry the earlier version accepted
    await db.query("UPDATE fiscal_years SET status='closed' WHERE id=$1", [closed]);

    const NEW = ['accounting_date', 'source_obligation_id', 'proceeds_cash_account_id', 'prior_period_materiality', 'prior_period_basis', 'retained_earnings_account_id'];
    const tables = ['fixed_assets', 'asset_depreciation_entries', 'asset_disposals', 'journal_entries', 'journal_lines', 'fiscal_years', 'accounts', 'audit_log'];
    const snapshot = async () => { const out: Record<string, unknown[]> = {}; for (const t of tables) out[t] = (await db.query('SELECT to_jsonb(x) - $1::text[] r FROM ' + t + ' x ORDER BY to_jsonb(x)::text', [NEW])).rows; return out; };
    const schema = async () => (await db.query(`SELECT 'column' kind,table_name||'.'||column_name name,data_type detail FROM information_schema.columns WHERE table_schema='public'
      UNION ALL SELECT 'constraint',conrelid::regclass||'.'||conname,pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace
      UNION ALL SELECT 'index',indexname,indexdef FROM pg_indexes WHERE schemaname='public'
      UNION ALL SELECT 'function',p.proname,pg_get_function_identity_arguments(p.oid) FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      UNION ALL SELECT 'trigger',tgrelid::regclass||'.'||tgname,pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1,2,3`)).rows;
    const rows = await snapshot(), structure = await schema();
    const upgraded = async () => {
      expect(await snapshot()).toEqual(rows);
      expect((await db.query(`SELECT 1 FROM asset_disposals WHERE ${NEW.map((c) => `${c} IS NOT NULL`).join(' OR ')}`)).rowCount).toBe(0);
      expect((await db.query('SELECT fiscal_year_id FROM cash_flow_presentation_exemptions')).rows).toEqual([{ fiscal_year_id: closed }]);
      for (const t of ['asset_cost_corrections', 'asset_depreciation_adjustments', 'asset_depreciation_adjustment_lines', 'asset_restatement_links']) expect((await db.query(`SELECT 1 FROM ${t}`)).rowCount).toBe(0);
      expect((await db.query('SELECT asset_effective_depreciation($1,$2,NULL)::text v', [co, kept])).rows[0].v).toBe('20.00');
    };
    await runMigrations(db); await runMigrations(db);
    await upgraded();
    // A year closed after the upgrade is not exempt.
    expect((await db.query('SELECT 1 FROM cash_flow_presentation_exemptions WHERE fiscal_year_id=$1', [open])).rowCount).toBe(0);

    // The rollback written in the header of the migration is executable as it stands.
    const lines = readFileSync(`${migrationsDir}/${FILE}`, 'utf8').split('\n'), from = lines.findIndex((l) => l.startsWith('-- Rollback')) + 1;
    const rollback = lines.slice(from, lines.findIndex((l, i) => i > from && !l.startsWith('--   '))).map((l) => l.slice(5)).join('\n');
    expect(rollback).toContain(`DELETE FROM _schema_migrations WHERE filename = '${FILE}'`);
    await db.query(rollback);
    expect(await schema()).toEqual(structure);
    expect(await snapshot()).toEqual(rows);
    await runMigrations(db);
    await upgraded();
  });
});
