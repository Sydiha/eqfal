import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { LedgerLine, reply, vatCompany, VatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001 PR-3, G-04 (posting side) and G-07: VAT is recognised once, from the review, on the mapped account; payments settle the recognised receivable or payable.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
describeDatabase('VAT recognition and settlement account controls (PostgreSQL, HTTP)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>, c: VatCompany;
  beforeAll(async () => { h = await startHarness(); c = await vatCompany(h, 'vrc'); }, 60_000);
  afterAll(() => h.close());
  const attempt = async (document: string, obligation: string, date: string, lines: LedgerLine[]) => { const r = await c.tryJournal(date, lines, { source_type: 'obligation', source_id: obligation }); if (r.status !== 200) await h.q("UPDATE journal_entries SET source_type=NULL,source_id=NULL WHERE id=$1 AND status='draft'", [r.id]); return r; };

  it('posts a document only after its review, with exactly the reviewed VAT on the mapped account', async () => {
    const d = await c.doc('purchase', '1150.00', '2025-01-10'), o = await c.obligation(d, '1150.00', '2025-01-10');
    const right: LedgerLine[] = [[c.a.expense, '1000.00', '0'], [c.a.vatIn, '150.00', '0'], [c.a.ap, '0', '1150.00']];
    expect((await attempt(d, o, '2025-01-10', right)).json.code).toBe('VAT_REVIEW_REQUIRED');
    reply(await c.review(d, '2025-01-10', '1000.00', '150.00'), 200);
    expect((await attempt(d, o, '2025-01-10', right)).json.code).toBe('VAT_RECOVERABILITY_REQUIRED');
    reply(await c.req('PUT', `/documents/${d}/vat-review`, { version: 1, tax_date: '2025-01-10', treatment: 'standard', taxable_amount: '1000.00', vat_amount: '150.00', review_status: 'reviewed', recoverability_status: 'partially_recoverable', recoverable_vat_amount: '60.00', recoverability_reason: 'mixed use' }), 200);
    const wrong: LedgerLine[][] = [right, [[c.a.expense, '1150.00', '0'], [c.a.ap, '0', '1150.00']], [[c.a.expense, '1090.00', '0'], [c.a.ar, '60.00', '0'], [c.a.ap, '0', '1150.00']],
      [[c.a.expense, '1090.00', '0'], [c.a.vatPay, '60.00', '0', 'VAT_INPUT'], [c.a.ap, '0', '1150.00']], [[c.a.expense, '1090.00', '0'], [c.a.vatIn, '30.00', '0'], [c.a.vatIn, '30.00', '0'], [c.a.ap, '0', '1150.00']]];
    for (const lines of wrong) { const r = await attempt(d, o, '2025-01-10', lines); expect([r.status, r.json.code, r.json.details], JSON.stringify(r.json)).toEqual([400, 'VAT_LINE_MISMATCH', { expected_vat: '60.00' }]); }
    const ok = await attempt(d, o, '2025-01-10', [[c.a.expense, '1090.00', '0'], [c.a.vatIn, '60.00', '0', 'ضريبة'], [c.a.ap, '0', '1150.00']]); reply(ok, 200);
    expect((await c.linesOf(ok.id)).find((x) => x.code === 'VATIN')).toMatchObject({ debit: '60.00', memo: 'VAT_INPUT' });
    expect((await c.differences()).integrity.unresolved).toEqual([]);
  });

  it('accepts manual entries on VAT accounts only to pay, refund or net VAT', async () => {
    const code = async (lines: LedgerLine[]) => { const r = await c.tryJournal('2025-03-31', lines); return r.status === 200 ? 200 : r.json.code; };
    const refused = 'VAT_MANUAL_ENTRY_NOT_ALLOWED';
    expect(await code([[c.a.vatIn, '100.00', '0'], [c.a.ap, '0', '100.00']])).toBe(refused);
    expect(await code([[c.a.expense, '100.00', '0', 'VAT_INPUT'], [c.a.ap, '0', '100.00']])).toBe(refused);
    expect(await code([[c.a.vatOut, '10.00', '0'], [c.a.revenue, '0', '10.00']])).toBe(refused);
    expect(await code([[c.a.vatOut, '10.00', '0'], [c.a.vatIn, '0', '4.00'], [c.a.vatPay, '0', '6.00']])).toBe(200);
    expect(await code([[c.a.vatPay, '6.00', '0'], [c.a.bank, '0', '6.00']])).toBe(200);
    expect(await code([[c.a.bank, '3.00', '0'], [c.a.vatIn, '0', '3.00']])).toBe(200);
    // A penalty on VAT is an expense against the settlement account: it is not VAT.
    expect(await code([[c.a.expense, '1.00', '0'], [c.a.vatPay, '0', '1.00']])).toBe(200);
  });

  it('asks for the VAT accounts, and leaves companies without a registered profile as they were', async () => {
    const x = await vatCompany(h, 'vrc-unmapped', { mapVat: false }), d = await x.doc('sale', '1150.00', '2025-01-10'); reply(await x.review(d, '2025-01-10', '1000.00', '150.00'), 200);
    const o = await x.obligation(d, '1150.00', '2025-01-10', 'receivable');
    expect((await x.tryJournal('2025-01-10', [[x.a.ar, '1150.00', '0'], [x.a.revenue, '0', '1000.00'], [x.a.vatOut, '0', '150.00']], { source_type: 'obligation', source_id: o })).json.code).toBe('VAT_ACCOUNTS_MISSING');
    const n = await vatCompany(h, 'vrc-none', { profile: false, mapVat: false }), e = await n.doc('purchase', '100.00', '2025-01-10');
    await n.recognise(e, '100.00', '2025-01-10', [[n.a.expense, '100.00', '0'], [n.a.ap, '0', '100.00']]); await n.journal('2025-01-11', [[n.a.vatIn, '5.00', '0'], [n.a.ap, '0', '5.00']]);
    expect(reply(await n.req('GET', '/vat-ledger-differences?start_date=2025-01-01&end_date=2025-12-31'), 200)).toMatchObject({ applicable: false, integrity: null });
  });

  it('applies the same rule to a document paid from custody', async () => {
    const funding = await c.bankLine('2025-01-15', '-5000.00');
    const custody = reply(await c.req('POST', '/custodies', { bank_transaction_id: funding, purpose: 'x', recipient_user_id: c.holder.id })).custody.id;
    const match = (await h.q<{ id: string }>("SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1 AND match_type='custody_funding'", [funding]))[0]!.id;
    await c.journal('2025-01-15', [[c.a.custody, '5000.00', '0'], [c.a.bank, '0', '5000.00']], { source_type: 'custody_funding', source_id: match });
    const d = await c.doc('expense', '1150.00', '2025-01-20'); reply(await c.review(d, '2025-01-20', '1000.00', '150.00', 'fully_recoverable', '150.00'), 200);
    const allocation = reply(await c.req('POST', `/custodies/${custody}/documents`, { document_id: d, amount: '1150.00' })).allocations.find((x: any) => x.document_id === d).id as string;
    const gross = await c.tryJournal('2025-01-20', [[c.a.expense, '1150.00', '0'], [c.a.custody, '0', '1150.00']], { source_type: 'custody_allocation', source_id: allocation });
    expect(gross.json).toMatchObject({ code: 'VAT_LINE_MISMATCH', details: { expected_vat: '150.00' } });
    reply(await c.repost(gross.id, [[c.a.expense, '1000.00', '0'], [c.a.vatIn, '150.00', '0'], [c.a.custody, '0', '1150.00']]), 200);
    expect((await c.differences()).integrity.unresolved).toEqual([]);
  });

  it('settles a document only on the account that recognised it, after it was recognised (G-07)', async () => {
    const d = await c.doc('purchase', '1150.00', '2025-02-10'); reply(await c.review(d, '2025-02-10', '1000.00', '150.00', 'fully_recoverable', '150.00'), 200);
    const line = await c.bankLine('2025-02-15', '-1150.00'); reply(await c.req('POST', `/bank-transactions/${line}/match`, { document_id: d }));
    const s = reply(await c.req('POST', `/documents/${d}/settlements`, { bank_transaction_id: line, amount: '1150.00' }));
    const settlement = s.id ?? s.settlement?.id;
    const draft = await c.tryJournal('2025-02-15', [[c.a.expense, '1000.00', '0'], [c.a.vatIn, '150.00', '0'], [c.a.bank, '0', '1150.00']], { source_type: 'document_settlement', source_id: settlement });
    expect(draft.status).toBe(400); expect(draft.json.error).toContain('SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED');
    const o = await c.obligation(d, '1150.00', '2025-02-10');
    const split = await attempt(d, o, '2025-02-10', [[c.a.expense, '1000.00', '0'], [c.a.vatIn, '150.00', '0'], [c.a.ap, '0', '1000.00'], [c.a.bank, '0', '150.00']]); expect(split.json.error).toContain('SETTLEMENT_JOURNAL_CONTROL_ACCOUNT');
    await c.journal('2025-02-10', [[c.a.expense, '1000.00', '0'], [c.a.vatIn, '150.00', '0'], [c.a.ap, '0', '1150.00']], { source_type: 'obligation', source_id: o });
    const retry = (lines: LedgerLine[]) => c.repost(draft.id, lines);
    for (const lines of [[[c.a.expense, '1150.00', '0'], [c.a.bank, '0', '1150.00']], [[c.a.vatPay, '1150.00', '0'], [c.a.bank, '0', '1150.00']], [[c.a.ap, '1100.00', '0'], [c.a.expense, '50.00', '0'], [c.a.bank, '0', '1150.00']]] as LedgerLine[][]) expect((await retry(lines)).json.error).toContain('SETTLEMENT_JOURNAL_CONTROL_ACCOUNT');
    reply(await retry([[c.a.ap, '1150.00', '0'], [c.a.bank, '0', '1150.00']]), 200);
    expect((await c.differences()).integrity.unresolved).toEqual([]);
  });

  it('settles an opening balance on the receivable or payable accounts of its opening entry (G-07)', async () => {
    const x = await vatCompany(h, 'vrc-open'), ap2 = await x.account('AP2', 'liability', 'current_liability');
    const o = reply(await x.req('POST', '/obligations', { direction: 'payable', counterparty_id: x.supplier, original_amount: '500.00', recognized_on: '2025-01-01', verification_status: 'confirmed', source_type: 'opening_balance' })).id;
    const line = await x.bankLine('2025-02-15', '-500.00'); const s = reply(await x.req('POST', `/obligations/${o}/settlements`, { bank_transaction_id: line, amount: '500.00' }));
    const settlement = s.id ?? s.settlement?.id ?? s.settlements?.[0]?.id;
    const draft = await x.tryJournal('2025-02-15', [[x.a.ap, '300.00', '0'], [ap2, '200.00', '0'], [x.a.bank, '0', '500.00']], { source_type: 'obligation_settlement', source_id: settlement });
    expect(draft.json.error).toContain('SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED');
    const opening = await h.postedJournal(x.id, x.fy, '2025-01-01', x.owner.id, [[x.a.capital, '500.00', '0'], [x.a.ap, '0', '300.00'], [ap2, '0', '200.00']], { entry_type: 'opening_balance' });
    const r = (await h.q<{ id: string }>("INSERT INTO opening_balance_reviews(company_id,fiscal_year_id,status,prepared_by) VALUES($1,$2,'draft',$3) RETURNING id", [x.id, x.fy, x.owner.id]))[0]!.id;
    for (const [account, amount] of [[x.a.ap, '300.00'], [ap2, '200.00']]) await h.q("INSERT INTO opening_balance_items(company_id,review_id,category,account_id,amount,balance_side,counterparty_id,source_type,confidence,created_by) VALUES($1,$2,'payable',$3,$4,'credit',$5,'supplier_statement','high',$6)", [x.id, r, account, amount, x.supplier, x.owner.id]);
    await h.q("UPDATE opening_balance_reviews SET status='in_review',submitted_by=$2,submitted_at=NOW() WHERE id=$1", [r, x.owner.id]); await h.q("UPDATE opening_balance_reviews SET status='approved',approved_by=$2,approved_at=NOW(),journal_entry_id=$3 WHERE id=$1", [r, x.owner.id, opening]);
    expect((await x.repost(draft.id, [[x.a.expense, '500.00', '0'], [x.a.bank, '0', '500.00']])).json.error).toContain('SETTLEMENT_JOURNAL_CONTROL_ACCOUNT');
    reply(await x.repost(draft.id, [[x.a.ap, '300.00', '0'], [ap2, '200.00', '0'], [x.a.bank, '0', '500.00']]), 200);
    const audit = await h.q("SELECT after_data FROM audit_log WHERE company_id=$1 AND action='obligation_settlement.control_account'", [x.id]);
    expect(audit).toHaveLength(1); expect(audit[0]!.after_data).toMatchObject({ basis: 'opening_balance' });
  });
});
