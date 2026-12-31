import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assetFixture } from './helpers/asset-fixture';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, ok } from './helpers/ledger-company';

// G-02: the disposal journal, its proceeds source and its date. Every journal goes through the real API and the single posting path.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('asset disposal accounting (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  /** Company with one machine: cost 1,200, 60 months, 20.00 a month, bought for capital. */
  async function company(label: string, options: { vat?: boolean } = {}) {
    const co = await ledgerCompany(h, label, options), fx = assetFixture(h, co);
    await fx.setup();
    ok(await co.journal('2026-01-01', [[co.a.fa, '1200.00', '0'], [co.a.capital, '0', '1200.00']]), 200);
    return { co, fx, asset: await fx.approved('1200.00') };
  }

  it('sale with a gain: full derecognition, the sale leaves revenue, and only the gain stays in other income', async () => {
    const { co, fx, asset } = await company('disp1', { vat: true });
    await fx.depreciate(asset, '2026-03-31');
    const sale = await fx.sale('2026-03-31', '1500.00', '225.00');
    const disposal = ok(await fx.dispose(asset, { disposal_type: 'sale', disposal_date: '2026-03-31', disposal_proceeds: '1500.00', source_sale_document_id: sale.document }));
    expect(disposal).toMatchObject({ nbv_at_disposal: '1140.00', calculated_gain_loss: '360.00', accounting_date: null });
    // Not before the sale itself is in the ledger.
    expect((await fx.preview(asset)).blocker.code).toBe('ASSET_DISPOSAL_PROCEEDS_NOT_POSTED');
    expect((await fx.post(asset, { result_account_id: co.a.gain })).json.code).toBe('ASSET_DISPOSAL_PROCEEDS_NOT_POSTED');
    ok(await sale.recognise(), 200);
    expect((await fx.preview(asset))).toMatchObject({ blocker: null, gain_loss: '360.00', result_category: 'other_income' });
    expect((await fx.post(asset, {})).json.code).toBe('ASSET_DISPOSAL_RESULT_ACCOUNT_REQUIRED');
    expect((await fx.post(asset, { result_account_id: co.a.revenue })).json.code).toBe('ASSET_DISPOSAL_RESULT_ACCOUNT_INVALID');
    ok(await fx.post(asset, { result_account_id: co.a.gain }), 200);
    expect(await co.trialBalance()).toEqual({ AR: 1725, VATOUT: -225, CAP: -1200, GAIN: -360, DEP: 60 });
    expect(await fx.register()).toMatchObject({ reconciled: true });
    expect((await fx.post(asset, { result_account_id: co.a.gain })).json.code).toBe('ASSET_DISPOSAL_ALREADY_POSTED');
  });

  it('refuses every wrong journal, whichever screen it comes from, and accepts the exact one', async () => {
    const { co, fx, asset } = await company('disp2');
    await fx.depreciate(asset, '2026-03-31');
    const sale = await fx.sale('2026-03-31', '1000.00', '0.00'), unrelated = await fx.sale('2026-03-31', '5000.00', '0.00', co.a.gain);
    ok(await sale.recognise(), 200); ok(await unrelated.recognise(), 200);
    const disposal = ok(await fx.dispose(asset, { disposal_type: 'sale', disposal_date: '2026-03-31', disposal_proceeds: '1000.00', source_sale_document_id: sale.document }));
    const before = await co.trialBalance();
    const source = { source_type: 'asset_disposal', source_id: disposal.id };
    const attempt = async (lines: Parameters<typeof co.journal>[1]) => {
      const r = await co.journal('2026-03-31', lines, source);
      await h.q("DELETE FROM journal_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE company_id=$1 AND status='draft')", [co.id]);
      await h.q("DELETE FROM journal_entries WHERE company_id=$1 AND status='draft'", [co.id]);
      return r;
    };
    const { fa, accdep, revenue, loss, ar, expense, gain } = co.a;
    const wrong: Array<[string, Parameters<typeof co.journal>[1]]> = [
      ['the old total (cost + loss), cash side invented', [[accdep, '60.00', '0'], [ar, '1140.00', '0'], [loss, '140.00', '0'], [fa, '0', '1340.00']]],
      ['asset cost only against the loss', [[loss, '1200.00', '0'], [fa, '0', '1200.00']]],
      ['proceeds debited to the receivable instead of the revenue already recognised', [[accdep, '60.00', '0'], [ar, '1000.00', '0'], [loss, '140.00', '0'], [fa, '0', '1200.00']]],
      ['proceeds taken from another sale', [[accdep, '60.00', '0'], [gain, '1000.00', '0'], [loss, '140.00', '0'], [fa, '0', '1200.00']]],
      ['loss hidden in operating expense', [[accdep, '60.00', '0'], [revenue, '1000.00', '0'], [expense, '140.00', '0'], [fa, '0', '1200.00']]],
      ['accumulated depreciation missing', [[revenue, '1000.00', '0'], [loss, '200.00', '0'], [fa, '0', '1200.00']]],
      ['journal unrelated to the asset', [[ar, '1200.00', '0'], [revenue, '0', '1200.00']]],
    ];
    for (const [name, lines] of wrong) expect((await attempt(lines)).status, name).toBe(400);
    expect(await co.trialBalance()).toEqual(before);
    ok(await attempt([[accdep, '60.00', '0'], [revenue, '1000.00', '0'], [loss, '140.00', '0'], [fa, '0', '1200.00']]), 200);
    const after = await co.trialBalance();
    expect(after).toMatchObject({ LOSS: 140 }); expect(after).not.toHaveProperty('FA'); expect(after).not.toHaveProperty('REV');
  });

  it('non-sale disposals: write-off without proceeds, insurance claim, and cash', async () => {
    const { co, fx, asset } = await company('disp3');
    await fx.depreciate(asset, '2026-02-28');
    // Scrap: no document and no proceeds.
    ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-02-28' }));
    ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect(await co.trialBalance()).toEqual({ CAP: -1200, DEP: 40, LOSS: 1160 });
    // Insurance claim: a recognised receivable, no sale.
    ok(await co.journal('2026-02-01', [[co.a.fa, '600.00', '0'], [co.a.capital, '0', '600.00']]), 200);
    const second = await fx.approved('600.00', '2026-03-01');
    expect((await fx.dispose(second, { disposal_date: '2026-03-10', disposal_proceeds: '500.00' })).json.code).toBe('ASSET_DISPOSAL_PROCEEDS_SOURCE_REQUIRED');
    expect((await fx.dispose(second, { disposal_type: 'sale', disposal_date: '2026-03-10' })).json.code).toBe('ASSET_DISPOSAL_SALE_SOURCE_REQUIRED');
    const claim = (await h.q<{ id: string }>("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'receivable',$2,500,'2026-03-10','confirmed','manual',$3) RETURNING id", [co.id, co.customer, co.owner.id]))[0]!.id;
    ok(await co.journal('2026-03-10', [[co.a.ar, '500.00', '0'], [co.a.gain, '0', '500.00']], { source_type: 'obligation', source_id: claim }), 200);
    expect((await fx.dispose(second, { disposal_date: '2026-03-10', disposal_proceeds: '500.01', source_obligation_id: claim })).json).toMatchObject({ code: 'ASSET_DISPOSAL_PROCEEDS_EXCEED_SOURCE', details: { available: '500.00' } });
    ok(await fx.dispose(second, { disposal_date: '2026-03-10', disposal_proceeds: '500.00', source_obligation_id: claim }));
    ok(await fx.post(second, { result_account_id: co.a.loss }), 200);
    expect(await co.trialBalance()).toEqual({ AR: 500, CAP: -1800, DEP: 40, LOSS: 1260 });
    // Cash box: posted directly; a bank account is refused because its receipt must settle a receivable.
    const cash = await h.account(co.id, 'CASH', 'asset', 'current_asset');
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [cash]);
    ok(await co.journal('2026-03-01', [[co.a.fa, '600.00', '0'], [co.a.capital, '0', '600.00']]), 200);
    const third = await fx.approved('600.00', '2026-03-01');
    expect((await fx.dispose(third, { disposal_date: '2026-03-10', disposal_proceeds: '700.00', proceeds_cash_account_id: co.a.bank })).json.code).toBe('ASSET_DISPOSAL_BANK_RECEIPT_NEEDS_RECEIVABLE');
    ok(await fx.dispose(third, { disposal_date: '2026-03-10', disposal_proceeds: '700.00', proceeds_cash_account_id: cash }));
    ok(await fx.post(third, { result_account_id: co.a.gain }), 200);
    expect(await co.trialBalance()).toMatchObject({ CASH: 700, GAIN: -100 });
    expect(await fx.register()).toMatchObject({ reconciled: true });
  });

  it('one sale of two assets cannot be used twice, also under concurrent requests', async () => {
    const { co, fx, asset } = await company('disp4');
    ok(await co.journal('2026-01-01', [[co.a.fa, '1200.00', '0'], [co.a.capital, '0', '1200.00']]), 200);
    const second = await fx.approved('1200.00');
    const sale = await fx.sale('2026-01-20', '2000.00', '0.00');
    ok(await sale.recognise(), 200);
    const body = { disposal_type: 'sale', disposal_date: '2026-01-20', disposal_proceeds: '1500.00', source_sale_document_id: sale.document };
    const both = await Promise.all([fx.dispose(asset, body), fx.dispose(second, body)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.status === 409)!.json).toMatchObject({ code: 'ASSET_DISPOSAL_PROCEEDS_EXCEED_SOURCE', details: { available: '500.00' } });
    const [first, other] = both[0]!.status === 201 ? [asset, second] : [second, asset];
    ok(await fx.post(first, { result_account_id: co.a.gain }), 200);
    ok(await fx.dispose(other, { ...body, disposal_proceeds: '500.00' }));
    ok(await fx.post(other, { result_account_id: co.a.loss }), 200);
    expect(await co.trialBalance()).toEqual({ AR: 2000, CAP: -2400, GAIN: -300, LOSS: 700 });
  });

  it('keeps the actual date and reverses the depreciation posted after it, in one step', async () => {
    const { co, fx, asset } = await company('disp5');
    await fx.depreciate(asset, '2026-06-30');
    const refused = await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-03-15' });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'ASSET_DISPOSAL_EXCESS_DEPRECIATION', details: { total: '80.00' } });
    const disposal = ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-03-15', excess_depreciation_acknowledged: true }));
    expect(disposal).toMatchObject({ disposal_date: '2026-03-15', nbv_at_disposal: '1160.00', calculated_gain_loss: '-1160.00' });
    // The journals screen alone cannot leave the excess behind.
    const generic = await co.journal('2026-03-15', [[co.a.accdep, '40.00', '0'], [co.a.loss, '1160.00', '0'], [co.a.fa, '0', '1200.00']], { source_type: 'asset_disposal', source_id: disposal.id });
    expect(generic.status).toBe(400); expect(generic.json.error).toContain('ASSET_DISPOSAL_EXCESS_DEPRECIATION_NOT_CORRECTED');
    expect((await fx.post(asset, { result_account_id: co.a.loss })).json.code).toBe('ASSET_DISPOSAL_JOURNAL_DRAFT_EXISTS');
    await h.q("DELETE FROM journal_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE company_id=$1 AND status='draft')", [co.id]);
    await h.q("DELETE FROM journal_entries WHERE company_id=$1 AND status='draft'", [co.id]);
    const posted = ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect(posted.adjustments.map((x: any) => [x.accounting_date, x.amount])).toEqual([['2026-03-31', '-20.00'], ['2026-04-30', '-20.00'], ['2026-05-31', '-20.00'], ['2026-06-30', '-20.00']]);
    expect(await co.trialBalance()).toEqual({ CAP: -1200, DEP: 40, LOSS: 1160 });
    expect(await fx.register()).toMatchObject({ reconciled: true });
    // The original depreciation journals and rows are untouched; corrections are append-only.
    const rows = ok(await co.req('GET', `/assets/${asset.id}/depreciation`), 200).entries;
    expect(rows.map((r: any) => [r.depreciation_amount, r.adjustment_amount])).toEqual([['20.00', '0.00'], ['20.00', '0.00'], ['20.00', '-20.00'], ['20.00', '-20.00'], ['20.00', '-20.00'], ['20.00', '-20.00']]);
    await expect(h.q('UPDATE asset_depreciation_adjustments SET amount=1 WHERE company_id=$1', [co.id])).rejects.toThrow(/append-only/);
    await expect(h.q('DELETE FROM asset_depreciation_adjustment_lines WHERE company_id=$1', [co.id])).rejects.toThrow(/append-only/);
    // Its journals cannot be created or posted by hand.
    expect((await co.journal('2026-06-30', [[co.a.accdep, '1.00', '0'], [co.a.dep, '0', '1.00']], { source_type: 'asset_depreciation_adjustment', source_id: posted.adjustments[0].id })).status).toBeGreaterThanOrEqual(400);
  });

  it('a closed month: same actual date, entry in an open month, corrections respect the closed one', async () => {
    const { co, fx, asset } = await company('disp6');
    await fx.depreciate(asset, '2026-04-30');
    await co.req('POST', '/monthly-close-periods', { fiscal_year_id: co.fy, period_start: '2026-03-01', period_end: '2026-03-31' });
    await h.q("UPDATE monthly_close_periods SET status='closed' WHERE company_id=$1 AND period_start='2026-03-01'", [co.id]);
    const body = { disposal_type: 'scrap_write_off', disposal_date: '2026-03-15', excess_depreciation_acknowledged: true };
    expect((await fx.dispose(asset, body)).json.code).toBe('ACCOUNTING_PERIOD_CLOSED');
    const disposal = ok(await fx.dispose(asset, { ...body, accounting_date: '2026-04-10' }));
    expect(disposal).toMatchObject({ disposal_date: '2026-03-15', accounting_date: '2026-04-10' });
    const posted = ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect(posted.accounting_date).toBe('2026-04-10');
    expect(posted.adjustments.map((x: any) => x.accounting_date)).toEqual(['2026-04-10', '2026-04-30']);
    expect((await h.q("SELECT 1 FROM journal_entries WHERE company_id=$1 AND accounting_date BETWEEN '2026-03-01' AND '2026-03-31' AND source_type<>'asset_depreciation'", [co.id]))).toEqual([]);
    expect(await co.trialBalance()).toEqual({ CAP: -1200, DEP: 40, LOSS: 1160 });
  });

  it('an unposted disposal can be cancelled and the asset returns with its exact schedule', async () => {
    const { co, fx, asset } = await company('disp7');
    await fx.depreciate(asset, '2026-02-28');
    const before = ok(await co.req('GET', `/assets/${asset.id}/depreciation`), 200).entries.map((r: any) => [r.period_start, r.opening_nbv, r.depreciation_amount, r.closing_nbv, r.status]);
    ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-02-28' }));
    expect((await co.req('POST', `/assets/${asset.id}/disposal/cancel`, {})).status).toBe(400);
    expect(ok(await co.req('POST', `/assets/${asset.id}/disposal/cancel`, { reason: 'mistake' }), 200)).toMatchObject({ status: 'active', restored_periods: 58 });
    expect(ok(await co.req('GET', `/assets/${asset.id}/depreciation`), 200).entries.map((r: any) => [r.period_start, r.opening_nbv, r.depreciation_amount, r.closing_nbv, r.status])).toEqual(before);
    ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-02-28' }));
    ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect((await co.req('POST', `/assets/${asset.id}/disposal/cancel`, { reason: 'late' })).json.code).toBe('ASSET_DISPOSAL_ALREADY_POSTED');
  });

  it('another company and a user without the capability get nothing', async () => {
    const { co, fx, asset } = await company('disp8'), other = await company('disp9');
    ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-01-10' }));
    for (const [method, path, body] of [['GET', 'disposal', undefined], ['POST', 'disposal/post', { result_account_id: other.co.a.loss }], ['POST', 'disposal/cancel', { reason: 'x' }], ['POST', 'cost-corrections/preview', { new_cost: '1.00' }], ['GET', 'cost-corrections', undefined]] as const) {
      expect((await other.co.req(method, `/assets/${asset.id}/${path}`, body)).status, path).toBe(404);
    }
    // Accounts of another company are refused as the result account and as the proceeds account.
    expect((await fx.post(asset, { result_account_id: other.co.a.loss })).json.code).toBe('ASSET_DISPOSAL_RESULT_ACCOUNT_INVALID');
    const viewer = await h.user('disp8-view');
    await h.member(co.id, viewer.id, ['asset.view']);
    await viewer.client.login();
    expect((await viewer.client.req('GET', `/assets/${asset.id}/disposal`)).status).toBe(200);
    for (const path of ['disposal/post', 'disposal/cancel', 'cost-corrections', 'cost-corrections/preview']) expect((await viewer.client.req('POST', `/assets/${asset.id}/${path}`, {})).status, path).toBe(403);
  });
});
