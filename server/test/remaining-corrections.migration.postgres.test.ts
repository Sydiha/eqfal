import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';
import { documentedRollback, migrationsDir, rollbackThrough } from './helpers/migration-rollback';

// Upgrade path 156 -> 157 on a database that already holds payroll, a personal payment and an asset; the documented rollback, its limit, and a second upgrade.
// Creates and drops its own temporary database; runs only against an explicitly approved disposable PostgreSQL instance.
const testDatabaseUrl = process.env['EQFAL_MIGRATION_TEST_DATABASE_URL'];
const describeDatabase = testDatabaseUrl && process.env['EQFAL_ALLOW_TEST_DATABASE_CREATE'] === '1' ? describe : describe.skip;
const FILE = '157_remaining_posted_corrections.sql';

describeDatabase('remaining posted corrections migration 157 (PostgreSQL)', () => {
  let admin: Pool; let db: Pool;
  const database = `eqfal_mig157_${randomUUID().replace(/-/g, '')}`;
  beforeAll(async () => {
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(testDatabaseUrl!); url.pathname = `/${database}`;
    db = new Pool({ connectionString: url.toString() });
    await db.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && Number(f.slice(0, 3)) < 157).sort()) {
      await db.query(readFileSync(`${migrationsDir}/${file}`, 'utf8'));
      await db.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
    }
  });
  afterAll(async () => { await db?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${database}`); await admin?.end(); });

  it('changes no existing record, and its rollback restores the schema unless a record of the new version exists', async () => {
    const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
    const user = await one("INSERT INTO users(email,password_hash) VALUES('mig157@example.test','x') RETURNING id");
    const co = await one("INSERT INTO companies(slug,name) VALUES('mig157','mig157') RETURNING id");
    await one("INSERT INTO fiscal_years(company_id,name,start_date,end_date) VALUES($1,'FY2025','2025-01-01','2025-12-31') RETURNING id", [co]);
    const employee = await one("INSERT INTO employees(company_id,employee_number,display_name,created_by) VALUES($1,'E1','Legacy',$2) RETURNING id", [co, user]);
    const draft = (month: string, status: string) => one(`INSERT INTO payroll_drafts(company_id,period_month,created_by,status,approved_by,approved_at) VALUES($1,$2,$3,$4,$5,CASE WHEN $5::uuid IS NULL THEN NULL ELSE NOW() END) RETURNING id`, [co, month, user, status, status === 'approved' ? user : null]);
    for (const id of [await draft('2025-01-01', 'approved'), await draft('2025-02-01', 'draft')]) await db.query('INSERT INTO payroll_draft_employees(company_id,draft_id,employee_id,salary,deductions) VALUES($1,$2,$3,100,10)', [co, id, employee]);
    const payer = await one("INSERT INTO personal_payers(company_id,display_name,created_by) VALUES($1,'Legacy payer',$2) RETURNING id", [co, user]);
    const party = await one("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'Supplier','supplier',$2) RETURNING id", [co, user]);
    const obligation = await one("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'payable',$2,100,'2025-02-10','confirmed','manual',$3) RETURNING id", [co, party, user]);
    await db.query("INSERT INTO personal_payments(company_id,payer_id,treatment,payment_date,accounting_date,amount,currency_code,purpose,obligation_id,created_by) VALUES($1,$2,'existing_obligation','2025-02-11','2025-02-11',10,'SAR','legacy',$3,$4)", [co, payer, obligation, user]);
    const category = await one("SELECT id FROM asset_categories WHERE company_id=$1 AND code='computers_it'", [co]);
    const asset = await one("INSERT INTO fixed_assets(company_id,asset_category_id,name,source_type,source_reference,manual_reason,acquisition_cost,acquisition_date,placed_in_service_date,created_by) VALUES($1,$2,'legacy','manual_opening','r','r',10,'2025-01-01','2025-01-01',$3) RETURNING id", [co, category, user]);
    await db.query("INSERT INTO asset_cost_corrections(company_id,asset_id,cost_before,cost_after,accumulated_before,accumulated_after,reason,ledger_evidence,accounting_date,created_by) VALUES($1,$2,12,10,0,0,'legacy','{}','2025-03-01',$3)", [co, asset, user]);

    const tables = ['payroll_drafts', 'payroll_draft_employees', 'personal_payments', 'fixed_assets', 'asset_cost_corrections', 'obligations', 'audit_log'];
    const added = "ARRAY['prior_period_earnings','prior_period_employer','life_before','life_after','residual_before','residual_after','start_before','start_after','estimate_error_evidence']";
    const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await db.query(`SELECT to_jsonb(x)-${added} r FROM ${t} x ORDER BY to_jsonb(x)::text`)).rows])));
    const schema = async () => (await db.query(`SELECT 'column' kind,table_name||'.'||column_name name,data_type detail FROM information_schema.columns WHERE table_schema='public'
      UNION ALL SELECT 'constraint',conrelid::regclass||'.'||conname,pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace
      UNION ALL SELECT 'index',indexname,indexdef FROM pg_indexes WHERE schemaname='public'
      UNION ALL SELECT 'function',p.proname,CASE WHEN p.prokind='f' THEN pg_get_functiondef(p.oid) ELSE '' END FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      UNION ALL SELECT 'trigger',tgrelid::regclass||'.'||tgname,pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1,2,3`)).rows;
    const rows = await snapshot(), structure = await schema();
    const upgraded = async () => {
      expect(await snapshot()).toEqual(rows);
    };
    await runMigrations(db); await runMigrations(db); await upgraded();
    for (const sql of rollbackThrough(FILE)) await db.query(sql);
    expect(await schema()).toEqual(structure); expect(await snapshot()).toEqual(rows);
    await runMigrations(db); await upgraded();

    // With work of the new version the rollback is refused as a whole.
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO asset_cost_corrections(company_id,asset_id,cost_before,cost_after,accumulated_before,accumulated_after,reason,ledger_evidence,accounting_date,created_by,life_before,life_after,residual_before,residual_after,start_before,start_after,estimate_error_evidence)
        VALUES($1,$2,10,10,0,0,'x','{}','2025-03-01',$3,12,24,0,0,'2025-01-01','2025-01-01','the contract said 24 months')`, [co, asset, user]);
      await expect(c.query(documentedRollback(FILE))).rejects.toThrow(/cannot be rolled back/);
    } finally { await c.query('ROLLBACK'); c.release(); }
    await upgraded();
  });
});
