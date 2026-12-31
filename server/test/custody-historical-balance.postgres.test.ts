import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-CUSTODY-003: the custody balance must be sufficient on every accounting date (migration 149), through the services AND through direct SQL.
// Every expected figure below is computed from the scenario inputs in this file (plain arithmetic), never read back from the system under test.
// Real HTTP + PostgreSQL, synthetic data, disposable DATABASE_URL only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('EQFAL-CUSTODY-003 historical custody balance (PostgreSQL)', () => {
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



  const CODE = 'CUSTODY_HISTORICAL_BALANCE_INSUFFICIENT';
  /** Cumulative custody-account balance per journal date, computed ONLY from posted journal lines (independent of the rule under test). */
  async function ledger(co: Co) {
    const rows = await h.q<{ d: string; net: string }>(
      `SELECT j.accounting_date::text d, SUM(l.debit-l.credit)::text net FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id
        WHERE l.company_id=$1 AND l.account_id=$2 AND j.status='posted' GROUP BY j.accounting_date ORDER BY j.accounting_date`, [co.id, co.a.custody]);
    let run = 0; return rows.map((r) => ({ date: r.d, balance: (run += num(r.net)) }));
  }
  const balances = async (co: Co) => (await ledger(co)).map((x) => [x.date, x.balance]);
  /** The ledger never goes negative AND the database's own movement model equals the ledger on every journal date. */
  async function verifyHistory(co: Co, custody: string) {
    const series = await ledger(co);
    for (const p of series) expect(p.balance, `ledger ${p.date}`).toBeGreaterThanOrEqual(0);
    for (const p of series) {
      const model = num((await h.q<{ b: string }>('SELECT COALESCE(SUM(delta),0)::text b FROM custody_balance_events($1,$2) WHERE on_date<=$3', [custody, co.id, p.date]))[0]!.b);
      expect(model, `model vs ledger ${p.date}`).toBe(p.balance);
    }
    expect((await h.q<{ d: string | null }>('SELECT custody_first_negative_date($1,$2)::text d', [custody, co.id]))[0]!.d).toBeNull();
  }
  async function postReturn(co: Co, custody: string, date: string, amount: string) {
    const tx = await bankTx(co, date, amount);
    const res = await req(co, 'POST', `/custodies/${custody}/returns`, { bank_transaction_id: tx });
    if (res.status === 201) await journal(co, date, [[co.a.bank, amount, '0'], [co.a.custody, '0', amount]], { source_type: 'custody_return', source_id: await matchOf(tx, 'custody_return') });
    return { res, tx };
  }
  const rawPayment = (co: Co, custody: string, inv: { doc: string; ob: string }, amount: string, date: string) => h.q(
    'INSERT INTO custody_obligation_payments(company_id,custody_id,document_id,obligation_id,amount,payment_date,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7)', [co.id, custody, inv.doc, inv.ob, amount, date, co.owner.id]);
  /** Recreates a row written before migration 149 (triggers skipped for this one insert, in its own transaction). */
  async function legacyDefectPayment(co: Co, custody: string, inv: { doc: string; ob: string }, amount: string, date: string) {
    const client = await h.db.connect();
    try {
      await client.query('BEGIN'); await client.query('SET LOCAL session_replication_role = replica');
      await client.query('INSERT INTO custody_obligation_payments(company_id,custody_id,document_id,obligation_id,amount,payment_date,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7)', [co.id, custody, inv.doc, inv.ob, amount, date, co.owner.id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  const refused = (r: { status: number; json: any }) => [r.status, r.json.code];

  it('R1: a payment dated before the reversal of the payment it replaces is refused on every date before the reversal; the reversal date itself is allowed', async () => {
    const co = await setup('h1');
    const A = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const B = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    const pa = await payPosted(co, c, A.doc, '1000.00', '2026-01-20');
    ok(await reverse(co, c, pa.paymentId, '2026-02-10'), 200);
    for (const date of ['2026-01-20', '2026-02-01', '2026-02-09']) expect(refused(await pay(co, c, B.doc, '1000.00', date)), date).toEqual([409, CODE]);
    await expect(rawPayment(co, c, B, '1000.00', '2026-02-01')).rejects.toThrow(/custody balance would be negative/);
    expect(await h.count('SELECT COUNT(*) n FROM custody_obligation_payments WHERE custody_id=$1', [c])).toBe(1);
    // the reversal date: +1000 (reversal) and -1000 (payment) net to zero at the end of that day
    const pb = await payPosted(co, c, B.doc, '1000.00', '2026-02-10');
    expect(pb.paymentId).toBeTruthy();
    // independent arithmetic: Jan 12 +1000 -> 1000; Jan 20 -1000 -> 0; Feb 10 +1000 -1000 -> 0
    expect(await balances(co)).toEqual([['2026-01-12', 1000], ['2026-01-20', 0], ['2026-02-10', 0]]);
    await verifyHistory(co, c);
  });

  it('R2: a bank return dated before a reversal is refused; on the reversal date it is allowed', async () => {
    const co = await setup('h2');
    const A = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    const pa = await payPosted(co, c, A.doc, '1000.00', '2026-01-20');
    ok(await reverse(co, c, pa.paymentId, '2026-02-10'), 200);
    const early = await bankTx(co, '2026-02-01', '1000.00');
    expect(refused(await req(co, 'POST', `/custodies/${c}/returns`, { bank_transaction_id: early }))).toEqual([409, CODE]);
    await expect(h.q("INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,document_id,custody_id,match_type,matched_by_user_id) VALUES($1,$2,NULL,$3,'custody_return',$4)", [co.id, early, c, co.owner.id])).rejects.toThrow(/custody balance would be negative/);
    expect((await postReturn(co, c, '2026-02-10', '1000.00')).res.status).toBe(201);
    expect(await balances(co)).toEqual([['2026-01-12', 1000], ['2026-01-20', 0], ['2026-02-10', 0]]);
    await verifyHistory(co, c);
  });

  it('partial amounts: each date is checked against the lowest balance from that date on (independent arithmetic)', async () => {
    const co = await setup('h3');
    const A = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const B = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const C = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    const pa = await payPosted(co, c, A.doc, '600.00', '2026-01-20'); // 400
    await payPosted(co, c, B.doc, '300.00', '2026-01-25');            // 100
    ok(await reverse(co, c, pa.paymentId, '2026-02-10'), 200);        // 700 from Feb 10
    // Feb 5: 1000-600-300 = 100
    expect(refused(await pay(co, c, C.doc, '100.01', '2026-02-05'))).toEqual([409, CODE]);
    const c1 = await payPosted(co, c, C.doc, '100.00', '2026-02-05'); // 0 on Feb 5; Feb 10: 600
    expect(c1.paymentId).toBeTruthy();
    expect(refused(await pay(co, c, C.doc, '600.01', '2026-02-10'))).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_CUSTODY']); // beyond even the current balance
    await payPosted(co, c, C.doc, '600.00', '2026-02-10');            // 0
    expect(await balances(co)).toEqual([['2026-01-12', 1000], ['2026-01-20', 400], ['2026-01-25', 100], ['2026-02-05', 0], ['2026-02-10', 0]]);
    await verifyHistory(co, c);
  });

  it('a backdated payment is checked against LATER movements, not only the current balance', async () => {
    const co = await setup('h4');
    const A = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const B = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    const pa = await payPosted(co, c, A.doc, '800.00', '2026-01-20');
    ok(await reverse(co, c, pa.paymentId, '2026-01-30'), 200);
    expect(refused(await pay(co, c, B.doc, '700.00', '2026-01-25'))).toEqual([409, CODE]);   // Jan 25: 1000-800 = 200
    expect(refused(await pay(co, c, B.doc, '200.01', '2026-01-25'))).toEqual([409, CODE]);
    await payPosted(co, c, B.doc, '200.00', '2026-01-25');                                    // 0 on Jan 25; Jan 30: +800
    // a payment backdated before an existing LATER payment must leave that later payment covered
    const C = await recognised(co, '1000.00', '0.00', '2026-01-10');
    await payPosted(co, c, C.doc, '800.00', '2026-02-01');                                    // 0 again
    expect(refused(await pay(co, c, C.doc, '0.01', '2026-01-28'))[0]).toBe(409);               // nothing is left on any date
    expect(await balances(co)).toEqual([['2026-01-12', 1000], ['2026-01-20', 200], ['2026-01-25', 0], ['2026-01-30', 800], ['2026-02-01', 0]]);
    await verifyHistory(co, c);
  });

  it('before the funding: payment, return and legacy allocation are refused; an older invoice is still payable with a later payment date', async () => {
    const co = await setup('h5');
    const old = await recognised(co, '400.00', '0.00', '2026-01-02'); // invoice older than the custody
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    expect(refused(await pay(co, c, old.doc, '400.00', '2026-01-05')).slice(0, 1)).toEqual([409]);
    const early = await bankTx(co, '2026-01-05', '300.00');
    expect(refused(await req(co, 'POST', `/custodies/${c}/returns`, { bank_transaction_id: early }))).toEqual([409, CODE]);
    const oldDoc = await expenseDoc(co, '200.00', '2026-01-02');
    expect(refused(await req(co, 'POST', `/custodies/${c}/documents`, { document_id: oldDoc, amount: '200.00' }))).toEqual([409, CODE]);
    await expect(h.q('INSERT INTO custody_document_allocations(company_id,custody_id,document_id,amount,created_by_user_id) VALUES($1,$2,$3,200,$4)', [co.id, c, oldDoc, co.owner.id])).rejects.toThrow(/custody balance would be negative/);
    // the obligation path pays the old invoice with a valid later payment date
    const paid = await payPosted(co, c, old.doc, '400.00', '2026-01-20');
    expect(paid.paymentId).toBeTruthy();
    // legacy allocation of a document dated after the funding stays possible (and exact total, as before)
    const ok1 = await expenseDoc(co, '200.00', '2026-01-15');
    ok(await req(co, 'POST', `/custodies/${c}/documents`, { document_id: ok1, amount: '200.00' }), 201);
    expect(await h.count('SELECT COUNT(*) n FROM custody_document_allocations WHERE custody_id=$1', [c])).toBe(1);
  });

  it('a document without a date can neither be allocated nor lose its date later', async () => {
    const co = await setup('h6');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    const undated = await expenseDoc(co, '100.00', null as any);
    expect((await req(co, 'POST', `/custodies/${c}/documents`, { document_id: undated, amount: '100.00' })).json.code).toBe('CUSTODY_ALLOCATION_DOCUMENT_DATE_REQUIRED');
    await expect(h.q('INSERT INTO custody_document_allocations(company_id,custody_id,document_id,amount,created_by_user_id) VALUES($1,$2,$3,100,$4)', [co.id, c, undated, co.owner.id])).rejects.toThrow(/document date/);
    const dated = await expenseDoc(co, '100.00', '2026-01-15');
    ok(await req(co, 'POST', `/custodies/${c}/documents`, { document_id: dated, amount: '100.00' }), 201);
    await expect(h.q('UPDATE documents SET document_date=NULL WHERE id=$1', [dated])).rejects.toThrow(/must keep its document date/);
    await expect(h.q("UPDATE documents SET document_date='2026-01-05' WHERE id=$1", [dated])).rejects.toThrow(/custody balance would be negative/);
    await h.q("UPDATE documents SET document_date='2026-01-20' WHERE id=$1", [dated]); // a later date only releases the balance earlier: allowed
    // the picker never offers an undated document
    const eligible = ok(await req(co, 'GET', `/custodies/${c}/eligible-documents`), 200).documents as any[];
    expect(eligible.some((d) => d.id === undated)).toBe(false);
  });

  it('database-level bypasses are refused: funding, return and allocation changes, deletes, link changes, journal and reversal dates', async () => {
    const co = await setup('h7');
    const A = await recognised(co, '500.00', '0.00', '2026-01-10');
    // custody funded without a journal so that the bank transaction stays editable
    const fundTx = await bankTx(co, '2026-01-12', '-1000.00');
    const c = ok(await req(co, 'POST', '/custodies', { bank_transaction_id: fundTx, purpose: 'site', recipient_user_id: co.holder.id })).custody.id as string;
    const pay1 = ok(await pay(co, c, A.doc, '500.00', '2026-01-20')).payment.id as string; // unposted payment
    // funding cannot change or disappear while a payment depends on it
    await expect(h.q("UPDATE bank_transactions SET transaction_date='2026-01-25' WHERE id=$1", [fundTx])).rejects.toThrow(/cannot change while/);
    await expect(h.q('UPDATE bank_transactions SET amount=-100 WHERE id=$1', [fundTx])).rejects.toThrow(/cannot change while/);
    await expect(h.q("DELETE FROM bank_transaction_matches WHERE bank_transaction_id=$1", [fundTx])).rejects.toThrow(/cannot be removed while/);
    await expect(h.q("DELETE FROM bank_transactions WHERE id=$1", [fundTx])).rejects.toThrow();
    // a custody link cannot be re-pointed
    const other = await fundCustody(co, '2026-01-13', '10.00');
    await expect(h.q("UPDATE bank_transaction_matches SET custody_id=$2 WHERE bank_transaction_id=$1", [fundTx, other])).rejects.toThrow(/cannot be changed/);
    // an unposted return: its date and amount cannot be pushed to a date that overdraws the custody
    const ret = await bankTx(co, '2026-02-01', '400.00');
    ok(await req(co, 'POST', `/custodies/${c}/returns`, { bank_transaction_id: ret }), 201);
    await expect(h.q("UPDATE bank_transactions SET transaction_date='2026-01-05' WHERE id=$1", [ret])).rejects.toThrow(/custody balance would be negative/);
    await expect(h.q('UPDATE bank_transactions SET amount=600 WHERE id=$1', [ret])).rejects.toThrow(/custody balance would be negative/);
    // journals carry the date of their source
    await expect(journal(co, '2026-01-21', [[co.a.ap, '500.00', '0'], [co.a.custody, '0', '500.00']], { source_type: 'custody_payment', source_id: pay1 })).rejects.toThrow();
    // legacy allocation: a raw change of its amount is checked against the balance on its document date and later
    const d = await expenseDoc(co, '100.00', '2026-01-15');
    ok(await req(co, 'POST', `/custodies/${c}/documents`, { document_id: d, amount: '100.00' }), 201);
    await expect(h.q('UPDATE custody_document_allocations SET amount=200 WHERE document_id=$1', [d])).rejects.toThrow(/custody balance would be negative/);
    await expect(h.q('UPDATE custody_document_allocations SET custody_id=$2 WHERE document_id=$1', [d, other])).rejects.toThrow(/cannot move/);
    await h.q('UPDATE custody_document_allocations SET amount=50 WHERE document_id=$1', [d]); // lowering an outflow is never blocked
  });

  it('a custody that is already negative on some date is only reported, never blocked from corrective actions', async () => {
    const co = await setup('h8');
    const A = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const B = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    const pa = await payPosted(co, c, A.doc, '1000.00', '2026-01-20');
    ok(await reverse(co, c, pa.paymentId, '2026-02-10'), 200);
    // recreate the historical defect the way old data has it: the new guard is switched off for this one insert
    await legacyDefectPayment(co, c, B, '1000.00', '2026-02-01');
    const bad = (await h.q<{ id: string }>('SELECT id FROM custody_obligation_payments WHERE custody_id=$1 AND reversed_at IS NULL', [c]))[0]!.id;
    expect((await h.q<{ d: string }>('SELECT custody_first_negative_date($1,$2)::text d', [c, co.id]))[0]!.d).toBe('2026-02-01');
    expect(await h.count('SELECT COUNT(*) n FROM custody_advances WHERE company_id=$1 AND custody_first_negative_date(id,company_id) IS NOT NULL', [co.id])).toBe(1);
    // corrective actions still work: cancel the unposted payment (draft journal absent)
    const del = await req(co, 'DELETE', `/custodies/${c}/payments/${bad}`, { reason: 'fix' });
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    expect((await h.q<{ d: string | null }>('SELECT custody_first_negative_date($1,$2)::text d', [c, co.id]))[0]!.d).toBeNull();
    // and a further movement that would deepen a negative history is still refused
    await legacyDefectPayment(co, c, B, '1000.00', '2026-02-01');
    const C = await recognised(co, '10.00', '0.00', '2026-01-10');
    expect(refused(await pay(co, c, C.doc, '10.00', '2026-02-10'))[0]).toBe(409);
  });

  it('concurrency: parallel movements never leave a negative balance on any date', async () => {
    const co = await setup('h9');
    const A = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const B = await recognised(co, '1000.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    // two payments of 600 on different dates: exactly one wins
    const [r1, r2] = await Promise.all([pay(co, c, A.doc, '600.00', '2026-01-20'), pay(co, c, B.doc, '600.00', '2026-01-25')]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    const winner = r1.status === 201 ? r1 : r2;
    const winnerDoc = r1.status === 201 ? A : B; const winnerDate = r1.status === 201 ? '2026-01-20' : '2026-01-25';
    await journal(co, winnerDate, [[co.a.ap, '600.00', '0'], [co.a.custody, '0', '600.00']], { source_type: 'custody_payment', source_id: winner.json.payment.id });
    // a return of 600 and a payment of 600 race for the remaining 400: neither fits, both refused
    const tx = await bankTx(co, '2026-01-26', '600.00');
    const raced = await Promise.all([req(co, 'POST', `/custodies/${c}/returns`, { bank_transaction_id: tx }), pay(co, c, winnerDoc === A ? B.doc : A.doc, '600.00', '2026-01-27')]);
    expect(raced.map((r) => r.status)).toEqual([409, 409]);
    // reversal vs payment dated on the reversal date: whichever order, the ledger never goes negative
    const [rev, p2] = await Promise.all([reverse(co, c, winner.json.payment.id, '2026-02-10'), pay(co, c, winnerDoc === A ? B.doc : A.doc, '1000.00', '2026-02-10')]);
    expect([rev.status]).toEqual([200]);
    expect([201, 409]).toContain(p2.status);
    const series = await ledger(co);
    for (const p of series) expect(p.balance).toBeGreaterThanOrEqual(0);
    expect((await h.q<{ d: string | null }>('SELECT custody_first_negative_date($1,$2)::text d', [c, co.id]))[0]!.d).toBeNull();
  });

  it('permissions and settlement caps are unchanged: a viewer cannot pay, the document cap still refuses', async () => {
    const co = await setup('h10');
    const A = await recognised(co, '300.00', '0.00', '2026-01-10');
    const c = await fundCustody(co, '2026-01-12', '1000.00');
    await co.holder.client.login();
    const denied = await co.holder.client.req('POST', `/custodies/${c}/payments`, { document_id: A.doc, amount: '100.00', payment_date: '2026-01-20' });
    expect(denied.status).toBe(403);
    expect(refused(await pay(co, c, A.doc, '300.01', '2026-01-20'))).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_DOCUMENT']);
    await payPosted(co, c, A.doc, '300.00', '2026-01-20');
    expect(refused(await pay(co, c, A.doc, '0.01', '2026-01-21'))).toEqual([409, 'CUSTODY_PAYMENT_EXCEEDS_DOCUMENT']);
  });
});
