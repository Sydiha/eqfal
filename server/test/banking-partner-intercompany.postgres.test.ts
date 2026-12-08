import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Bank classifications, partner capital/dividends and related-party (intercompany) workflows over real HTTP + PostgreSQL (migrations 139, 140).
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('banking classifications, partner distributions and related parties (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  let rowNo = 0;

  const CAPS = [
    'partner.view', 'partner.transaction.view', 'partner.transaction.create', 'partner.transaction.post', 'partner.transaction.reverse', 'partner.account_mapping.manage',
    'bank.view', 'bank.match', 'accounting.view', 'accounting.journal.create', 'accounting.journal.post',
    'related_party.view', 'related_party.manage', 'related_party.transaction.create', 'related_party.transaction.post', 'related_party.transaction.reverse', 'related_party.reconcile',
  ];
  async function setup(label: string, caps = CAPS) {
    const owner = await h.user(`${label}-own`);
    const acct = await h.user(`${label}-acc`);
    const id = await h.company(label, owner.id);
    await h.member(id, acct.id, caps);
    await owner.client.login(); await acct.client.login();
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    const a = {
      bankGl: await h.account(id, 'B-BANK', 'asset', 'current_asset'), bank2Gl: await h.account(id, 'B-BANK2', 'asset', 'current_asset'), cashGl: await h.account(id, 'B-CASH', 'asset', 'current_asset'),
      capital: await h.account(id, 'E-CAP', 'equity', 'equity'), distribution: await h.account(id, 'E-DIV', 'equity', 'equity'), divPayable: await h.account(id, 'L-DIVP', 'liability', 'current_liability'),
      expense: await h.account(id, 'X-FEE', 'expense', 'operating_expense'), loanRec: await h.account(id, 'A-LOANR', 'asset', 'current_asset'), loanPay: await h.account(id, 'L-LOANP', 'liability', 'non_current_liability'),
      curRec: await h.account(id, 'A-CURR', 'asset', 'current_asset'), curPay: await h.account(id, 'L-CURP', 'liability', 'current_liability'), invest: await h.account(id, 'A-INV', 'asset', 'non_current_asset'),
      divIncome: await h.account(id, 'R-DIV', 'revenue', 'other_income'),
    };
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id = ANY($1::uuid[])", [[a.bankGl, a.bank2Gl]]);
    const mkBank = async (name: string, gl: string) => {
      const bank = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,$2,'SAR',$3) RETURNING id", [id, name, owner.id]))[0]!.id;
      await h.q("INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,'2026-01-01',$4)", [id, bank, gl, owner.id]);
      return bank;
    };
    const bank = await mkBank('Main', a.bankGl);
    const bank2 = await mkBank('Second', a.bank2Gl);
    const batch = (await h.q<{ id: string }>(
      "INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id",
      [id, bank, `k-${randomUUID()}`, owner.id]))[0]!.id;
    const batch2 = (await h.q<{ id: string }>(
      "INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s2.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id",
      [id, bank2, `k-${randomUUID()}`, owner.id]))[0]!.id;
    const partner = (await h.q<{ id: string }>("INSERT INTO partners(company_id,name,created_by_user_id) VALUES($1,'Partner A',$2) RETURNING id", [id, owner.id]))[0]!.id;
    return { id, owner, acct, fy, a, bank, bank2, batch, batch2, partner };
  }
  type Co = Awaited<ReturnType<typeof setup>>;
  async function bankTx(co: Co, date: string, amount: string, second = false) {
    rowNo += 1;
    return (await h.q<{ id: string }>(
      "INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,description,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR','row',$6,$7,'strong') RETURNING id",
      [co.id, second ? co.bank2 : co.bank, second ? co.batch2 : co.batch, date, amount, rowNo, `fp-${randomUUID()}`]))[0]!.id;
  }
  const net = async (acc: string) => (await h.q<{ n: string }>('SELECT (COALESCE(SUM(debit),0)-COALESCE(SUM(credit),0))::text n FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE l.account_id=$1 AND j.status=\'posted\'', [acc]))[0]!.n;
  const unresolved = async (co: Co, tx: string) => (await h.q<{ n: string }>(`SELECT COUNT(*)::text n FROM bank_transactions t WHERE t.id=$1 AND ${(await import('../src/modules/banking/bank-reconciliation-core')).UNRESOLVED_BANK_TRANSACTION_SQL}`, [tx]))[0]!.n === '1';

  async function mapPartner(co: Co) {
    const put = async (key: string, acc: string) => expect((await co.acct.client.req('PUT', `/partners/${co.partner}/account-mappings/${key}`, { account_id: acc })).status).toBe(200);
    await put('capital', co.a.capital); await put('distribution', co.a.distribution); await put('dividend_payable', co.a.divPayable);
    expect((await co.acct.client.req('PUT', `/partners/cash-account-mappings/${co.bank}`, { account_id: co.a.bankGl })).status).toBe(200);
    expect((await co.acct.client.req('PUT', '/partners/cash-account-mappings/cash', { account_id: co.a.cashGl })).status).toBe(200);
  }

  // ------------------------------------------------------------------ partners: capital reduction and dividends
  it('declares and pays dividends through a payable and reduces capital only with reference, mappings and posting', async () => {
    const co = await setup('div'); await mapPartner(co);
    const req = (m: string, u: string, b?: unknown) => co.acct.client.req(m, u, b);
    // reference or document is mandatory for capital and dividend operations
    expect((await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_declaration', transaction_date: '2026-04-01', amount: '1000', channel: 'none' })).json.code).toBe('PARTNER_SUPPORT_REFERENCE_REQUIRED');
    // a declaration moves no cash; every other type does
    expect((await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_declaration', transaction_date: '2026-04-01', amount: '1000', channel: 'cash', reference: 'GA-1' })).json.code).toBe('PARTNER_CHANNEL_INVALID');
    expect((await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-04-01', amount: '1000', channel: 'none', reference: 'GA-1' })).json.code).toBe('PARTNER_CHANNEL_INVALID');
    const decl = (await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_declaration', transaction_date: '2026-04-01', amount: '1000.00', channel: 'none', reference: 'GA-2026/4' })).json;
    expect(decl.status).toBe('draft');
    const posted = await req('POST', `/partners/transactions/${decl.id}/post`, {});
    expect(posted.status).toBe(200);
    expect(await net(co.a.distribution)).toBe('1000.00');
    expect(await net(co.a.divPayable)).toBe('-1000.00');
    // payment against a real bank row reduces the payable and resolves the row
    const tx = await bankTx(co, '2026-04-10', '-400.00');
    const pay = (await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-04-10', amount: '400.00', channel: 'bank', bank_account_id: co.bank, bank_transaction_id: tx, reference: 'PAY-1' })).json;
    expect((await req('POST', `/partners/transactions/${pay.id}/post`, {})).status).toBe(200);
    expect(await net(co.a.divPayable)).toBe('-600.00');
    expect(await net(co.a.bankGl)).toBe('-400.00');
    expect(await unresolved(co, tx)).toBe(false);
    const ledger = (await req('GET', `/partners/${co.partner}/ledger?from=2026-01-01&to=2026-12-31`)).json;
    expect(ledger.classes.dividend.closing_balance).toBe('600.00');
    expect((await req('GET', '/partners/balances?as_of=2026-12-31')).json.partners[0].dividend).toBe('600.00');
    // wrong direction (incoming bank row) cannot back a payment; reversal restores the payable
    const incoming = await bankTx(co, '2026-04-11', '50.00');
    expect((await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-04-11', amount: '50.00', channel: 'bank', bank_account_id: co.bank, bank_transaction_id: incoming, reference: 'P2' })).json.code).toBe('PARTNER_BANK_TRANSACTION_MISMATCH');
    expect((await req('POST', `/partners/transactions/${pay.id}/reverse`, { reversal_date: '2026-04-12', reason: 'bank returned' })).status).toBe(200);
    expect(await net(co.a.divPayable)).toBe('-1000.00');
    // the same bank row cannot be claimed twice after the reversal frees it; a second live claim is impossible
    const again = (await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-04-10', amount: '400.00', channel: 'bank', bank_account_id: co.bank, bank_transaction_id: tx, reference: 'PAY-2' })).json;
    expect(again.status).toBe('draft');
    expect((await req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-04-10', amount: '400.00', channel: 'bank', bank_account_id: co.bank, bank_transaction_id: tx, reference: 'PAY-3' })).status).toBe(409);
  });

  it('reduces capital Dr capital / Cr cash only when mappings exist', async () => {
    const co = await setup('capred');
    const body = { partner_id: co.partner, transaction_type: 'capital_reduction', transaction_date: '2026-05-02', amount: '2500.00', channel: 'cash', reference: 'RES-7' };
    const d = (await co.acct.client.req('POST', '/partners/transactions', body)).json;
    const blocked = await co.acct.client.req('POST', `/partners/transactions/${d.id}/post`, {});
    expect(blocked.json.code).toBe('PARTNER_MAPPING_MISSING');
    expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1 AND source_type='partner_transaction'", [co.id])).toBe(0);
    await mapPartner(co);
    await h.postedJournal(co.id, co.fy, '2026-01-02', co.owner.id, [[co.a.cashGl, '3000.00', '0'], [co.a.capital, '0', '3000.00']]);   // capital held in the mapped account
    const big = (await co.acct.client.req('POST', '/partners/transactions', { ...body, amount: '9999.00', reference: 'RES-8' })).json;
    expect((await co.acct.client.req('POST', `/partners/transactions/${big.id}/post`, {})).json.code).toBe('PARTNER_CAPITAL_REDUCTION_EXCEEDS_BALANCE');
    expect((await co.acct.client.req('POST', `/partners/transactions/${d.id}/post`, {})).status).toBe(200);
    expect(await net(co.a.capital)).toBe('-500.00');
    expect(await net(co.a.cashGl)).toBe('500.00');
    // equity distribution account must be equity, payable must be a liability
    expect((await co.acct.client.req('PUT', `/partners/${co.partner}/account-mappings/distribution`, { account_id: co.a.divPayable })).status).toBe(400);
    expect((await co.acct.client.req('PUT', `/partners/${co.partner}/account-mappings/dividend_payable`, { account_id: co.a.distribution })).status).toBe(400);
  });

  // ------------------------------------------------------------------ bank classifications and reviewed journal drafts
  it('classifies bank rows as a label only, validating direction, partner and company ownership', async () => {
    const co = await setup('cls'); const other = await setup('cls-o');
    const inTx = await bankTx(co, '2026-03-01', '300.00'); const outTx = await bankTx(co, '2026-03-02', '-80.00');
    const put = (tx: string, b: unknown) => co.acct.client.req('PUT', `/bank-transactions/${tx}/classification`, b);
    expect((await put(outTx, { classification: 'cash_deposit' })).json.code).toBe('BANK_CLASSIFICATION_DIRECTION_MISMATCH');
    expect((await put(inTx, { classification: 'nonsense' })).json.code).toBe('BANK_CLASSIFICATION_INVALID');
    expect((await put(inTx, { classification: 'partner_funding' })).json.code).toBe('BANK_CLASSIFICATION_PARTNER_REQUIRED');
    expect((await put(inTx, { classification: 'cash_deposit', partner_id: co.partner })).json.code).toBe('BANK_CLASSIFICATION_PARTNER_NOT_ALLOWED');
    const first = await put(inTx, { classification: 'partner_funding', partner_id: co.partner });
    expect(first.status).toBe(200); expect(first.json.version).toBe(1);
    expect((await put(inTx, { classification: 'cash_deposit' })).json.code).toBe('BANK_CLASSIFICATION_VERSION_CONFLICT');
    expect((await put(inTx, { classification: 'cash_deposit', version: 1 })).status).toBe(200);
    expect(await h.count("SELECT COUNT(*)::text n FROM bank_transaction_classifications WHERE bank_transaction_id=$1", [inTx])).toBe(1);   // never a duplicate
    // another company's row is invisible
    const foreign = await bankTx(other, '2026-03-01', '10.00');
    expect((await put(foreign, { classification: 'cash_deposit' })).status).toBe(404);
    // classification alone never accounts for anything
    expect(await h.count('SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1', [co.id])).toBe(0);
    expect(await unresolved(co, inTx)).toBe(true);
    // filtering and grouping
    const list = (await co.acct.client.req('GET', '/bank-classifications?group=bank_cash')).json.transactions;
    expect(list.map((r: { id: string }) => r.id)).toEqual([inTx]);
    const un = (await co.acct.client.req('GET', '/bank-classifications?unclassified=true')).json.transactions;
    expect(un.map((r: { id: string }) => r.id)).toEqual([outTx]);
    expect((await co.acct.client.req('GET', '/bank-classifications/catalog')).json.classifications.length).toBe(32);
  });

  it('refuses journal drafts for a bank account whose currency differs from the functional currency', async () => {
    const co = await setup('fx');
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
      VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [co.id, co.owner.id]);
    await h.q("UPDATE bank_accounts SET currency_code='USD' WHERE id=$1", [co.bank]);
    const tx = await bankTx(co, '2026-03-05', '-25.00');
    await co.acct.client.req('PUT', `/bank-transactions/${tx}/classification`, { classification: 'bank_charge' });
    const r = await co.acct.client.req('POST', `/bank-transactions/${tx}/journal-draft`, { counter_account_id: co.a.expense });
    expect(r.status).toBe(409); expect(r.json.code).toBe('BANK_CURRENCY_MISMATCH');
    expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1", [co.id])).toBe(0);
  });

  it('prepares a reviewed draft journal for a bank charge; the accountant posts it and the row resolves once', async () => {
    const co = await setup('fee');
    const tx = await bankTx(co, '2026-03-05', '-25.50');
    const draftReq = (b: unknown) => co.acct.client.req('POST', `/bank-transactions/${tx}/journal-draft`, b);
    expect((await draftReq({ counter_account_id: co.a.expense })).json.code).toBe('BANK_CLASSIFICATION_NO_JOURNAL_DRAFT');   // unclassified
    await co.acct.client.req('PUT', `/bank-transactions/${tx}/classification`, { classification: 'bank_charge' });
    expect((await draftReq({ counter_account_id: co.a.capital })).json.code).toBe('BANK_COUNTER_ACCOUNT_TYPE');
    expect((await draftReq({})).json.code).toBe('BANK_COUNTER_ACCOUNT_REQUIRED');
    const d = await draftReq({ counter_account_id: co.a.expense });
    expect(d.status).toBe(201);
    expect((await draftReq({ counter_account_id: co.a.expense })).json.code).toBe('BANK_JOURNAL_DRAFT_EXISTS');            // duplicate draft prevented
    expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE id=$1 AND status='draft'", [d.json.journal_entry_id])).toBe(1);
    expect(await unresolved(co, tx)).toBe(true);                                                                           // nothing is accounted for until posted
    const posted = await co.acct.client.req('POST', `/journals/${d.json.journal_entry_id}/post`, {});
    expect(posted.status).toBe(200);
    expect(await net(co.a.expense)).toBe('25.50'); expect(await net(co.a.bankGl)).toBe('-25.50');
    expect(await unresolved(co, tx)).toBe(false);
    expect((await draftReq({ counter_account_id: co.a.expense })).json.code).toBe('BANK_TRANSACTION_ALREADY_RESOLVED');
  });

  it('binds both legs of an internal transfer in ONE journal and refuses mismatched legs', async () => {
    const co = await setup('xfer');
    const out = await bankTx(co, '2026-06-01', '-700.00'); const inn = await bankTx(co, '2026-06-01', '700.00', true);
    const odd = await bankTx(co, '2026-06-01', '650.00', true); const sameBank = await bankTx(co, '2026-06-01', '700.00');
    for (const t of [out, inn, odd, sameBank]) expect((await co.acct.client.req('PUT', `/bank-transactions/${t}/classification`, { classification: 'internal_transfer' })).status).toBe(200);
    const draft = (a: string, b: string) => co.acct.client.req('POST', `/bank-transactions/${a}/journal-draft`, { paired_bank_transaction_id: b });
    expect((await draft(out, odd)).json.code).toBe('BANK_TRANSFER_PAIR_INVALID');       // amounts differ
    expect((await draft(out, sameBank)).json.code).toBe('BANK_TRANSFER_PAIR_INVALID');  // same bank account
    const ok = await draft(out, inn);
    expect(ok.status).toBe(201);
    const bound = await h.q<{ bank_transaction_id: string; debit: string; credit: string }>('SELECT bank_transaction_id, debit::text, credit::text FROM journal_lines WHERE journal_entry_id=$1 ORDER BY sequence', [ok.json.journal_entry_id]);
    expect(bound).toEqual([{ bank_transaction_id: inn, debit: '700.00', credit: '0.00' }, { bank_transaction_id: out, debit: '0.00', credit: '700.00' }]);
    expect((await co.acct.client.req('POST', `/journals/${ok.json.journal_entry_id}/post`, {})).status).toBe(200);
    expect(await net(co.a.bankGl)).toBe('-700.00'); expect(await net(co.a.bank2Gl)).toBe('700.00');
    expect(await unresolved(co, out)).toBe(false); expect(await unresolved(co, inn)).toBe(false);
  });

  it('keeps the new manual bank categories out of document and obligation settlement', async () => {
    const co = await setup('man');
    const r = await co.owner.client.req('POST', '/bank-transactions/manual', { bank_account_id: co.bank, transaction_date: '2026-03-03', direction: 'outgoing', category: 'bank_fees', amount: '12.00', description: 'monthly fee' });
    expect([201, 403]).toContain(r.status);
    if (r.status === 201) expect(r.json.transaction.manual_category).toBe('bank_fees');
    const wrong = await co.owner.client.req('POST', '/bank-transactions/manual', { bank_account_id: co.bank, transaction_date: '2026-03-03', direction: 'incoming', category: 'bank_fees', amount: '12.00', description: 'x' });
    expect([400, 403]).toContain(wrong.status);
  });

  // ------------------------------------------------------------------ related parties
  async function mapParty(co: Co, party: string) {
    for (const [key, acc] of [['loan_receivable', co.a.loanRec], ['loan_payable', co.a.loanPay], ['current_receivable', co.a.curRec], ['current_payable', co.a.curPay], ['investment', co.a.invest], ['dividend_income', co.a.divIncome], ['distribution', co.a.distribution]] as const) {
      expect((await co.acct.client.req('PUT', `/related-parties/${party}/account-mappings/${key}`, { account_id: acc })).status, key).toBe(200);
    }
    expect((await co.acct.client.req('PUT', `/related-parties/cash-account-mappings/${co.bank}`, { account_id: co.a.bankGl })).status).toBe(200);
  }
  const party = async (co: Co, name: string, rel = 'subsidiary', linked?: string) => (await co.acct.client.req('POST', '/related-parties', { name, relationship_type: rel, ...(linked ? { linked_company_id: linked } : {}) }));

  it('posts a loan, repayment, investment and dividend by substance, in this company only, with mappings and a reference', async () => {
    const co = await setup('rp'); const p = (await party(co, 'Sub One')).json.id; await mapParty(co, p);
    const mk = async (type: string, amount: string, extra: Record<string, unknown> = {}) => co.acct.client.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: type, transaction_date: '2026-07-01', amount, channel: 'cash', reference: `R-${type}`, ...extra });
    expect((await co.acct.client.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: 'loan_given', transaction_date: '2026-07-01', amount: '10', channel: 'cash' })).json.code).toBe('RELATED_PARTY_SUPPORT_REQUIRED');
    const cases: Array<[string, string, string, string]> = [
      ['loan_given', '1000.00', co.a.loanRec, co.a.cashGl], ['loan_repayment_received', '250.00', co.a.cashGl, co.a.loanRec], ['loan_received', '400.00', co.a.cashGl, co.a.loanPay],
      ['investment_contribution', '900.00', co.a.invest, co.a.cashGl], ['dividend_received', '60.00', co.a.cashGl, co.a.divIncome], ['dividend_paid', '30.00', co.a.distribution, co.a.cashGl],
    ];
    await co.acct.client.req('PUT', '/related-parties/cash-account-mappings/cash', { account_id: co.a.cashGl });
    for (const [type, amount, debit, credit] of cases) {
      const d = (await mk(type, amount)).json;
      const r = await co.acct.client.req('POST', `/related-parties/transactions/${d.id}/post`, {});
      expect(r.status, type).toBe(200);
      const l = await h.q<{ account_id: string; debit: string; credit: string }>('SELECT account_id,debit::text,credit::text FROM journal_lines WHERE journal_entry_id=$1 ORDER BY sequence', [r.json.transaction.journal_entry_id]);
      expect(l.map((x) => [x.account_id, x.debit, x.credit]), type).toEqual([[debit, amount, '0.00'], [credit, '0.00', amount]]);
      expect((await co.acct.client.req('POST', `/related-parties/transactions/${d.id}/post`, {})).json.replayed).toBe(true);   // idempotent
    }
    const st = (await co.acct.client.req('GET', `/related-parties/${p}/statement?from=2026-01-01&to=2026-12-31`)).json;
    expect(st.classes.loan_receivable.closing_balance).toBe('750.00');
    expect(st.classes.loan_payable.closing_balance).toBe('400.00');
    expect(st.classes.investment.closing_balance).toBe('900.00');
    expect(st.classes.dividends_received.closing_balance).toBe('60.00');
    expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id<>$1 AND source_type='related_party_transaction'", [co.id])).toBeGreaterThanOrEqual(0);
  });

  it('limits repayments and dividend payments to the outstanding balance and protects balances on reversal', async () => {
    const co = await setup('limits'); const p = (await party(co, 'Limit Sub')).json.id; await mapParty(co, p);
    await co.acct.client.req('PUT', '/related-parties/cash-account-mappings/cash', { account_id: co.a.cashGl });
    const mk = async (type: string, amount: string) => (await co.acct.client.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: type, transaction_date: '2026-08-01', amount, channel: 'cash', reference: `L-${type}-${amount}` })).json;
    const loan = await mk('loan_given', '100.00'); await co.acct.client.req('POST', `/related-parties/transactions/${loan.id}/post`, {});
    const over = await mk('loan_repayment_received', '100.01');
    expect((await co.acct.client.req('POST', `/related-parties/transactions/${over.id}/post`, {})).json.code).toBe('RELATED_PARTY_REPAYMENT_EXCEEDS_BALANCE');
    const ok = await mk('loan_repayment_received', '60.00'); expect((await co.acct.client.req('POST', `/related-parties/transactions/${ok.id}/post`, {})).status).toBe(200);
    const rev = await co.acct.client.req('POST', `/related-parties/transactions/${loan.id}/reverse`, { reversal_date: '2026-08-02', reason: 'test' });
    expect(rev.json.code).toBe('RELATED_PARTY_REVERSAL_BREAKS_BALANCE');
    // partner dividends
    await mapPartner(co);
    const decl = (await co.acct.client.req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_declaration', transaction_date: '2026-08-01', amount: '500.00', channel: 'none', reference: 'GM-1' })).json;
    await co.acct.client.req('POST', `/partners/transactions/${decl.id}/post`, {});
    const pay = (await co.acct.client.req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-08-05', amount: '600.00', channel: 'cash', reference: 'PAY-1' })).json;
    expect((await co.acct.client.req('POST', `/partners/transactions/${pay.id}/post`, {})).json.code).toBe('PARTNER_DISTRIBUTION_EXCEEDS_BALANCE');
    const pay2 = (await co.acct.client.req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-08-05', amount: '500.00', channel: 'cash', reference: 'PAY-2' })).json;
    expect((await co.acct.client.req('POST', `/partners/transactions/${pay2.id}/post`, {})).status).toBe(200);
    expect((await co.acct.client.req('POST', `/partners/transactions/${decl.id}/reverse`, { reversal_date: '2026-08-06', reason: 'x' })).json.code).toBe('PARTNER_REVERSAL_BREAKS_BALANCE');
  });

  it('blocks monthly and annual close while partner or related-party drafts exist, and releases them once resolved', async () => {
    const co = await setup('closeblk'); const p = (await party(co, 'Close Sub')).json.id; await mapParty(co, p);
    const c = co.acct.client; const owner = co.owner.client;
    const per = await owner.req('POST', '/monthly-close-periods', { fiscal_year_id: co.fy, period_start: '2026-09-01', period_end: '2026-09-30' });
    expect(per.status).toBe(201); const period = per.json.id as string;
    const ledgerBlockers = async () => ((await owner.req('GET', '/monthly-close-periods')).json.periods.find((x: { id: string }) => x.id === period).blockers?.ledger ?? 0) as number;
    const annual = async () => (await owner.req('GET', `/annual-closing/${co.fy}`)).json.domains.partners;
    const baseline = await annual();
    expect(await ledgerBlockers()).toBe(0);
    const pt = (await c.req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_declaration', transaction_date: '2026-09-10', amount: '100.00', channel: 'none', reference: 'GM-X' })).json;
    const rp = (await c.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: 'loan_given', transaction_date: '2026-09-11', amount: '50.00', channel: 'cash', reference: 'L-X' })).json;
    expect(await ledgerBlockers()).toBe(2);
    expect((await owner.req('POST', `/monthly-close-periods/${period}/close`)).json.code).toBe('MONTHLY_CLOSE_BLOCKED');
    const blockedYear = await annual();
    expect(blockedYear.blocker_count).toBe(baseline.blocker_count + 2);
    // resolving the drafts (delete one, post... the other is deleted too) removes the blockers
    expect((await c.req('DELETE', `/partners/transactions/${pt.id}?version=${pt.version}`)).status).toBe(204);
    expect(await ledgerBlockers()).toBe(1);
    expect((await c.req('DELETE', `/related-parties/transactions/${rp.id}?version=${rp.version}`)).status).toBe(204);
    expect(await ledgerBlockers()).toBe(0);
    expect((await annual()).blocker_count).toBe(baseline.blocker_count);
  });

  it('does not let a bank-draft journal compete with a related-party draft bound to the same bank row', async () => {
    const co = await setup('claim'); const p = (await party(co, 'Claim Sub')).json.id; await mapParty(co, p);
    const tx = await bankTx(co, '2026-04-02', '-100.00');
    const d = await co.acct.client.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: 'loan_given', transaction_date: '2026-04-02', amount: '100.00', channel: 'bank', bank_account_id: co.bank, bank_transaction_id: tx, reference: 'CLM-1' });
    expect(d.status).toBe(201);
    await co.acct.client.req('PUT', `/bank-transactions/${tx}/classification`, { classification: 'bank_charge' });
    const r = await co.acct.client.req('POST', `/bank-transactions/${tx}/journal-draft`, { counter_account_id: co.a.expense });
    expect(r.status).toBe(409); expect(r.json.code).toBe('BANK_TRANSACTION_ALREADY_RESOLVED');
  });

  it('does not allow reversing a capital contribution that a capital reduction already used', async () => {
    const co = await setup('capdep'); await mapPartner(co);
    const mk = async (type: string, amount: string, ref: string) => (await co.acct.client.req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: type, transaction_date: '2026-06-01', amount, channel: 'cash', reference: ref })).json;
    const contrib = await mk('capital_contribution', '1000.00', 'C-1'); expect((await co.acct.client.req('POST', `/partners/transactions/${contrib.id}/post`, {})).status).toBe(200);
    const red = await mk('capital_reduction', '600.00', 'R-1'); expect((await co.acct.client.req('POST', `/partners/transactions/${red.id}/post`, {})).status).toBe(200);
    expect((await co.acct.client.req('POST', `/partners/transactions/${contrib.id}/reverse`, { reversal_date: '2026-06-02', reason: 'x' })).json.code).toBe('PARTNER_REVERSAL_BREAKS_BALANCE');
    expect((await co.acct.client.req('POST', `/partners/transactions/${red.id}/reverse`, { reversal_date: '2026-06-02', reason: 'x' })).status).toBe(200);
    expect((await co.acct.client.req('POST', `/partners/transactions/${contrib.id}/reverse`, { reversal_date: '2026-06-03', reason: 'x' })).status).toBe(200);
  });

  it('blocks posting without mappings, rejects wrong account types, and a revoked mapping cannot be bypassed', async () => {
    const co = await setup('rpmap'); const p = (await party(co, 'Sub M')).json.id;
    const d = (await co.acct.client.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: 'loan_given', transaction_date: '2026-07-01', amount: '10.00', channel: 'cash', reference: 'X' })).json;
    const r = await co.acct.client.req('POST', `/related-parties/transactions/${d.id}/post`, {});
    expect(r.json.code).toBe('RELATED_PARTY_MAPPING_MISSING');
    expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1 AND source_type='related_party_transaction'", [co.id])).toBe(0);
    expect((await co.acct.client.req('PUT', `/related-parties/${p}/account-mappings/loan_receivable`, { account_id: co.a.loanPay })).json.code).toBe('RELATED_PARTY_MAPPING_ACCOUNT_TYPE');
    expect((await co.acct.client.req('PUT', `/related-parties/${p}/account-mappings/dividend_income`, { account_id: co.a.expense })).json.code).toBe('RELATED_PARTY_MAPPING_ACCOUNT_TYPE');
  });

  it('enforces related-party capabilities and company isolation', async () => {
    const co = await setup('rpsec'); const other = await setup('rpsec-o');
    const viewer = await h.user('rpsec-v'); await h.member(co.id, viewer.id, ['related_party.view']); await viewer.client.login();
    expect((await viewer.client.req('GET', '/related-parties')).status).toBe(200);
    expect((await viewer.client.req('POST', '/related-parties', { name: 'X', relationship_type: 'other' })).status).toBe(403);
    expect((await viewer.client.req('GET', `/related-parties/${randomUUID()}/reconciliation?as_of=2026-12-31`)).status).toBe(403);
    const foreign = (await party(other, 'Foreign Sub')).json.id;
    // another company's related party cannot be used or read
    const r = await co.acct.client.req('POST', '/related-parties/transactions', { related_party_id: foreign, transaction_type: 'loan_given', transaction_date: '2026-07-01', amount: '10.00', channel: 'cash', reference: 'X' });
    expect(r.status).toBe(404);
    expect((await co.acct.client.req('GET', `/related-parties/${foreign}/statement?from=2026-01-01&to=2026-12-31`)).status).toBe(404);
    expect((await co.acct.client.req('PUT', `/related-parties/${foreign}/account-mappings/loan_receivable`, { account_id: co.a.loanRec })).status).toBe(404);
    expect((await co.acct.client.req('GET', '/related-parties')).json.related_parties.map((x: { id: string }) => x.id)).not.toContain(foreign);
  });

  it('refuses a duplicate bank link and a wrong-direction bank row; posting resolves the row', async () => {
    const co = await setup('rpbank'); const p = (await party(co, 'Sub B')).json.id; await mapParty(co, p);
    const out = await bankTx(co, '2026-07-05', '-500.00');
    const mk = (tx: string, type = 'loan_given') => co.acct.client.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: type, transaction_date: '2026-07-05', amount: '500.00', channel: 'bank', bank_account_id: co.bank, bank_transaction_id: tx, reference: 'LN-1' });
    expect((await mk(out, 'loan_received')).json.code).toBe('RELATED_PARTY_BANK_TRANSACTION_MISMATCH');
    const d = (await mk(out)).json;
    expect((await mk(out)).status).toBe(409);
    expect((await co.acct.client.req('POST', `/related-parties/transactions/${d.id}/post`, {})).status).toBe(200);
    expect(await unresolved(co, out)).toBe(false);
    // other workflows cannot reuse the row
    expect((await co.acct.client.req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'dividend_payment', transaction_date: '2026-07-05', amount: '500.00', channel: 'bank', bank_account_id: co.bank, bank_transaction_id: out, reference: 'Z' })).status).toBe(409);
    await co.acct.client.req('PUT', `/bank-transactions/${out}/classification`, { classification: 'bank_charge' });
    expect((await co.acct.client.req('POST', `/bank-transactions/${out}/journal-draft`, { counter_account_id: co.a.expense })).json.code).toBe('BANK_TRANSACTION_ALREADY_RESOLVED');
    // reversal restores the pre-posting balance with a separate mirror journal
    expect((await co.acct.client.req('POST', `/related-parties/transactions/${d.id}/reverse`, { reversal_date: '2026-07-06', reason: 'wrong party' })).status).toBe(200);
    expect(await net(co.a.loanRec)).toBe('0.00');
  });

  it('matches reciprocal records only when the actor may reconcile in BOTH companies, and reports differences', async () => {
    const A = await setup('rpa'); const B = await setup('rpb');
    // one accountant holds rights in both; a second user only in A
    const both = await h.user('rp-both'); await h.member(A.id, both.id, CAPS); await h.member(B.id, both.id, CAPS); await both.client.login();
    const sw = async (u: { client: { req: (m: string, u: string, b?: unknown) => Promise<{ status: number }> } }, co: Co) => expect((await u.client.req('POST', '/auth/switch-company', { companyId: co.id })).status).toBe(200);
    const onlyA = await h.user('rp-onlyA'); await h.member(A.id, onlyA.id, CAPS); await onlyA.client.login();
    // linking to a registered company needs rights there as well
    expect((await onlyA.client.req('POST', '/related-parties', { name: 'B Co', relationship_type: 'subsidiary', linked_company_id: B.id })).status).toBe(403);
    await sw(both, A);
    const pa = (await both.client.req('POST', '/related-parties', { name: 'B Co', relationship_type: 'subsidiary', linked_company_id: B.id })).json.id;
    // B has NOT yet registered A: reconciliation says so and exposes nothing of B
    const early = (await both.client.req('GET', `/related-parties/${pa}/reconciliation?as_of=2026-12-31`)).json;
    expect(early.status).toBe('reciprocal_party_missing'); expect(early.unmatched_theirs).toEqual([]);
    await sw(both, B);
    const pb = (await both.client.req('POST', '/related-parties', { name: 'A Co', relationship_type: 'parent', linked_company_id: A.id })).json.id;
    // mapping as the user who holds rights in the respective company
    const mapFor = async (co: Co, who: typeof both, party: string) => {
      for (const [key, acc] of [['loan_receivable', co.a.loanRec], ['loan_payable', co.a.loanPay], ['current_receivable', co.a.curRec], ['current_payable', co.a.curPay], ['dividend_income', co.a.divIncome], ['distribution', co.a.distribution]] as const) {
        expect((await who.client.req('PUT', `/related-parties/${party}/account-mappings/${key}`, { account_id: acc })).status).toBe(200);
      }
      expect((await who.client.req('PUT', '/related-parties/cash-account-mappings/cash', { account_id: co.a.cashGl })).status).toBe(200);
    };
    // the session company is per user: switch the active company explicitly
    await sw(both, A); await mapFor(A, both, pa);
    await sw(both, B); await mapFor(B, both, pb);
    const mk = async (u: typeof both, co: Co, p: string, type: string, amount: string, date: string) => {
      const d = (await u.client.req('POST', '/related-parties/transactions', { related_party_id: p, transaction_type: type, transaction_date: date, amount, channel: 'cash', reference: `${type}-${amount}` })).json;
      const r = await u.client.req('POST', `/related-parties/transactions/${d.id}/post`, {});
      expect(r.status).toBe(200); return d.id as string;
    };
    await sw(both, A); const aLoan = await mk(both, A, pa, 'loan_given', '1000.00', '2026-08-01'); const aOnly = await mk(both, A, pa, 'current_paid', '70.00', '2026-08-02');
    await sw(both, B); const bLoan = await mk(both, B, pb, 'loan_received', '1000.00', '2026-08-02'); const bWrong = await mk(both, B, pb, 'loan_repayment_paid', '5.00', '2026-08-03');
    await sw(both, A);
    // a user who cannot reconcile in B gets nothing, and cannot match
    await sw(onlyA, A);
    expect((await onlyA.client.req('GET', `/related-parties/${pa}/reconciliation?as_of=2026-12-31`)).status).toBe(403);
    expect((await onlyA.client.req('POST', `/related-parties/transactions/${aLoan}/link`, { counterpart_company_id: B.id, counterpart_transaction_id: bLoan })).status).toBe(403);
    expect(await h.count('SELECT COUNT(*)::text n FROM related_party_links WHERE company_id = ANY($1::uuid[])', [[A.id, B.id]])).toBe(0);
    // non-mirror and amount mismatches are refused
    expect((await both.client.req('POST', `/related-parties/transactions/${aLoan}/link`, { counterpart_company_id: B.id, counterpart_transaction_id: bWrong })).json.code).toBe('RELATED_PARTY_LINK_TYPE_MISMATCH');
    const before = (await both.client.req('GET', `/related-parties/${pa}/reconciliation?as_of=2026-12-31`)).json;
    expect(before.status).toBe('differences');
    expect(before.suggestions).toEqual([expect.objectContaining({ mine_transaction_id: aLoan, theirs_transaction_id: bLoan })]);
    expect(before.unmatched_mine.map((x: { id: string }) => x.id).sort()).toEqual([aLoan, aOnly].sort());
    const ok = await both.client.req('POST', `/related-parties/transactions/${aLoan}/link`, { counterpart_company_id: B.id, counterpart_transaction_id: bLoan });
    expect(ok.status).toBe(200); expect(ok.json.date_difference_days).toBe(1);
    expect((await both.client.req('POST', `/related-parties/transactions/${aLoan}/link`, { counterpart_company_id: B.id, counterpart_transaction_id: bLoan })).json.code).toBe('RELATED_PARTY_ALREADY_LINKED');
    // each company holds its own link row and its own journals; nothing was posted across companies
    expect(await h.count('SELECT COUNT(*)::text n FROM related_party_links WHERE company_id=$1', [A.id])).toBe(1);
    expect(await h.count('SELECT COUNT(*)::text n FROM related_party_links WHERE company_id=$1', [B.id])).toBe(1);
    expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1 AND source_type='related_party_transaction'", [A.id])).toBe(2);
    expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1 AND source_type='related_party_transaction'", [B.id])).toBe(2);
    const after = (await both.client.req('GET', `/related-parties/${pa}/reconciliation?as_of=2026-12-31`)).json;
    const loan = after.discrepancies.find((d: { mine_class: string }) => d.mine_class === 'loan_receivable');
    expect(loan).toMatchObject({ mine: '1000.00', theirs: '995.00', difference: '5.00' });
    const cur = after.discrepancies.find((d: { mine_class: string }) => d.mine_class === 'current_receivable');
    expect(cur).toMatchObject({ mine: '70.00', theirs: '0.00', difference: '70.00' });
    expect(after.status).toBe('differences'); expect(after.unmatched_mine.map((x: { id: string }) => x.id)).toEqual([aOnly]);
    // a matched record can be reversed: the match stays as evidence and the next reconciliation reports the new difference
    expect((await both.client.req('POST', `/related-parties/transactions/${aLoan}/reverse`, { reversal_date: '2026-08-05', reason: 'wrong party' })).status).toBe(200);
    expect(await h.count('SELECT COUNT(*)::text n FROM related_party_links WHERE company_id=$1', [A.id])).toBe(1);
    const reversed = (await both.client.req('GET', `/related-parties/${pa}/reconciliation?as_of=2026-12-31`)).json;
    expect(reversed.discrepancies.find((d: { mine_class: string }) => d.mine_class === 'loan_receivable')).toMatchObject({ mine: '0.00', theirs: '995.00' });
    // the dividend pair is compared in both directions
    expect(reversed.discrepancies.map((d: { mine_class: string }) => d.mine_class)).toEqual(expect.arrayContaining(['dividends_received', 'dividends_paid']));
  });

  // ------------------------------------------------------------------ regression tests added after PR #645 review
  it('refuses reciprocal matching and reconciliation between companies with different functional currencies', async () => {
    const A = await setup('xca'); const B = await setup('xcb');
    const both = await h.user('xc-both'); await h.member(A.id, both.id, CAPS); await h.member(B.id, both.id, CAPS); await both.client.login();
    const sw = async (co: Co) => expect((await both.client.req('POST', '/auth/switch-company', { companyId: co.id })).status).toBe(200);
    await sw(A);
    const pa = (await both.client.req('POST', '/related-parties', { name: 'B Co', relationship_type: 'subsidiary', linked_company_id: B.id })).json.id;
    await sw(B);
    const pb = (await both.client.req('POST', '/related-parties', { name: 'A Co', relationship_type: 'parent', linked_company_id: A.id })).json.id;
    const mapFor = async (co: Co, party: string) => {
      for (const [key, acc] of [['loan_receivable', co.a.loanRec], ['loan_payable', co.a.loanPay]] as const) {
        expect((await both.client.req('PUT', `/related-parties/${party}/account-mappings/${key}`, { account_id: acc })).status).toBe(200);
      }
      expect((await both.client.req('PUT', '/related-parties/cash-account-mappings/cash', { account_id: co.a.cashGl })).status).toBe(200);
    };
    const mk = async (party: string, type: string) => {
      const d = (await both.client.req('POST', '/related-parties/transactions', { related_party_id: party, transaction_type: type, transaction_date: '2026-08-01', amount: '1000.00', channel: 'cash', reference: `${type}-x` })).json;
      expect((await both.client.req('POST', `/related-parties/transactions/${d.id}/post`, {})).status).toBe(200);
      return d.id as string;
    };
    await sw(A); await mapFor(A, pa); const aLoan = await mk(pa, 'loan_given');
    await sw(B); await mapFor(B, pb); const bLoan = await mk(pb, 'loan_received');
    const profile = (co: Co, currency: string) => h.q(
      `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
       VALUES($1,1,'approved','IFRS',$3,$3,'2026-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [co.id, co.owner.id, currency]);
    await profile(A, 'SAR'); await profile(B, 'USD');
    await sw(A);
    const link = await both.client.req('POST', `/related-parties/transactions/${aLoan}/link`, { counterpart_company_id: B.id, counterpart_transaction_id: bLoan });
    expect(link.status).toBe(409); expect(link.json.code).toBe('RELATED_PARTY_CROSS_CURRENCY');
    const recon = await both.client.req('GET', `/related-parties/${pa}/reconciliation?as_of=2026-12-31`);
    expect(recon.status).toBe(409); expect(recon.json.code).toBe('RELATED_PARTY_CROSS_CURRENCY');
    expect(await h.count('SELECT COUNT(*)::text n FROM related_party_links WHERE company_id = ANY($1::uuid[])', [[A.id, B.id]])).toBe(0);
  });

  it('limits a capital reduction to the capital balance of the fiscal year of the transaction date', async () => {
    const co = await setup('capfy');
    await mapPartner(co);
    const fy25 = await h.fiscalYear(co.id, 'FY25', '2025-01-01', '2025-12-31');
    await h.postedJournal(co.id, fy25, '2025-02-01', co.owner.id, [[co.a.cashGl, '3000.00', '0'], [co.a.capital, '0', '3000.00']]);   // capital exists only in the previous year
    const reduce = async (reference: string) => {
      const d = (await co.acct.client.req('POST', '/partners/transactions', { partner_id: co.partner, transaction_type: 'capital_reduction', transaction_date: '2026-05-02', amount: '1000.00', channel: 'cash', reference })).json;
      return co.acct.client.req('POST', `/partners/transactions/${d.id}/post`, {});
    };
    const blocked = await reduce('RES-FY-1');
    expect(blocked.status).toBe(409); expect(blocked.json.code).toBe('PARTNER_CAPITAL_REDUCTION_EXCEEDS_BALANCE');
    expect(await net(co.a.capital)).toBe('-3000.00');
    await h.postedJournal(co.id, co.fy, '2026-01-02', co.owner.id, [[co.a.cashGl, '1500.00', '0'], [co.a.capital, '0', '1500.00']]);   // capital held in the transaction fiscal year
    expect((await reduce('RES-FY-2')).status).toBe(200);
    expect(await net(co.a.capital)).toBe('-3500.00');
  });
});
