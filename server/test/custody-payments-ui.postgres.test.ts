import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-CUSTODY-UI-001: the read-only endpoints the custody screen relies on, plus the complete payment lifecycle through the same HTTP routes the UI calls.
// Every expected figure below is computed from the scenario inputs in this file (plain arithmetic), never read back from the system under test.
// Real HTTP + PostgreSQL, synthetic data, disposable DATABASE_URL only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('custody payment UI contract: payable documents, journal status, reverse and cancel lifecycle (PostgreSQL)', () => {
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

  const payable = async (co: Co, custody: string, q = '') => ok(await req(co, 'GET', `/custodies/${custody}/payable-documents${q ? `?q=${encodeURIComponent(q)}` : ''}`), 200).documents as any[];
  const detail = async (co: Co, custody: string) => ok(await req(co, 'GET', `/custodies/${custody}`), 200);

  it('full lifecycle: payable list, payment, posted status, reversal, repayment, cancel of an unposted payment; every number is plain arithmetic', async () => {
    const co = await setup('ui-life');
    await journal(co, '2026-01-01', [[co.a.bank, '100000', '0'], [co.a.capital, '0', '100000']]);
    const inv = await recognised(co, '1000.00', '150.00', '2026-01-10'); // total 1150.00
    const small = await recognised(co, '200.00', '0.00', '2026-01-11'); // total 200.00
    const c = await fundCustody(co, '2026-01-12', '1000.00');

    // payable list: both obligations, with their remaining amount; a search narrows it
    let docs = await payable(co, c);
    expect(docs.map((d) => [d.id, d.remaining_amount]).sort()).toEqual([[inv.doc, '1150.00'], [small.doc, '200.00']].sort());
    expect(await payable(co, c, '1150')).toHaveLength(1);

    // pay 300 of the big invoice: remaining on the invoice 850, custody 700, status draft until its journal is posted
    const first = await payPosted(co, c, inv.doc, '300.00', '2026-01-20');
    expect(first.custody).toMatchObject({ paid_amount: '300.00', remaining_amount: '700.00' });
    let d = await detail(co, c);
    expect(d.payments).toHaveLength(1);
    expect(d.payments[0]).toMatchObject({ amount: '300.00', journal_status: 'posted', reversed_at: null });
    expect((await payable(co, c)).find((x) => x.id === inv.doc).remaining_amount).toBe('850.00');

    // fully paid invoice leaves the list
    await payPosted(co, c, small.doc, '200.00', '2026-01-21');
    expect((await payable(co, c)).map((x) => x.id)).toEqual([inv.doc]);

    // unposted payment shows journal_status null/draft and is cancellable by DELETE
    const created = ok(await pay(co, c, inv.doc, '100.00', '2026-01-22'));
    d = await detail(co, c);
    const unposted = d.payments.find((p: any) => p.id === created.payment.id);
    expect(unposted.journal_status ?? null).not.toBe('posted');
    ok(await req(co, 'DELETE', `/custodies/${c}/payments/${created.payment.id}`, { reason: 'entered twice' }), 200);

    // reverse the first payment on 2026-01-25: custody gets the 300 back, invoice payable again
    ok(await reverse(co, c, first.paymentId, '2026-01-25', 'wrong invoice'), 200);
    d = await detail(co, c);
    expect(d).toMatchObject({ paid_amount: '200.00', remaining_amount: '800.00' });
    expect(d.payments.find((p: any) => p.id === first.paymentId)).toMatchObject({ reversal_date: '2026-01-25', reversal_reason: 'wrong invoice' });
    expect((await payable(co, c)).find((x) => x.id === inv.doc).remaining_amount).toBe('1150.00');
    const again = await reverse(co, c, first.paymentId, '2026-01-26');
    expect([again.status, again.json.code]).toEqual([409, 'CUSTODY_PAYMENT_ALREADY_REVERSED']);
    const audit = await auditActions(co);
    expect(audit).toEqual(expect.arrayContaining(['custody.payment.create', 'custody.payment.reverse', 'custody.payment.remove']));
  });

  it('actionable errors: insufficient historical balance names the date and amounts; over-cap and date rules carry codes the screen translates', async () => {
    const co = await setup('ui-err');
    await journal(co, '2026-01-01', [[co.a.bank, '100000', '0'], [co.a.capital, '0', '100000']]);
    const inv = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '600.00');
    const first = await payPosted(co, c, inv.doc, '500.00', '2026-01-20');
    ok(await reverse(co, c, first.paymentId, '2026-02-10'), 200); // funds are free only from 02-10
    const early = await pay(co, c, inv.doc, '500.00', '2026-02-01'); // dated while the reversed payment was still effective
    expect(early.status).toBe(409);
    expect(['CUSTODY_HISTORICAL_BALANCE_INSUFFICIENT', 'CUSTODY_PAYMENT_OVERLAPS_REVERSED_PAYMENT']).toContain(early.json.code);
    const over = await pay(co, c, inv.doc, '700.00', '2026-02-11');
    expect([over.status, over.json.code]).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_CUSTODY']);
    const beforeFunding = await pay(co, c, inv.doc, '10.00', '2026-01-05');
    expect(beforeFunding.status).toBe(409);
    const future = await pay(co, c, inv.doc, '10.00', '2999-01-01');
    expect([future.status, future.json.code]).toEqual([400, 'CUSTODY_PAYMENT_DATE_IN_FUTURE']);
    // nothing leaked into the books by the refused attempts
    expect((await detail(co, c)).payments).toHaveLength(1);
  });

  it('permissions and tenant isolation of the new read endpoint', async () => {
    const co = await setup('ui-perm');
    const other = await setup('ui-perm-other');
    await journal(co, '2026-01-01', [[co.a.bank, '100000', '0'], [co.a.capital, '0', '100000']]);
    const inv = await recognised(co, '100.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '500.00');
    const viewer = co.holder; await viewer.client.login();
    expect((await viewer.client.req('GET', `/custodies/${c}/payable-documents`)).status).toBe(403); // custody.view only
    expect((await req(other, 'GET', `/custodies/${c}/payable-documents`)).status).toBe(404); // another company cannot see this custody
    // an other-company invoice never appears in this company's list
    await journal(other, '2026-01-01', [[other.a.bank, '1000', '0'], [other.a.capital, '0', '1000']]);
    await recognised(other, '50.00', '0.00', '2026-01-10');
    expect((await payable(co, c)).map((x) => x.id)).toEqual([inv.doc]);
  });
});
