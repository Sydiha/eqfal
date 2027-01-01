import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';

// Upgrade path 147 -> 148 on a database that already holds legacy custody data. Creates and drops its own temporary database;
// runs only against an explicitly approved disposable PostgreSQL instance.
const testDatabaseUrl = process.env['EQFAL_MIGRATION_TEST_DATABASE_URL'];
const describeDatabase = testDatabaseUrl && process.env['EQFAL_ALLOW_TEST_DATABASE_CREATE'] === '1' ? describe : describe.skip;
const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));

describeDatabase('custody obligation payments migration 148 (PostgreSQL)', () => {
  let admin: Pool; let db: Pool;
  const database = `eqfal_mig148_${randomUUID().replace(/-/g, '')}`;
  beforeAll(async () => {
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(testDatabaseUrl!); url.pathname = `/${database}`;
    db = new Pool({ connectionString: url.toString() });
    await db.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && Number(f.slice(0, 3)) < 148).sort()) {
      await db.query(readFileSync(`${migrationsDir}/${file}`, 'utf8'));
      await db.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
    }
  });
  afterAll(async () => { await db?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${database}`); await admin?.end(); });

  it('leaves legacy allocations, their posted journals, settlements and obligations unchanged, and is applied once', async () => {
    const one = async (sql: string, args: unknown[]) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
    const user = await one("INSERT INTO users(email,password_hash) VALUES('mig148@example.test','x') RETURNING id", []);
    const co = await one("INSERT INTO companies(slug,name) VALUES('mig148','mig148') RETURNING id", []);
    await db.query('INSERT INTO memberships(user_id,company_id,is_active) VALUES($1,$2,TRUE)', [user, co]);
    const fy = await one("INSERT INTO fiscal_years(company_id,name,start_date,end_date) VALUES($1,'FY26','2026-01-01','2026-12-31') RETURNING id", [co]);
    const account = (code: string, type: string, category: string) => one('INSERT INTO accounts(company_id,code,name,account_type,statement_category) VALUES($1,$2,$2,$3,$4) RETURNING id', [co, code, type, category]);
    const custodyAccount = await account('CUST', 'asset', 'current_asset'); const expense = await account('EXP', 'expense', 'operating_expense');
    const bank = await one("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'B','SAR',$2) RETURNING id", [co, user]);
    const batch = await one("INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv','k','k','confirmed',$3) RETURNING id", [co, bank, user]);
    const tx = (n: number, amount: string) => one("INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,'2026-01-05',$4,'SAR',$5,$6,'strong') RETURNING id", [co, bank, batch, amount, n, `fp${n}`]);
    const doc = (n: number, amount: string) => one("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount) VALUES($1,$2,'e.pdf','application/pdf',1,$3,$4,'approved','expense','2026-01-10',$5) RETURNING id", [co, user, `d${n}`, 'e'.repeat(64), amount]);
    const funding = await tx(1, '-500'); const paid = await tx(2, '-70');
    const custody = await one('INSERT INTO custody_advances(company_id,holder_user_id,created_by_user_id) VALUES($1,$2,$2) RETURNING id', [co, user]);
    await db.query("INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,custody_id,match_type,matched_by_user_id) VALUES($1,$2,$3,'custody_funding',$4)", [co, funding, custody, user]);
    const legacyDoc = await doc(1, '120.00');
    const allocation = await one('INSERT INTO custody_document_allocations(company_id,custody_id,document_id,amount,created_by_user_id) VALUES($1,$2,$3,120,$4) RETURNING id', [co, custody, legacyDoc, user]);
    const journal = await one("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,source_type,source_id,created_by) VALUES($1,$2,'2026-01-10','legacy','custody_allocation',$3,$4) RETURNING id", [co, fy, allocation, user]);
    await db.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,sequence) VALUES($1,$2,$3,120,0,1),($1,$2,$4,0,120,2)', [co, journal, expense, custodyAccount]);
    await db.query("UPDATE journal_entries SET status='posted',posted_at=NOW(),posted_by=$2 WHERE id=$1", [journal, user]);
    const settledDoc = await doc(2, '70.00');
    await db.query("INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,document_id,match_type,matched_by_user_id) VALUES($1,$2,$3,'document',$4)", [co, paid, settledDoc, user]);
    await db.query('INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,70,$4)', [co, settledDoc, paid, user]);

    const tables = ['custody_advances', 'custody_document_allocations', 'journal_entries', 'journal_lines', 'document_settlements', 'obligations', 'documents', 'bank_transactions', 'bank_transaction_matches'];
    const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await db.query(`SELECT to_jsonb(x)-ARRAY['posting_date','payment_reference','period_from','period_to','corrected_on','advance_of_obligation_id','invoice_adjustment_id'] r FROM ${t} x ORDER BY to_jsonb(x)::text`)).rows])));
    const before = await snapshot();
    expect(before['custody_document_allocations']).toHaveLength(1);
    await runMigrations(db);
    await runMigrations(db);
    expect(await snapshot()).toEqual(before);
    expect((await db.query("SELECT 1 FROM _schema_migrations WHERE filename LIKE '148%'")).rowCount).toBe(1);
    expect((await db.query('SELECT 1 FROM custody_obligation_payments')).rowCount).toBe(0);
    // legacy work continues: a new legacy allocation of a document without an obligation is still accepted
    await db.query('INSERT INTO custody_document_allocations(company_id,custody_id,document_id,amount,created_by_user_id) VALUES($1,$2,$3,30,$4)', [co, custody, await doc(3, '30.00'), user]);
    // a settled document cannot be over-settled any more, and a posted legacy journal still cannot be reversed as a generic journal
    await expect(db.query('INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,1,$4)', [co, settledDoc, await tx(3, '-1'), user])).rejects.toThrow();
    await expect(db.query("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,reversal_of_journal_id,reversal_reason,created_by) VALUES($1,$2,'2026-01-11','r',$3,'x',$4)", [co, fy, journal, user])).rejects.toThrow(/manual journal|correction record/);
  });
});
