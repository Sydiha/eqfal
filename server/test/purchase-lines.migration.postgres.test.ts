import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';
import { documentedRollback, migrationsDir, rollbackThrough } from './helpers/migration-rollback';

// Upgrade path 154 -> 155 on a database that already holds a purchase invoice and an asset; the documented rollback, its limit, and a second upgrade.
// Creates and drops its own temporary database; runs only against an explicitly approved disposable PostgreSQL instance.
const testDatabaseUrl = process.env['EQFAL_MIGRATION_TEST_DATABASE_URL'];
const describeDatabase = testDatabaseUrl && process.env['EQFAL_ALLOW_TEST_DATABASE_CREATE'] === '1' ? describe : describe.skip;
const FILE = '155_purchase_lines_reverse_charge_import.sql';

describeDatabase('purchase lines, reverse charge and import VAT migration 155 (PostgreSQL)', () => {
  let admin: Pool; let db: Pool;
  const database = `eqfal_mig155_${randomUUID().replace(/-/g, '')}`;
  beforeAll(async () => {
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(testDatabaseUrl!); url.pathname = `/${database}`;
    db = new Pool({ connectionString: url.toString() });
    await db.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && Number(f.slice(0, 3)) < 155).sort()) {
      await db.query(readFileSync(`${migrationsDir}/${file}`, 'utf8'));
      await db.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
    }
  });
  afterAll(async () => { await db?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${database}`); await admin?.end(); });

  it('changes no existing record, and its rollback restores the schema unless a line account or a new treatment exists', async () => {
    const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
    const user = await one("INSERT INTO users(email,password_hash) VALUES('mig155@example.test','x') RETURNING id");
    const co = await one("INSERT INTO companies(slug,name) VALUES('mig155','mig155') RETURNING id");
    await one("INSERT INTO fiscal_years(company_id,name,start_date,end_date) VALUES($1,'FY2025','2025-01-01','2025-12-31') RETURNING id", [co]);
    const account = (code: string, type: string, category: string) => one('INSERT INTO accounts(company_id,code,name,account_type,statement_category) VALUES($1,$2,$2,$3,$4) RETURNING id', [co, code, type, category]);
    const expense = await account('EXP', 'expense', 'operating_expense'), party = await one("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'Legacy supplier','supplier',$2) RETURNING id", [co, user]);
    const invoice = await one(`INSERT INTO invoices(company_id,direction,counterparty_id,issue_date,tax_point_date,subtotal_amount,vat_amount,total_amount,created_by_user_id) VALUES($1,'purchase',$2,'2025-02-10','2025-02-10',100,15,115,$3) RETURNING id`, [co, party, user]);
    await db.query(`INSERT INTO invoice_lines(company_id,invoice_id,line_number,description,quantity,unit_price,vat_rate,net_amount,vat_amount,total_amount,vat_treatment,vat_recoverability) VALUES($1,$2,1,'legacy',1,100,15,100,15,115,'standard','fully_recoverable')`, [co, invoice]);
    const category = await one("SELECT id FROM asset_categories WHERE company_id=$1 AND code='computers_it'", [co]);
    await db.query("INSERT INTO fixed_assets(company_id,asset_category_id,name,source_type,source_reference,manual_reason,acquisition_cost,acquisition_date,placed_in_service_date,created_by) VALUES($1,$2,'legacy','manual_opening','r','r',10,'2025-01-01','2025-01-01',$3)", [co, category, user]);

    const tables = ['invoices', 'invoice_lines', 'fixed_assets', 'accounts', 'audit_log'];
    const added = "ARRAY['account_id','asset_category_id','vat_base_amount','self_vat_rate','self_vat_amount','source_invoice_line_id']";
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
await c.query('UPDATE invoice_lines SET account_id=$2 WHERE invoice_id=$1', [invoice, expense]);
      await expect(c.query(documentedRollback(FILE))).rejects.toThrow(/cannot be rolled back/);
    } finally { await c.query('ROLLBACK'); c.release(); }
    await upgraded();
  });
});
