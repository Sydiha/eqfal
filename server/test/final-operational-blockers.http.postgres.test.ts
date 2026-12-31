import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Final operational blockers (user guide chapters 35-37): each case reproduces one reported defect over real HTTP + PostgreSQL.
// Disposable DATABASE_URL only. Every case uses its own company, so the suite is repeatable on a shared test database.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('final operational blockers (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let row = 0;

  async function setup(label: string, vatStatus = 'not_registered') {
    const owner = await h.user(label);
    const id = await h.company(label, owner.id);
    await owner.client.login();
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    await h.q(
      `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01',$3,'zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW(),$4,$5,$6)`, [id, owner.id, vatStatus, ...(vatStatus === 'registered' ? ['300000000000003', '2025-01-01', 'quarterly'] : [null, null, null])]);
    const acc = async (code: string, type: string, category: string, flow: string) => {
      const account = await h.account(id, code, type, category);
      await h.q('UPDATE accounts SET cash_flow_category=$2 WHERE id=$1', [account, flow]);
      return account;
    };
    const a = {
      bank: await h.account(id, 'BANK', 'asset', 'current_asset'),
      ar: await acc('AR', 'asset', 'current_asset', 'operating'),
      ap: await acc('AP', 'liability', 'current_liability', 'operating'),
      equipment: await acc('EQUIP', 'asset', 'non_current_asset', 'investing'),
      vatIn: await acc('VATIN', 'asset', 'current_asset', 'operating'),
      vatOut: await acc('VATOUT', 'liability', 'current_liability', 'operating'),
      capital: await acc('CAP', 'equity', 'equity', 'financing'),
      revenue: await acc('REV', 'revenue', 'revenue', 'operating'),
      expense: await acc('EXP', 'expense', 'operating_expense', 'operating'),
      custody: await acc('CUST', 'asset', 'current_asset', 'operating'),
    };
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [a.bank]);
    if (vatStatus === 'registered') await h.mapVat(id, owner.id, { output: a.vatOut, input: a.vatIn });
    const bank = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2) RETURNING id", [id, owner.id]))[0]!.id;
    const batch = (await h.q<{ id: string }>(
      "INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id",
      [id, bank, `k-${randomUUID()}`, owner.id]))[0]!.id;
    await h.q('INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,$4,$5)', [id, bank, a.bank, '2025-01-01', owner.id]);
    const cp = async (name: string, type: string) => (await h.q<{ id: string }>('INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,$2,$3,$4) RETURNING id', [id, name, type, owner.id]))[0]!.id;
    return { id, owner, fy, a, bank, batch, supplier: await cp('Supplier', 'supplier'), customer: await cp('Customer', 'customer'), other: await cp('Other supplier', 'supplier') };
  }
  type Co = Awaited<ReturnType<typeof setup>>;
  const req = (co: Co, m: string, u: string, b?: unknown, x?: Record<string, string>) => co.owner.client.req(m, u, b, x);
  const ok = (r: { status: number; json: any }, status = 201) => { expect(r.status, JSON.stringify(r.json)).toBe(status); return r.json; };
  async function bankTx(co: Co, date: string, amount: string) {
    row += 1;
    return (await h.q<{ id: string }>(
      "INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR',$6,$7,'strong') RETURNING id",
      [co.id, co.bank, co.batch, date, amount, row, `fp-${randomUUID()}`]))[0]!.id;
  }
  async function draft(co: Co, date: string, lines: Array<[string, string, string]>, extra: Record<string, unknown> = {}) {
    const j = ok(await req(co, 'POST', '/journals', { fiscal_year_id: co.fy, accounting_date: date, description: 'test', ...extra }));
    ok(await req(co, 'PUT', `/journals/${j.id}/lines`, { lines: lines.map(([account_id, debit, credit]) => ({ account_id, debit, credit, memo: null })) }, { 'if-match': String(j.version ?? 1) }), 200);
    return j.id as string;
  }
  async function journal(co: Co, date: string, lines: Array<[string, string, string]>, extra: Record<string, unknown> = {}) {
    const j = await draft(co, date, lines, extra);
    ok(await req(co, 'POST', `/journals/${j}/post`, {}), 200);
    return j;
  }
  const obligation = async (co: Co, direction: 'payable' | 'receivable', amount: string, date: string, source = 'manual', counterparty = direction === 'payable' ? co.supplier : co.customer) =>
    ok(await req(co, 'POST', '/obligations', { direction, counterparty_id: counterparty, original_amount: amount, recognized_on: date, verification_status: 'confirmed', source_type: source })).id as string;
  const settle = (co: Co, ob: string, tx: string, amount: string) => req(co, 'POST', `/obligations/${ob}/settlements`, { bank_transaction_id: tx, amount });
  const purchaseDoc = async (co: Co, total: string, date: string) => (await h.q<{ id: string }>(
    "INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,'p.pdf','application/pdf',10,$3,$4,'approved','purchase',$5,$6,$7) RETURNING id",
    [co.id, co.owner.id, `d-${randomUUID()}`, 'c'.repeat(64), date, total, co.supplier]))[0]!.id;
  const cashFlow = (co: Co, start = '2026-01-01', end = '2026-12-31') => req(co, 'GET', `/financial-statements/cash-flow?fiscal_year_id=${co.fy}&start_date=${start}&end_date=${end}`);
  const readiness = async (co: Co) => ok(await req(co, 'GET', `/annual-closing/${co.fy}`), 200);
  const DOMAIN_COUNT: Record<string, [string, string]> = { vat: ['vat', 'incomplete_periods'], documents: ['documents', 'unresolved_documents'], banking: ['banking', 'unresolved_transactions'], operational_sources: ['ledger', 'unposted_operational_sources'] };
  const check = (r: any, key: string) => { const [domain, detail] = DOMAIN_COUNT[key]!; return Number((r.domains ?? r.readiness.domains)[domain].summary[detail]); };
  async function openingApproved(co: Co, items: Array<[string, string, string, 'debit' | 'credit']>) {
    const review = (await h.q<{ id: string }>("INSERT INTO opening_balance_reviews(company_id,fiscal_year_id,prepared_by) VALUES($1,$2,$3) RETURNING id", [co.id, co.fy, co.owner.id]))[0]!.id;
    for (const [category, account, amount, side] of items) await h.q("INSERT INTO opening_balance_items(company_id,review_id,category,account_id,amount,balance_side,source_type,confidence,created_by) VALUES($1,$2,$3,$4,$5,$6,'internal_ledger','high',$7)", [co.id, review, category, account, amount, side, co.owner.id]);
    const j = await h.postedJournal(co.id, co.fy, '2026-01-01', co.owner.id, items.map(([, account, amount, side]) => [account, side === 'debit' ? amount : '0', side === 'credit' ? amount : '0']), { entry_type: 'opening_balance' });
    await h.q("UPDATE opening_balance_reviews SET status='approved',submitted_by=$2,submitted_at=NOW(),approved_by=$2,approved_at=NOW(),journal_entry_id=$3 WHERE id=$1", [review, co.owner.id, j]);
  }

  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  it('#2 payments of an asset bought on credit are investing (net) and operating (its VAT), across partial payments', async () => {
    const co = await setup('fob-asset');
    await journal(co, '2026-01-02', [[co.a.bank, '100000.00', '0'], [co.a.capital, '0', '100000.00']]);
    const doc = await purchaseDoc(co, '27600.00', '2026-02-01');
    const ob = ok(await req(co, 'POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, document_id: doc, original_amount: '27600.00', recognized_on: '2026-02-01', verification_status: 'confirmed', source_type: 'document' })).id;
    await journal(co, '2026-02-01', [[co.a.equipment, '24000.00', '0'], [co.a.vatIn, '3600.00', '0'], [co.a.ap, '0', '27600.00']], { source_type: 'obligation', source_id: ob });
    for (const [date, amount] of [['2026-03-01', '10000.01'], ['2026-05-01', '17599.99']] as const) {
      const tx = await bankTx(co, date, `-${amount}`);
      ok(await req(co, 'POST', `/bank-transactions/${tx}/allocations`, { allocations: [{ document_id: doc, amount }] }));
      const settlement = (await h.q<{ id: string }>('SELECT id FROM document_settlements WHERE bank_transaction_id=$1', [tx]))[0]!.id;
      await journal(co, date, [[co.a.ap, amount, '0'], [co.a.bank, '0', amount]], { source_type: 'document_settlement', source_id: settlement });
    }
    const q1 = ok(await cashFlow(co, '2026-01-01', '2026-03-31'), 200);
    expect(q1).toMatchObject({ investing_cash_flow: '-8695.66', operating_cash_flow: '-1304.35', financing_cash_flow: '100000.00', closing_cash_and_cash_equivalents: '89999.99' });
    const fy = ok(await cashFlow(co), 200);
    expect(fy).toMatchObject({ investing_cash_flow: '-24000.00', operating_cash_flow: '-3600.00', financing_cash_flow: '100000.00', closing_cash_and_cash_equivalents: '72400.00' });
    expect(fy.sections[1].accounts).toMatchObject([{ account_id: co.a.equipment, amount: '-24000.00' }]);
  });

  it('#3 a combined VAT settlement (output less input = bank) is operating; mixed categories stay blocked', async () => {
    const co = await setup('fob-vat');
    await journal(co, '2026-01-02', [[co.a.bank, '50000.00', '0'], [co.a.capital, '0', '50000.00']]);
    await journal(co, '2026-02-01', [[co.a.vatOut, '15000.00', '0'], [co.a.vatIn, '0', '5000.00'], [co.a.bank, '0', '10000.00']]);
    const flow = ok(await cashFlow(co), 200);
    expect(flow).toMatchObject({ operating_cash_flow: '-10000.00', investing_cash_flow: '0.00', closing_cash_and_cash_equivalents: '40000.00' });
    await journal(co, '2026-03-01', [[co.a.equipment, '9000.00', '0'], [co.a.capital, '0', '4000.00'], [co.a.bank, '0', '5000.00']]);
    const blocked = await cashFlow(co);
    expect(blocked.status).toBe(409);
    expect(blocked.json.blockers ?? blocked.json.details?.blockers).toMatchObject([{ reason: 'ambiguous' }]);
  });

  it('#4 an opening obligation covered by the posted opening journal is recognised once and does not block closing', async () => {
    const co = await setup('fob-open');
    const ob = await obligation(co, 'receivable', '20000.00', '2026-01-01', 'opening_balance');
    const payable = await obligation(co, 'payable', '5000.00', '2026-01-01', 'opening_balance');
    expect(check(await readiness(co), 'operational_sources')).toBe(2); // the opening journal is not posted yet
    await openingApproved(co, [['receivable', co.a.ar, '20000.00', 'debit'], ['payable', co.a.ap, '4000.00', 'credit'], ['equity', co.a.capital, '16000.00', 'credit']]);
    const sources = async () => ok(await req(co, 'GET', '/accounting/operational-sources'), 200).sources.map((s: any) => s.source_id);
    expect(await sources()).toEqual([payable]); // 5,000 payable is not covered by the 4,000 opening payable balance
    expect(check(await readiness(co), 'operational_sources')).toBe(1);
    const dup = await req(co, 'POST', '/journals', { fiscal_year_id: co.fy, accounting_date: '2026-01-01', description: 'dup', source_type: 'obligation', source_id: ob });
    expect(dup.status).toBe(409);
    expect((await req(co, 'POST', '/journals', { fiscal_year_id: co.fy, accounting_date: '2026-01-01', description: 'needed', source_type: 'obligation', source_id: payable })).status).toBe(201);
  });

  it('#5 an evidence document carried by an approved invoice is resolved once and cannot be recognised again', async () => {
    const co = await setup('fob-doc', 'registered');
    const { InvoiceAccountMappingService } = await import('../src/modules/invoices/invoice-account-mapping.service');
    const mappings = new InvoiceAccountMappingService(h.db);
    for (const [key, account] of Object.entries({ receivable: co.a.ar, payable: co.a.ap, sales_revenue: co.a.revenue, purchase_expense: co.a.expense, vat_output: co.a.vatOut, vat_input: co.a.vatIn })) await mappings.set(co.id, co.owner.id, key, account);
    const doc = await purchaseDoc(co, '1150.00', '2026-02-10');
    expect(check(await readiness(co), 'documents')).toBe(1);
    const created = ok(await req(co, 'POST', '/invoices', { direction: 'purchase', counterparty_id: co.supplier, issue_date: '2026-02-10', tax_point_date: '2026-02-10', lines: [{ description: 'Supplies', quantity: '1', unit_price: '1000.00', vat_rate: '15', vat_treatment: 'standard', vat_recoverability: 'fully_recoverable' }] })).invoice;
    await h.q('INSERT INTO invoice_source_links(company_id,invoice_id,document_id,created_by_user_id) VALUES($1,$2,$3,$4)', [co.id, created.id, doc, co.owner.id]);
    const fresh = ok(await req(co, 'GET', `/invoices/${created.id}`), 200).invoice;
    const submitted = ok(await req(co, 'POST', `/invoices/${created.id}/submit`, { version: fresh.version }), 200).invoice;
    expect(check(await readiness(co), 'documents')).toBe(1); // a submitted invoice does not carry the document yet
    const approved = ok(await req(co, 'POST', `/invoices/${created.id}/approve`, { version: submitted.version }), 200);
    const r = await readiness(co);
    expect(check(r, 'documents')).toBe(0);
    expect(check(r, 'operational_sources')).toBe(1); // the invoice obligation itself still has to be posted
    const dup = await req(co, 'POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, document_id: doc, original_amount: '1150.00', recognized_on: '2026-02-10', verification_status: 'confirmed', source_type: 'document' });
    expect(dup.status, JSON.stringify(dup.json)).toBe(400); // refused by the document-claim trigger
    expect(await h.count('SELECT COUNT(*) n FROM obligations WHERE company_id=$1 AND document_id=$2', [co.id, doc])).toBe(0);
    ok(await req(co, 'POST', `/journals/${approved.journal_id}/post`, {}), 200);
    expect(check(await readiness(co), 'operational_sources')).toBe(0);
    // The VAT page lists the document as counted through the invoice and refuses a second review of the same VAT.
    const period = ok(await req(co, 'POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' }));
    const second = await req(co, 'PUT', `/documents/${doc}/vat-review`, { tax_date: '2026-02-10', treatment: 'standard', taxable_amount: '1000.00', vat_amount: '150.00', review_status: 'reviewed', recoverability_status: 'fully_recoverable' });
    expect(second.status).toBe(409);
    expect(second.json.code).toBe('VAT_DOCUMENT_CARRIED_BY_INVOICE');
    const detail = ok(await req(co, 'GET', `/vat-periods/${(period.period ?? period).id}`), 200);
    expect(detail.documents).toEqual([expect.objectContaining({ id: doc, carried_by_invoice: true, review_status: null })]);
    expect(detail.reconciliation.invoices).toEqual([expect.objectContaining({ reviewed_vat_amount: '150.00', reconciliation_status: 'reconciled' })]);
  });

  it('#6 the estimate changes of an asset can be listed', async () => {
    const co = await setup('fob-est');
    const category = (await h.q<{ id: string }>("SELECT id FROM asset_categories WHERE company_id=$1 AND code='machinery_equipment'", [co.id]))[0]!.id;
    const asset = (await h.q<{ id: string }>(
      `INSERT INTO fixed_assets(company_id,asset_category_id,name,source_type,manual_reason,source_reference,acquisition_cost,acquisition_date,placed_in_service_date,depreciation_start_date,useful_life_months,residual_value,opening_accumulated_depreciation,depreciation_method,status,created_by)
       VALUES($1,$2,'Asset','manual_opening','r','ref',1000,'2026-01-01','2026-01-01','2026-01-01',60,0,0,'straight_line','draft',$3) RETURNING id`, [co.id, category, co.owner.id]))[0]!.id;
    const change = (date: string, status: string) => h.q(`INSERT INTO asset_estimate_changes(company_id,asset_id,effective_from,old_useful_life_months,new_remaining_useful_life_months,old_residual_value,reason,created_by,status,reviewed_by,reviewed_at,approved_by,approved_at)
      VALUES($1,$2,$3,60,48,0,'review',$4,$5,$6,$7,$6,$7)`, [co.id, asset, date, co.owner.id, status, status === 'approved' ? co.owner.id : null, status === 'approved' ? new Date() : null]);
    await change('2026-03-01', 'approved'); await change('2026-06-01', 'draft');
    const list = ok(await req(co, 'GET', `/assets/${asset}/estimate-changes`), 200);
    expect(list.changes.map((c: any) => c.effective_from)).toEqual(['2026-06-01', '2026-03-01']);
  });

  describe('#8 correction of an incorrectly linked custody return', () => {
    async function custodyReturn(label: string) {
      const co = await setup(label);
      const holder = await h.user(`${label}-h`);
      await h.member(co.id, holder.id, ['custody.view']);
      ok(await req(co, 'PUT', '/custody/account-mapping', { account_id: co.a.custody }), 200);
      const funding = await bankTx(co, '2026-02-01', '-1000.00');
      const back = await bankTx(co, '2026-02-20', '300.00');
      const created = ok(await req(co, 'POST', '/custodies', { bank_transaction_id: funding, purpose: 'ops', recipient_user_id: holder.id }));
      const custody = (created.custody?.id ?? created.id) as string;
      ok(await req(co, 'POST', `/custodies/${custody}/returns`, { bank_transaction_id: back }));
      const match = (await h.q<{ id: string }>("SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1", [back]))[0]!.id;
      const lines: Array<[string, string, string]> = [[co.a.bank, '300.00', '0'], [co.a.custody, '0', '300.00']];
      const remove = (who = co.owner) => who.client.req('DELETE', `/custodies/${custody}/returns/${back}`, { reason: 'linked to the wrong custody' });
      return { co, custody, back, match, lines, remove, source: { source_type: 'custody_return', source_id: match } };
    }
    it('refuses while a draft journal still points at the return', async () => {
      const c = await custodyReturn('fob-cd');
      await draft(c.co, '2026-02-20', c.lines, c.source);
      const res = await c.remove();
      expect(res.status, JSON.stringify(res.json)).toBe(409);
      expect(res.json.code).toBe('CUSTODY_RETURN_DRAFT_JOURNAL');
    });
    it('reverses a posted return journal, then unlinks; the custody and the ledger agree and the bank row is open again', async () => {
      const c = await custodyReturn('fob-cp');
      const j = await journal(c.co, '2026-02-20', c.lines, c.source);
      const manager = await h.user('fob-cp-m');
      await h.member(c.co.id, manager.id, ['custody.view', 'custody.manage']);
      await manager.client.login();
      const denied = await c.remove(manager);
      expect(denied.status).toBe(403); // unlinking a posted return also needs the journal reversal permission
      const res = ok(await c.remove(), 200);
      expect(res).toMatchObject({ returned_amount: '0.00', remaining_amount: '1000.00' });
      const reversal = await h.q<{ id: string; status: string; accounting_date: string }>('SELECT id,status,accounting_date::text FROM journal_entries WHERE company_id=$1 AND reversal_of_journal_id=$2', [c.co.id, j]);
      expect(reversal).toMatchObject([{ status: 'posted', accounting_date: '2026-02-20' }]);
      expect(await h.count("SELECT COALESCE(SUM(l.debit-l.credit),0) n FROM journal_lines l JOIN journal_entries e ON e.id=l.journal_entry_id WHERE l.company_id=$1 AND l.account_id=$2 AND e.status='posted'", [c.co.id, c.co.a.custody])).toBe(0);
      expect(await h.count("SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action IN ('journal.reverse','custody.return.unlink')", [c.co.id])).toBe(2);
      expect((await h.q('SELECT reconciliation_status FROM bank_transactions WHERE id=$1', [c.back]))[0]!.reconciliation_status).toBe('unmatched');
      // the freed row can be linked and posted again, exactly once
      ok(await req(c.co, 'POST', `/custodies/${c.custody}/returns`, { bank_transaction_id: c.back }));
      const match = (await h.q<{ id: string }>('SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1', [c.back]))[0]!.id;
      await journal(c.co, '2026-02-20', c.lines, { source_type: 'custody_return', source_id: match });
    });
    it('keeps the database guard: a posted return cannot be deleted without its reversal', async () => {
      const c = await custodyReturn('fob-cg');
      const j = await journal(c.co, '2026-02-20', c.lines, c.source);
      await expect(h.q('DELETE FROM bank_transaction_matches WHERE id=$1', [c.match])).rejects.toMatchObject({ code: '23505' });
      const direct = await req(c.co, 'POST', `/journals/${j}/reverse`, { accounting_date: '2026-02-20', reason: 'x' });
      expect(direct.json.code).toBe('JOURNAL_REVERSAL_SYSTEM_GENERATED');
    });
  });

  describe('#10 one bank transaction settles several obligations', () => {
    const batch = (co: Co, tx: string, rows: Array<[string, string]>) => req(co, 'POST', '/obligations/bank-settlements', { bank_transaction_id: tx, allocations: rows.map(([obligation_id, amount]) => ({ obligation_id, amount })) });
    const recognise = async (co: Co, amount: string, counterparty = co.supplier) => {
      const ob = await obligation(co, 'payable', amount, '2026-02-01', 'manual', counterparty);
      await journal(co, '2026-02-01', [[co.a.expense, amount, '0'], [co.a.ap, '0', amount]], { source_type: 'obligation', source_id: ob });
      return ob;
    };
    it('allocates, journals each part once, and is one piece of bank evidence', async () => {
      const co = await setup('fob-multi');
      const [one, two] = [await recognise(co, '1000.00'), await recognise(co, '2000.00')];
      const tx = await bankTx(co, '2026-03-01', '-2500.00');
      expect((await settle(co, one, tx, '1000.00')).json.code).toBe('OBLIGATION_SETTLEMENT_AMOUNT_MISMATCH'); // one part alone never leaves an unexplained remainder
      expect((await batch(co, tx, [[one, '1000.00'], [two, '1500.01']])).json.code).toBe('OBLIGATION_SETTLEMENT_AMOUNT_MISMATCH');
      expect((await batch(co, tx, [[one, '1000.01'], [two, '1499.99']])).json.code).toBe('OBLIGATION_SETTLEMENT_EXCEEDS_REMAINING');
      expect(await h.count('SELECT COUNT(*) n FROM obligation_settlements WHERE company_id=$1', [co.id])).toBe(0); // all or nothing
      expect(check(await readiness(co), 'banking')).toBe(1);
      const created = ok(await batch(co, tx, [[one, '1000.00'], [two, '1500.00']])).settlements;
      expect(check(await readiness(co), 'banking')).toBe(0);
      // removing one part reopens the bank transaction; exactly the missing amount closes it again
      ok({ status: (await req(co, 'DELETE', `/obligations/${two}/settlements/${created[1].id}`, { reason: 'wrong invoice' })).status, json: null }, 204);
      expect(check(await readiness(co), 'banking')).toBe(1);
      expect((await settle(co, two, tx, '1400.00')).json.code).toBe('OBLIGATION_SETTLEMENT_AMOUNT_MISMATCH');
      const [s1, s2] = [created[0], ok(await settle(co, two, tx, '1500.00'))];
      for (const s of [s1, s2]) {
        const j = ok(await req(co, 'POST', `/accounting/obligation-settlements/${s.id}/journal`, {}));
        ok(await req(co, 'POST', `/journals/${j.id}/post`, {}), 200);
      }
      const list = ok(await req(co, 'GET', '/obligations'), 200).obligations;
      expect(list.find((x: any) => x.id === one)).toMatchObject({ state: 'settled', remaining_amount: '0.00' });
      expect(list.find((x: any) => x.id === two)).toMatchObject({ state: 'partial', remaining_amount: '500.00' });
      expect(await h.count("SELECT SUM(l.credit) n FROM journal_lines l JOIN journal_entries e ON e.id=l.journal_entry_id WHERE l.company_id=$1 AND l.account_id=$2 AND e.status='posted'", [co.id, co.a.bank])).toBe(2500);
      const { rows } = { rows: ok(await req(co, 'GET', `/bank-reconciliation/preview?bank_account_id=${co.bank}&period_end=2026-12-31`), 200).accounts };
      expect(rows[0].rejected_evidence ?? []).toEqual([]);
      const listed = ok(await req(co, 'GET', '/bank-transactions'), 200).transactions.find((t: any) => t.id === tx);
      expect(listed.obligation_settlements).toHaveLength(2);
    });
    it('refuses another counterparty, a duplicate, a foreign obligation or excess, also under concurrency', async () => {
      const co = await setup('fob-multi2');
      const [one, two, other] = [await recognise(co, '1000.00'), await recognise(co, '2000.00'), await recognise(co, '500.00', co.other)];
      const tx = await bankTx(co, '2026-03-01', '-1500.00');
      expect((await batch(co, tx, [[one, '1000.00'], [other, '500.00']])).json.code).toBe('OBLIGATION_SETTLEMENT_COUNTERPARTY_MISMATCH');
      expect((await batch(co, tx, [[one, '1000.00'], [one, '500.00']])).status).toBe(400);
      expect((await batch(co, tx, [[one, '1000.00'], [randomUUID(), '500.00']])).status).toBe(404);
      const race = await Promise.all([batch(co, tx, [[one, '500.00'], [two, '1000.00']]), batch(co, tx, [[two, '1000.00'], [one, '500.00']]), settle(co, two, tx, '1500.00')]);
      expect(race.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      expect(await h.count('SELECT SUM(amount) n FROM obligation_settlements WHERE bank_transaction_id=$1', [tx])).toBe(1500);
      await expect(h.q("INSERT INTO obligation_settlements(company_id,obligation_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,0.01,$4)", [co.id, other, tx, co.owner.id])).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('#1 a VAT return is filed only on explicit confirmation and then locks its period', async () => {
    const co = await setup('fob-file', 'registered');
    const period = ok(await req(co, 'POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' })).id;
    ok(await req(co, 'POST', `/vat-periods/${period}/close`, {}), 200);
    expect(check(await readiness(co), 'vat')).toBe(1);
    const created = ok(await req(co, 'POST', '/vat-returns', { vat_period_id: period }));
    ok(await req(co, 'POST', `/vat-periods/${period}/reopen`, { reason: 'draft return: reopening is still allowed' }), 200);
    ok(await req(co, 'POST', `/vat-periods/${period}/close`, {}), 200);
    const approved = ok(await req(co, 'POST', `/vat-returns/${created.id}/approve`, { version: created.version }), 200);
    expect(approved.status).toBe('approved'); // closing and approving never file by themselves
    expect(check(await readiness(co), 'vat')).toBe(1);
    const locked = await req(co, 'POST', `/vat-periods/${period}/reopen`, { reason: 'after approval' });
    expect(locked.status).toBe(409);
    expect(locked.json.code).toBe('VAT_PERIOD_RETURN_APPROVED');
    expect((await req(co, 'POST', `/vat-returns/${created.id}/file`, { version: approved.version })).status).toBe(400);
    const filed = ok(await req(co, 'POST', `/vat-returns/${created.id}/file`, { version: approved.version, filing_reference: 'ACK-1', filing_note: null }), 200);
    expect(filed).toMatchObject({ status: 'filed', filing_reference: 'ACK-1', filed_by_user_id: co.owner.id });
    expect(check(await readiness(co), 'vat')).toBe(0);
  });
});
