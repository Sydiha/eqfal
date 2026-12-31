import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-CUSTODY-001: financial-cycle acceptance for custody and for one bank transaction settling several obligations.
// Every expected figure below is computed from the scenario inputs in this file (plain arithmetic), never read back from the system under test.
// Existing suites already prove the guards one by one (custody-controls, bank-multi-allocation, final-operational-blockers, settlement-closed-year);
// this file only adds the missing end-to-end cycles: journals -> balances -> bank evidence -> statements -> monthly closing -> audit.
// Real HTTP + PostgreSQL, synthetic data, disposable DATABASE_URL only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('custody and multi-obligation settlement: financial cycle acceptance (PostgreSQL)', () => {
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

  describe('custody cycle', () => {
    // Inputs (all SAR): capital 100,000. Funding 5,000. Documents: A 1,150 (1,000 + 15% VAT 150), B 575 (500 + 75), C 1,200 (no VAT). The product allocates a whole document (amount must equal its total); the custody itself is partially spent.
    // Return of unused funds 2,000.
    const FUND = 5000; const A = 1150; const B = 575; const C_PART = 1200; const RETURNED = 2000; const CAPITAL = 100000;
    const SPENT = A + B + C_PART; // 2,925
    const OUTSTANDING = FUND - SPENT - RETURNED; // 75
    const EXPENSE = 1000 + 500 + C_PART; // 2,700 net of recoverable VAT
    const VAT_IN = 150 + 75;
    const BANK = CAPITAL - FUND + RETURNED; // 97,000

    it('issues, spends against documents (partially), returns unused funds and agrees with the ledger, statements, bank evidence and closing', async () => {
      const co = await setup('cyc');
      await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
      const out = await bankTx(co, '2026-01-15', `-${FUND}.00`);
      const created = ok(await req(co, 'POST', '/custodies', { bank_transaction_id: out, purpose: 'site expenses', recipient_user_id: co.holder.id }));
      const custody = created.custody.id as string;
      expect(ok(await req(co, 'GET', `/custodies/${custody}`), 200).remaining_amount).toBe(`${FUND}.00`);
      await journal(co, '2026-01-15', [[co.a.custody, `${FUND}.00`, '0'], [co.a.bank, '0', `${FUND}.00`]], { source_type: 'custody_funding', source_id: await matchOf(out, 'custody_funding') });

      const docs = { a: await expenseDoc(co, `${A}.00`, '2026-01-20'), b: await expenseDoc(co, `${B}.00`, '2026-01-22'), c: await expenseDoc(co, `${C_PART}.00`, '2026-01-25') };
      const alloc = async (document: string, amount: string, date: string, lines: Array<[string, string, string] | [string, string, string, string]>) => {
        const r = ok(await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: document, amount }));
        const allocationId = r.allocations.find((x: any) => x.document_id === document).id as string;
        await journal(co, date, lines, { source_type: 'custody_allocation', source_id: allocationId });
        return allocationId;
      };
      // VAT treatment: reviewed input VAT of the two taxable documents, none for the third (a document is posted only after its VAT review)
      const review = (document: string, date: string, taxable: string, vat: string, treatment = 'standard') => req(co, 'PUT', `/documents/${document}/vat-review`, vat === '0.00'
        ? { tax_date: date, treatment, taxable_amount: taxable, vat_amount: vat, review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: '0.00' }
        : { tax_date: date, treatment, taxable_amount: taxable, vat_amount: vat, review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: vat });
      ok(await review(docs.a, '2026-01-20', '1000.00', '150.00'), 200);
      ok(await review(docs.b, '2026-01-22', '500.00', '75.00'), 200);
      ok(await review(docs.c, '2026-01-25', `${C_PART}.00`, '0.00', 'out_of_scope'), 200);
      await alloc(docs.a, `${A}.00`, '2026-01-20', [[co.a.expense, '1000.00', '0'], [co.a.vatIn, '150.00', '0', 'VAT_INPUT'], [co.a.custody, '0', `${A}.00`]]);
      await alloc(docs.b, `${B}.00`, '2026-01-22', [[co.a.expense, '500.00', '0'], [co.a.vatIn, '75.00', '0', 'VAT_INPUT'], [co.a.custody, '0', `${B}.00`]]);
      const cAlloc = await alloc(docs.c, `${C_PART}.00`, '2026-01-25', [[co.a.expense, `${C_PART}.00`, '0'], [co.a.custody, '0', `${C_PART}.00`]]);

      const spare = await expenseDoc(co, '40.00', '2026-04-10');
      // supporting documents: charged documents are gone from the eligible list, an unrelated one stays
      const eligible = ok(await req(co, 'GET', `/custodies/${custody}/eligible-documents`), 200);
      const listed = JSON.stringify(eligible);
      expect(listed).toContain(spare);
      expect(listed).not.toContain(docs.c);
      expect(listed).not.toContain(docs.a);
      expect(listed).not.toContain(docs.b);

      const back = await bankTx(co, '2026-02-05', `${RETURNED}.00`);
      ok(await req(co, 'POST', `/custodies/${custody}/returns`, { bank_transaction_id: back }));
      await journal(co, '2026-02-05', [[co.a.bank, `${RETURNED}.00`, '0'], [co.a.custody, '0', `${RETURNED}.00`]], { source_type: 'custody_return', source_id: await matchOf(back, 'custody_return') });

      // The quarter's VAT report must agree with the ledger input VAT account.
      const q1 = ok(await req(co, 'POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' }));
      ok(await req(co, 'POST', `/vat-periods/${q1.id}/close`, {}), 200);
      const vatReport = ok(await req(co, 'GET', `/vat-periods/${q1.id}/report`), 200);
      expect(vatReport.totals).toMatchObject({ output_vat: 0, input_vat: VAT_IN, recoverable_input_vat: VAT_IN, non_recoverable_input_vat: 0, purchase_expense_total: SPENT });

      // expected (independent arithmetic) versus actual
      const detail = ok(await req(co, 'GET', `/custodies/${custody}`), 200);
      expect(detail.remaining_amount).toBe(`${OUTSTANDING}.00`);
      const rows = await tb(co);
      expect(rows.reduce((s, r) => s + num(r.debit_balance), 0)).toBe(rows.reduce((s, r) => s + num(r.credit_balance), 0));
      expect([bal(rows, co.a.bank), bal(rows, co.a.custody), bal(rows, co.a.expense), bal(rows, co.a.vatIn), bal(rows, co.a.capital)])
        .toEqual([BANK, OUTSTANDING, EXPENSE, VAT_IN, -CAPITAL]);
      expect(bal(rows, co.a.vatIn)).toBe(num(vatReport.totals.input_vat)); // ledger input VAT equals the VAT report
      expect(bal(rows, co.a.custody)).toBe(num(detail.remaining_amount)); // sub-ledger equals the control account
      const { pl, fp } = await statements(co);
      expect(pl.profit_or_loss).toBe(`${-EXPENSE}.00`);
      expect(num(fp.total_assets)).toBe(BANK + OUTSTANDING + VAT_IN); // 97,300
      expect(fp.accounting_equation.balanced).toBe(true);
      expect(num(fp.current_period_earnings)).toBe(-EXPENSE);

      // bank evidence: both bank rows are explained, nothing unresolved, no rejected evidence
      expect(await h.count(`SELECT COUNT(*) n FROM bank_transactions WHERE company_id=$1 AND reconciliation_status='unmatched'`, [co.id])).toBe(0);
      const preview = ok(await req(co, 'GET', `/bank-reconciliation/preview?bank_account_id=${co.bank}&period_end=2026-12-31`), 200);
      expect(preview.accounts[0].rejected_evidence ?? []).toEqual([]);

      // reversal of a spend: the posted journal protects the allocation until it is unwound
      const refused = await req(co, 'DELETE', `/custodies/${custody}/documents/${cAlloc}`);
      expect(refused.status, JSON.stringify(refused.json)).toBeGreaterThanOrEqual(400);
      expect(await h.count('SELECT COUNT(*) n FROM custody_document_allocations WHERE custody_id=$1', [custody])).toBe(3);

      // monthly closing: January and February close, then closed months refuse every custody write
      const jan = await closeMonth(co, 1);
      expect(jan.res.status, JSON.stringify(jan.res.json)).toBe(200);
      const feb = await closeMonth(co, 2);
      expect(feb.res.status, JSON.stringify(feb.res.json)).toBe(200);
      const lateDoc = await expenseDoc(co, '10.00', '2026-01-28');
      const lateBack = await bankTx(co, '2026-02-10', '10.00');
      const lateOut = await bankTx(co, '2026-02-11', '-10.00');
      const writes = [
        await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: lateDoc, amount: '10.00' }),
        await req(co, 'POST', `/custodies/${custody}/returns`, { bank_transaction_id: lateBack }),
        await req(co, 'POST', '/custodies', { bank_transaction_id: lateOut, purpose: 'late', recipient_user_id: co.holder.id }),
      ];
      for (const w of writes) expect([w.status, w.json.code], JSON.stringify(w.json)).toEqual([409, 'ACCOUNTING_PERIOD_CLOSED']);
      expect(await h.count('SELECT COUNT(*) n FROM custody_document_allocations WHERE custody_id=$1', [custody])).toBe(3);

      // audit trail: every business step left a record
      const actions = await auditActions(co);
      for (const needle of ['custody', 'journal.post', 'monthly']) expect(actions.some((x) => x.includes(needle)), `${needle} in ${actions.join(',')}`).toBe(true);
    });

    it('refuses over-allocation, double use of a document, over-return, foreign data and wrong-direction bank rows', async () => {
      const co = await setup('cyc-neg');
      const other = await setup('cyc-neg2');
      const out = await bankTx(co, '2026-01-15', '-1000.00');
      const custody = ok(await req(co, 'POST', '/custodies', { bank_transaction_id: out, purpose: 'ops', recipient_user_id: co.holder.id })).custody.id as string;
      const doc = await expenseDoc(co, '800.00', '2026-01-20');
      expect((await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: doc, amount: '800.01' })).status).toBe(409); // above the document total
      expect((await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: doc, amount: '600.00' })).status).toBe(409); // a document is allocated whole
      ok(await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: doc, amount: '800.00' }));
      expect((await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: doc, amount: '800.00' })).status).toBe(409); // the same document twice
      const big = await expenseDoc(co, '300.00', '2026-01-21');
      expect((await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: big, amount: '300.00' })).status).toBe(409); // above the custody remainder (1000 - 800)
      const wrongWay = await bankTx(co, '2026-01-22', '-100.00'); // an outgoing row cannot be a return
      expect((await req(co, 'POST', `/custodies/${custody}/returns`, { bank_transaction_id: wrongWay })).status).toBeGreaterThanOrEqual(400);
      const tooMuch = await bankTx(co, '2026-01-23', '200.01');
      expect((await req(co, 'POST', `/custodies/${custody}/returns`, { bank_transaction_id: tooMuch })).status).toBeGreaterThanOrEqual(400);
      const incoming = await bankTx(co, '2026-01-24', '50.00'); // an incoming row cannot fund a custody
      expect((await req(co, 'POST', '/custodies', { bank_transaction_id: incoming, purpose: 'x', recipient_user_id: co.holder.id })).status).toBeGreaterThanOrEqual(400);
      // another company can neither see nor touch this custody, its documents or its bank rows
      expect((await req(other, 'GET', `/custodies/${custody}`)).status).toBe(404);
      expect((await req(other, 'POST', `/custodies/${custody}/documents`, { document_id: doc, amount: '1.00' })).status).toBe(404);
      const foreignDoc = await expenseDoc(other, '10.00', '2026-01-20');
      expect((await req(co, 'POST', `/custodies/${custody}/documents`, { document_id: foreignDoc, amount: '1.00' })).status).toBeGreaterThanOrEqual(400);
      expect(await h.count('SELECT COALESCE(SUM(amount),0) n FROM custody_document_allocations WHERE custody_id=$1', [custody])).toBe(800);
    });
  });

  describe('one bank transaction settling several obligations', () => {
    // Payables to one supplier: P1 1,150, P2 2,000, P3 3,000. Receivables from one customer: R1 3,000, R2 2,000.
    // Payments: tx1 -2,150 = P1 1,150 (full) + P2 1,000 (partial); tx2 -1,000 = P2 remainder 1,000 (full).
    // Receipt: tx3 +4,000 = R1 2,500 + R2 1,500 (both partial).
    const P = { p1: 1150, p2: 2000, p3: 3000 }; const R = { r1: 3000, r2: 2000 }; const CAPITAL = 100000;
    const PAID = 2150 + 1000; const RECEIVED = 4000;
    const AP_LEFT = P.p1 + P.p2 + P.p3 - PAID; // 3,000 (P3 untouched)
    const AR_LEFT = R.r1 + R.r2 - RECEIVED; // 1,000 (R1 500 + R2 500)
    const BANK = CAPITAL - PAID + RECEIVED; // 100,850

    const obligation = async (co: Co, direction: 'payable' | 'receivable', amount: string, date: string, counterparty: string) =>
      ok(await req(co, 'POST', '/obligations', { direction, counterparty_id: counterparty, original_amount: amount, recognized_on: date, verification_status: 'confirmed', source_type: 'manual' })).id as string;
    const batch = (co: Co, tx: string, rows: Array<[string, string]>) => req(co, 'POST', '/obligations/bank-settlements', { bank_transaction_id: tx, allocations: rows.map(([obligation_id, amount]) => ({ obligation_id, amount })) });
    async function postSettlementJournals(co: Co, settlements: Array<{ id: string }>) {
      for (const s of settlements) {
        const j = ok(await req(co, 'POST', `/accounting/obligation-settlements/${s.id}/journal`, {}));
        ok(await req(co, 'POST', `/journals/${j.id}/post`, {}), 200);
      }
    }

    it('settles payables and receivables in batches with partial amounts and agrees with balances, statements, bank evidence and closing', async () => {
      const co = await setup('multi');
      await journal(co, '2026-01-01', [[co.a.bank, String(CAPITAL), '0'], [co.a.capital, '0', String(CAPITAL)]]);
      const p1 = await obligation(co, 'payable', `${P.p1}.00`, '2026-01-10', co.supplier);
      await journal(co, '2026-01-10', [[co.a.expense, `${P.p1}.00`, '0'], [co.a.ap, '0', `${P.p1}.00`]], { source_type: 'obligation', source_id: p1 });
      const p2 = await obligation(co, 'payable', `${P.p2}.00`, '2026-01-11', co.supplier);
      await journal(co, '2026-01-11', [[co.a.expense, `${P.p2}.00`, '0'], [co.a.ap, '0', `${P.p2}.00`]], { source_type: 'obligation', source_id: p2 });
      const p3 = await obligation(co, 'payable', `${P.p3}.00`, '2026-01-12', co.supplier);
      await journal(co, '2026-01-12', [[co.a.expense, `${P.p3}.00`, '0'], [co.a.ap, '0', `${P.p3}.00`]], { source_type: 'obligation', source_id: p3 });
      const r1 = await obligation(co, 'receivable', `${R.r1}.00`, '2026-01-13', co.customer);
      await journal(co, '2026-01-13', [[co.a.ar, `${R.r1}.00`, '0'], [co.a.revenue, '0', `${R.r1}.00`]], { source_type: 'obligation', source_id: r1 });
      const r2 = await obligation(co, 'receivable', `${R.r2}.00`, '2026-01-14', co.customer);
      await journal(co, '2026-01-14', [[co.a.ar, `${R.r2}.00`, '0'], [co.a.revenue, '0', `${R.r2}.00`]], { source_type: 'obligation', source_id: r2 });

      const tx1 = await bankTx(co, '2026-01-20', '-2150.00');
      const tx2 = await bankTx(co, '2026-01-25', '-1000.00');
      const tx3 = await bankTx(co, '2026-01-28', '4000.00');
      const s1 = ok(await batch(co, tx1, [[p1, '1150.00'], [p2, '1000.00']])).settlements;
      const s2 = ok(await batch(co, tx2, [[p2, '1000.00']])).settlements;
      const s3 = ok(await batch(co, tx3, [[r1, '2500.00'], [r2, '1500.00']])).settlements;
      await postSettlementJournals(co, [...s1, ...s2, ...s3]);

      // outstanding balances: expected from the inputs, actual from the obligations list
      const list = ok(await req(co, 'GET', '/obligations'), 200).obligations;
      const state = (id: string) => list.find((x: any) => x.id === id);
      expect(state(p1)).toMatchObject({ state: 'settled', remaining_amount: '0.00' });
      expect(state(p2)).toMatchObject({ state: 'settled', remaining_amount: '0.00' });
      expect(state(p3)).toMatchObject({ remaining_amount: `${P.p3}.00` });
      expect(state(r1)).toMatchObject({ state: 'partial', remaining_amount: '500.00' });
      expect(state(r2)).toMatchObject({ state: 'partial', remaining_amount: '500.00' });
      const rows = await tb(co);
      expect(rows.reduce((s, r) => s + num(r.debit_balance), 0)).toBe(rows.reduce((s, r) => s + num(r.credit_balance), 0));
      expect(-bal(rows, co.a.ap)).toBe(AP_LEFT);
      expect(bal(rows, co.a.ar)).toBe(AR_LEFT);
      expect(bal(rows, co.a.bank)).toBe(BANK);
            // sub-ledger equals the control accounts
      expect(list.filter((x: any) => x.direction === 'payable').reduce((s: number, x: any) => s + num(x.remaining_amount), 0)).toBe(AP_LEFT);
      expect(list.filter((x: any) => x.direction === 'receivable').reduce((s: number, x: any) => s + num(x.remaining_amount), 0)).toBe(AR_LEFT);

      // statements: revenue 5,000, expenses 1,150 + 2,000 + 3,000 = 6,150 -> loss 1,150; assets = 100,850 + 1,000
      const { pl, fp } = await statements(co);
      expect(pl.profit_or_loss).toBe('-1150.00');
      expect(num(fp.total_assets)).toBe(BANK + AR_LEFT);
      expect(fp.accounting_equation.balanced).toBe(true);

      // bank evidence: one row, several settlements, still one explained transaction; each row resolved
      expect(await h.count("SELECT COUNT(*) n FROM bank_transactions t WHERE t.company_id=$1 AND t.id=$2", [co.id, tx1])).toBe(1);
      expect(await h.count('SELECT COUNT(*) n FROM obligation_settlements WHERE bank_transaction_id=$1', [tx1])).toBe(2);
      expect(await h.count('SELECT SUM(amount) n FROM obligation_settlements WHERE bank_transaction_id=$1', [tx1])).toBe(2150);
      const txs = ok(await req(co, 'GET', '/bank-transactions'), 200).transactions;
      for (const id of [tx1, tx2, tx3]) expect(txs.find((t: any) => t.id === id).obligation_settlements.length).toBeGreaterThan(0);
      const preview = ok(await req(co, 'GET', `/bank-reconciliation/preview?bank_account_id=${co.bank}&period_end=2026-12-31`), 200);
      expect(preview.accounts[0].rejected_evidence ?? []).toEqual([]);

      // monthly closing succeeds once everything is posted, then closed months refuse settlement changes and new batches
      const jan = await closeMonth(co, 1);
      expect(jan.res.status, JSON.stringify(jan.res.json)).toBe(200);
      const lateTx = await bankTx(co, '2026-01-30', '-3000.00');
      const late = await batch(co, lateTx, [[p3, '3000.00']]);
      expect([late.status, late.json.code], JSON.stringify(late.json)).toEqual([409, 'ACCOUNTING_PERIOD_CLOSED']);
      const unwind = await req(co, 'DELETE', `/obligations/${p2}/settlements/${s2[0].id}`, { reason: 'wrong' });
      expect(unwind.status, JSON.stringify(unwind.json)).toBeGreaterThanOrEqual(400);
      expect(await h.count('SELECT COUNT(*) n FROM obligation_settlements WHERE company_id=$1', [co.id])).toBe(5);

      const actions = await auditActions(co);
      expect(actions.some((x) => x.includes('settle')), actions.join(',')).toBe(true);
      expect(actions.some((x) => x.includes('journal.post'))).toBe(true);
    });

    it('refuses invalid direction, counterparty, duplicate, foreign and excess combinations without writing anything', async () => {
      const co = await setup('multi-neg');
      const other = await setup('multi-neg2');
      const pay = await obligation(co, 'payable', '1000.00', '2026-01-10', co.supplier);
      const pay2 = await obligation(co, 'payable', '500.00', '2026-01-10', co.otherSupplier);
      const rec = await obligation(co, 'receivable', '1000.00', '2026-01-10', co.customer);
      const foreign = await obligation(other, 'payable', '500.00', '2026-01-10', other.supplier);
      const outTx = await bankTx(co, '2026-01-20', '-1500.00');
      const inTx = await bankTx(co, '2026-01-21', '1500.00');
      const codes = async (r: Promise<{ status: number; json: any }>) => { const x = await r; return [x.status, x.json.code]; };
      // receivable paid from an outgoing row, payable paid from an incoming row
      expect((await batch(co, outTx, [[rec, '1000.00'], [pay, '500.00']])).status).toBeGreaterThanOrEqual(400);
      expect((await batch(co, inTx, [[pay, '1000.00'], [rec, '500.00']])).status).toBeGreaterThanOrEqual(400);
      expect((await batch(co, inTx, [[pay, '1500.00']])).status).toBeGreaterThanOrEqual(400);
      expect(await codes(batch(co, outTx, [[pay, '1000.00'], [pay2, '500.00']]))).toEqual([409, 'OBLIGATION_SETTLEMENT_COUNTERPARTY_MISMATCH']);
      expect((await batch(co, outTx, [[pay, '750.00'], [pay, '750.00']])).status).toBe(400);
      expect((await batch(co, outTx, [[pay, '1000.00'], [foreign, '500.00']])).status).toBe(404);
      expect(await codes(batch(co, outTx, [[pay, '1000.01'], [pay, '499.99']]))).not.toEqual([201, undefined]);
      // another company cannot use this company's bank row or obligations
      expect((await batch(other, outTx, [[foreign, '500.00']])).status).toBeGreaterThanOrEqual(400);
      expect((await batch(other, await bankTx(other, '2026-01-20', '-500.00'), [[pay, '500.00']])).status).toBe(404);
      expect(await h.count('SELECT COUNT(*) n FROM obligation_settlements WHERE company_id IN ($1,$2)', [co.id, other.id])).toBe(0);
      // a settled payable cannot be settled again through a second bank row
      const exact = await bankTx(co, '2026-01-22', '-1000.00');
      ok(await batch(co, exact, [[pay, '1000.00']]));
      const again = await bankTx(co, '2026-01-23', '-1000.00');
      expect(await codes(batch(co, again, [[pay, '1000.00']]))).toEqual([409, 'OBLIGATION_SETTLEMENT_EXCEEDS_REMAINING']);
      expect(await h.count('SELECT COUNT(*) n FROM obligation_settlements WHERE company_id=$1', [co.id])).toBe(1);
    });
  });
});
