import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { UNRESOLVED_BANK_TRANSACTION_SQL } from '../src/modules/banking/bank-reconciliation-core';

// End-to-end FY2026 annual close (real HTTP + PostgreSQL, disposable DATABASE_URL only).
// Real: manual Zakat journal, obligation settlements and journals, statements, monthly close API, tax working paper, annual close, package, carry-forward.
// Fixture limitations: users, company, fiscal years, the approved accounting profile, accounts (with cash-flow categories), the bank account, its
// ledger link, bank transactions, the confirmed bank statement balance and the opening FY2026 journals are inserted directly (the harness has no API
// for them); the invoices module is not involved. The test uses its own company, so it is repeatable on a shared test database.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('FY2026 annual close end-to-end (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let o: Awaited<ReturnType<Awaited<ReturnType<typeof startHarness>>['user']>>;
  let co: string; let fy26: string; let fy27: string;
  const a: Record<string, string> = {};
  let bankAccount: string; let batch: string; let row = 0;
  const req = (m: string, u: string, b?: unknown, x?: Record<string, string>) => o.client.req(m, u, b, x);
  const jcount = () => h.count('SELECT COUNT(*) n FROM journal_entries WHERE company_id=$1', [co]);
  const tb = async (fy: string) => (await req('GET', `/trial-balance?fiscal_year_id=${fy}`)).json.accounts as any[];
  const bal = (rows: any[], id: string) => { const r = rows.find((x) => x.account_id === id); return r ? Number(r.debit_balance) - Number(r.credit_balance) : 0; };
  let obligationId = '';

  async function bankTx(date: string, amount: string) {
    row += 1;
    return (await h.q<{ id: string }>(
      "INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR',$6,$7,'strong') RETURNING id",
      [co, bankAccount, batch, date, amount, row, `fp-${randomUUID()}`]))[0]!.id;
  }
  async function manualJournal(date: string, lines: Array<{ account_id: string; debit: string; credit: string; bank_transaction_id?: string }>, extra: Record<string, unknown> = {}) {
    const c = await req('POST', '/journals', { fiscal_year_id: fy26, accounting_date: date, description: 'manual', ...extra });
    expect(c.status, JSON.stringify(c.json)).toBe(201);
    const l = await req('PUT', `/journals/${c.json.id}/lines`, { lines: lines.map((x) => ({ ...x, memo: null })) }, { 'if-match': String(c.json.version ?? 1) });
    expect(l.status, JSON.stringify(l.json)).toBe(200);
    const p = await req('POST', `/journals/${c.json.id}/post`, {});
    expect(p.status, JSON.stringify(p.json)).toBe(200);
    return c.json.id as string;
  }

  beforeAll(async () => {
    h = await startHarness();
    o = await h.user('e2e-owner');
    co = await h.company('e2e', o.id);
    await o.client.login();
    await h.fiscalYear(co, 'FY25', '2025-01-01', '2025-12-31', 'closed');
    fy26 = await h.fiscalYear(co, 'FY26', '2026-01-01', '2026-12-31');
    fy27 = await h.fiscalYear(co, 'FY27', '2027-01-01', '2027-12-31');
    await h.q(
      `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [co, o.id]);
    a.bank = await h.account(co, 'E-BANK', 'asset', 'current_asset');
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [a.bank]);
    a.capital = await h.account(co, 'E-CAP', 'equity', 'equity');
    await h.q("UPDATE accounts SET cash_flow_category='financing' WHERE id=$1", [a.capital]);
    a.re = await h.account(co, 'E-RE', 'equity', 'equity');
    a.rev = await h.account(co, 'E-REV', 'revenue', 'revenue');
    a.exp = await h.account(co, 'E-EXP', 'expense', 'operating_expense');
    a.zexp = await h.account(co, 'E-ZAKAT-EXP', 'expense', 'other_expense');
    a.zpay = await h.account(co, 'E-ZAKAT-PAY', 'liability', 'current_liability');
    for (const k of ['rev', 'exp', 'zexp', 'zpay', 're']) await h.q("UPDATE accounts SET cash_flow_category='operating' WHERE id=$1", [a[k]]);
    bankAccount = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2) RETURNING id", [co, o.id]))[0]!.id;
    batch = (await h.q<{ id: string }>(
      "INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id",
      [co, bankAccount, `k-${randomUUID()}`, o.id]))[0]!.id;
    await h.q('INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,$4,$5)', [co, bankAccount, a.bank, '2025-01-01', o.id]);
    const p = (d: string, l: Array<[string, string, string]>) => h.postedJournal(co, fy26, d, o.id, l);
    await p('2026-01-02', [[a.bank, '100000.00', '0'], [a.capital, '0', '100000.00']]);
    await p('2026-06-30', [[a.bank, '60000.00', '0'], [a.rev, '0', '60000.00']]);
    await p('2026-09-30', [[a.exp, '20000.00', '0'], [a.bank, '0', '20000.00']]);
  });
  afterAll(() => h.close());

  it('1. recognizes externally approved Zakat 25,000 once through a manual journal (no engine approval)', async () => {
    const cp = (await h.q<{ id: string }>("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'ZATCA','government',$2) RETURNING id", [co, o.id]))[0]!.id;
    const ob = await req('POST', '/obligations', { direction: 'payable', counterparty_id: cp, original_amount: '25000.00', recognized_on: '2026-12-01', verification_status: 'confirmed', source_type: 'manual' });
    expect(ob.status, JSON.stringify(ob.json)).toBe(201);
    obligationId = ob.json.id;
    // Recognition is PREPARED from the two accounts the accountant chose (draft only), then reviewed and posted explicitly.
    const rec = await req('POST', `/accounting/obligations/${obligationId}/recognition-journal`, { debit_account_id: a.zexp, credit_account_id: a.zpay });
    expect(rec.status, JSON.stringify(rec.json)).toBe(201); expect(rec.json.status).toBe('draft');
    expect((await req('POST', `/accounting/obligations/${obligationId}/recognition-journal`, { debit_account_id: a.zexp, credit_account_id: a.zpay })).status).toBe(409); // no duplicate recognition
    const posted = await req('POST', `/journals/${rec.json.id}/post`, {});
    expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    const t = await tb(fy26);
    expect(bal(t, a.zexp)).toBe(25000); expect(bal(t, a.zpay)).toBe(-25000);
    expect(await h.count('SELECT COUNT(*) n FROM zakat_worksheets WHERE company_id=$1', [co])).toBe(0); // no Zakat engine / worksheet involved
    expect(await h.count("SELECT COUNT(*) n FROM journal_entries WHERE company_id=$1 AND source_type='obligation' AND status='posted'", [co])).toBe(1);
  });

  it('2. government liability: obligation settled 10,000 then 15,000, settlement journals sourced, no second recognition', async () => {
    const pay = async (date: string, amt: string) => {
      const tx = await bankTx(date, '-' + amt);
      const st = await req('POST', `/obligations/${obligationId}/settlements`, { bank_transaction_id: tx, amount: amt, payment_reference: 'SADAD-' + amt });
      expect(st.status, JSON.stringify(st.json)).toBe(201);
      return { tx, st: st.json.id as string };
    };
    const p1 = await pay('2026-12-03', '10000.00');
    const prefill = await req('POST', `/accounting/obligation-settlements/${p1.st}/journal`, {});
    expect(prefill.status, JSON.stringify(prefill.json)).toBe(201); expect(prefill.json.status).toBe('draft'); // control account derived from the posted recognition
    expect((await req('POST', `/journals/${prefill.json.id}/post`, {})).status).toBe(200);
    let t = await tb(fy26);
    expect(bal(t, a.zpay)).toBe(-15000); // outstanding after the partial payment
    const tx2 = await bankTx('2026-12-05', '-15000.00');
    const over = await req('POST', `/obligations/${obligationId}/settlements`, { bank_transaction_id: tx2, amount: '15000.01' });
    expect(over.status).toBe(409); expect(over.json.code).toBe('OBLIGATION_SETTLEMENT_AMOUNT_MISMATCH'); // settlement amount must equal the bank transaction amount
    const st2 = await req('POST', `/obligations/${obligationId}/settlements`, { bank_transaction_id: tx2, amount: '15000.00', payment_reference: 'SADAD-2' });
    expect(st2.status, JSON.stringify(st2.json)).toBe(201);
    const prefill2 = await req('POST', `/accounting/obligation-settlements/${st2.json.id}/journal`, {});
    expect(prefill2.status, JSON.stringify(prefill2.json)).toBe(201);
    expect((await req('POST', `/journals/${prefill2.json.id}/post`, {})).status).toBe(200);
    t = await tb(fy26);
    expect(bal(t, a.zpay)).toBe(0); expect(bal(t, a.zexp)).toBe(25000); expect(bal(t, a.bank)).toBe(115000);
    const list = (await req('GET', '/obligations')).json.obligations.find((x: any) => x.id === obligationId);
    expect(list).toMatchObject({ state: 'settled', settled_amount: '25000.00', original_amount: '25000.00' });
  });


  it('3. bank reconciliation: exact balances, zero difference, nothing unresolved', async () => {
    await h.q(`INSERT INTO bank_statement_balances(company_id,bank_account_id,currency_code,statement_ref,period_start,period_end,closing_balance,status,confirmed_by,confirmed_at,created_by)
      VALUES($1,$2,'SAR','FY26-DEC','2026-12-01','2026-12-31','115000.00','confirmed',$3,NOW(),$3)`, [co, bankAccount, o.id]);
    const pv = await req('GET', `/bank-reconciliation/preview?bank_account_id=${bankAccount}&period_end=2026-12-31`);
    expect(pv.status).toBe(200);
    expect(pv.json).toMatchObject({ blockers: 0, warnings: 0 });
    expect(pv.json.accounts).toHaveLength(1);
    expect(pv.json.accounts[0]).toMatchObject({
      statement_closing_balance: '115000.00', gl_balance: '115000.00', deposits_in_transit: '0.00', outstanding_payments: '0.00',
      adjusted_bank_balance: '115000.00', adjusted_gl_balance: '115000.00', difference: '0.00', outstanding_items: [], problems: [], reconciled: true,
    });
    // a bank transaction is "resolved" through its obligation settlement, not through reconciliation_status (see UNRESOLVED_BANK_TRANSACTION_SQL)
    expect(await h.count(`SELECT COUNT(*) n FROM bank_transactions t WHERE t.company_id=$1 AND ${UNRESOLVED_BANK_TRANSACTION_SQL}`, [co])).toBe(0);
    expect(await h.count('SELECT COUNT(*) n FROM bank_transactions WHERE company_id=$1', [co])).toBe(2);
  });

  it('4. the five financial statements: exact fields and mutual consistency', async () => {
    const q = `fiscal_year_id=${fy26}`;
    const t = await tb(fy26);
    expect(t.reduce((sum, x) => sum + Number(x.debit_balance), 0)).toBe(t.reduce((sum, x) => sum + Number(x.credit_balance), 0));
    expect([bal(t, a.bank), bal(t, a.capital), bal(t, a.rev), bal(t, a.exp), bal(t, a.zexp), bal(t, a.zpay)]).toEqual([115000, -100000, -60000, 20000, 25000, 0]);
    const pl = (await req('GET', `/financial-statements/profit-or-loss?${q}`)).json;
    expect(pl.profit_or_loss).toBe('15000.00');
    const fp = (await req('GET', `/financial-statements/financial-position?${q}`)).json;
    expect(fp).toMatchObject({ total_assets: '115000.00', current_period_earnings: '15000.00' });
    expect(fp.accounting_equation.balanced).toBe(true);
    const ce = await req('GET', `/financial-statements/changes-in-equity?${q}`);
    expect(ce.status).toBe(200);
    expect(ce.json).toMatchObject({
      opening_equity: '0.00', direct_equity_movements: '100000.00', current_period_earnings: '15000.00', closing_equity: '115000.00',
      reconciliation: { expected: '115000.00', actual: '115000.00', difference: '0.00', balanced: true },
    });
    const cf = await req('GET', `/financial-statements/cash-flow?${q}`);
    expect(cf.status).toBe(200);
    expect(cf.json).toMatchObject({
      operating_cash_flow: '15000.00', investing_cash_flow: '0.00', financing_cash_flow: '100000.00',
      net_change_in_cash_and_cash_equivalents: '115000.00', opening_cash_and_cash_equivalents: '0.00', closing_cash_and_cash_equivalents: '115000.00',
      reconciliation: { expected: '115000.00', actual: '115000.00', difference: '0.00', balanced: true },
    });
    // cross-statement: equity closing = assets (no liabilities left); cash-flow closing cash = ledger bank
    expect(ce.json.closing_equity).toBe(fp.total_assets);
    expect(cf.json.closing_cash_and_cash_equivalents).toBe(String(bal(t, a.bank).toFixed(2)));
  });

  it('5. monthly close through the API, annual close without Zakat engine approval, auditor package', async () => {
    // the year cannot close while months are still open
    const early = await req('POST', `/fiscal-years/${fy26}/close`, { reason: 'too early' });
    expect(early.status).toBe(409); expect(early.json.code).toBe('FISCAL_YEAR_CLOSE_BLOCKED');
    // supported monthly closing API (periods created and closed in order)
    for (let m = 1; m <= 12; m++) {
      const start = new Date(Date.UTC(2026, m - 1, 1)).toISOString().slice(0, 10), end = new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10);
      const created = await req('POST', '/monthly-close-periods', { fiscal_year_id: fy26, period_start: start, period_end: end });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      const closed = await req('POST', `/monthly-close-periods/${created.json.id}/close`, {});
      expect(closed.status, `month ${m}: ${JSON.stringify(closed.json)}`).toBe(200);
    }
    // existing tax working-paper process (not the Zakat worksheet engine)
    const wp = await req('POST', `/tax-working-papers/${fy26}`, {}); expect(wp.status).toBe(201);
    const version = async () => (await req('GET', `/tax-working-papers/${fy26}`)).json.workpaper.version as number;
    expect((await req('POST', `/tax-working-papers/${fy26}/reconcile`, { version: await version() })).status).toBe(200);
    for (const step of ['submit-review', 'review', 'approve']) expect((await req('POST', `/tax-working-papers/${fy26}/${step}`, { version: await version() })).status, step).toBe(200);
    const ready = (await req('GET', `/annual-closing/${fy26}`)).json;
    expect(ready.zakat_readiness).toMatchObject({ status: 'ready', tax_path: 'zakat', blockers: [] });
    for (const d of ['monthly_close', 'ledger', 'banking', 'receivables_payables', 'zakat']) expect(ready.domains[d]).toMatchObject({ status: 'ready', blocker_count: 0 });
    // a package cannot be finalized before the year is closed
    const pk = await req('POST', `/annual-closing/${fy26}/package`, {}); expect(pk.status).toBe(201);
    const tooEarly = await req('POST', `/annual-closing/${fy26}/package/finalize`, { version: pk.json.package.version });
    expect(tooEarly.status).toBe(409); expect(tooEarly.json.code).toBe('ANNUAL_PACKAGE_FISCAL_YEAR_NOT_CLOSED');
    const before = await jcount();
    const c = await req('POST', `/fiscal-years/${fy26}/close`, { reason: 'annual close' });
    expect(c.status, JSON.stringify(c.json)).toBe(200);
    expect(c.json.fiscalYear.status).toBe('closed');
    expect(await jcount()).toBe(before); // closing posts no closing entries
    const fin = await req('POST', `/annual-closing/${fy26}/package/finalize`, { version: (await req('GET', `/annual-closing/${fy26}/package`)).json.package.version });
    expect(fin.status, JSON.stringify(fin.json)).toBe(200);
    expect(fin.json.package.status).toBe('finalized');
    expect(fin.json.package.final_snapshot_id).toBeTruthy();
  });

  it('6. carry-forward into FY2027: no duplicated balances or income-statement effect', async () => {
    const before = await jcount();
    const pl26 = (await req('GET', `/financial-statements/profit-or-loss?fiscal_year_id=${fy26}`)).json.profit_or_loss;
    const prep = await req('POST', `/fiscal-years/${fy26}/carryforward`, { retained_earnings_account_id: a.re });
    expect(prep.status, JSON.stringify(prep.json)).toBe(201);
    expect((await req('POST', `/opening-balances/${fy27}/submit-review`, {})).status).toBe(200);
    const ap = await req('POST', `/opening-balances/${fy27}/approve`, {});
    expect(ap.status, JSON.stringify(ap.json)).toBe(200);
    expect(ap.json.journal.status).toBe('posted');
    expect(await jcount()).toBe(before + 1);
    const t = await tb(fy27);
    expect([bal(t, a.bank), bal(t, a.capital), bal(t, a.re), bal(t, a.zpay), bal(t, a.zexp), bal(t, a.rev), bal(t, a.exp)]).toEqual([115000, -100000, -15000, 0, 0, 0, 0]);
    const fp = (await req('GET', `/financial-statements/financial-position?fiscal_year_id=${fy27}`)).json;
    expect(fp).toMatchObject({ total_assets: '115000.00', current_period_earnings: '0.00' }); expect(fp.accounting_equation.balanced).toBe(true);
    expect((await req('GET', `/financial-statements/profit-or-loss?fiscal_year_id=${fy27}`)).json.profit_or_loss).toBe('0.00');
    expect((await req('GET', `/financial-statements/profit-or-loss?fiscal_year_id=${fy26}`)).json.profit_or_loss).toBe(pl26);
    const again = await req('POST', `/fiscal-years/${fy26}/carryforward`, { retained_earnings_account_id: a.re });
    expect(again.status).toBe(409); expect(again.json.code).toBe('CARRYFORWARD_ALREADY_PREPARED');
    expect(await jcount()).toBe(before + 1);
  });
});
