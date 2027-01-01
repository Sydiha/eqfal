import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import pg, { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate';
import { startHarness } from './helpers/http-pg';
import { migrationsDir } from './helpers/migration-rollback';
import { reply as ok, vatCompany } from './helpers/vat-company';

// One bank transaction has one explanation: migration 158 on a database that ran the first draft of migration 017, and the rule itself through the routes.
// The migration tests create and drop their own temporary databases; they run only against an explicitly approved disposable PostgreSQL instance.
const testDatabaseUrl = process.env['EQFAL_MIGRATION_TEST_DATABASE_URL'];
const describeMigration = testDatabaseUrl && process.env['EQFAL_ALLOW_TEST_DATABASE_CREATE'] === '1' ? describe : describe.skip;
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const drift = createRequire(__filename)(path.resolve(__dirname, '../../tools/verify/schema-drift.js'));
const FILE = '158_restore_bank_explanation_guards.sql';
const GUARDS = ['function enforce_document_explanation()', 'function enforce_obligation_settlement_explanation()', 'trigger bank_transaction_matches.bank_match_obligation_guard',
  'trigger document_settlements.document_settlement_obligation_guard', 'trigger obligation_settlements.obligation_settlement_explanation_guard'];

describeMigration('migration 158 (PostgreSQL)', () => {
  let admin: Pool; const names: string[] = [];
  beforeAll(() => { admin = new Pool({ connectionString: testDatabaseUrl }); });
  afterAll(async () => { for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });

  /** A database at migration 157. `firstDraft`: with 017 as it was first pushed, which ended before the index and the guards. */
  async function at157(firstDraft: boolean) {
    const name = `eqfal_mig158_${randomUUID().replace(/-/g, '')}`; names.push(name); await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(testDatabaseUrl!); url.pathname = `/${name}`; const db = new Pool({ connectionString: url.toString() });
    await db.query('CREATE TABLE _schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && f < '158').sort()) {
      let sql = readFileSync(`${migrationsDir}/${file}`, 'utf8');
      if (firstDraft && file.startsWith('017_')) { const full = sql; sql = full.slice(0, full.indexOf('-- Cross-table exclusivity')).replace(/^CREATE UNIQUE INDEX obligations_one_document_idx.*\n/m, ''); expect(full.length - sql.length).toBeGreaterThan(1500); }
      await db.query(sql); await db.query('INSERT INTO _schema_migrations(filename) VALUES($1)', [file]);
    }
    const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
    const user = await one("INSERT INTO users(email,password_hash) VALUES('mig158@example.test','x') RETURNING id"), co = await one("INSERT INTO companies(slug,name) VALUES('mig158','mig158') RETURNING id");
    const party = await one("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'Customer','customer',$2) RETURNING id", [co, user]);
    const bank = await one("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2) RETURNING id", [co, user]);
    const batch = await one("INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv','k','k','confirmed',$3) RETURNING id", [co, bank, user]);
    const document = await one("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,'d.pdf','application/pdf',10,'mig158/d.pdf',repeat('a',64),'approved','sale','2025-02-10',100,$3) RETURNING id", [co, user, party]);
    let row = 0;
    const receipt = () => one("INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,source_row_number,transaction_date,amount,currency_code,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,'2025-02-11',100,'SAR',$5,'strong') RETURNING id", [co, bank, batch, ++row, `f${row}`]);
    const obligation = () => one("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'receivable',$2,100,'2025-02-10','confirmed','manual',$3) RETURNING id", [co, party, user]);
    const settle = async (tx: string) => one('INSERT INTO obligation_settlements(company_id,obligation_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,100,$4) RETURNING id', [co, await obligation(), tx, user]);
    const match = (tx: string) => one("INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,document_id,match_type,matched_by_user_id) VALUES($1,$2,$3,'document',$4) RETURNING id", [co, tx, document, user]);
    const differences = async () => { const c = new pg.Client({ connectionString: url.toString() }); await c.connect(); try { return (await drift.checkDrift(c)).problems as Array<{ problem: string; object: string; named_by_pending?: string[] }>; } finally { await c.end(); } };
    const rows = async () => (await db.query(`SELECT (SELECT json_agg(s ORDER BY s.id) FROM obligation_settlements s) settlements, (SELECT json_agg(m ORDER BY m.id) FROM bank_transaction_matches m) matches, (SELECT json_agg(t ORDER BY t.id) FROM bank_transactions t) bank`)).rows;
    return { db, receipt, settle, match, differences, rows };
  }

  it('restores the guards on a database that ran the first draft of 017, keeps its rows, and names a transaction explained twice', async () => {
    const d = await at157(true);
    try {
      const before = await d.differences();
      expect(before.map((p) => `${p.problem} ${p.object}`).sort()).toEqual(GUARDS.map((g) => `missing ${g}`)); // exactly the finding of the Owner's database
      expect(before.every((p) => p.named_by_pending!.includes(FILE))).toBe(true);
      const twice = await d.receipt(); await d.settle(twice); await d.match(twice); // possible only while the guards are missing
      const rows = await d.rows(), warnings: string[] = [], c = await d.db.connect();
      c.on('notice', (n) => { if (n.severity === 'WARNING') warnings.push(n.message ?? ''); });
      try { await c.query('BEGIN'); await c.query(readFileSync(`${migrationsDir}/${FILE}`, 'utf8')); await c.query('ROLLBACK'); } finally { c.release(); }
      expect(warnings).toEqual([expect.stringMatching(new RegExp(`1 bank transaction\\(s\\).*${twice}`))]);

      await runMigrations(d.db); await runMigrations(d.db);
      expect(await d.differences()).toEqual([]); expect(await d.rows()).toEqual(rows);
      const settled = await d.receipt(), matched = await d.receipt(); await d.settle(settled); await d.match(matched);
      await expect(d.match(settled)).rejects.toMatchObject({ code: '23505' }); await expect(d.settle(matched)).rejects.toMatchObject({ code: '23505' });
      await expect(d.db.query('DELETE FROM bank_transaction_matches WHERE bank_transaction_id=$1', [twice]), 'the old double explanation can be corrected').resolves.toMatchObject({ rowCount: 1 });
    } finally { await d.db.end(); }
  }, 60_000);

  it('changes nothing on a database that has the guards', async () => {
    const d = await at157(false);
    try { expect(await d.differences()).toEqual([]); await runMigrations(d.db); expect(await d.differences()).toEqual([]); } finally { await d.db.end(); }
  }, 60_000);
});

describeDatabase('a bank transaction has one explanation (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  it('a receipt that settles an obligation is not matched to a document, and the other way round', async () => {
    const co = await vatCompany(h, 'one-explanation', { liveFrom: '2024-01-01' }), { a, req } = co, invoice = (await co.sale(1000, '2025-01-02')).id;
    const obligation = async () => {
      const id = ok(await req('POST', '/obligations', { direction: 'receivable', counterparty_id: co.customer, original_amount: '500.00', recognized_on: '2025-01-05', verification_status: 'confirmed', source_type: 'manual' })).id as string;
      await co.journal('2025-01-05', [[a.ar, '500.00', '0'], [a.revenue, '0', '500.00']], { source_type: 'obligation', source_id: id }); return id;
    };
    const explanations = async (tx: string) => (await h.q<{ n: string }>('SELECT (SELECT count(*) FROM bank_transaction_matches WHERE bank_transaction_id=$1)+(SELECT count(*) FROM obligation_settlements WHERE bank_transaction_id=$1) n', [tx]))[0]!.n;
    const settled = await co.bankLine('2025-01-10', '500.00'); ok(await req('POST', `/obligations/${await obligation()}/settlements`, { bank_transaction_id: settled, amount: '500.00' }));
    expect(await req('POST', `/bank-transactions/${settled}/match`, { document_id: invoice })).toMatchObject({ status: 409, json: { code: 'BANK_TRANSACTION_ALREADY_MATCHED' } });
    expect(await req('POST', `/bank-transactions/${settled}/allocations`, { allocations: [{ document_id: invoice, amount: '500.00' }] })).toMatchObject({ status: 409 });
    const matched = await co.bankLine('2025-01-11', '500.00'); ok(await req('POST', `/bank-transactions/${matched}/match`, { document_id: invoice }));
    expect(await req('POST', `/obligations/${await obligation()}/settlements`, { bank_transaction_id: matched, amount: '500.00' })).toMatchObject({ status: 409, json: { code: 'BANK_TRANSACTION_ALREADY_LINKED' } });
    expect([await explanations(settled), await explanations(matched)]).toEqual(['1', '1']);
  });
});
