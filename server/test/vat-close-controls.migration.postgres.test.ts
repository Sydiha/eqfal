import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';
import { documentedRollback, migrationsDir, rollbackThrough } from './helpers/migration-rollback';

// Upgrade path 151 -> 152 on a database that already holds VAT mappings, closed months and a posted journal; the documented rollback, its limit, and a second upgrade.
// Creates and drops its own temporary database; runs only against an explicitly approved disposable PostgreSQL instance.
const testDatabaseUrl = process.env['EQFAL_MIGRATION_TEST_DATABASE_URL'];
const describeDatabase = testDatabaseUrl && process.env['EQFAL_ALLOW_TEST_DATABASE_CREATE'] === '1' ? describe : describe.skip;
const FILE = '152_vat_close_and_settlement_controls.sql';

describeDatabase('VAT close and settlement controls migration 152 (PostgreSQL)', () => {
  let admin: Pool; let db: Pool;
  const database = `eqfal_mig152_${randomUUID().replace(/-/g, '')}`;
  beforeAll(async () => {
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(testDatabaseUrl!); url.pathname = `/${database}`;
    db = new Pool({ connectionString: url.toString() });
    await db.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && Number(f.slice(0, 3)) < 152).sort()) {
      await db.query(readFileSync(`${migrationsDir}/${file}`, 'utf8'));
      await db.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
    }
  });
  afterAll(async () => { await db?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${database}`); await admin?.end(); });

  it('changes no existing record, copies the current VAT accounts, and its rollback restores the schema unless a correction is posted', async () => {
    const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
    const user = await one("INSERT INTO users(email,password_hash) VALUES('mig152@example.test','x') RETURNING id");
    const co = await one("INSERT INTO companies(slug,name) VALUES('mig152','mig152') RETURNING id");
    const year = await one("INSERT INTO fiscal_years(company_id,name,start_date,end_date) VALUES($1,'FY2025','2025-01-01','2025-12-31') RETURNING id", [co]);
    const account = (code: string, type: string, category: string) => one('INSERT INTO accounts(company_id,code,name,account_type,statement_category) VALUES($1,$2,$2,$3,$4) RETURNING id', [co, code, type, category]);
    const output = await account('VO', 'liability', 'current_liability'), input = await account('VI', 'asset', 'current_asset'), settlement = await account('VS', 'liability', 'current_liability'), ar = await account('AR', 'asset', 'current_asset');
    for (const [key, id] of [['vat_output', output], ['vat_input', input], ['receivable', ar]]) await db.query('INSERT INTO invoice_account_mappings(company_id,mapping_key,account_id,updated_by_user_id) VALUES($1,$2,$3,$4)', [co, key, id, user]);
    const month = await one("INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,'2025-01-01','2025-01-31','closed') RETURNING id", [co, year]);
    const journal = await one("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,created_by) VALUES($1,$2,'2025-02-10','legacy',$3) RETURNING id", [co, year, user]);
    await db.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,sequence) VALUES($1,$2,$3,15,0,1),($1,$2,$4,0,15,2)', [co, journal, ar, output]);
    await db.query("UPDATE journal_entries SET status='posted',posted_at=NOW(),posted_by=$2 WHERE id=$1", [journal, user]);

    const tables = ['invoice_account_mappings', 'monthly_close_periods', 'journal_entries', 'journal_lines', 'fiscal_years', 'accounts', 'asset_restatement_links', 'audit_log'];
    const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await db.query(`SELECT to_jsonb(x)-'revalidated_at'-'revalidated_by'-'vat_correction_id' r FROM ${t} x ORDER BY to_jsonb(x)::text`)).rows])));
    const schema = async () => (await db.query(`SELECT 'column' kind,table_name||'.'||column_name name,data_type detail FROM information_schema.columns WHERE table_schema='public'
      UNION ALL SELECT 'constraint',conrelid::regclass||'.'||conname,pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace
      UNION ALL SELECT 'index',indexname,indexdef FROM pg_indexes WHERE schemaname='public'
      UNION ALL SELECT 'function',p.proname,CASE WHEN p.prokind='f' THEN pg_get_functiondef(p.oid) ELSE '' END FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      UNION ALL SELECT 'trigger',tgrelid::regclass||'.'||tgname,pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1,2,3`)).rows;
    const rows = await snapshot(), structure = await schema();
    const upgraded = async () => {
      expect(await snapshot()).toEqual(rows);
      expect((await db.query('SELECT account_id,kind FROM vat_accounts ORDER BY kind')).rows).toEqual([{ account_id: input, kind: 'input' }, { account_id: output, kind: 'output' }]);
      expect((await db.query('SELECT revalidated_at,revalidated_by FROM monthly_close_periods WHERE id=$1', [month])).rows).toEqual([{ revalidated_at: null, revalidated_by: null }]);
      expect((await db.query('SELECT 1 FROM vat_corrections')).rowCount).toBe(0);
    };
    await runMigrations(db); await runMigrations(db); await upgraded();

    // Work of the new version that the rollback removes: the settlement account and the revalidation stamp. Nothing else is lost.
    await db.query('INSERT INTO invoice_account_mappings(company_id,mapping_key,account_id,updated_by_user_id) VALUES($1,$2,$3,$4)', [co, 'vat_settlement', settlement, user]);
    await db.query('UPDATE monthly_close_periods SET revalidated_at=NOW(),revalidated_by=$2 WHERE id=$1', [month, user]);
    for (const sql of rollbackThrough(FILE)) await db.query(sql);
    expect(await schema()).toEqual(structure); expect(await snapshot()).toEqual(rows);
    await runMigrations(db); await upgraded();

    // With a posted correction the rollback is refused as a whole.
    const c = await db.connect();
    try {
      await c.query('BEGIN'); await c.query("SET LOCAL session_replication_role='replica'");
      await c.query(`INSERT INTO vat_corrections(company_id,subject_journal_id,output_vat_amount,offset_account_id,reason,accounting_date,evidence,journal_entry_id,created_by) VALUES($1,$2,15,$3,'test','2025-02-10','{}',$2,$4)`, [co, journal, ar, user]);
      await expect(c.query(documentedRollback(FILE))).rejects.toThrow(/cannot be rolled back/);
    } finally { await c.query('ROLLBACK'); c.release(); }
    await upgraded();
  });
});
