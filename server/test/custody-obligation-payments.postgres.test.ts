import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-CUSTODY-002: custody payments of expense obligations (accrual model B) with reversal, partial/multiple payments and the shared document cap.
// Every expected figure below is computed from the scenario inputs in this file (plain arithmetic), never read back from the system under test.
// Real HTTP + PostgreSQL, synthetic data, disposable DATABASE_URL only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('custody obligation payments and reversal (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let row = 0;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  async function setup(label: string) {
    const owner = await h.user(`${label}-own`);
    const id = await h.company(label, owner.id);
    await owner.client.login();
    const holder = await h.user(`${label}-holder`);
    await h.member(id, holder.id, ['custody.view']);
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    await h.q(
      `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW(),'300000000000003','2025-01-01','quarterly')`, [id, owner.id]);
    const acc = async (code: string, type: string, category: string, flow = 'operating') => {
      const account = await h.account(id, code, type, category);
      await h.q('UPDATE accounts SET cash_flow_category=$2 WHERE id=$1', [account, flow]);
      return account;
    };
    const a = {
      bank: await acc('BANK', 'asset', 'current_asset'),
      custody: await acc('CUST', 'asset', 'current_asset'),
      ar: await acc('AR', 'asset', 'current_asset'),
      ap: await acc('AP', 'liability', 'current_liability'),
      vatIn: await acc('VATIN', 'asset', 'current_asset'),
      vatOut: await acc('VATOUT', 'liability', 'current_liability'),
      capital: await acc('CAP', 'equity', 'equity', 'financing'),
      revenue: await acc('REV', 'revenue', 'revenue'),
      expense: await acc('EXP', 'expense', 'operating_expense'),
    };
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [a.bank]);
    const bank = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2) RETURNING id", [id, owner.id]))[0]!.id;
    const batch = (await h.q<{ id: string }>(
      "INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id",
      [id, bank, `k-${randomUUID()}`, owner.id]))[0]!.id;
    await h.q('INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,$4,$5)', [id, bank, a.bank, '2025-01-01', owner.id]);
    const cp = async (name: string, type: string) => (await h.q<{ id: string }>('INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,$2,$3,$4) RETURNING id', [id, name, type, owner.id]))[0]!.id;
    const co = { id, owner, holder, fy, a, bank, batch, supplier: await cp('Supplier', 'supplier'), otherSupplier: await cp('Other supplier', 'supplier'), customer: await cp('Customer', 'customer') };
    await req(co, 'PUT', '/custody/account-mapping', { account_id: a.custody }).then((r) => ok(r, 200));
    await h.mapVat(id, owner.id, { output: a.vatOut, input: a.vatIn });
    return co;
  }
  type Co = Awaited<ReturnType<typeof setup>>;
  const req = (co: Co, m: string, u: string, b?: unknown, x?: Record<string, string>) => co.owner.client.req(m, u, b, x);
  const ok = (r: { status: number; json: any }, status = 201) => { expect(r.status, JSON.stringify(r.json)).toBe(status); return r.json; };
  const num = (v: unknown) => Number(v);

  async function bankTx(co: Co, date: string, amount: string) {
    row += 1;
    return (await h.q<{ id: string }>(
      "INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR',$6,$7,'strong') RETURNING id",
      [co.id, co.bank, co.batch, date, amount, row, `fp-${randomUUID()}`]))[0]!.id;
  }
  async function expenseDoc(co: Co, total: string, date: string) {
    return (await h.q<{ id: string }>(
      "INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount) VALUES($1,$2,'exp.pdf','application/pdf',10,$3,$4,'approved','expense',$5,$6) RETURNING id",
      [co.id, co.owner.id, `d-${randomUUID()}`, 'e'.repeat(64), date, total]))[0]!.id;
  }
  async function journal(co: Co, date: string, lines: Array<[string, string, string] | [string, string, string, string]>, extra: Record<string, unknown> = {}) {
    const j = ok(await req(co, 'POST', '/journals', { fiscal_year_id: co.fy, accounting_date: date, description: 'acceptance', ...extra }));
    ok(await req(co, 'PUT', `/journals/${j.id}/lines`, { lines: lines.map(([account_id, debit, credit, memo]) => ({ account_id, debit, credit, memo: memo ?? null })) }, { 'if-match': String(j.version ?? 1) }), 200);
    ok(await req(co, 'POST', `/journals/${j.id}/post`, {}), 200);
    return j.id as string;
  }
  const matchOf = async (tx: string, type: string) => (await h.q<{ id: string }>('SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1 AND match_type=$2', [tx, type]))[0]!.id;
  const tb = async (co: Co) => ok(await req(co, 'GET', `/trial-balance?fiscal_year_id=${co.fy}`), 200).accounts as any[];
  const bal = (rows: any[], account: string) => { const r = rows.find((x) => x.account_id === account); return r ? num(r.debit_balance) - num(r.credit_balance) : 0; };
  const statements = async (co: Co) => {
    const q = `fiscal_year_id=${co.fy}`;
    return { pl: ok(await req(co, 'GET', `/financial-statements/profit-or-loss?${q}`), 200), fp: ok(await req(co, 'GET', `/financial-statements/financial-position?${q}`), 200) };
  };
  const auditActions = async (co: Co) => (await h.q<{ action: string }>('SELECT action FROM audit_log WHERE company_id=$1', [co.id])).map((r) => r.action);
  const monthEnd = (m: number) => new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10);
  async function closeMonth(co: Co, m: number) {
    const start = `2026-${String(m).padStart(2, '0')}-01`;
    const created = ok(await req(co, 'POST', '/monthly-close-periods', { fiscal_year_id: co.fy, period_start: start, period_end: monthEnd(m) }));
    return { id: created.id as string, res: await req(co, 'POST', `/monthly-close-periods/${created.id}/close`, {}) };
  }

  const cashFlow = (co: Co) => req(co, 'GET', `/financial-statements/cash-flow?fiscal_year_id=${co.fy}&start_date=2026-01-01&end_date=2026-12-31`);
  const aging = async (co: Co, asOf: string) => num(ok(await req(co, 'GET', `/obligations/aging?as_of_date=${asOf}`), 200).payables.total_outstanding);
  async function vatExpenseDoc(co: Co, total: string, date: string) {
    return (await h.q<{ id: string }>(
      "INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,'exp.pdf','application/pdf',10,$3,$4,'approved','expense',$5,$6,$7) RETURNING id",
      [co.id, co.owner.id, `d-${randomUUID()}`, 'e'.repeat(64), date, total, co.supplier]))[0]!.id;
  }
  /** Document + confirmed payable obligation + posted recognition journal: expense and input VAT recognised in full, once. */
  async function recognised(co: Co, net: string, vat: string, date: string, debitAccount = co.a.expense) {
    const total = (num(net) + num(vat)).toFixed(2);
    const doc = await vatExpenseDoc(co, total, date);
    if (num(vat) > 0) {
      ok(await req(co, 'PUT', `/documents/${doc}/vat-review`, { tax_date: date, treatment: 'standard', taxable_amount: net, vat_amount: vat, review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: vat }), 200);
    } else {
      ok(await req(co, 'PUT', `/documents/${doc}/vat-review`, { tax_date: date, treatment: 'exempt', taxable_amount: net, vat_amount: '0.00', review_status: 'reviewed' }), 200);
    }
    const ob = ok(await req(co, 'POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, document_id: doc, original_amount: total, recognized_on: date, verification_status: 'confirmed', source_type: 'document' })).id as string;
    const lines: Array<[string, string, string] | [string, string, string, string]> = [[debitAccount, net, '0']];
    if (num(vat) > 0) lines.push([co.a.vatIn, vat, '0', 'VAT_INPUT']);
    lines.push([co.a.ap, '0', total]);
    const recognition = await journal(co, date, lines, { source_type: 'obligation', source_id: ob });
    return { doc, ob, total, recognition };
  }
  async function fundCustody(co: Co, date: string, amount: string) {
    const out = await bankTx(co, date, `-${amount}`);
    const custody = ok(await req(co, 'POST', '/custodies', { bank_transaction_id: out, purpose: 'site', recipient_user_id: co.holder.id })).custody.id as string;
    await journal(co, date, [[co.a.custody, amount, '0'], [co.a.bank, '0', amount]], { source_type: 'custody_funding', source_id: await matchOf(out, 'custody_funding') });
    return custody;
  }
  const pay = (co: Co, custody: string, doc: string, amount: string, date: string) => req(co, 'POST', `/custodies/${custody}/payments`, { document_id: doc, amount, payment_date: date });
  /** Creates the payment and posts its journal Dr payable / Cr custody (the accountant's journal, on the payment date). */
  async function payPosted(co: Co, custody: string, doc: string, amount: string, date: string) {
    const created = ok(await pay(co, custody, doc, amount, date));
    const paymentId = created.payment.id as string;
    const journalId = await journal(co, date, [[co.a.ap, amount, '0'], [co.a.custody, '0', amount]], { source_type: 'custody_payment', source_id: paymentId });
    return { paymentId, journalId, custody: created.custody };
  }
  const reverse = (co: Co, custody: string, payment: string, date: string, reason = 'wrong custody') => req(co, 'POST', `/custodies/${custody}/payments/${payment}/reverse`, { reversal_date: date, reason });
  const journalLines = async (id: string) => h.q('SELECT account_id,debit::text,credit::text,memo FROM journal_lines WHERE journal_entry_id=$1 ORDER BY sequence', [id]);

  // Independent arithmetic (SAR). Capital 100,000. Invoice 1,150 = 1,000 + 15% VAT 150, recognised in full on 2026-01-10 (Dr expense 1,000, Dr VAT_INPUT 150, Cr payable 1,150).
  // Custody X funded 500 (Jan 12), custody Y funded 1,000 (Jan 13).
  // Payments: X 500 (Jan 20) -> payable 650; Y 650 (Feb 5) -> payable 0. Y payment reversed on Feb 10 -> payable 650; Y pays 650 again on Feb 12 -> payable 0.
  const CAPITAL = 100000; const NET = 1000; const VAT = 150; const TOTAL = 1150; const X = 500; const Y_FUND = 1000; const Y_PAY = 650;
  const Y_LEFT = Y_FUND - Y_PAY; // 350 after the final repayment
  const BANK = CAPITAL - X - Y_FUND; // 98,500

  for (const custodyIsCash of [false, true]) {
    it(`full cycle: partial payments from two custodies, reversal, repayment; expense and VAT never change; custody account ${custodyIsCash ? 'is' : 'is not'} cash`, async () => {
      const co = await setup(custodyIsCash ? 'cyc-cash' : 'cyc');
      if (custodyIsCash) await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [co.a.custody]);
      await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
      const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
      const cx = await fundCustody(co, '2026-01-12', '500.00');
      const cy = await fundCustody(co, '2026-01-13', '1000.00');

      // before any payment: nothing is paid and the payable is the whole invoice
      expect(await aging(co, '2026-01-19')).toBe(TOTAL);

      await payPosted(co, cx, inv.doc, '500.00', '2026-01-20');
      expect(ok(await req(co, 'GET', `/custodies/${cx}`), 200)).toMatchObject({ remaining_amount: '0.00', paid_amount: '500.00', derived_status: 'ready_to_close' });
      expect(await aging(co, '2026-01-19')).toBe(TOTAL); // as of an earlier date the payment does not exist
      expect(await aging(co, '2026-01-20')).toBe(TOTAL - X);

      // caps: above the document remainder (650), above an exhausted custody, another path for the same expense, a foreign or ineligible document
      const over = await pay(co, cy, inv.doc, '650.01', '2026-01-25');
      expect([over.status, over.json.code], JSON.stringify(over.json)).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_DOCUMENT']);
      const exhausted = await pay(co, cx, inv.doc, '0.01', '2026-01-25');
      expect([exhausted.status, exhausted.json.code], JSON.stringify(exhausted.json)).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_CUSTODY']);
      const early = await pay(co, cy, inv.doc, '1.00', '2026-01-09');
      expect([early.status, early.json.code]).toEqual([409, 'CUSTODY_PAYMENT_DATE_BEFORE_OBLIGATION']);
      const beforeFunding = await pay(co, cy, inv.doc, '1.00', '2026-01-12');
      expect([beforeFunding.status, beforeFunding.json.code]).toEqual([409, 'CUSTODY_PAYMENT_DATE_BEFORE_FUNDING']);
      const legacy = await req(co, 'POST', `/custodies/${cy}/documents`, { document_id: inv.doc, amount: inv.total });
      expect(legacy.status, JSON.stringify(legacy.json)).toBe(409); // the legacy path refuses a document that already has an obligation
      expect(await h.count('SELECT COUNT(*) n FROM custody_obligation_payments WHERE company_id=$1', [co.id])).toBe(1);

      // the VAT period is closed after the first payment; later payments and reversals do not touch it
      const q1 = ok(await req(co, 'POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' }));
      ok(await req(co, 'POST', `/vat-periods/${q1.id}/close`, {}), 200);
      const vatBefore = ok(await req(co, 'GET', `/vat-periods/${q1.id}/report`), 200);
      expect(vatBefore.totals).toMatchObject({ output_vat: 0, input_vat: VAT, recoverable_input_vat: VAT, purchase_expense_total: TOTAL });

      const p2 = await payPosted(co, cy, inv.doc, '650.00', '2026-02-05');
      expect(await aging(co, '2026-02-04')).toBe(TOTAL - X);
      expect(await aging(co, '2026-02-05')).toBe(0);
      const originalLines = await journalLines(p2.journalId);
      const originalStatus = (await h.q<{ status: string; accounting_date: string }>('SELECT status,accounting_date::text FROM journal_entries WHERE id=$1', [p2.journalId]))[0]!;

      // an obligation with active custody payments cannot be cancelled or unconfirmed
      const version = (await h.q<{ version: number }>('SELECT version FROM obligations WHERE id=$1', [inv.ob]))[0]!.version;
      const cancel = await req(co, 'PATCH', `/obligations/${inv.ob}`, { is_cancelled: true, reason: 'x', version });
      expect([cancel.status, cancel.json?.code], JSON.stringify(cancel.json)).toEqual([409, 'OBLIGATION_HAS_ACTIVE_CUSTODY_PAYMENTS']);

      // reversal: compensating journal of the payment only, in an open period, original kept
      const rev = ok(await reverse(co, cy, p2.paymentId, '2026-02-10'), 200);
      expect(rev.payment).toMatchObject({ reversal_date: '2026-02-10', reversal_reason: 'wrong custody' });
      expect(await journalLines(p2.journalId)).toEqual(originalLines);
      expect((await h.q('SELECT status,accounting_date::text FROM journal_entries WHERE id=$1', [p2.journalId]))[0]).toEqual(originalStatus);
      const reversalLines = await h.q('SELECT a.code,l.debit::text,l.credit::text FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE l.journal_entry_id=$1 ORDER BY a.code', [rev.payment.reversal_journal_id]);
      expect(reversalLines).toEqual([{ code: 'AP', debit: '0.00', credit: '650.00' }, { code: 'CUST', debit: '650.00', credit: '0.00' }]);
      expect(ok(await req(co, 'GET', `/custodies/${cy}`), 200)).toMatchObject({ remaining_amount: '1000.00', paid_amount: '0.00' });
      // historical as-of: active until the effective reversal date, no retroactive change
      expect(await aging(co, '2026-02-09')).toBe(0);
      expect(await aging(co, '2026-02-10')).toBe(TOTAL - X);
      const again = await reverse(co, cy, p2.paymentId, '2026-02-11');
      expect([again.status, again.json.code]).toEqual([409, 'CUSTODY_PAYMENT_ALREADY_REVERSED']);
      // the reversed payment row is final
      await expect(h.q('UPDATE custody_obligation_payments SET amount=1 WHERE id=$1', [p2.paymentId])).rejects.toThrow();
      await expect(h.q('DELETE FROM custody_obligation_payments WHERE id=$1', [p2.paymentId])).rejects.toThrow();

      // repayment of the same amount after the reversal
      await payPosted(co, cy, inv.doc, '650.00', '2026-02-12');
      expect(await aging(co, '2026-02-12')).toBe(0);

      // balances (all expected values from the inputs above)
      const rows = await tb(co);
      expect(rows.reduce((s, r) => s + num(r.debit_balance), 0)).toBe(rows.reduce((s, r) => s + num(r.credit_balance), 0));
      expect([bal(rows, co.a.bank), bal(rows, co.a.custody), bal(rows, co.a.expense), bal(rows, co.a.vatIn), bal(rows, co.a.ap), bal(rows, co.a.capital)])
        .toEqual([BANK, Y_LEFT, NET, VAT, 0, -CAPITAL]);
      const cyDetail = ok(await req(co, 'GET', `/custodies/${cy}`), 200);
      const cxDetail = ok(await req(co, 'GET', `/custodies/${cx}`), 200);
      expect(num(cyDetail.remaining_amount) + num(cxDetail.remaining_amount)).toBe(bal(rows, co.a.custody)); // sub-ledger = control account
      // VAT: reviewed VAT still counted exactly once, report unchanged by payments and the reversal
      const vatAfter = ok(await req(co, 'GET', `/vat-periods/${q1.id}/report`), 200);
      expect(vatAfter.totals).toEqual(vatBefore.totals);
      expect(vatAfter.documents).toEqual(vatBefore.documents);
      // statements
      const { pl, fp } = await statements(co);
      expect(pl.profit_or_loss).toBe(`${-NET}.00`);
      expect(fp.accounting_equation.balanced).toBe(true);
      // cash flow: custody funding and subsequent payments are counted once
      const cf = ok(await cashFlow(co), 200);
      if (!custodyIsCash) {
        // funding leaves the bank (classified once by the custody account); payments and the reversal are not cash movements
        expect(cf).toMatchObject({ operating_cash_flow: `-${X + Y_FUND}.00`, net_change_in_cash_and_cash_equivalents: `${CAPITAL - X - Y_FUND}.00`, closing_cash_and_cash_equivalents: `${BANK}.00` });
      } else {
        // funding is an internal transfer; the net payments (500 + 650 - 650 + 650) are the only cash outflow
        const paidNet = X + Y_PAY - Y_PAY + Y_PAY;
        expect(cf).toMatchObject({ operating_cash_flow: `-${paidNet}.00`, closing_cash_and_cash_equivalents: `${BANK + Y_LEFT}.00` });
      }
      expect(cf.reconciliation.balanced).toBe(true);
      // audit trail
      const actions = await auditActions(co);
      for (const a of ['custody.payment.create', 'custody.payment.reverse']) expect(actions, a).toContain(a);
      // lists show the payment state
      expect(ok(await req(co, 'GET', '/obligations'), 200).obligations.find((o: any) => o.id === inv.ob).settled_amount).toBe(`${TOTAL}.00`);
    });
  }

  it('mixed bank and custody settlement share one cap, in both directions, in the service and in the database', async () => {
    const co = await setup('mixed');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    const bankTx1 = await bankTx(co, '2026-01-15', '-400.00');
    ok(await req(co, 'POST', `/bank-transactions/${bankTx1}/allocations`, { allocations: [{ document_id: inv.doc, amount: '400.00' }] }));
    // custody can pay only the rest: 1,150 - 400 = 750
    const tooMuch = await pay(co, c, inv.doc, '750.01', '2026-01-20');
    expect([tooMuch.status, tooMuch.json.code]).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_DOCUMENT']);
    const p = await payPosted(co, c, inv.doc, '750.00', '2026-01-20');
    // the document is fully covered: another bank settlement is refused by the service and by the database
    const bankTx2 = await bankTx(co, '2026-01-21', '-0.01');
    const refused = await req(co, 'POST', `/bank-transactions/${bankTx2}/allocations`, { allocations: [{ document_id: inv.doc, amount: '0.01' }] });
    expect(refused.status, JSON.stringify(refused.json)).toBe(409);
    await expect(h.q('INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,0.01,$4)', [co.id, inv.doc, bankTx2, co.owner.id])).rejects.toThrow(/exceed the document total/);
    // the database refuses a custody payment above the document remainder even when the service is bypassed
    await expect(h.q("INSERT INTO custody_obligation_payments(company_id,custody_id,document_id,obligation_id,amount,payment_date,created_by_user_id) VALUES($1,$2,$3,$4,0.01,'2026-01-22',$5)", [co.id, c, inv.doc, inv.ob, co.owner.id])).rejects.toThrow(/exceeds the document remaining/);
    // reversing the custody payment frees the amount for the bank (cap counts only ACTIVE payments)
    ok(await reverse(co, c, p.paymentId, '2026-01-25'), 200);
    const bankTx3 = await bankTx(co, '2026-01-26', '-750.00');
    ok(await req(co, 'POST', `/bank-transactions/${bankTx3}/allocations`, { allocations: [{ document_id: inv.doc, amount: '750.00' }] }));
    const summary = ok(await req(co, 'GET', `/documents/${inv.doc}/settlements`), 200);
    expect(summary.remaining_amount).toBe('0.00');
    // and now the custody can no longer pay this document
    const late = await pay(co, c, inv.doc, '0.01', '2026-02-01');
    expect([late.status, late.json.code]).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_DOCUMENT']);
  });

  it('database guards: custody cap, immutability, both-path exclusivity, obligation requirement, no payment on a closed custody', async () => {
    const co = await setup('guards');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '600.00');
    const insert = (custody: string, doc: string, ob: string, amount: string, date: string) =>
      h.q('INSERT INTO custody_obligation_payments(company_id,custody_id,document_id,obligation_id,amount,payment_date,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7)', [co.id, custody, doc, ob, amount, date, co.owner.id]);
    await expect(insert(c, inv.doc, inv.ob, '600.01', '2026-01-20')).rejects.toThrow(/exceeds the custody remaining/);
    await expect(insert(c, inv.doc, inv.ob, '100.00', '2026-01-11')).rejects.toThrow(/custody funding date/);
    await expect(insert(c, inv.doc, inv.ob, '100.00', '2026-01-09')).rejects.toThrow(/recognition date/);
    await insert(c, inv.doc, inv.ob, '100.00', '2026-01-20');
    const paymentId = (await h.q<{ id: string }>('SELECT id FROM custody_obligation_payments WHERE company_id=$1', [co.id]))[0]!.id;
    await expect(h.q('UPDATE custody_obligation_payments SET amount=50 WHERE id=$1', [paymentId])).rejects.toThrow(/cannot be changed/);
    await expect(h.q("UPDATE custody_obligation_payments SET reversed_at=NOW(),reversed_by_user_id=$2,reversal_date='2026-01-21',reversal_reason='x',reversal_journal_id=NULL WHERE id=$1", [paymentId, co.owner.id])).rejects.toThrow();
    // a payment is removed through the service while it has no journal; with a journal only a reversal can correct it
    ok(await req(co, 'DELETE', `/custodies/${c}/payments/${paymentId}`, { reason: 'entered by mistake' }), 200);
    expect(await h.count('SELECT COUNT(*) n FROM custody_obligation_payments WHERE company_id=$1', [co.id])).toBe(0);
    const kept = await payPosted(co, c, inv.doc, '100.00', '2026-01-20');
    const noRemove = await req(co, 'DELETE', `/custodies/${c}/payments/${kept.paymentId}`, { reason: 'x' });
    expect([noRemove.status, noRemove.json.code]).toEqual([409, 'CUSTODY_PAYMENT_HAS_JOURNAL']);
    await expect(h.q('DELETE FROM custody_obligation_payments WHERE id=$1', [kept.paymentId])).rejects.toThrow(/cannot be deleted/);
    // legacy path: a document with an obligation cannot be allocated, and a legacy-allocated document cannot be paid
    const legacyDoc = await expenseDoc(co, '80.00', '2026-01-15');
    ok(await req(co, 'POST', `/custodies/${c}/documents`, { document_id: legacyDoc, amount: '80.00' }));
    const legacyPay = await pay(co, c, legacyDoc, '80.00', '2026-01-20');
    expect([legacyPay.status, legacyPay.json.code]).toEqual([409, 'CUSTODY_PAYMENT_OBLIGATION_REQUIRED']);
    await expect(h.q('INSERT INTO custody_document_allocations(company_id,custody_id,document_id,amount,created_by_user_id) VALUES($1,$2,$3,1,$4)', [co.id, c, inv.doc, co.owner.id])).rejects.toThrow(/already has/);
    // a document without a confirmed obligation (no supplier recognition) cannot be paid from custody
    const bare = await vatExpenseDoc(co, '50.00', '2026-01-16');
    const noOb = await pay(co, c, bare, '50.00', '2026-01-20');
    expect([noOb.status, noOb.json.code]).toEqual([409, 'CUSTODY_PAYMENT_OBLIGATION_REQUIRED']);
    // an unposted recognition journal is refused
    const draftDoc = await vatExpenseDoc(co, '60.00', '2026-01-16');
    ok(await req(co, 'POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, document_id: draftDoc, original_amount: '60.00', recognized_on: '2026-01-16', verification_status: 'confirmed', source_type: 'document' }));
    const unposted = await pay(co, c, draftDoc, '60.00', '2026-01-20');
    expect([unposted.status, unposted.json.code]).toEqual([409, 'CUSTODY_PAYMENT_OBLIGATION_NOT_POSTED']);
    // the funding cannot be unlinked while the custody has payments
    const unlink = await req(co, 'DELETE', `/custodies/${c}/funding`, { reason: 'x' });
    expect(unlink.status).toBe(409);
    // a fully paid custody closes; closed, it takes no payment (service and database) and no reversal until it is reopened
    const c2 = await fundCustody(co, '2026-01-13', '50.00');
    const last = await payPosted(co, c2, inv.doc, '50.00', '2026-01-20');
    ok(await req(co, 'POST', `/custodies/${c2}/close`, {}), 200);
    const onClosed = await pay(co, c2, inv.doc, '1.00', '2026-01-21');
    expect([onClosed.status, onClosed.json.code]).toEqual([409, 'CUSTODY_CLOSED']);
    await expect(insert(c2, inv.doc, inv.ob, '1.00', '2026-01-21')).rejects.toThrow(/be open/);
    const revOnClosed = await reverse(co, c2, last.paymentId, '2026-01-22');
    expect([revOnClosed.status, revOnClosed.json.code]).toEqual([409, 'CUSTODY_CLOSED']);
  });

  it('posting contract: the payment journal must debit the payable account of the recognition journal and credit the custody account exactly', async () => {
    const co = await setup('contract');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    const created = ok(await pay(co, c, inv.doc, '300.00', '2026-01-20'));
    // one draft per source: a refused post keeps the draft, whose lines are corrected and posted again
    const j = ok(await req(co, 'POST', '/journals', { fiscal_year_id: co.fy, accounting_date: '2026-01-20', description: 'x', source_type: 'custody_payment', source_id: created.payment.id }));
    const attempt = async (lines: Array<[string, string, string]>) => {
      const version = (await h.q<{ version: number }>('SELECT version FROM journal_entries WHERE id=$1', [j.id]))[0]!.version;
      ok(await req(co, 'PUT', `/journals/${j.id}/lines`, { lines: lines.map(([account_id, debit, credit]) => ({ account_id, debit, credit, memo: null })) }, { 'if-match': String(version) }), 200);
      return (await req(co, 'POST', `/journals/${j.id}/post`, {})).status;
    };
    expect(await attempt([[co.a.expense, '300.00', '0'], [co.a.custody, '0', '300.00']])).toBe(400); // expense instead of the payable account
    expect(await attempt([[co.a.ap, '300.00', '0'], [co.a.bank, '0', '300.00']])).toBe(400); // bank instead of the custody account
    expect(await attempt([[co.a.ap, '299.99', '0'], [co.a.custody, '0', '299.99']])).toBe(400); // wrong amount
    expect(await attempt([[co.a.ap, '300.00', '0'], [co.a.custody, '0', '300.00']])).toBe(200);
  });

  it('concurrency: parallel payments, parallel reversals and a bank/custody race for the last amount keep every cap', async () => {
    const co = await setup('race');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c1 = await fundCustody(co, '2026-01-12', '1000.00');
    const c2 = await fundCustody(co, '2026-01-13', '1000.00');
    // two payments of 700 on a document of 1,150 from two custodies: exactly one wins
    const [a, b] = await Promise.all([pay(co, c1, inv.doc, '700.00', '2026-01-20'), pay(co, c2, inv.doc, '700.00', '2026-01-20')]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await h.count('SELECT COALESCE(SUM(amount),0) n FROM custody_obligation_payments WHERE document_id=$1 AND reversed_at IS NULL', [inv.doc])).toBe(700);
    // a bank settlement and a custody payment racing for the last 450: exactly one wins
    const tx = await bankTx(co, '2026-01-22', '-450.00');
    const [bankRes, custRes] = await Promise.all([
      req(co, 'POST', `/bank-transactions/${tx}/allocations`, { allocations: [{ document_id: inv.doc, amount: '450.00' }] }),
      pay(co, c2, inv.doc, '450.00', '2026-01-22'),
    ]);
    expect([bankRes.status < 300, custRes.status < 300].filter(Boolean).length).toBe(1);
    const total = (await h.q<{ n: string }>(`SELECT (COALESCE((SELECT SUM(amount) FROM document_settlements WHERE document_id=$1),0)+COALESCE((SELECT SUM(amount) FROM custody_obligation_payments WHERE document_id=$1 AND reversed_at IS NULL),0))::text n`, [inv.doc]))[0]!.n;
    expect(total).toBe('1150.00');
    // two reversals of the same posted payment: exactly one journal, one success
    const second = await recognised(co, '200.00', '30.00', '2026-01-11');
    const c3 = await fundCustody(co, '2026-01-14', '230.00');
    const target = await payPosted(co, c3, second.doc, '230.00', '2026-01-25');
    const [r1, r2] = await Promise.all([reverse(co, c3, target.paymentId, '2026-02-01'), reverse(co, c3, target.paymentId, '2026-02-02')]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect(await h.count('SELECT COUNT(*) n FROM journal_entries WHERE reversal_of_journal_id=$1', [target.journalId])).toBe(1);
    // a full payment closes the custody balance; closing races with the reversal of that payment: a closed custody never holds a balance
    const again = await payPosted(co, c3, second.doc, '230.00', '2026-02-05');
    const [closed, reversed] = await Promise.all([req(co, 'POST', `/custodies/${c3}/close`, {}), reverse(co, c3, again.paymentId, '2026-02-06')]);
    expect([closed.status, reversed.status].sort()).toEqual([200, 409]);
    const c3Detail = ok(await req(co, 'GET', `/custodies/${c3}`), 200);
    const c3Status = (await h.q<{ status: string }>('SELECT status FROM custody_advances WHERE id=$1', [c3]))[0]!.status;
    expect([c3Status, c3Detail.remaining_amount]).toEqual(closed.status === 200 ? ['closed', '0.00'] : ['open', '230.00']);
    // obligation cancellation racing with a payment never leaves an active payment on a cancelled obligation
    const third = await vatExpenseDoc(co, '40.00', '2026-01-16');
    const ob3 = ok(await req(co, 'POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, document_id: third, original_amount: '40.00', recognized_on: '2026-01-16', verification_status: 'confirmed', source_type: 'document' })).id as string;
    const dbPay = (async () => h.q("INSERT INTO custody_obligation_payments(company_id,custody_id,document_id,obligation_id,amount,payment_date,created_by_user_id) VALUES($1,$2,$3,$4,40,'2026-01-20',$5)", [co.id, c1, third, ob3, co.owner.id]))();
    const outcomes = await Promise.allSettled([dbPay, h.q('UPDATE obligations SET is_cancelled=TRUE WHERE id=$1', [ob3])]);
    expect(outcomes.filter((o) => o.status === 'fulfilled').length).toBe(1);
    expect(await h.count('SELECT COUNT(*) n FROM custody_obligation_payments p JOIN obligations o ON o.id=p.obligation_id WHERE o.id=$1 AND o.is_cancelled AND p.reversed_at IS NULL', [ob3])).toBe(0);
  });

  it('permissions, tenant isolation and period controls', async () => {
    const co = await setup('perm');
    const other = await setup('perm2');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    const viewer = await h.user('perm-viewer'); await h.member(co.id, viewer.id, ['custody.view']); await viewer.client.login();
    const manager = await h.user('perm-manager'); await h.member(co.id, manager.id, ['custody.view', 'custody.manage']); await manager.client.login();
    expect((await viewer.client.req('POST', `/custodies/${c}/payments`, { document_id: inv.doc, amount: '10.00', payment_date: '2026-01-20' })).status).toBe(403);
    expect((await manager.client.req('POST', `/custodies/${c}/payments`, { document_id: inv.doc, amount: '10.00', payment_date: '2026-01-20' })).status).toBe(201);
    const paymentId = (await h.q<{ id: string }>('SELECT id FROM custody_obligation_payments WHERE company_id=$1', [co.id]))[0]!.id;
    await journal(co, '2026-01-20', [[co.a.ap, '10.00', '0'], [co.a.custody, '0', '10.00']], { source_type: 'custody_payment', source_id: paymentId });
    const denied = await manager.client.req('POST', `/custodies/${c}/payments/${paymentId}/reverse`, { reversal_date: '2026-02-01', reason: 'x' });
    expect(denied.status, JSON.stringify(denied.json)).toBe(403); // reversal also needs accounting.journal.reverse
    // another company cannot see, pay or reverse
    expect((await pay(other, c, inv.doc, '1.00', '2026-01-20')).status).toBe(404);
    expect((await reverse(other, c, paymentId, '2026-02-01')).status).toBe(404);
    // validation
    expect((await req(co, 'POST', `/custodies/${c}/payments`, { document_id: inv.doc, amount: '-5', payment_date: '2026-01-20' })).status).toBe(400);
    expect((await req(co, 'POST', `/custodies/${c}/payments`, { document_id: inv.doc, amount: '5.00', payment_date: '2026-13-40' })).status).toBe(400);
    const future = await pay(co, c, inv.doc, '5.00', '2999-01-01');
    expect([future.status, future.json.code]).toEqual([400, 'CUSTODY_PAYMENT_DATE_IN_FUTURE']);
    expect((await req(co, 'POST', `/custodies/${c}/payments`, { document_id: inv.doc, amount: '5.00', payment_date: '2026-01-20', extra: 1 })).status).toBe(400);
    expect((await reverse(co, c, paymentId, '2026-01-19')).status).toBe(400); // before the payment date
    expect((await req(co, 'POST', `/custodies/${c}/payments/${paymentId}/reverse`, { reversal_date: '2026-02-01', reason: '  ' })).status).toBe(400);
  });

  it('monthly closing: an unposted payment blocks the close, closed months refuse payments and reversals, a later month reverses', async () => {
    const co = await setup('close');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    const created = ok(await pay(co, c, inv.doc, '400.00', '2026-01-20'));
    const q1 = ok(await req(co, 'POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' }));
    ok(await req(co, 'POST', `/vat-periods/${q1.id}/close`, {}), 200);
    const blocked = await closeMonth(co, 1);
    expect(blocked.res.status, JSON.stringify(blocked.res.json)).toBeGreaterThanOrEqual(400); // the payment has no posted journal yet
    const journalId = await journal(co, '2026-01-20', [[co.a.ap, '400.00', '0'], [co.a.custody, '0', '400.00']], { source_type: 'custody_payment', source_id: created.payment.id });
    ok(await req(co, 'POST', `/monthly-close-periods/${blocked.id}/close`, {}), 200);
    const inClosed = await pay(co, c, inv.doc, '10.00', '2026-01-25');
    expect([inClosed.status, inClosed.json.code]).toEqual([409, 'ACCOUNTING_PERIOD_CLOSED']);
    const revClosed = await reverse(co, c, created.payment.id, '2026-01-30');
    expect([revClosed.status, revClosed.json.code]).toEqual([409, 'ACCOUNTING_PERIOD_CLOSED']);
    ok(await reverse(co, c, created.payment.id, '2026-02-03'), 200);
    expect((await h.q<{ status: string }>('SELECT status FROM journal_entries WHERE id=$1', [journalId]))[0]!.status).toBe('posted');
    expect(await aging(co, '2026-01-31')).toBe(TOTAL - 400); // January stays as closed: the payment is effective until its reversal date
    expect(await aging(co, '2026-02-03')).toBe(TOTAL);
  });

  it('annual closing and reports: year-end payable is as of the year end, a next-year reversal does not change it; the manager snapshot and purchases read active payments', async () => {
    const base = await setup('annual');
    const co = { ...base, fy: await h.fiscalYear(base.id, 'FY25', '2025-01-01', '2025-12-31') };
    await journal(co, '2025-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2025-01-10');
    const c = await fundCustody(co, '2025-01-12', '2000.00');
    const annual = async () => ok(await req(co, 'GET', `/annual-closing/${co.fy}`), 200);
    const findKey = (o: any, k: string): any => { if (o && typeof o === 'object') { if (k in o) return o[k]; for (const v of Object.values(o)) { const f = findKey(v, k); if (f !== undefined) return f; } } return undefined; };
    expect(num(findKey(await annual(), 'open_payable_balance'))).toBe(1150);

    // an unposted payment is an unposted operational source of the year
    const created = ok(await pay(co, c, inv.doc, '400.00', '2025-12-20'));
    expect(findKey(await annual(), 'unposted_operational_sources')).toBe(1);
    await journal(co, '2025-12-20', [[co.a.ap, '400.00', '0'], [co.a.custody, '0', '400.00']], { source_type: 'custody_payment', source_id: created.payment.id });
    const before = await annual();
    expect(findKey(before, 'unposted_operational_sources')).toBe(0);
    expect(num(findKey(before, 'open_payable_balance'))).toBe(1150 - 400);

    const payables = async () => num(ok(await req(co, 'GET', '/purchases'), 200).purchases.find((p: any) => p.id === inv.doc).paid_amount);
    expect(await payables()).toBe(400);
    const snapshot = async () => JSON.stringify(ok(await req(co, 'GET', '/manager-financial-snapshot'), 200));
    expect(await snapshot()).toContain('750.00');
    expect((await req(co, 'GET', '/home-alerts')).status).toBe(200);

    // reversal dated in the next open year
    ok(await reverse(co, c, created.payment.id, '2026-01-05'), 200);
    const after = await annual();
    expect(num(findKey(after, 'open_payable_balance'))).toBe(1150 - 400);
    expect(findKey(after, 'unposted_operational_sources')).toBe(0);
    const rows = await tb(co);
    expect([bal(rows, co.a.ap), bal(rows, co.a.custody), bal(rows, co.a.expense), bal(rows, co.a.vatIn)]).toEqual([-(1150 - 400), 2000 - 400, 1000, 150]);
    expect(await aging(co, '2025-12-31')).toBe(1150 - 400);
    expect(await aging(co, '2026-01-05')).toBe(1150);
    expect(await payables()).toBe(0);
    expect(await snapshot()).toContain('1150.00');

    // a closed fiscal year refuses a payment dated in it
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
    const inClosedYear = await pay(co, c, inv.doc, '10.00', '2025-12-21');
    expect(inClosedYear.status, JSON.stringify(inClosedYear.json)).toBe(409);
    expect((await pay(co, c, inv.doc, '10.00', '2026-01-06')).status).toBe(201);
  });

  /** Draft journal of a payment (not posted). */
  async function draftFor(co: Co, payment: string, amount: string, date: string) {
    const j = ok(await req(co, 'POST', '/journals', { fiscal_year_id: co.fy, accounting_date: date, description: 'draft', source_type: 'custody_payment', source_id: payment }));
    ok(await req(co, 'PUT', `/journals/${j.id}/lines`, { lines: [{ account_id: co.a.ap, debit: amount, credit: '0', memo: null }, { account_id: co.a.custody, debit: '0', credit: amount, memo: null }] }, { 'if-match': String(j.version ?? 1) }), 200);
    return j.id as string;
  }
  const paymentRows = (co: Co, id: string) => h.count('SELECT COUNT(*) n FROM custody_obligation_payments WHERE company_id=$1 AND id=$2', [co.id, id]);
  const journalRows = (co: Co, payment: string) => h.count("SELECT COUNT(*) n FROM journal_entries WHERE company_id=$1 AND source_type='custody_payment' AND source_id=$2", [co.id, payment]);

  it('cancelling an unposted payment removes its draft journal and releases document and custody together; a posted one is only reversed', async () => {
    const co = await setup('cancel');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1150.00');
    const before = await tb(co);
    const created = ok(await pay(co, c, inv.doc, '1150.00', '2026-01-20'));
    const id = created.payment.id as string;
    const draft = await draftFor(co, id, '1150.00', '2026-01-20');
    expect((await pay(co, c, inv.doc, '0.01', '2026-01-21')).status).toBe(409); // fully reserved

    // deleting a journal stays a separate permission: refused as a whole, nothing is half removed
    const manager = await h.user('cancel-manager'); await h.member(co.id, manager.id, ['custody.view', 'custody.manage']); await manager.client.login();
    const denied = await manager.client.req('DELETE', `/custodies/${c}/payments/${id}`, { reason: 'x' });
    expect([denied.status, denied.json.code]).toEqual([403, 'CUSTODY_PAYMENT_JOURNAL_DELETE_FORBIDDEN']);
    expect([await paymentRows(co, id), await journalRows(co, id)]).toEqual([1, 1]);

    const cancelled = ok(await req(co, 'DELETE', `/custodies/${c}/payments/${id}`, { reason: 'wrong amount' }), 200);
    expect(cancelled).toMatchObject({ remaining_amount: '1150.00', paid_amount: '0.00' });
    expect([await paymentRows(co, id), await journalRows(co, id)]).toEqual([0, 0]);
    expect(await h.count('SELECT COUNT(*) n FROM journal_lines WHERE journal_entry_id=$1', [draft])).toBe(0);
    expect(ok(await req(co, 'GET', `/documents/${inv.doc}/settlements`), 200).remaining_amount).toBe('1150.00');
    expect(await aging(co, '2026-01-31')).toBe(TOTAL);
    expect(await tb(co)).toEqual(before); // no ledger effect
    const audit = await h.q<{ action: string; reason: string | null; before_data: any }>("SELECT action,reason,before_data FROM audit_log WHERE company_id=$1 AND action IN ('journal.delete','custody.payment.remove')", [co.id]);
    expect(audit.map((x) => x.action).sort()).toEqual(['custody.payment.remove', 'journal.delete']);
    expect(audit.find((x) => x.action === 'journal.delete')!.before_data.lines).toHaveLength(2);

    // the whole amount is available again; once posted, cancellation is refused and nothing changes
    const paid = await payPosted(co, c, inv.doc, '1150.00', '2026-01-22');
    const refused = await req(co, 'DELETE', `/custodies/${c}/payments/${paid.paymentId}`, { reason: 'x' });
    expect([refused.status, refused.json.code]).toEqual([409, 'CUSTODY_PAYMENT_HAS_JOURNAL']);
    expect([await paymentRows(co, paid.paymentId), await journalRows(co, paid.paymentId)]).toEqual([1, 1]);
  });

  it('cancellation races: against posting and against creating the draft journal, a journal never outlives its payment', async () => {
    const co = await setup('cancel-race');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1150.00');
    for (let i = 0; i < 10; i++) {
      const id = ok(await pay(co, c, inv.doc, '10.00', '2026-01-20')).payment.id as string;
      const draft = await draftFor(co, id, '10.00', '2026-01-20');
      const [post, cancel] = await Promise.all([req(co, 'POST', `/journals/${draft}/post`, {}), req(co, 'DELETE', `/custodies/${c}/payments/${id}`, { reason: 'race' })]);
      expect([post.status === 200, cancel.status === 200].filter(Boolean).length, JSON.stringify([post.json, cancel.json])).toBe(1);
      const left = post.status === 200 ? 1 : 0;
      expect([await paymentRows(co, id), await journalRows(co, id)]).toEqual([left, left]);

      const other = ok(await pay(co, c, inv.doc, '10.00', '2026-01-20')).payment.id as string;
      const [, removed] = await Promise.all([
        req(co, 'POST', '/journals', { fiscal_year_id: co.fy, accounting_date: '2026-01-20', description: 'r', source_type: 'custody_payment', source_id: other }),
        req(co, 'DELETE', `/custodies/${c}/payments/${other}`, { reason: 'race' }),
      ]);
      expect(removed.status, JSON.stringify(removed.json)).toBe(200);
      expect([await paymentRows(co, other), await journalRows(co, other)]).toEqual([0, 0]);
    }
    await expect(h.q("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,source_type,source_id,created_by) VALUES($1,$2,'2026-01-20','orphan','custody_payment',$3,$4)", [co.id, co.fy, randomUUID(), co.owner.id])).rejects.toThrow(/active custody payment/);
  });

  const asset = async (co: Co, category = 'investing') => {
    const id = await h.account(co.id, 'EQUIP', 'asset', 'non_current_asset');
    await h.q('UPDATE accounts SET cash_flow_category=$2 WHERE id=$1', [id, category]);
    return id;
  };
  const cf = async (co: Co, from: string, to: string) => {
    const s = ok(await req(co, 'GET', `/financial-statements/cash-flow?fiscal_year_id=${co.fy}&start_date=${from}&end_date=${to}`), 200);
    expect(s.reconciliation.balanced).toBe(true);
    return [s.operating_cash_flow, s.investing_cash_flow, s.financing_cash_flow];
  };

  it('asset bought on credit and paid from a cash custody and the bank: investing is exactly the asset cost, once, through reversal and repayment', async () => {
    const co = await setup('asset-cash');
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [co.a.custody]);
    const equip = await asset(co);
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10', equip);
    const c = await fundCustody(co, '2026-01-12', '800.00');
    expect(await cf(co, '2026-01-02', '2026-01-12')).toEqual(['0.00', '0.00', '0.00']); // purchase on credit and funding are not cash flows
    // bank 400 on Jan 15: asset share 1,000 x 400/1,150 = 347.83, VAT share 52.17
    const tx = await bankTx(co, '2026-01-15', '-400.00');
    ok(await req(co, 'POST', `/bank-transactions/${tx}/allocations`, { allocations: [{ document_id: inv.doc, amount: '400.00' }] }));
    const settlement = (await h.q<{ id: string }>('SELECT id FROM document_settlements WHERE bank_transaction_id=$1', [tx]))[0]!.id;
    await journal(co, '2026-01-15', [[co.a.ap, '400.00', '0'], [co.a.bank, '0', '400.00']], { source_type: 'document_settlement', source_id: settlement });
    // custody 500 on Jan 20: cumulative 900 -> 782.61, so this payment is 434.78 investing and 65.22 operating
    const p = await payPosted(co, c, inv.doc, '500.00', '2026-01-20');
    expect(await cf(co, '2026-01-15', '2026-01-19')).toEqual(['-52.17', '-347.83', '0.00']);
    expect(await cf(co, '2026-01-20', '2026-01-31')).toEqual(['-65.22', '-434.78', '0.00']);
    // the February reversal is a February inflow of the same split; January is not restated
    ok(await reverse(co, c, p.paymentId, '2026-02-10'), 200);
    expect(await cf(co, '2026-02-01', '2026-02-28')).toEqual(['65.22', '434.78', '0.00']);
    expect(await cf(co, '2026-01-20', '2026-01-31')).toEqual(['-65.22', '-434.78', '0.00']);
    // repayment of the remaining 750 on March 5: 1,000 - 347.83 = 652.17
    await payPosted(co, c, inv.doc, '750.00', '2026-03-05');
    expect(await cf(co, '2026-03-01', '2026-03-31')).toEqual(['-97.83', '-652.17', '0.00']);
    expect(await cf(co, '2026-01-01', '2026-12-31')).toEqual(['-150.00', '-1000.00', `${CAPITAL}.00`]);
    // expense invoices paid from the same custody stay operating
    const exp = await recognised(co, '40.00', '0.00', '2026-04-01');
    await payPosted(co, c, exp.doc, '40.00', '2026-04-02');
    expect(await cf(co, '2026-04-01', '2026-04-30')).toEqual(['-40.00', '0.00', '0.00']);
  });

  it('asset purchase from a custody that is not cash is refused at creation and posting, and the statement never hides it after a re-classification', async () => {
    const co = await setup('asset-noncash');
    const equip = await asset(co, 'unmapped');
    await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10', equip);
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    const code = async () => { const r = await pay(co, c, inv.doc, '500.00', '2026-01-20'); return [r.status, r.json.code]; };
    expect(await code()).toEqual([409, 'CUSTODY_PAYMENT_ASSET_UNCLASSIFIED']);
    await h.q("UPDATE accounts SET cash_flow_category='investing' WHERE id=$1", [equip]);
    expect(await code()).toEqual([409, 'CUSTODY_PAYMENT_ASSET_UNSUPPORTED']);
    expect(await h.count('SELECT COUNT(*) n FROM custody_obligation_payments WHERE company_id=$1', [co.id])).toBe(0);
    // an ordinary expense is still payable from the same custody
    const exp = await recognised(co, '40.00', '0.00', '2026-01-15');
    await payPosted(co, c, exp.doc, '40.00', '2026-01-20');

    const role = (value: string) => h.q('UPDATE accounts SET cash_role=$2 WHERE id=$1', [co.a.custody, value]);
    await role('cash');
    const id = ok(await pay(co, c, inv.doc, '500.00', '2026-01-20')).payment.id as string;
    const draft = await draftFor(co, id, '500.00', '2026-01-20');
    await role('non_cash');
    const post = await req(co, 'POST', `/journals/${draft}/post`, {});
    expect([post.status, String(post.json.error)]).toEqual([400, expect.stringContaining('CUSTODY_PAYMENT_ASSET_UNSUPPORTED')]);
    await role('cash');
    ok(await req(co, 'POST', `/journals/${draft}/post`, {}), 200);
    await role('non_cash');
    const blocked = await cashFlow(co);
    expect(blocked.status, JSON.stringify(blocked.json)).toBe(409);
    expect(blocked.json.code).toBe('CASH_FLOW_CLASSIFICATION_BLOCKED');
  });

  // ---- one outstanding balance shared by bank settlements, custody payments and approved personal payments (review blocker B1)

  /** A payer (a company member) with their own payable account, separate from the supplier payable. */
  async function personalPayer(co: Co) {
    const payable = await h.account(co.id, 'EMP', 'liability', 'current_liability');
    await h.q("UPDATE accounts SET cash_flow_category='operating' WHERE id=$1", [payable]);
    return { id: ok(await req(co, 'POST', '/personal-payments/payers', { display_name: 'Manager', user_id: co.holder.id, payable_account_id: payable })).id as string, payable };
  }
  const draftPersonal = (co: Co, payer: string, ob: string, amount: string, date: string) =>
    req(co, 'POST', '/personal-payments', { payer_id: payer, treatment: 'existing_obligation', payment_date: date, amount, purpose: 'Paid supplier personally', obligation_id: ob });
  async function submittedPersonal(co: Co, payer: string, ob: string, amount: string, date: string) {
    const id = ok(await draftPersonal(co, payer, ob, amount, date)).payment.id as string;
    ok(await req(co, 'POST', `/personal-payments/${id}/submit`, {}), 200);
    return id;
  }
  const versionOf = async (id: string) => (await h.q<{ version: number }>('SELECT version FROM personal_payments WHERE id=$1', [id]))[0]!.version;
  const approvePersonal = async (co: Co, id: string) => req(co, 'POST', `/personal-payments/${id}/approve`, { confirm_review: true, version: await versionOf(id) });
  const bankPay = async (co: Co, doc: string, amount: string, date: string) =>
    req(co, 'POST', `/bank-transactions/${await bankTx(co, date, `-${amount}`)}/allocations`, { allocations: [{ document_id: doc, amount }] });
  const insertCustody = (co: Co, c: string, inv: { doc: string; ob: string }, amount: string, date: string) =>
    h.q('INSERT INTO custody_obligation_payments(company_id,custody_id,document_id,obligation_id,amount,payment_date,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7)', [co.id, c, inv.doc, inv.ob, amount, date, co.owner.id]);
  /** Everything that settles the obligation, straight from the tables. */
  const settledTotal = async (inv: { doc: string; ob: string }) => num((await h.q<{ n: string }>(
    `SELECT (COALESCE((SELECT SUM(amount) FROM document_settlements WHERE document_id=$1),0)+COALESCE((SELECT SUM(amount) FROM custody_obligation_payments WHERE document_id=$1 AND reversed_at IS NULL),0)
            +COALESCE((SELECT SUM(amount) FROM personal_payments WHERE obligation_id=$2 AND status='approved'),0))::text n`, [inv.doc, inv.ob]))[0]!.n);

  it('B1: custody first - a personal payment cannot settle the same obligation again, not even by 0.01', async () => {
    const co = await setup('b1-cust');
    const payer = await personalPayer(co);
    const inv = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    // submitted while everything was still outstanding, reviewed only after the custody paid it
    const earlier = await submittedPersonal(co, payer.id, inv.ob, '1000.00', '2026-01-19');
    const cent = await submittedPersonal(co, payer.id, inv.ob, '0.01', '2026-01-19');
    await payPosted(co, c, inv.doc, '1000.00', '2026-01-20');
    for (const id of [earlier, cent]) {
      const refused = await approvePersonal(co, id);
      expect([refused.status, refused.json.code], JSON.stringify(refused.json)).toEqual([409, 'PERSONAL_PAYMENT_EXCEEDS_OUTSTANDING']);
      // the database refuses the approval even when the service is bypassed
      await expect(h.q("UPDATE personal_payments SET status='approved' WHERE id=$1", [id])).rejects.toThrow(/exceeds the outstanding obligation/);
    }
    const fresh = await draftPersonal(co, payer.id, inv.ob, '0.01', '2026-01-21');
    expect([fresh.status, fresh.json.code]).toEqual([409, 'PERSONAL_PAYMENT_EXCEEDS_OUTSTANDING']);
    expect(await settledTotal(inv)).toBe(1000);
    const rows = await tb(co);
    expect([bal(rows, co.a.ap), bal(rows, payer.payable), bal(rows, co.a.expense)]).toEqual([0, 0, 1000]);
  });

  it('B1: personal payment first - the custody and the bank cannot settle the same obligation again, not even by 0.01', async () => {
    const co = await setup('b1-pers');
    const payer = await personalPayer(co);
    const inv = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    ok(await approvePersonal(co, await submittedPersonal(co, payer.id, inv.ob, '1000.00', '2026-01-20')), 200);
    for (const amount of ['1000.00', '0.01']) {
      const refused = await pay(co, c, inv.doc, amount, '2026-01-21');
      expect([refused.status, refused.json.code], JSON.stringify(refused.json)).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_DOCUMENT']);
      await expect(insertCustody(co, c, inv, amount, '2026-01-21')).rejects.toThrow(/exceeds the document remaining/);
      const bank = await bankPay(co, inv.doc, amount, '2026-01-21');
      expect(bank.status, JSON.stringify(bank.json)).toBe(409);
    }
    expect(await settledTotal(inv)).toBe(1000);
    const rows = await tb(co);
    expect([bal(rows, co.a.ap), bal(rows, payer.payable), bal(rows, co.a.custody)]).toEqual([0, -1000, 2000]);
    // an expense recognised directly by an approved personal payment is fully paid too: it is not offered to the bank as an open candidate
    const direct = await vatExpenseDoc(co, '70.00', '2026-01-10');
    ok(await req(co, 'PUT', `/documents/${direct}/vat-review`, { tax_date: '2026-01-10', treatment: 'exempt', taxable_amount: '70.00', vat_amount: '0.00', review_status: 'reviewed' }), 200);
    const listed = async () => (ok(await req(co, 'GET', `/bank-transactions/${await bankTx(co, '2026-03-01', '-70.00')}/match-candidates`), 200).documents as any[]).some((d) => d.id === direct);
    expect(await listed()).toBe(true);
    const id = ok(await req(co, 'POST', '/personal-payments', { payer_id: payer.id, treatment: 'new_expense', payment_date: '2026-01-10', amount: '70.00', purpose: 'Fuel', document_id: direct, expense_account_id: co.a.expense })).payment.id as string;
    ok(await req(co, 'POST', `/personal-payments/${id}/submit`, {}), 200);
    ok(await approvePersonal(co, id), 200);
    expect(await listed()).toBe(false);
  });

  it('bank, custody and personal partial payments share one outstanding balance; every reader shows it; a reversal frees exactly its amount', async () => {
    const co = await setup('b1-mix');
    const payer = await personalPayer(co);
    // Invoice 1,150 (1,000 + VAT 150), due long ago. Bank 200, custody 400, personal 300: remaining 1,150 - 900 = 250.
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10');
    await h.q("UPDATE obligations SET due_on='2026-01-15' WHERE id=$1", [inv.ob]);
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    const probe = await bankTx(co, '2026-03-01', '-5.00'); // an unmatched bank movement used only to read candidates
    const candidates = async () => ok(await req(co, 'GET', `/bank-transactions/${probe}/match-candidates`), 200).documents as any[];
    const readers = async (paid: number) => {
      const left = (TOTAL - paid).toFixed(2); const settled = paid.toFixed(2);
      const listed = (await candidates()).find((d) => d.id === inv.doc);
      if (paid === TOTAL) expect(listed).toBeUndefined();
      else expect(listed).toMatchObject({ settled_amount: settled, remaining_amount: left, linked_obligation: { settled_amount: settled, remaining_amount: left, state: 'partial' } });
      expect(ok(await req(co, 'GET', `/documents/${inv.doc}/settlements`), 200)).toMatchObject({ settled_amount: settled, remaining_amount: left, payment_status: paid === TOTAL ? 'paid' : 'partially_paid' });
      expect(ok(await req(co, 'GET', '/purchases'), 200).purchases.find((p: any) => p.id === inv.doc)).toMatchObject({ paid_amount: settled, remaining_amount: left, financial_state: paid === TOTAL ? 'paid' : 'overdue' });
      expect(ok(await req(co, 'GET', '/obligations'), 200).obligations.find((o: any) => o.id === inv.ob).remaining_amount).toBe(left);
      expect(ok(await req(co, 'GET', '/personal-payments/lookups'), 200).obligations.find((o: any) => o.id === inv.ob)?.outstanding).toBe(paid === TOTAL ? undefined : left);
      const alert = ok(await req(co, 'GET', '/home-alerts'), 200).alerts.find((a: any) => a.key === 'overdue_obligations');
      expect(alert?.count ?? 0).toBe(paid === TOTAL ? 0 : 1);
      const items = ok(await req(co, 'GET', '/home-alerts/overdue_obligations/items'), 200).items as any[];
      expect(items.map((i) => i.amount)).toEqual(paid === TOTAL ? [] : [left]);
      expect(num(ok(await req(co, 'GET', '/manager-financial-snapshot'), 200).metrics.amounts_to_pay.amount)).toBe(TOTAL - paid);
      expect(await aging(co, '2026-12-31')).toBe(TOTAL - paid);
      expect(await settledTotal(inv)).toBe(paid);
    };
    ok(await bankPay(co, inv.doc, '200.00', '2026-01-18'));
    const custody = await payPosted(co, c, inv.doc, '400.00', '2026-01-20');
    ok(await approvePersonal(co, await submittedPersonal(co, payer.id, inv.ob, '300.00', '2026-01-25')), 200);
    await readers(900);

    // one halala above the shared remainder is refused on every path, by the service and by the database
    expect((await pay(co, c, inv.doc, '250.01', '2026-01-26')).json.code).toBe('CUSTODY_PAYMENT_EXCEEDS_DOCUMENT');
    await expect(insertCustody(co, c, inv, '250.01', '2026-01-26')).rejects.toThrow(/exceeds the document remaining/);
    expect((await draftPersonal(co, payer.id, inv.ob, '250.01', '2026-01-26')).json.code).toBe('PERSONAL_PAYMENT_EXCEEDS_OUTSTANDING');
    expect((await bankPay(co, inv.doc, '250.01', '2026-01-26')).status).toBe(409);
    const direct = await bankTx(co, '2026-01-26', '-250.01');
    await expect(h.q('INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,250.01,$4)', [co.id, inv.doc, direct, co.owner.id])).rejects.toThrow(/exceed the outstanding/);

    // the exact remainder is accepted and closes the obligation
    ok(await approvePersonal(co, await submittedPersonal(co, payer.id, inv.ob, '250.00', '2026-01-28')), 200);
    await readers(TOTAL);
    expect((await pay(co, c, inv.doc, '0.01', '2026-01-29')).status).toBe(409);

    // reversing the custody payment frees 400, no more; earlier as-of dates keep the payment
    ok(await reverse(co, c, custody.paymentId, '2026-02-10'), 200);
    await readers(TOTAL - 400);
    expect(await aging(co, '2026-01-26')).toBe(TOTAL - 900);
    expect(await aging(co, '2026-02-09')).toBe(0);
    expect((await draftPersonal(co, payer.id, inv.ob, '400.01', '2026-02-11')).status).toBe(409);
    ok(await approvePersonal(co, await submittedPersonal(co, payer.id, inv.ob, '150.00', '2026-02-11')), 200);
    expect((await pay(co, c, inv.doc, '250.01', '2026-02-12')).status).toBe(409);
    await payPosted(co, c, inv.doc, '250.00', '2026-02-12');
    await readers(TOTAL);

    // ledger: payable = 1,150 - custody 250 - personal (300 + 250 + 150) = 200, exactly the bank settlement whose journal is not entered yet; expense and VAT never moved
    const rows = await tb(co);
    expect([bal(rows, co.a.ap), bal(rows, payer.payable), bal(rows, co.a.custody), bal(rows, co.a.expense), bal(rows, co.a.vatIn)]).toEqual([-200, -700, 2000 - 250, NET, VAT]);
  });

  it('concurrency: custody, bank and personal approval racing for one obligation never settle more than its amount', async () => {
    const co = await setup('b1-race');
    const payer = await personalPayer(co);
    const c = await fundCustody(co, '2026-01-12', '20000.00');
    for (let i = 0; i < 6; i++) {
      const inv = await recognised(co, '100.00', '0.00', '2026-01-10');
      const personal = await submittedPersonal(co, payer.id, inv.ob, '100.00', '2026-01-20');
      const racers = [approvePersonal(co, personal), pay(co, c, inv.doc, '100.00', '2026-01-20')];
      if (i % 2) racers.push(bankPay(co, inv.doc, '100.00', '2026-01-20'));
      const statuses = (await Promise.all(racers)).map((r) => r.status);
      expect(statuses.filter((s) => s < 300), `round ${i}: ${statuses}`).toHaveLength(1);
      expect(statuses.filter((s) => s === 409), JSON.stringify(statuses)).toHaveLength(statuses.length - 1); // refused cleanly: no deadlock, no 500
      expect(await settledTotal(inv)).toBe(100);
    }
    // database level, service bypassed: the second transaction waits for the first and then sees its amount
    for (const first of ['personal', 'custody'] as const) {
      const inv = await recognised(co, '100.00', '0.00', '2026-01-10');
      const personal = await submittedPersonal(co, payer.id, inv.ob, '60.00', '2026-01-20');
      const viaCustody = () => insertCustody(co, c, inv, '60.00', '2026-01-20');
      const viaPersonal = async () => { const r = await approvePersonal(co, personal); if (r.status !== 200) throw new Error(r.json.code); };
      const outcomes = await Promise.allSettled(first === 'personal' ? [viaPersonal(), viaCustody()] : [viaCustody(), viaPersonal()]);
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect(await settledTotal(inv)).toBe(60);
    }
  }, 30_000); // PostgreSQL waits deadlock_timeout (1 s) before it resolves a lock cycle

  // ---- database-level integrity of the shared balance, and its value on every historical date

  const insertBank = async (co: Co, doc: string, amount: string, date: string) =>
    h.q('INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,$4,$5)', [co.id, doc, await bankTx(co, date, `-${amount}`), amount, co.owner.id]);
  /** Direct SQL copies of an approved payment, already approved, in one statement: the workflow is bypassed. */
  const insertApproved = (template: string, amounts: string[], date = '2026-01-22') => h.q(
    `INSERT INTO personal_payments(company_id,payer_id,treatment,payment_date,accounting_date,amount,currency_code,purpose,obligation_id,status,submitted_by,submitted_at,reviewed_by,reviewed_at,journal_entry_id,debit_account_id,credit_account_id,created_by)
     SELECT p.company_id,p.payer_id,p.treatment,$3::date,$3::date,a.amount,p.currency_code,'direct',p.obligation_id,'approved',p.submitted_by,p.submitted_at,p.reviewed_by,p.reviewed_at,
            (SELECT j.id FROM journal_entries j WHERE j.company_id=p.company_id AND NOT EXISTS (SELECT 1 FROM personal_payments x WHERE x.journal_entry_id=j.id) ORDER BY j.id OFFSET a.n-1 LIMIT 1),p.debit_account_id,p.credit_account_id,p.created_by
       FROM personal_payments p, unnest($2::numeric[]) WITH ORDINALITY a(amount,n) WHERE p.id=$1`, [template, amounts, date]);
  /** Supplier payable in the ledger on a date (credit positive), from posted journals only. */
  const ledgerPayable = async (co: Co, date: string) => num((await h.q<{ n: string }>(
    "SELECT COALESCE(SUM(l.credit-l.debit),0)::text n FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE l.account_id=$1 AND j.status='posted' AND j.accounting_date<=$2", [co.a.ap, date]))[0]!.n);

  it('direct SQL: a personal payment inserted as already approved obeys the shared cap, row by row', async () => {
    const co = await setup('sql-pers');
    const payer = await personalPayer(co);
    const inv = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    await payPosted(co, c, inv.doc, '500.00', '2026-01-20');
    const template = await submittedPersonal(co, payer.id, inv.ob, '300.00', '2026-01-21');
    ok(await approvePersonal(co, template), 200);
    // 1,000 - custody 500 - personal 300 = 200 left
    await expect(insertApproved(template, ['200.01'])).rejects.toThrow(/exceeds the outstanding obligation/);
    await expect(insertApproved(template, ['1000.00'])).rejects.toThrow(/exceeds the outstanding obligation/);
    await expect(insertApproved(template, ['150.00', '50.01'])).rejects.toThrow(/exceeds the outstanding obligation/); // the rows of one statement count each other
    expect(await settledTotal(inv)).toBe(800);
    await insertApproved(template, ['150.00', '50.00']); // the exact remainder is a consistent state
    expect(await settledTotal(inv)).toBe(1000);
    await expect(insertApproved(template, ['0.01'])).rejects.toThrow(/exceeds the outstanding obligation/);
    await expect(insertCustody(co, c, inv, '0.01', '2026-01-23')).rejects.toThrow(/exceeds the document remaining/);
  });

  it('direct SQL: a document obligation cannot be settled through obligation_settlements, by insert or by re-pointing a row', async () => {
    const co = await setup('sql-obl');
    const inv = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '2000.00');
    await payPosted(co, c, inv.doc, '1000.00', '2026-01-20');
    const settle = async (ob: string, amount: string) => (await h.q<{ id: string }>(
      'INSERT INTO obligation_settlements(company_id,obligation_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,$4,$5) RETURNING id', [co.id, ob, await bankTx(co, '2026-01-22', `-${amount}`), amount, co.owner.id]))[0]!.id;
    for (const amount of ['1000.00', '0.01']) await expect(settle(inv.ob, amount)).rejects.toThrow(/settled through its document/);
    // an obligation without a document keeps this path, and its row cannot be moved onto a document obligation
    const manual = ok(await req(co, 'POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, original_amount: '80.00', recognized_on: '2026-01-10', verification_status: 'confirmed', source_type: 'manual', source_note: 'rent' })).id as string;
    const row80 = await settle(manual, '80.00');
    await expect(h.q('UPDATE obligation_settlements SET obligation_id=$2 WHERE id=$1', [row80, inv.ob])).rejects.toThrow(/settled through its document/);
    expect(await h.count('SELECT COUNT(*) n FROM obligation_settlements WHERE obligation_id=$1', [inv.ob])).toBe(0);
  });

  it('a replacement dated while the reversed payment was still effective is refused on every path; ledger and aging agree on every date', async () => {
    const co = await setup('window');
    const payer = await personalPayer(co);
    const inv = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '5000.00');
    const first = await payPosted(co, c, inv.doc, '1000.00', '2026-01-20');
    ok(await reverse(co, c, first.paymentId, '2026-02-10'), 200);
    // The first payment settles the whole payable from Jan 20 to Feb 9. A second one in that window (or before it) would leave the supplier 1,000 in debit on Jan 31.
    for (const date of ['2026-01-15', '2026-01-25', '2026-02-09']) {
      const viaCustody = await pay(co, c, inv.doc, '1000.00', date);
      expect([viaCustody.status, viaCustody.json.code], date).toEqual([409, 'CUSTODY_PAYMENT_OVERLAPS_REVERSED_PAYMENT']);
      const viaPersonal = await draftPersonal(co, payer.id, inv.ob, '1000.00', date);
      expect([viaPersonal.status, viaPersonal.json.code], date).toEqual([409, 'PERSONAL_PAYMENT_OVERLAPS_REVERSED_PAYMENT']);
      const viaBank = await bankPay(co, inv.doc, '1000.00', date);
      expect([viaBank.status, viaBank.json.code], date).toEqual([409, 'SETTLEMENT_OVERLAPS_REVERSED_PAYMENT']);
      await expect(insertCustody(co, c, inv, '0.01', date)).rejects.toThrow(/already settled on that date/);
      await expect(insertBank(co, inv.doc, '0.01', date)).rejects.toThrow(/already settled on that date/);
    }
    // from the reversal date on, the amount is free again for a mix of all three
    await payPosted(co, c, inv.doc, '400.00', '2026-02-10');
    const personal = await submittedPersonal(co, payer.id, inv.ob, '600.00', '2026-02-12');
    ok(await approvePersonal(co, personal), 200);
    await expect(insertApproved(personal, ['0.01'], '2026-01-25')).rejects.toThrow(/exceeds the outstanding obligation/);
    const expected: Array<[string, number]> = [['2026-01-19', 1000], ['2026-01-20', 0], ['2026-01-25', 0], ['2026-01-31', 0], ['2026-02-09', 0], ['2026-02-10', 600], ['2026-02-11', 600], ['2026-02-12', 0], ['2026-12-31', 0]];
    for (const [date, balance] of expected) expect([date, await ledgerPayable(co, date), await aging(co, date)]).toEqual([date, balance, balance]);
  });

  it('a partly settled window accepts exactly what was open on those dates; an approval reviewed after a reversal is checked on its own date', async () => {
    const co = await setup('window-part');
    const payer = await personalPayer(co);
    const inv = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '5000.00');
    const submitted = await submittedPersonal(co, payer.id, inv.ob, '700.00', '2026-01-25'); // consistent when submitted
    const first = await payPosted(co, c, inv.doc, '400.00', '2026-01-20');
    ok(await reverse(co, c, first.paymentId, '2026-02-10'), 200);
    const late = await approvePersonal(co, submitted);
    expect([late.status, late.json.code]).toEqual([409, 'PERSONAL_PAYMENT_OVERLAPS_REVERSED_PAYMENT']);
    await expect(h.q("UPDATE personal_payments SET status='approved' WHERE id=$1", [submitted])).rejects.toThrow(/already settled on that date/); // the database refuses it too
    expect((await pay(co, c, inv.doc, '600.01', '2026-01-25')).json.code).toBe('CUSTODY_PAYMENT_OVERLAPS_REVERSED_PAYMENT');
    await payPosted(co, c, inv.doc, '600.00', '2026-01-25');
    expect((await pay(co, c, inv.doc, '0.01', '2026-02-09')).json.code).toBe('CUSTODY_PAYMENT_OVERLAPS_REVERSED_PAYMENT');
    await payPosted(co, c, inv.doc, '400.00', '2026-02-10');
    for (const [date, balance] of [['2026-01-20', 600], ['2026-01-31', 0], ['2026-02-09', 0], ['2026-02-10', 0]] as Array<[string, number]>) expect([date, await ledgerPayable(co, date), await aging(co, date)]).toEqual([date, balance, balance]);
  });
});
