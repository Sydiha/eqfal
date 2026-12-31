import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { MonthlyCloseService } from '../src/modules/monthly-close/monthly-close.router';
import pool from '../src/db/pool';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, ok, type LedgerCompany } from './helpers/ledger-company';

/**
 * G-23. A year with many posted purchases, each with its document, VAT review, obligation, bank transaction, payment and two journals.
 * By default (CI) the year is small and the test checks that the number of queries does not grow with the records. PERF_ROWS=5000 also measures the screens.
 */
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const ROWS = Number(process.env['PERF_ROWS'] ?? 0);

describeDatabase('Large company (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  async function year(co: LedgerCompany, rows: number) {
    const client = await pool!.connect();
    const p = [co.id, co.owner.id, rows];
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role='replica'"); // seeded as finished history, this transaction only
      await client.query(`CREATE TEMP TABLE seed ON COMMIT DROP AS SELECT n,gen_random_uuid() doc,gen_random_uuid() ob,gen_random_uuid() tx,gen_random_uuid() st,gen_random_uuid() j1,gen_random_uuid() j2,'2026-01-01'::date+(n*15%364) d FROM generate_series(1,$1::int) n`, [rows]);
      await client.query(`INSERT INTO documents(id,company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id)
        SELECT doc,$1,$2,'purchase-'||n||'.pdf','application/pdf',1,'perf-'||doc,encode(sha256(doc::text::bytea),'hex'),'approved','expense',d,115,$4 FROM seed WHERE $3::int>0`, [...p, co.supplier]);
      await client.query(`INSERT INTO document_vat_reviews(company_id,document_id,tax_date,treatment,taxable_amount,vat_amount,review_status,reviewed_by_user_id,reviewed_at,recoverability_status,recoverable_vat_amount,recoverability_reviewed_by_user_id,recoverability_reviewed_at)
        SELECT $1,doc,d,'standard',100,15,'reviewed',$2,NOW(),'fully_recoverable',15,$2,NOW() FROM seed`, p.slice(0, 2));
      await client.query(`INSERT INTO obligations(id,company_id,direction,counterparty_id,document_id,original_amount,recognized_on,due_on,verification_status,source_type,created_by_user_id)
        SELECT ob,$1,'payable',$3,doc,115,d,d,'confirmed','document',$2 FROM seed`, [co.id, co.owner.id, co.supplier]);
      const batch = (await client.query('SELECT id FROM bank_import_batches WHERE company_id=$1', [co.id])).rows[0].id;
      await client.query(`INSERT INTO bank_transactions(id,company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,description,source_row_number,fingerprint,fingerprint_strength,reconciliation_status,reconciled_by_user_id,reconciled_at)
        SELECT tx,$1,$3,$4,d,-115,'SAR','Payment '||n,n,tx::text,'strong','reconciled',$2,NOW() FROM seed`, [co.id, co.owner.id, co.bank, batch]);
      await client.query('INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,document_id,matched_by_user_id) SELECT $1,tx,doc,$2 FROM seed', p.slice(0, 2));
      await client.query('INSERT INTO document_settlements(id,company_id,document_id,bank_transaction_id,amount,created_by_user_id) SELECT st,$1,doc,tx,115,$2 FROM seed', p.slice(0, 2));
      await client.query(`INSERT INTO journal_entries(id,company_id,fiscal_year_id,accounting_date,description,source_type,source_id,status,created_by,posted_by,posted_at)
        SELECT j1,$1::uuid,$3::uuid,d,'Purchase '||n,'obligation',ob,'posted',$2::uuid,$2::uuid,NOW() FROM seed UNION ALL SELECT j2,$1::uuid,$3::uuid,d,'Payment '||n,'document_settlement',st,'posted',$2::uuid,$2::uuid,NOW() FROM seed`, [co.id, co.owner.id, co.fy]);
      await client.query(`INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,memo,sequence)
        SELECT $1::uuid,j1,$2::uuid,100,0,NULL,1 FROM seed UNION ALL SELECT $1,j1,$3::uuid,15,0,'VAT_INPUT',2 FROM seed UNION ALL SELECT $1,j1,$4::uuid,0,115,NULL,3 FROM seed
        UNION ALL SELECT $1,j2,$4,115,0,NULL,1 FROM seed UNION ALL SELECT $1,j2,$5::uuid,0,115,NULL,2 FROM seed`, [co.id, co.a.expense, co.a.vatIn, co.a.ap, co.a.bank]);
      await client.query(`INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end) SELECT $1,$2,m::date,(m+interval '1 month -1 day')::date FROM generate_series('2026-01-01'::timestamp,'2026-12-01','1 month') m ON CONFLICT DO NOTHING`, [co.id, co.fy]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    await pool!.query('ANALYZE');
  }
  const capabilities = ['document.view', 'obligation.view', 'bank.view', 'vat.view', 'accounting.view', 'asset.view', 'opening_balance.view', 'periodic_adjustment.view', 'payroll.view', 'monthly_close.view'];
  async function closeScreen(co: LedgerCompany) {
    let queries = 0;
    const counting = new Proxy(pool!, { get: (target, key) => (key === 'query'
      ? (...args: unknown[]) => { queries += 1; return (target.query as (...a: unknown[]) => unknown)(...args); }
      : Reflect.get(target, key)) }) as Pool;
    const out = await new MonthlyCloseService(counting).list(co.id, capabilities);
    return { ...out, queries };
  }

  it('checks twelve months with the same number of queries, however many records the year has', async () => {
    const small = await ledgerCompany(h, 'perf-s', { vat: true }), large = await ledgerCompany(h, 'perf-l', { vat: true });
    await year(small, 24); await year(large, 240);
    const a = await closeScreen(small), b = await closeScreen(large);
    expect(b.periods).toHaveLength(12);
    for (const period of b.periods as any[]) expect(period.blockers).toMatchObject({ documents: 0, obligations: 0, bank_transactions: 0, ledger: 0 });
    expect(b.queries).toBe(a.queries);
  });

  it.runIf(ROWS > 0)('opens the screens of a large year within the limits', async () => {
    const co = await ledgerCompany(h, 'perf-x', { vat: true });
    await year(co, ROWS);
    for (const url of ['/monthly-close-periods', '/home-alerts', `/annual-closing/${co.fy}`, '/obligations', '/documents', '/bank-transactions', '/purchases', '/journals', '/accounting/operational-sources', '/invoices', '/vat-periods', '/subledger-reconciliation', `/trial-balance?fiscal_year_id=${co.fy}`]) {
      const started = Date.now(), body = ok(await co.req('GET', url), 200), ms = Date.now() - started;
      process.stderr.write(`${url.replace(co.fy, ':fy')} ${ms} ms ${(JSON.stringify(body).length / 1024).toFixed(0)} KB\n`);
      if (url === '/monthly-close-periods') expect(ms).toBeLessThan(2000);
    }
  }, 120_000);
});
