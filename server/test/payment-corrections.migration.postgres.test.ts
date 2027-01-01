import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';
import { documentedRollback, migrationsDir, rollbackThrough } from './helpers/migration-rollback';

// Upgrade path 153 -> 154 on a database that already holds obligations, a settlement and posted journals; the documented rollback, its limit, and a second upgrade.
// Creates and drops its own temporary database; runs only against an explicitly approved disposable PostgreSQL instance.
const testDatabaseUrl = process.env['EQFAL_MIGRATION_TEST_DATABASE_URL'];
const describeDatabase = testDatabaseUrl && process.env['EQFAL_ALLOW_TEST_DATABASE_CREATE'] === '1' ? describe : describe.skip;
const FILE = '154_payment_corrections_advances.sql';

describeDatabase('payment corrections and advances migration 154 (PostgreSQL)', () => {
  let admin: Pool; let db: Pool;
  const database = `eqfal_mig154_${randomUUID().replace(/-/g, '')}`;
  beforeAll(async () => {
    admin = new Pool({ connectionString: testDatabaseUrl });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(testDatabaseUrl!); url.pathname = `/${database}`;
    db = new Pool({ connectionString: url.toString() });
    await db.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && Number(f.slice(0, 3)) < 154).sort()) {
      await db.query(readFileSync(`${migrationsDir}/${file}`, 'utf8'));
      await db.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
    }
  });
  afterAll(async () => { await db?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${database}`); await admin?.end(); });

  it('changes no existing record, and its rollback restores the schema unless a correction or an advance exists', async () => {
    const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
    const user = await one("INSERT INTO users(email,password_hash) VALUES('mig154@example.test','x') RETURNING id");
    const co = await one("INSERT INTO companies(slug,name) VALUES('mig154','mig154') RETURNING id");
    const year = await one("INSERT INTO fiscal_years(company_id,name,start_date,end_date) VALUES($1,'FY2025','2025-01-01','2025-12-31') RETURNING id", [co]);
    const account = (code: string, type: string, category: string) => one('INSERT INTO accounts(company_id,code,name,account_type,statement_category) VALUES($1,$2,$2,$3,$4) RETURNING id', [co, code, type, category]);
    const ar = await account('AR', 'asset', 'current_asset'), income = await account('INC', 'revenue', 'revenue'), party = await one("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'Legacy customer','customer',$2) RETURNING id", [co, user]);
    const obligation = await one("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'receivable',$2,100,'2025-02-10','confirmed','manual',$3) RETURNING id", [co, party, user]);
    const journal = await one("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,source_type,source_id,created_by) VALUES($1,$2,'2025-02-10','legacy','obligation',$3,$4) RETURNING id", [co, year, obligation, user]);
    await db.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,sequence) VALUES($1,$2,$3,100,0,1),($1,$2,$4,0,100,2)', [co, journal, ar, income]);
    await db.query("UPDATE journal_entries SET status='posted',posted_at=NOW(),posted_by=$2 WHERE id=$1", [journal, user]);

    const tables = ['obligations', 'obligation_settlements', 'document_settlements', 'invoice_adjustments', 'journal_entries', 'journal_lines', 'accounts', 'audit_log'];
    const added = "ARRAY['corrected_on','advance_of_obligation_id','invoice_adjustment_id','posting_date','payment_reference','period_from','period_to','excess_amount']";
    const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await db.query(`SELECT to_jsonb(x)${t === 'obligation_settlements' ? "-'posting_date'" : `-${added}`} r FROM ${t} x ORDER BY to_jsonb(x)::text`)).rows])));
    const schema = async () => (await db.query(`SELECT 'column' kind,table_name||'.'||column_name name,data_type detail FROM information_schema.columns WHERE table_schema='public'
      UNION ALL SELECT 'constraint',conrelid::regclass||'.'||conname,pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace
      UNION ALL SELECT 'index',indexname,indexdef FROM pg_indexes WHERE schemaname='public'
      UNION ALL SELECT 'function',p.proname,CASE WHEN p.prokind='f' THEN pg_get_functiondef(p.oid) ELSE '' END FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      UNION ALL SELECT 'trigger',tgrelid::regclass||'.'||tgname,pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1,2,3`)).rows;
    const rows = await snapshot(), structure = await schema();
    const upgraded = async () => {
      expect(await snapshot()).toEqual(rows);
      expect((await db.query('SELECT corrected_on,advance_of_obligation_id FROM obligations WHERE id=$1', [obligation])).rows).toEqual([{ corrected_on: null, advance_of_obligation_id: null }]);
    };
    await runMigrations(db); await runMigrations(db); await upgraded();
    for (const sql of rollbackThrough(FILE)) await db.query(sql);
    expect(await schema()).toEqual(structure); expect(await snapshot()).toEqual(rows);
    await runMigrations(db); await upgraded();

    // With work of the new version the rollback is refused as a whole.
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'receivable',$2,50,'2025-03-01','confirmed','advance',$3)", [co, party, user]);
      await expect(c.query(documentedRollback(FILE))).rejects.toThrow(/cannot be rolled back/);
    } finally { await c.query('ROLLBACK'); c.release(); }
    await upgraded();
  });

  describe('a database whose one-obligation-per-document index is not the one migration 017 created', () => {
    const INDEX = 'obligations_one_document_idx', names: string[] = [];
    /** A copy of a database with the migrations before `from` recorded as applied, and one recognised document. */
    async function legacy(from: number) {
      const name = `eqfal_mig154_${randomUUID().replace(/-/g, '')}`; names.push(name);
      await admin.query(`CREATE DATABASE ${name}`);
      const url = new URL(testDatabaseUrl!); url.pathname = `/${name}`;
      const pool = new Pool({ connectionString: url.toString() });
      await pool.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
      for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && Number(f.slice(0, 3)) < from).sort()) {
        await pool.query(readFileSync(`${migrationsDir}/${file}`, 'utf8'));
        await pool.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
      }
      const one = async (sql: string, args: unknown[] = []) => (await pool.query<{ id: string }>(sql, args)).rows[0]!.id;
      const user = await one("INSERT INTO users(email,password_hash) VALUES('drift@example.test','x') RETURNING id"), co = await one("INSERT INTO companies(slug,name) VALUES('drift','drift') RETURNING id");
      const party = await one("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'Supplier','supplier',$2) RETURNING id", [co, user]);
      const document = await one("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,'d.pdf','application/pdf',10,'drift/d.pdf',repeat('a',64),'approved','purchase','2025-02-10',100,$3) RETURNING id", [co, user, party]);
      const recognise = () => one("INSERT INTO obligations(company_id,direction,counterparty_id,document_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'payable',$2,$3,100,'2025-02-10','confirmed','document',$4) RETURNING id", [co, party, document, user]);
      await recognise();
      const applied = async () => (await pool.query<{ n: string }>("SELECT left(filename,3) n FROM _schema_migrations WHERE filename>='151' ORDER BY 1")).rows.map((r) => r.n);
      const unique = async () => (await pool.query<{ indexname: string; indexdef: string }>("SELECT indexname,indexdef FROM pg_indexes WHERE tablename='obligations' AND indexdef LIKE 'CREATE UNIQUE%(document_id)%'")).rows;
      return { pool, recognise, applied, unique };
    }
    const all = ['151', '152', '153', '154', '155', '156', '157', '158'];
    afterAll(async () => { for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); });

    it.each([
      ['present, nothing applied', 151, ''], ['missing, nothing applied', 151, `DROP INDEX ${INDEX}`], ['missing, 151 applied', 152, `DROP INDEX ${INDEX}`],
      ['missing, 151 and 152 applied', 153, `DROP INDEX ${INDEX}`], ['missing, 151 to 153 applied', 154, `DROP INDEX ${INDEX}`], ['under another name', 154, `ALTER INDEX ${INDEX} RENAME TO obligations_document_unique`],
    ])('ends with the same single rule: %s', async (_label, from, change) => {
      const d = await legacy(from);
      try {
        if (change) await d.pool.query(change);
        await runMigrations(d.pool); await runMigrations(d.pool);
        expect(await d.applied()).toEqual(all);
        expect(await d.unique()).toEqual([{ indexname: INDEX, indexdef: expect.stringMatching(/source_type = 'document'.*corrected_on IS NULL/) }]);
        await expect(d.recognise(), 'a document is still recognised once').rejects.toMatchObject({ code: '23505', constraint: INDEX });
        await d.pool.query('UPDATE obligations SET is_cancelled=TRUE,corrected_on=recognized_on');
        await expect(d.recognise(), 'and again after a correction').resolves.toBeTruthy();
      } finally { await d.pool.end(); }
    });

    it('stops on existing duplicates, changes nothing, and resumes once they are resolved', async () => {
      const d = await legacy(151);
      try {
        await d.pool.query(`DROP INDEX ${INDEX}`); const second = await d.recognise();
        await expect(runMigrations(d.pool)).rejects.toMatchObject({ code: '23505' });
        expect(await d.applied()).toEqual(['151', '152', '153']);
        expect((await d.pool.query('SELECT 1 FROM obligations')).rowCount).toBe(2);
        expect((await d.pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='obligations' AND column_name='corrected_on'")).rowCount).toBe(0);
        await d.pool.query('DELETE FROM obligations WHERE id=$1', [second]);
        await runMigrations(d.pool); expect(await d.applied()).toEqual(all);
      } finally { await d.pool.end(); }
    });
  });
});
