import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { useOwnDatabase } from './helpers/own-database';
import { reply as ok, vatCompany, VatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-002 batch B: corrections of posted payments and recognitions (G-08), credit notes (G-12), advances (G-13), government payments (G-14), sub-ledger blocker.
// Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('corrections, advances and credit notes (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>, release: () => Promise<void>;
  beforeAll(async () => { release = await useOwnDatabase(); h = await startHarness(); });
  afterAll(async () => { await h?.close(); await release?.(); });

  const DAYS = ['01-31', '02-28', '03-31', '04-30', '06-30', '12-31'];
  /** The registers equal the ledger on every date, and the ledger balances. */
  const agree = async (co: VatCompany, days = DAYS) => {
    for (const day of days) {
      const r = ok(await co.req('GET', `/subledger-reconciliation?as_of_date=${co.y(day)}`), 200);
      expect([day, r.payable.difference, r.receivable.difference], JSON.stringify([r.payable.accounts, r.receivable.accounts])).toEqual([day, '0.00', '0.00']);
    }
  };
  const lock = (co: VatCompany, months: string[]) => Promise.all(months.map(async (m) => h.q("UPDATE monthly_close_periods SET status='closed' WHERE id=$1", [await co.month(co.y(`${m}-01`))])));
  const frozen = (id: string) => h.q('SELECT j.*,(SELECT json_agg(l ORDER BY l.sequence) FROM journal_lines l WHERE l.journal_entry_id=j.id) lines FROM journal_entries j WHERE j.id=$1', [id]);
  const balance = async (co: VatCompany, account: string) => (await h.q<{ x: string }>("SELECT COALESCE(SUM(l.debit-l.credit),0)::numeric(18,2)::text x FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND j.status='posted' AND l.account_id=$2", [co.id, account]))[0]!.x;
  const map = async (co: VatCompany) => { for (const [k, v] of [['receivable', co.a.ar], ['payable', co.a.ap], ['sales_revenue', co.a.revenue], ['purchase_expense', co.a.expense]] as const) ok(await co.map(k, v), 200); };
  const correct = (co: VatCompany, journal: string, extra: Record<string, unknown> = {}) => co.req('POST', `/journals/${journal}/correct-source`, { reason: 'Entered on the wrong item', ...extra });
  /** Pays a document from the bank and posts the payment. */
  const pay = async (co: VatCompany, document: string, date: string, amount: string, postOn = date, line?: string) => {
    const bank = line ?? await co.bankLine(date, `-${amount}`);
    if (!line) ok(await co.req('POST', `/bank-transactions/${bank}/match`, { document_id: document }));
    const s = ok(await co.req('POST', `/documents/${document}/settlements`, { bank_transaction_id: bank, amount })).settlement;
    return { bank, id: s.id as string, postingDate: s.posting_date, journal: await co.journal(postOn, [[co.a.ap, amount, '0'], [co.a.bank, '0', amount]], { source_type: 'document_settlement', source_id: s.id }) };
  };
  const postSettlement = async (co: VatCompany, settlement: string) => { const j = ok(await co.req('POST', `/accounting/obligation-settlements/${settlement}/journal`, {})); ok(await co.req('POST', `/journals/${j.id}/post`, {}), 200); return j.id as string; };
  /** An approved, posted invoice through the real routes. */
  const invoice = async (co: VatCompany, direction: 'sales' | 'purchase', net: string, date: string, treatment: 'standard' | 'out_of_scope' = 'standard') => {
    const draft = ok(await co.req('POST', '/invoices', { direction, counterparty_id: direction === 'sales' ? co.customer : co.supplier, issue_date: date, tax_point_date: date, ...(direction === 'purchase' ? { external_reference: `S-${Math.random()}` } : {}),
      lines: [{ description: 'x', quantity: '1', unit_price: net, vat_rate: treatment === 'standard' ? '15' : '0', vat_treatment: treatment, ...(direction === 'purchase' && treatment === 'standard' ? { vat_recoverability: 'fully_recoverable' } : {}) }] })).invoice;
    const submitted = ok(await co.req('POST', `/invoices/${draft.id}/submit`, { version: draft.version }), 200).invoice;
    const approved = ok(await co.req('POST', `/invoices/${draft.id}/approve`, { version: submitted.version }), 200);
    ok(await co.req('POST', `/journals/${approved.journal_id}/post`, {}), 200);
    return { id: draft.id as string, obligation: approved.obligation_id as string, journal: approved.journal_id as string };
  };
  const note = async (co: VatCompany, invoiceId: string, type: 'credit' | 'debit', net: string, date: string, purchase = false, treatment: 'standard' | 'out_of_scope' = 'standard') => ok(await co.req('POST', `/invoices/${invoiceId}/adjustments`, { adjustment_type: type, external_number: `N-${Math.random()}`, adjustment_date: date, reason: 'return',
    lines: [{ description: 'x', vat_treatment: treatment, vat_rate: treatment === 'standard' ? '15' : '0', net_amount: net, ...(purchase && treatment === 'standard' ? { vat_recoverability: 'fully_recoverable' } : {}) }] })).adjustment;

  it('G-08: a posted payment in a closed month is reversed in the next open month and entered again; nothing posted changes', async () => {
    const co = await vatCompany(h, 'pc-a'); await co.workAs('finance_manager'); await h.q("UPDATE accounts SET cash_flow_category='operating' WHERE company_id=$1", [co.id]);
    const right = await co.purchase(1000, co.y('01-10')), wrong = await co.purchase(1000, co.y('01-12')), paid = await pay(co, wrong.id, co.y('02-05'), '1150.00');
    await agree(co); await lock(co, ['01', '02']);
    const before = await frozen(paid.journal);
    expect((await co.req('DELETE', `/documents/${wrong.id}/settlements/${paid.id}`, { reason: 'x' })).status).toBe(409);
    const done = ok(await correct(co, paid.journal));
    expect(done).toMatchObject({ source_type: 'document_settlement', original_date: co.y('02-05'), reversal_date: co.y('03-01'), replacement_obligation: null });
    expect(await frozen(paid.journal)).toEqual(before);
    await agree(co); // the payment counts until the reversal date, so the closed months still agree
    expect((await correct(co, paid.journal)).json.code).toBe('CORRECTION_ALREADY_DONE');

    // The bank row is linked again, to the right document, although its own month is closed; the new entry goes to the open month.
    ok(await co.req('DELETE', `/bank-transactions/${paid.bank}/match`), 200); ok(await co.req('POST', `/bank-transactions/${paid.bank}/match`, { document_id: right.id }));
    const again = await pay(co, right.id, co.y('02-05'), '1150.00', co.y('03-01'), paid.bank);
    expect(again.postingDate).toBe(co.y('03-01')); await agree(co); expect(await balance(co, co.a.bank)).toBe('-1150.00'); expect(await balance(co, co.a.ap)).toBe('-1150.00');
    const flow = ok(await co.req('GET', `/financial-statements/cash-flow?fiscal_year_id=${co.fy}`), 200); expect(JSON.stringify(flow)).toContain('-1150.00');
    expect(ok(await co.req('GET', `/posted-corrections?document_id=${wrong.id}`), 200).corrections).toHaveLength(1);
    const log = await h.q<{ reason: string; actor_user_id: string }>("SELECT reason,actor_user_id FROM audit_log WHERE company_id=$1 AND action='posted_source.correct'", [co.id]); expect(log).toHaveLength(1); expect(log[0]!.reason).toBe('Entered on the wrong item');
    // An ordinary bank row of the closed month is still refused.
    expect((await co.req('POST', `/bank-transactions/${await co.bankLine(co.y('02-06'), '-10.00')}/match`, { document_id: wrong.id })).status).toBe(409);
  });

  it('G-08: a payment whose bank row was reconciled in a closed month can be moved to the right document and reconciled again', async () => {
    const co = await vatCompany(h, 'pc-a2'); await co.workAs('finance_manager');
    const right = await co.purchase(1000, co.y('01-10')), wrong = await co.purchase(1000, co.y('01-12')), paid = await pay(co, wrong.id, co.y('02-05'), '1150.00');
    ok(await co.req('POST', `/bank-transactions/${paid.bank}/reconciliation`, { status: 'reconciled' }), 200);
    await lock(co, ['01', '02']);
    ok(await correct(co, paid.journal));
    expect((await h.q('SELECT reconciliation_status s,reconciled_at a FROM bank_transactions WHERE id=$1', [paid.bank]))[0]).toEqual({ s: 'matched', a: null });
    expect(await h.count("SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND entity_id=$2 AND action='bank_transaction.reopen_reconciliation'", [co.id, paid.bank])).toBe(1);
    ok(await co.req('DELETE', `/bank-transactions/${paid.bank}/match`), 200); ok(await co.req('POST', `/bank-transactions/${paid.bank}/match`, { document_id: right.id }));
    await pay(co, right.id, co.y('02-05'), '1150.00', co.y('03-01'), paid.bank);
    ok(await co.req('POST', `/bank-transactions/${paid.bank}/reconciliation`, { status: 'reconciled' }), 200);
    await agree(co);
  });

  it('G-08: a custody funding of a reconciled bank row in a closed month is corrected, and the row can be used again', async () => {
    const co = await vatCompany(h, 'pc-a3'); await co.workAs('finance_manager');
    const bank = await co.bankLine(co.y('02-05'), '-500.00'), doc = await co.purchase(434.78, co.y('01-10'));
    const custody = ok(await co.req('POST', '/custodies', { recipient_user_id: co.holder.id, bank_transaction_id: bank, purpose: null })), id = custody.custody?.id ?? custody.id;
    const match = (await h.q<{ id: string }>("SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1 AND match_type='custody_funding'", [bank]))[0]!.id;
    const journal = await co.journal(co.y('02-05'), [[co.a.custody, '500.00', '0'], [co.a.bank, '0', '500.00']], { source_type: 'custody_funding', source_id: match });
    ok(await co.req('POST', `/bank-transactions/${bank}/reconciliation`, { status: 'reconciled' }), 200);
    await lock(co, ['01', '02']);
    expect(ok(await correct(co, journal))).toMatchObject({ source_type: 'custody_funding', reversal_date: co.y('03-01') });
    expect(await h.count('SELECT COUNT(*) n FROM custody_advances WHERE id=$1', [id])).toBe(0);
    ok(await co.req('POST', `/bank-transactions/${bank}/match`, { document_id: doc.id }));
    expect(await balance(co, co.a.custody)).toBe('0.00');
  });

  it('G-08: a recognition is corrected after its payment, recognised again once, and its VAT follows', async () => {
    const co = await vatCompany(h, 'pc-b'); await co.workAs('finance_manager');
    const bought = await co.purchase(1000, co.y('01-10')), paid = await pay(co, bought.id, co.y('02-05'), '1150.00');
    expect((await correct(co, bought.journal)).json).toMatchObject({ code: 'CORRECTION_HAS_PAYMENTS', details: { payments: 1 } });
    ok(await correct(co, paid.journal)); await lock(co, ['01']);
    const done = ok(await correct(co, bought.journal));
    expect(done).toMatchObject({ source_type: 'obligation', reversal_date: co.y('02-05'), replacement_obligation: { source_type: 'document', document_id: bought.id, original_amount: '1150.00', recognized_on: co.y('02-05') } });
    await agree(co, ['01-31', '02-04']);
    // Re-entered on the equipment account; the bank row pays it again.
    await co.journal(co.y('02-05'), [[co.a.equipment, '1000.00', '0'], [co.a.vatIn, '150.00', '0'], [co.a.ap, '0', '1150.00']], { source_type: 'obligation', source_id: done.replacement_obligation.id });
    await pay(co, bought.id, co.y('02-05'), '1150.00', co.y('02-05'), paid.bank); await agree(co);
    expect([await balance(co, co.a.expense), await balance(co, co.a.equipment), await balance(co, co.a.ap), await balance(co, co.a.vatIn)]).toEqual(['0.00', '1000.00', '0.00', '150.00']);
    expect(await co.difference(bought.id)).toBeUndefined();
    expect((await h.q('SELECT 1 FROM obligations WHERE document_id=$1 AND NOT is_cancelled', [bought.id]))).toHaveLength(1);
    // Without a replacement the document waits to be recognised again and stays an open item of the month.
    const other = await co.purchase(100, co.y('02-20')); expect(ok(await correct(co, other.journal, { replace: false })).replacement_obligation).toBeNull(); await agree(co);
    expect((await co.monthState(co.y('02-01'))).blockers.ledger).toBeGreaterThan(0);
  });

  it('G-08: needs the permission of the source, one company, a posted source of a supported kind, and an open date', async () => {
    const co = await vatCompany(h, 'pc-c'), bought = await co.purchase(100, co.y('01-10')), paid = await pay(co, bought.id, co.y('02-05'), '115.00');
    const manual = await co.journal(co.y('03-01'), [[co.a.expense, '1.00', '0'], [co.a.bank, '0', '1.00']]);
    const user = async (name: string, caps: string[]) => { const u = await h.user(name); await h.member(co.id, u.id, caps); await u.client.login(); return u.client; };
    expect((await (await user('pc-c1', ['accounting.journal.reverse'])).req('POST', `/journals/${paid.journal}/correct-source`, { reason: 'x' })).json).toMatchObject({ code: 'FORBIDDEN', details: { missing: ['payment.settle'] } });
    expect((await (await user('pc-c2', ['payment.settle'])).req('POST', `/journals/${paid.journal}/correct-source`, { reason: 'x' })).status).toBe(403);
    const other = await vatCompany(h, 'pc-d'); expect((await correct(other, paid.journal)).status).toBe(404);
    expect((await co.req('POST', `/journals/${paid.journal}/correct-source`, { reason: ' ' })).status).toBe(400);
    expect((await correct(co, manual)).json.code).toBe('CORRECTION_SOURCE_UNSUPPORTED');
    expect((await co.req('POST', `/journals/${paid.journal}/reverse`, { accounting_date: co.y('03-01'), reason: 'x' })).json.code).toBe('JOURNAL_REVERSAL_SYSTEM_GENERATED');
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]); expect((await correct(co, paid.journal)).json.code).toBe('CORRECTION_NO_OPEN_DATE');
    // The database refuses a reversal without its record, and any later change of the history.
    await h.q("UPDATE fiscal_years SET status='open' WHERE id=$1", [co.fy]);
    await expect(h.q("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,entry_type,status,created_by,reversal_of_journal_id,reversal_reason) VALUES($1,$2,$3,'x','standard','draft',$4,$5,'x')", [co.id, co.fy, co.y('03-01'), co.owner.id, paid.journal])).rejects.toThrow(/correction record/);
    ok(await correct(co, paid.journal)); await expect(h.q('UPDATE posted_source_corrections SET amount=1 WHERE company_id=$1', [co.id])).rejects.toThrow(/append-only/);
    await expect(h.q('DELETE FROM posted_source_corrections WHERE company_id=$1', [co.id])).rejects.toThrow(/append-only/);
  });

  it('G-13: an over-payment pays the invoice, stays as a balance, is offset, taken back and refunded', async () => {
    const co = await vatCompany(h, 'pc-e'); await co.workAs('finance_manager'); await map(co);
    const advances = await co.account('ADV', 'liability', 'current_liability'), first = await invoice(co, 'sales', '1000.00', co.y('01-10')), second = await invoice(co, 'sales', '200.00', co.y('02-10'));
    const bank = await co.bankLine(co.y('02-05'), '1450.00'), body = { bank_transaction_id: bank, counterparty_id: co.customer, amount: '300.00', balance_account_id: advances, allocations: [{ obligation_id: first.obligation, amount: '1150.00' }] };
    expect((await co.req('POST', '/obligation-advances', body)).json.code).toBe('ADVANCE_NEEDS_TAX_INVOICE');
    expect((await co.req('POST', '/obligation-advances', { ...body, not_consideration: true, balance_account_id: co.a.expense })).json.code).toBe('ADVANCE_ACCOUNT_INVALID');
    expect((await co.req('POST', '/obligation-advances', { ...body, not_consideration: true, amount: '200.00' })).json.code).toBe('OBLIGATION_SETTLEMENT_AMOUNT_MISMATCH');
    expect(await h.q("SELECT 1 FROM obligations WHERE company_id=$1 AND source_type='advance'", [co.id])).toHaveLength(0);
    const advance = ok(await co.req('POST', '/obligation-advances', { ...body, not_consideration: true }));
    for (const s of advance.settlements) await postSettlement(co, s.id);
    await agree(co); expect([await balance(co, advances), await balance(co, co.a.bank)]).toEqual(['-300.00', '1450.00']);

    const offset = { payable_obligation_id: advance.balance_obligation_id, receivable_obligation_id: second.obligation, amount: '230.00', offset_date: co.y('02-15') };
    expect((await co.req('POST', '/obligation-offsets', { ...offset, amount: '230.01' })).json).toMatchObject({ code: 'OFFSET_EXCEEDS_BALANCE', details: { payable_outstanding: '300.00', receivable_outstanding: '230.00' } });
    expect((await co.req('POST', '/obligation-offsets', { ...offset, offset_date: co.y('02-09') })).json.code).toBe('OFFSET_DATE_INVALID');
    expect((await co.req('POST', '/obligation-offsets', { ...offset, receivable_obligation_id: advance.cash_obligation_id })).json.code).toBe('OFFSET_NOT_ELIGIBLE');
    const used = ok(await co.req('POST', '/obligation-offsets', offset)); await agree(co); expect(await balance(co, advances)).toBe('-70.00');
    expect((await correct(co, advance.journal_entry_id)).json.code).toBe('CORRECTION_HAS_PAYMENTS');
    await lock(co, ['01', '02']);
    expect(ok(await co.req('POST', `/obligation-offsets/${used.id}/reverse`, { reason: 'wrong invoice' }))).toMatchObject({ reversal_date: co.y('03-01') }); await agree(co);
    expect((await co.req('POST', `/obligation-offsets/${used.id}/reverse`, { reason: 'x' })).json.code).toBe('OFFSET_ALREADY_REVERSED');
    const refund = ok(await co.req('POST', `/obligations/${advance.balance_obligation_id}/settlements`, { bank_transaction_id: await co.bankLine(co.y('03-20'), '-300.00'), amount: '300.00' }));
    await postSettlement(co, refund.id); await agree(co); expect(await balance(co, advances)).toBe('0.00');
    expect((await co.req('POST', '/obligation-offsets', { ...offset, amount: '1.00', offset_date: co.y('03-25') })).json.code).toBe('OFFSET_EXCEEDS_BALANCE');
  });

  it('G-13: a supplier advance pays a document through an offset, and is corrected as one entry', async () => {
    const co = await vatCompany(h, 'pc-f'); await co.workAs('company_manager'); await map(co);
    const prepaid = await co.account('PRE', 'asset', 'current_asset'), body = { counterparty_id: co.supplier, balance_account_id: prepaid };
    const advance = ok(await co.req('POST', '/obligation-advances', { ...body, bank_transaction_id: await co.bankLine(co.y('01-05'), '-1150.00'), amount: '1150.00' })); await postSettlement(co, advance.settlements[0].id);
    const bought = await co.purchase(1000, co.y('02-10')), payable = (await h.q<{ id: string }>('SELECT id FROM obligations WHERE document_id=$1', [bought.id]))[0]!.id; await agree(co);
    ok(await co.req('POST', '/obligation-offsets', { payable_obligation_id: payable, receivable_obligation_id: advance.balance_obligation_id, amount: '1150.00', offset_date: co.y('02-10') })); await agree(co);
    expect([await balance(co, prepaid), await balance(co, co.a.ap)]).toEqual(['0.00', '0.00']);
    // Paid through the offset, so the bank cannot pay the document again.
    const line = await co.bankLine(co.y('03-01'), '-10.00'); ok(await co.req('POST', `/bank-transactions/${line}/match`, { document_id: bought.id })); expect((await co.req('POST', `/documents/${bought.id}/settlements`, { bank_transaction_id: line, amount: '10.00' })).status).toBe(409);
    const second = ok(await co.req('POST', '/obligation-advances', { ...body, bank_transaction_id: await co.bankLine(co.y('03-05'), '-50.00'), amount: '50.00' })), paid = await postSettlement(co, second.settlements[0].id);
    ok(await correct(co, paid)); expect(ok(await correct(co, second.journal_entry_id)).replacement_obligation).toBeNull(); await agree(co); expect(await balance(co, prepaid)).toBe('0.00');
    expect(await h.q("SELECT 1 FROM obligations WHERE company_id=$1 AND id=ANY($2::uuid[]) AND is_cancelled AND corrected_on IS NOT NULL", [co.id, [second.balance_obligation_id, second.cash_obligation_id]])).toHaveLength(2);
  });

  it('G-12: a credit note on a paid invoice of a filed quarter leaves a customer balance and is reported in its own quarter', async () => {
    const co = await vatCompany(h, 'pc-g'); await co.workAs('finance_manager'); await map(co); const credits = await co.account('CRED', 'liability', 'current_liability');
    const sold = await invoice(co, 'sales', '1000.00', co.y('01-10')), s = ok(await co.req('POST', `/obligations/${sold.obligation}/settlements`, { bank_transaction_id: await co.bankLine(co.y('02-05'), '1000.00'), amount: '1000.00' })); await postSettlement(co, s.id);
    ok(await co.fileVat(co.y('01-01'), co.y('03-31')), 200);
    expect((await co.req('POST', `/invoices/${sold.id}/adjustments`, { adjustment_type: 'credit', external_number: 'E1', adjustment_date: co.y('03-20'), reason: 'x', lines: [{ description: 'x', vat_treatment: 'standard', vat_rate: '15', net_amount: '1.00' }] })).json.code).toBe('INVOICE_VAT_PERIOD_CLOSED');
    expect((await co.req('POST', `/invoices/${sold.id}/adjustments`, { adjustment_type: 'credit', external_number: 'E1', adjustment_date: co.y('04-10'), reason: 'x', lines: [{ description: 'x', vat_treatment: 'standard', vat_rate: '15', net_amount: '1.00' }] })).json.code).toBe('INVOICE_ADJUSTMENT_VAT_PERIOD_UNSUPPORTED');
    ok(await co.vatPeriod(co.y('04-01'), co.y('06-30')));
    const n = await note(co, sold.id, 'credit', '400.00', co.y('04-10')); // 460.00 against 150.00 still owed
    expect((await co.req('POST', `/invoice-adjustments/${n.id}/approve`, { version: n.version })).json).toMatchObject({ code: 'INVOICE_ADJUSTMENT_CREDIT_ACCOUNT_REQUIRED', details: { excess_amount: '310.00', account_type: 'liability' } });
    expect((await co.req('POST', `/invoice-adjustments/${n.id}/approve`, { version: n.version, credit_account_id: co.a.expense })).json.code).toBe('INVOICE_ADJUSTMENT_CREDIT_ACCOUNT_INVALID');
    const approved = ok(await co.req('POST', `/invoice-adjustments/${n.id}/approve`, { version: n.version, credit_account_id: credits }), 200); expect(approved.adjustment.excess_amount).toBe('310.00');
    const credit = (await h.q<{ id: string }>('SELECT id FROM obligations WHERE invoice_adjustment_id=$1', [n.id]))[0]!.id, refund = { bank_transaction_id: await co.bankLine(co.y('04-20'), '-310.00'), amount: '310.00' };
    expect((await co.req('POST', `/obligations/${credit}/settlements`, refund)).json.code).toBe('OBLIGATION_NOT_POSTED');
    // The balance follows its note, before and after posting: it is never edited or cancelled on its own.
    const version = Number((await h.q<{ v: number }>('SELECT version v FROM obligations WHERE id=$1', [credit]))[0]!.v);
    for (const change of [{ original_amount: '2.00' }, { is_cancelled: true }, { verification_status: 'unconfirmed' }]) expect((await co.req('PATCH', `/obligations/${credit}`, { ...change, version, reason: 'x' })).json.code, JSON.stringify(change)).toBe('OBLIGATION_FROM_CREDIT_NOTE');
    for (const j of [approved.journal_id, approved.credit_journal_id]) ok(await co.req('POST', `/journals/${j}/post`, {}), 200);
    await agree(co); expect([await balance(co, credits), await balance(co, co.a.ar), await balance(co, co.a.vatOut)]).toEqual(['-310.00', '0.00', '-90.00']);
    expect((await co.differences()).integrity.unresolved).toEqual([]);
    await postSettlement(co, ok(await co.req('POST', `/obligations/${credit}/settlements`, refund)).id); await agree(co); expect(await balance(co, credits)).toBe('0.00');
    expect((await correct(co, approved.credit_journal_id)).json.code).toBe('CORRECTION_USE_DEBIT_NOTE');

    // Cancelling an unposted note takes its balance with it.
    const next = await note(co, sold.id, 'credit', '100.00', co.y('04-25')), a = ok(await co.req('POST', `/invoice-adjustments/${next.id}/approve`, { version: next.version, credit_account_id: credits }), 200);
    ok(await co.req('POST', `/invoice-adjustments/${next.id}/void`, { version: a.adjustment.version, reason: 'mistake' }), 200); await agree(co);
    expect(await h.q('SELECT 1 FROM journal_entries WHERE id=$1', [a.credit_journal_id])).toHaveLength(0); expect((await h.q<{ x: boolean }>('SELECT is_cancelled x FROM obligations WHERE invoice_adjustment_id=$1', [next.id]))[0]!.x).toBe(true);
  });

  it('G-12: a company without VAT registration registers a supplier credit note and offsets it against its next invoice', async () => {
    const co = await vatCompany(h, 'pc-h', { profile: false, mapVat: false });
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
      VALUES($1,1,'approved','IFRS','SAR','SAR',$3,'not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no',$3,$2,$2,NOW())`, [co.id, co.owner.id, co.y('01-01')]);
    await co.workAs('finance_manager'); await map(co); const credits = await co.account('SCR', 'asset', 'current_asset');
    const bought = await invoice(co, 'purchase', '500.00', co.y('01-10'), 'out_of_scope'), s = ok(await co.req('POST', `/obligations/${bought.obligation}/settlements`, { bank_transaction_id: await co.bankLine(co.y('01-20'), '-500.00'), amount: '500.00' })); await postSettlement(co, s.id);
    const n = await note(co, bought.id, 'credit', '200.00', co.y('02-10'), true, 'out_of_scope'), approved = ok(await co.req('POST', `/invoice-adjustments/${n.id}/approve`, { version: n.version, credit_account_id: credits }), 200);
    for (const j of [approved.journal_id, approved.credit_journal_id]) ok(await co.req('POST', `/journals/${j}/post`, {}), 200);
    const next = await invoice(co, 'purchase', '300.00', co.y('03-01'), 'out_of_scope'), credit = (await h.q<{ id: string }>('SELECT id FROM obligations WHERE invoice_adjustment_id=$1', [n.id]))[0]!.id;
    ok(await co.req('POST', '/obligation-offsets', { payable_obligation_id: next.obligation, receivable_obligation_id: credit, amount: '200.00', offset_date: co.y('03-05') })); await agree(co);
    expect([await balance(co, credits), await balance(co, co.a.ap), await balance(co, co.a.expense)]).toEqual(['0.00', '-100.00', '600.00']);
  });

  it('G-14: a government fee with its document is recognised and paid with its reference and period', async () => {
    const co = await vatCompany(h, 'pc-i'); await co.workAs('finance_manager'); const body = await co.party('Municipality', 'government');
    const fee = await co.doc('expense', '500.00', co.y('02-01')); await h.q('UPDATE documents SET counterparty_id=$2 WHERE id=$1', [fee, body]);
    const o = ok(await co.req('POST', '/obligations', { direction: 'payable', counterparty_id: body, document_id: fee, original_amount: '500.00', recognized_on: co.y('02-01'), verification_status: 'confirmed', source_type: 'document' }));
    ok(await co.req('PUT', `/documents/${fee}/vat-review`, { tax_date: co.y('02-01'), treatment: 'out_of_scope', taxable_amount: '500.00', vat_amount: '0.00', review_status: 'reviewed' }), 200);
    await co.journal(co.y('02-01'), [[co.a.expense, '500.00', '0'], [co.a.ap, '0', '500.00']], { source_type: 'obligation', source_id: o.id });
    const bank = await co.bankLine(co.y('02-10'), '-500.00'), details = { payment_reference: ' SADAD-9 ', period_from: co.y('01-01'), period_to: co.y('12-31') }; ok(await co.req('POST', `/bank-transactions/${bank}/match`, { document_id: fee }));
    expect((await co.req('POST', `/documents/${fee}/settlements`, { bank_transaction_id: bank, amount: '500.00', ...details, period_to: null })).status).toBe(400);
    const s = ok(await co.req('POST', `/documents/${fee}/settlements`, { bank_transaction_id: bank, amount: '500.00', ...details })).settlement; expect(s).toMatchObject({ payment_reference: 'SADAD-9', period_from: co.y('01-01'), period_to: co.y('12-31') });
    await co.journal(co.y('02-10'), [[co.a.ap, '500.00', '0'], [co.a.bank, '0', '500.00']], { source_type: 'document_settlement', source_id: s.id }); await agree(co);
    const bought = await co.purchase(10, co.y('03-01')), line = await co.bankLine(co.y('03-02'), '-11.50'); ok(await co.req('POST', `/bank-transactions/${line}/match`, { document_id: bought.id }));
    expect((await co.req('POST', `/documents/${bought.id}/settlements`, { bank_transaction_id: line, amount: '11.50', payment_reference: 'X' })).status).toBe(400);
  });

  it('a register that differs from its control account blocks the month, and correcting the entry opens it again', async () => {
    const co = await vatCompany(h, 'pc-j', { liveFrom: '2024-01-01', frequency: 'monthly' }); await co.workAs('finance_manager');
    await co.purchase(100, co.y('01-10')); const stray = await co.journal(co.y('01-20'), [[co.a.expense, '70.00', '0'], [co.a.ap, '0', '70.00']]);
    const state = await co.monthState(co.y('01-01')); expect(state.blockers).toMatchObject({ subledger: 1, ledger: 0 }); expect(state.ready).toBe(false);
    expect((await co.closeMonth(co.y('01-01'))).json.code).toBe('MONTHLY_CLOSE_BLOCKED');
    const reader = await h.user('pc-j-reader'); await h.member(co.id, reader.id, ['monthly_close.view']); await reader.client.login();
    const seen = (await reader.client.req('GET', '/monthly-close-periods')).json.periods[0]; expect(seen.blockers.subledger).toBeUndefined(); expect(seen).toMatchObject({ has_hidden_blockers: true, ready: false });
    ok(await co.req('POST', `/journals/${stray}/reverse`, { accounting_date: co.y('01-31'), reason: 'belongs to a document' }));
    expect((await co.monthState(co.y('01-01'))).blockers.subledger).toBeUndefined();
    ok(await co.vatPeriod(co.y('01-01'), co.y('01-31'))); const closed = await co.closeMonth(co.y('01-01')); expect(closed.status, JSON.stringify([closed.json, await co.monthState(co.y('01-01'))])).toBe(200);
  });
});
