import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { reply, vatCompany, VatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001 PR-3, G-04: the VAT reported equals the VAT in the ledger, item by item and in both directions; each difference has a way out.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
describeDatabase('VAT ledger integrity and VAT corrections (PostgreSQL, HTTP)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>, c: VatCompany;
  beforeAll(async () => { h = await startHarness(); c = await vatCompany(h, 'vli'); }, 60_000);
  afterAll(() => h.close());
  /** What an earlier version accepted: the posting is written without today's controls. */
  const legacy = async (document: string, total: string, date: string, lines: Array<[string, string, string]>, direction: 'payable' | 'receivable' = 'payable') =>
    h.postedJournal(c.id, c.fy, date, c.owner.id, lines, { source_type: 'obligation', source_id: await c.obligation(document, total, date, direction) });

  it('shows nothing for right postings, an opening balance, netting, payment and refund', async () => {
    await c.purchase(1000, '2025-01-10'); await c.sale(2000, '2025-01-13');
    const part = await c.doc('purchase', '1150.00', '2025-01-11'); reply(await c.review(part, '2025-01-11', '1000.00', '150.00', 'partially_recoverable', '75.00'), 200);
    await c.recognise(part, '1150.00', '2025-01-11', [[c.a.expense, '1075.00', '0'], [c.a.vatIn, '75.00', '0'], [c.a.ap, '0', '1150.00']]);
    const none = await c.doc('purchase', '1150.00', '2025-01-12'); reply(await c.review(none, '2025-01-12', '1000.00', '150.00', 'non_recoverable', '0.00'), 200);
    await c.recognise(none, '1150.00', '2025-01-12', [[c.a.expense, '1150.00', '0'], [c.a.ap, '0', '1150.00']]);
    await c.journal('2025-03-31', [[c.a.vatOut, '300.00', '0'], [c.a.vatIn, '0', '225.00'], [c.a.vatPay, '0', '75.00']]);
    await c.journal('2025-04-02', [[c.a.vatPay, '75.00', '0'], [c.a.bank, '0', '75.00']]);
    await h.postedJournal(c.id, c.fy, '2025-01-01', c.owner.id, [[c.a.vatIn, '500.00', '0'], [c.a.capital, '0', '500.00']], { entry_type: 'opening_balance' });
    const { integrity } = await c.differences();
    expect(integrity.unresolved).toEqual([]); expect(integrity.timing).toEqual([]); expect(integrity.missing_accounts).toEqual([]);
    expect(integrity.totals).toMatchObject({ reported_output: '300.00', posted_output: '300.00', reported_input: '225.00', posted_input: '225.00', unresolved_output: '0.00', unresolved_input: '0.00' });
  });

  it('corrects a document posted before its review, and one posted with VAT that is not recoverable', async () => {
    const early = await c.doc('purchase', '1150.00', '2025-02-03'); await legacy(early, '1150.00', '2025-02-03', [[c.a.expense, '1150.00', '0'], [c.a.ap, '0', '1150.00']]);
    reply(await c.review(early, '2025-02-03', '1000.00', '150.00', 'fully_recoverable', '150.00'), 200);
    const wrong = await c.doc('purchase', '1150.00', '2025-02-04'); await legacy(wrong, '1150.00', '2025-02-04', [[c.a.expense, '1000.00', '0'], [c.a.vatIn, '150.00', '0'], [c.a.ap, '0', '1150.00']]);
    expect(await c.difference(wrong)).toMatchObject({ status: 'review_required' });
    expect((await c.correct({ subject_type: 'document', subject_id: wrong, correction_output: '0.00', correction_input: '-150.00' }, '2025-05-01', c.a.expense)).json.code).toBe('VAT_REVIEW_REQUIRED');
    reply(await c.review(wrong, '2025-02-04', '1000.00', '150.00', 'non_recoverable', '0.00'), 200);

    const first = await c.difference(early), second = await c.difference(wrong);
    expect(first).toMatchObject({ status: 'difference', correction_input: '150.00', correctable: true }); expect(second).toMatchObject({ status: 'difference', correction_input: '-150.00' });
    const done = reply(await c.correct(first, '2025-05-01', c.a.expense));
    expect(await c.linesOf(done.journal_entry_id)).toMatchObject([{ code: 'VATIN', debit: '150.00' }, { code: 'EXP', credit: '150.00' }]);
    expect(await c.linesOf(reply(await c.correct(second, '2025-05-01', c.a.expense)).journal_entry_id)).toMatchObject([{ code: 'VATIN', credit: '150.00' }, { code: 'EXP', debit: '150.00' }]);
    const after = await c.differences(); expect(after.integrity.unresolved).toEqual([]); expect(after.corrections).toHaveLength(2);
    // Recognised in May, reported in February: a timing difference, visible and exact, that disappears over the year.
    const q1 = (await c.differences('2025-01-01', '2025-03-31')).integrity;
    expect(q1.unresolved).toEqual([]); expect(q1.timing.map((x: any) => x.subject_id).sort()).toEqual([early, wrong].sort());
    expect(q1.totals).toMatchObject({ reported_input: '375.00', posted_input: '375.00', timing_input: '0.00' });
    expect((await c.correct(first, '2025-05-02', c.a.expense)).json.code).toBe('VAT_CORRECTION_NOTHING_TO_CORRECT');
  });

  it('refuses a wrong date, account, amount or permission, and never touches another company', async () => {
    const d = await c.doc('sale', '1150.00', '2025-06-10'); await legacy(d, '1150.00', '2025-06-10', [[c.a.ar, '1150.00', '0'], [c.a.revenue, '0', '1150.00']], 'receivable'); reply(await c.review(d, '2025-06-10', '1000.00', '150.00'), 200);
    const item = await c.difference(d);
    const code = async (...x: Parameters<typeof c.correct>) => { const r = await c.correct(...x); return [r.status, r.json.code]; };
    expect(await code(item, '2099-01-01', c.a.revenue)).toEqual([400, 'VAT_CORRECTION_DATE_FUTURE']);
    expect(await code(item, '2025-06-01', c.a.revenue)).toEqual([400, 'VAT_CORRECTION_DATE_BEFORE_ERROR']);
    for (const bad of [c.a.ar, c.a.bank, c.a.vatIn, c.a.vatPay, randomUUID()]) expect(await code(item, '2025-06-30', bad)).toEqual([400, 'VAT_CORRECTION_OFFSET_INVALID']);
    expect(await code({ ...item, correction_output: '140.00' }, '2025-06-30', c.a.revenue)).toEqual([409, 'VAT_CORRECTION_CHANGED']);
    expect(await code(item, '2025-06-30', c.a.revenue, { materiality: 'material', materiality_basis: 'x' })).toEqual([400, 'VAT_CORRECTION_INVALID']);
    const other = await vatCompany(h, 'vli-other'); expect((await other.correct(item, '2025-06-30', other.a.revenue)).status).toBe(404);
    const viewer = await h.user('vli-view'); await h.member(c.id, viewer.id, ['vat.view', 'vat.review']); await viewer.client.login(); c.as(viewer.client);
    expect((await c.correct(item, '2025-06-30', c.a.revenue)).status).toBe(403); c.as(c.owner.client);
    // Two requests at once: one journal only.
    const both = await Promise.all([c.correct(item, '2025-06-30', c.a.revenue), c.correct(item, '2025-06-30', c.a.revenue)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await c.linesOf(both.find((x) => x.status === 201)!.json.journal_entry_id)).toMatchObject([{ code: 'VATOUT', credit: '150.00' }, { code: 'REV', debit: '150.00' }]);
    await expect(h.q('DELETE FROM vat_corrections WHERE company_id=$1', [c.id])).rejects.toThrow();
  });

  it('traces a manual VAT entry of an earlier version, which is reversed or corrected', async () => {
    const m = [await h.postedJournal(c.id, c.fy, '2025-07-01', c.owner.id, [[c.a.vatIn, '100.00', '0'], [c.a.ap, '0', '100.00']]), await h.postedJournal(c.id, c.fy, '2025-07-02', c.owner.id, [[c.a.vatOut, '0', '40.00', 'VAT_OUTPUT'], [c.a.expense, '40.00', '0']])];
    expect(await c.difference(m[0]!)).toMatchObject({ status: 'untraced', posted_input: '100.00' });
    reply(await c.correct(await c.difference(m[0]!), '2025-07-31', c.a.ap));
    expect((await c.req('POST', `/journals/${m[0]}/reverse`, { accounting_date: '2025-07-31', reason: 'x' })).json.code).toBe('JOURNAL_REVERSAL_HAS_DEPENDENCY');
    reply(await c.req('POST', `/journals/${m[1]}/reverse`, { accounting_date: '2025-07-31', reason: 'wrong entry' }));
    expect((await c.differences()).integrity.unresolved).toEqual([]);
  });

  it('keeps a former VAT account counting, and clears one mapped by mistake through a correction', async () => {
    const x = await vatCompany(h, 'vli-map'), p = await x.purchase(1000, '2025-01-10');
    const next = await x.account('VATIN2', 'asset', 'current_asset'); reply(await x.map('vat_input', next), 200);
    expect((await x.differences()).integrity.unresolved).toEqual([]);
    expect((await x.map('receivable', next)).json.code).toBe('VAT_ACCOUNT_SHARED'); expect((await x.map('vat_input', x.a.bank)).json.code).toBe('VAT_ACCOUNT_SHARED');
    reply(await x.map('vat_input', x.a.vatIn), 200); reply(await x.map('vat_input', next, { former_account_mapped_by_mistake: true }), 200);
    const item = await x.difference(p.id); expect(item).toMatchObject({ status: 'difference', correction_input: '150.00' });
    expect(await x.linesOf(reply(await x.correct(item, '2025-01-31', x.a.vatIn)).journal_entry_id)).toMatchObject([{ code: 'VATIN2', debit: '150.00' }, { code: 'VATIN', credit: '150.00' }]);
    expect((await x.differences()).integrity.unresolved).toEqual([]);
  });

  it('follows IAS 8 when the error is in a closed year', async () => {
    const x = await vatCompany(h, 'vli-ias8', { year: 2024 }), later = await h.fiscalYear(x.id, 'FY2025', '2025-01-01', '2025-12-31');
    const error = async () => { const d = await x.doc('purchase', '1150.00', '2024-05-05'); await h.postedJournal(x.id, x.fy, '2024-05-05', x.owner.id, [[x.a.expense, '1150.00', '0'], [x.a.ap, '0', '1150.00']], { source_type: 'obligation', source_id: await x.obligation(d, '1150.00', '2024-05-05') }); reply(await x.review(d, '2024-05-05', '1000.00', '150.00', 'fully_recoverable', '150.00'), 200); return d; };
    const small = await error(), large = await error(), late = await x.doc('purchase', '575.00', '2024-12-28'); reply(await x.review(late, '2025-01-15', '500.00', '75.00', 'fully_recoverable', '75.00'), 200);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [x.fy]);
    const range = ['2024-01-01', '2025-12-31'] as const, item = async (d: string) => x.difference(d, ...range);
    expect((await x.correct(await item(small), '2024-12-31', x.a.expense)).status).toBe(409);
    expect((await x.correct(await item(small), '2025-01-31', x.a.expense)).json.code).toBe('VAT_PRIOR_PERIOD_ASSESSMENT_REQUIRED');
    reply(await x.correct(await item(small), '2025-01-31', x.a.expense, { materiality: 'not_material', materiality_basis: 'Below 1% of profit' }));
    const material = { materiality: 'material', materiality_basis: 'Changes the reported profit' };
    expect((await x.correct(await item(large), '2025-01-31', x.a.expense, material)).json.code).toBe('VAT_RETAINED_EARNINGS_ACCOUNT_REQUIRED');
    const blocked = await x.correct(await item(large), '2025-01-31', x.a.expense, { ...material, retained_earnings_account_id: x.a.retained });
    expect(blocked.json.code).toBe('ASSET_RESTATEMENT_REQUIRED'); expect(blocked.json.details.required).toMatchObject([{ fiscal_year_id: x.fy, balances: [{ account_id: x.a.vatIn, debit: '150.00' }, { account_id: x.a.expense, credit: '150.00' }] }]);
    const preview = reply(await x.req('GET', `/vat-corrections/preview?subject_type=document&subject_id=${large}&offset_account_id=${x.a.expense}`), 200);
    expect(preview.prior_period).toMatchObject({ fiscal_year_id: x.fy, material_needs_retained_earnings: true }); expect(preview.prior_period.required_restatements[0].balances).toMatchObject([{ account: { code: 'VATIN' }, debit: '150.00' }, { account: { code: 'EXP' }, credit: '150.00' }]);
    const restatement = await x.restate(x.fy, [{ account_id: x.a.vatIn, debit: '150.00' }, { account_id: x.a.expense, credit: '150.00' }], 'VAT-2024');
    const posted = reply(await x.correct(await item(large), '2025-01-31', x.a.expense, { ...material, retained_earnings_account_id: x.a.retained, restatement_ids: [restatement] }));
    expect(await x.linesOf(posted.journal_entry_id)).toMatchObject([{ code: 'VATIN', debit: '150.00' }, { code: 'RE', credit: '150.00' }]);
    const equity = reply(await x.req('GET', `/financial-statements/changes-in-equity?fiscal_year_id=${(await h.q("SELECT id FROM fiscal_years WHERE company_id=$1 AND start_date='2025-01-01'", [x.id]))[0]!.id}`), 200);
    expect(equity).toMatchObject({ prior_period_adjustments: '150.00', direct_equity_movements: '0.00', reconciliation: { balanced: true } });
    // A supplier document of the closed year that arrived late: its own entry is impossible, so the correction recognises its VAT.
    expect(await item(late)).toMatchObject({ status: 'not_recognised', late_document_date: '2024-12-28', correctable: true });
    reply(await x.correct(await item(late), '2025-01-31', x.a.expense, { materiality: 'not_material', materiality_basis: 'Small supplier bill received late' }));
    expect((await x.differences(...range)).integrity.unresolved).toEqual([]); expect(later).toBeTruthy();
    expect(await h.count('SELECT COUNT(*) n FROM journal_entries WHERE company_id=$1 AND fiscal_year_id=$2 AND source_type=$3', [x.id, x.fy, 'vat_correction'])).toBe(0);
  });
});
