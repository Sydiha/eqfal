import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-REMEDIATION-001 / G-01: the ledger side of the bank reconciliation across fiscal years. Before the fix, once the balances were carried forward the prior
// year was counted twice (its movements plus its opening journal). Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const LINKED = 'prior_years_not_carried_forward';

describeDatabase('bank reconciliation across fiscal years (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  let rowNo = 0;

  async function setup(label: string) {
    const owner = await h.user(`${label}-own`);
    const id = await h.company(label, owner.id);
    await owner.client.login();
    const fy26 = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [id, owner.id]);
    const cash = async (code: string) => { const a = await h.account(id, code, 'asset', 'current_asset'); await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [a]); return a; };
    const gl = await cash('B-MAIN'); const gl2 = await cash('B-SECOND');
    const equity = await h.account(id, 'E-CAP', 'equity', 'equity');
    const bankAccount = async (name: string, account: string) => {
      const bank = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,$2,'SAR',$3) RETURNING id", [id, name, owner.id]))[0]!.id;
      expect((await owner.client.req('POST', '/bank-ledger-links', { bank_account_id: bank, account_id: account, valid_from: '2026-01-01' })).status).toBe(201);
      return bank;
    };
    return { id, owner, fy26, gl, gl2, equity, bank: await bankAccount('Main', gl), bank2: await bankAccount('Second', gl2) };
  }
  type Co = Awaited<ReturnType<typeof setup>>;

  /** Positive: money in (debit bank). Negative: money out (credit bank). */
  const move = (co: Co, fy: string, date: string, amount: string, extra: Parameters<typeof h.postedJournal>[5] = {}, account = co.gl) => {
    const out = amount.startsWith('-'); const v = out ? amount.slice(1) : amount;
    return h.postedJournal(co.id, fy, date, co.owner.id, out ? [[co.equity, v, '0'], [account, '0', v]] : [[account, v, '0'], [co.equity, '0', v]], extra);
  };
  /** Opening journal of a year: exactly the closing ledger balance of the accounts, as carry-forward posts it. */
  const opening = (co: Co, fy: string, date: string, amount: string, amount2 = '0') => {
    const lines: Array<[string, string, string]> = [[co.gl, amount, '0'], ...(amount2 === '0' ? [] : [[co.gl2, amount2, '0'] as [string, string, string]]), [co.equity, '0', String(Number(amount) + Number(amount2))]];
    return h.postedJournal(co.id, fy, date, co.owner.id, lines, { entry_type: 'opening_balance' });
  };
  async function bankMovement(co: Co, bookedFy: string, bookedOn: string, clearedOn: string, amount: string) {
    const batch = (await h.q<{ id: string }>("INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id", [co.id, co.bank, `k-${randomUUID()}`, co.owner.id]))[0]!.id;
    const tx = (await h.q<{ id: string }>("INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR',$6,$7,'strong') RETURNING id", [co.id, co.bank, batch, clearedOn, amount, ++rowNo, `fp-${randomUUID()}`]))[0]!.id;
    const abs = amount.replace('-', '');
    const doc = (await h.q<{ id: string }>("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount) VALUES($1,$2,'inv.pdf','application/pdf',10,$3,$4,'approved',$5,$6,$7) RETURNING id",
      [co.id, co.owner.id, `d-${randomUUID()}`, 'a'.repeat(64), amount.startsWith('-') ? 'purchase' : 'sale', bookedOn, abs]))[0]!.id;
    await h.q("INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,document_id,match_type,matched_by_user_id) VALUES($1,$2,$3,'document',$4)", [co.id, tx, doc, co.owner.id]);
    const settlement = (await h.q<{ id: string }>('INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,$4,$5) RETURNING id', [co.id, doc, tx, abs, co.owner.id]))[0]!.id;
    await move(co, bookedFy, bookedOn, amount, { source_type: 'document_settlement', source_id: settlement });
  }
  async function statement(co: Co, end: string, closing: string, bank = co.bank) {
    const d = await co.owner.client.req('POST', '/bank-statements', { bank_account_id: bank, statement_ref: `ST-${randomUUID().slice(0, 6)}`, period_start: `${end.slice(0, 7)}-01`, period_end: end, opening_balance: null, closing_balance: closing });
    expect(d.status).toBe(201);
    expect((await co.owner.client.req('POST', `/bank-statements/${d.json.id}/confirm`, { version: d.json.version })).status).toBe(200);
  }
  const preview = async (co: Co, end: string, bank = co.bank) => (await co.owner.client.req('GET', `/bank-reconciliation/preview?bank_account_id=${bank}&period_end=${end}`)).json.accounts[0];
  async function expectBalance(co: Co, end: string, ledger: string, linked: boolean, bank = co.bank) {
    const p = await preview(co, end, bank);
    expect({ end, gl: p.gl_balance, difference: p.difference, reconciled: p.reconciled }).toEqual({ end, gl: ledger, difference: '0.00', reconciled: true });
    expect.soft(p.warnings.includes(LINKED), `${end} notice`).toBe(linked);
    return p;
  }

  it('keeps one correct balance over three years, before and after each carry-forward, for two bank accounts', async () => {
    const co = await setup('three');
    await move(co, co.fy26, '2026-01-02', '100000.00'); await move(co, co.fy26, '2026-06-30', '60000.00'); await move(co, co.fy26, '2026-12-31', '-20000.00');
    await move(co, co.fy26, '2026-05-05', '700.00', {}, co.gl2);
    const fy27 = await h.fiscalYear(co.id, 'FY27', '2027-01-01', '2027-12-31');
    await move(co, fy27, '2027-01-10', '-5000.00');
    await statement(co, '2026-12-31', '140000.00'); await statement(co, '2027-01-31', '135000.00'); await statement(co, '2027-01-31', '700.00', co.bank2);

    await expectBalance(co, '2026-12-31', '140000.00', false);
    await expectBalance(co, '2027-01-31', '135000.00', true);
    await expectBalance(co, '2027-01-31', '700.00', true, co.bank2);

    await opening(co, fy27, '2027-01-01', '140000.00', '700.00');
    await expectBalance(co, '2027-01-31', '135000.00', false);           // counted 2026 twice before the fix: 275,000
    await expectBalance(co, '2027-01-31', '700.00', false, co.bank2);
    await expectBalance(co, '2026-12-31', '140000.00', false);           // the prior year itself never changes

    const fy28 = await h.fiscalYear(co.id, 'FY28', '2028-01-01', '2028-12-31');
    await move(co, fy28, '2028-02-05', '250.00');
    await statement(co, '2028-02-29', '135250.00');
    await expectBalance(co, '2028-02-29', '135250.00', true);            // 2028 is still linked to 2027, which starts from its own opening
    await opening(co, fy28, '2028-01-01', '135000.00', '700.00');
    await expectBalance(co, '2028-02-29', '135250.00', false);
    await expectBalance(co, '2027-01-31', '135000.00', false);

    // The ledger side equals the trial balance of the year on every date.
    for (const [fy, from, to, expected] of [[co.fy26, '2026-01-01', '2026-12-31', 140000], [fy27, '2027-01-01', '2027-01-31', 135000], [fy28, '2028-01-01', '2028-02-29', 135250]] as const) {
      const tb = (await co.owner.client.req('GET', `/trial-balance?fiscal_year_id=${fy}&start_date=${from}&end_date=${to}`)).json.accounts.find((a: { account_id: string }) => a.account_id === co.gl);
      expect(Number(tb.debit_balance) - Number(tb.credit_balance)).toBe(expected);
    }
  });

  it('reconciles a payment and a receipt booked in December and cleared in February, before and after carry-forward', async () => {
    const co = await setup('cross');
    await move(co, co.fy26, '2026-06-30', '100000.00');
    await bankMovement(co, co.fy26, '2026-12-30', '2027-02-03', '-4000.00');
    await bankMovement(co, co.fy26, '2026-12-31', '2027-02-05', '1500.00');
    const fy27 = await h.fiscalYear(co.id, 'FY27', '2027-01-01', '2027-12-31');
    await move(co, fy27, '2027-01-20', '-1000.00');
    await statement(co, '2026-12-31', '100000.00'); await statement(co, '2027-01-31', '99000.00'); await statement(co, '2027-02-28', '96500.00');
    const items = { outstanding_payments: '4000.00', deposits_in_transit: '1500.00' };
    expect(await expectBalance(co, '2026-12-31', '97500.00', false)).toMatchObject(items);
    expect(await expectBalance(co, '2027-01-31', '96500.00', true)).toMatchObject(items);
    await opening(co, fy27, '2027-01-01', '97500.00');
    expect(await expectBalance(co, '2026-12-31', '97500.00', false)).toMatchObject(items);
    expect(await expectBalance(co, '2027-01-31', '96500.00', false)).toMatchObject(items);
    expect(await expectBalance(co, '2027-02-28', '96500.00', false)).toMatchObject({ outstanding_payments: '0.00', deposits_in_transit: '0.00' });
  });

  it('starts from the cut-over balance of a year whose earlier books were kept outside EQFAL', async () => {
    const co = await setup('cutover');
    const retained = await h.account(co.id, 'E-RE', 'equity', 'equity');
    const draft = await co.owner.client.req('POST', '/ledger-source-authority/drafts', { from_date: '2026-01-01', to_date: '2026-06-30', reason: 'Kept elsewhere until June', confirm: true });
    const activated = await co.owner.client.req('POST', `/ledger-source-authority/${draft.json.range.id}/activate`, {
      lines: [{ account_id: co.gl, debit: '50000.00', credit: '0' }, { account_id: co.equity, debit: '0', credit: '40000.00' }, { account_id: retained, debit: '0', credit: '10000.00' }],
      retained_earnings_account_id: retained, tb_reference: 'TB-2026-06', tb_prepared_by: 'Accountant A', tb_source_system: 'Legacy',
      acknowledgements: { retained_earnings: true, current_year_pnl: true, cash_balances: true, account_level_limitations: true, pre_closing_trial_balance: true }, idempotency_key: `key-${randomUUID().slice(0, 8)}`, confirm: true,
    });
    expect(activated.status).toBe(201);
    await move(co, co.fy26, '2026-08-01', '1000.00');
    await statement(co, '2026-08-31', '51000.00');
    await expectBalance(co, '2026-08-31', '51000.00', false);
    const fy27 = await h.fiscalYear(co.id, 'FY27', '2027-01-01', '2027-12-31');
    await opening(co, fy27, '2027-01-01', '51000.00');
    await statement(co, '2027-01-31', '51000.00');
    await expectBalance(co, '2027-01-31', '51000.00', false);
  });

  it('shows a wrong opening balance as a difference instead of hiding it', async () => {
    const co = await setup('wrong');
    await move(co, co.fy26, '2026-06-30', '1000.00');
    const fy27 = await h.fiscalYear(co.id, 'FY27', '2027-01-01', '2027-12-31');
    await opening(co, fy27, '2027-01-01', '900.00');
    await statement(co, '2027-01-31', '1000.00');
    expect(await preview(co, '2027-01-31')).toMatchObject({ gl_balance: '900.00', difference: '100.00', reconciled: false, problems: ['difference_unexplained'] });
  });

  it('closes January in enforce mode: with a visible notice before carry-forward, and without a false difference after it', async () => {
    for (const carried of [false, true]) {
      const co = await setup(`close-${carried ? 'after' : 'before'}`);
      await move(co, co.fy26, '2026-06-30', '1000.00');
      const fy27 = await h.fiscalYear(co.id, 'FY27', '2027-01-01', '2027-12-31');
      if (carried) await opening(co, fy27, '2027-01-01', '1000.00');
      await statement(co, '2027-01-31', '1000.00');
      await h.q('UPDATE bank_accounts SET is_active=FALSE WHERE id=$1', [co.bank2]);
      const cur = await co.owner.client.req('GET', '/bank-reconciliation/settings');
      expect((await co.owner.client.req('PUT', '/bank-reconciliation/settings', { mode: 'enforce', enforce_from: '2026-01-01', version: cur.json.version })).status).toBe(200);
      const created = await co.owner.client.req('POST', '/monthly-close-periods', { fiscal_year_id: fy27, period_start: '2027-01-01', period_end: '2027-01-31' });
      expect(created.status).toBe(201);
      const listed = (await co.owner.client.req('GET', '/monthly-close-periods')).json.periods.find((p: { id: string }) => p.id === created.json.id);
      expect(listed.blockers.bank_reconciliation).toBe(0);
      expect(listed.ready).toBe(true);
      expect.soft(listed.warnings?.[LINKED]).toBe(carried ? undefined : 1);
      expect((await co.owner.client.req('POST', `/monthly-close-periods/${created.json.id}/close`, {})).status).toBe(200);
      const audit = await h.q<{ after_data: Record<string, unknown> }>("SELECT after_data FROM audit_log WHERE company_id=$1 AND action='monthly_close.close' AND entity_id=$2", [co.id, created.json.id]);
      expect(audit[0]!.after_data).toEqual(carried ? { status: 'closed' } : { status: 'closed', [LINKED]: true });
    }
  });
});
