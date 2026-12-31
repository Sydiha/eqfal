import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assetFixture } from './helpers/asset-fixture';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, LedgerCompany, ok } from './helpers/ledger-company';

// Asset cost net of recoverable VAT, and the IAS 8 correction of assets registered at a wrong cost.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('asset cost, VAT and cost corrections (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  async function company(label: string, options: { vat?: boolean } = {}) {
    const co = await ledgerCompany(h, label, options), fx = assetFixture(h, co);
    await fx.setup();
    return { co, fx };
  }
  const deps = async (co: LedgerCompany, id: string) => ok(await co.req('GET', `/assets/${id}/depreciation`), 200).entries as any[];
  const ledgerOf = (co: LedgerCompany, fy: string) => h.q<{ code: string; net: string }>(
    "SELECT a.code,SUM(l.debit-l.credit)::numeric(18,2)::text net FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id JOIN accounts a ON a.id=l.account_id WHERE l.company_id=$1 AND j.fiscal_year_id=$2 AND j.status='posted' GROUP BY a.code HAVING SUM(l.debit-l.credit)<>0 ORDER BY a.code", [co.id, fy]).then((rows) => Object.fromEntries(rows.map((r) => [r.code, Number(r.net)])));

  it('registers the document cost without recoverable VAT, and waits for the VAT review', async () => {
    const { co, fx } = await company('cost1', { vat: true });
    const cases: Array<[string, string, string]> = [['180.00', '1200.00', 'fully'], ['0.00', '1380.00', 'none'], ['90.00', '1290.00', 'half']];
    for (const [recoverable, cost, name] of cases) {
      const buy = await fx.purchase('2026-01-01', '1380.00');
      expect((await fx.fromDocument(buy.document, '1200.00', '2026-01-01')).json.code, name).toBe('ASSET_COST_VAT_REVIEW_REQUIRED');
      await buy.review('180.00', recoverable);
      expect(ok(await co.req('GET', `/asset-document-cost/${buy.document}`), 200), name).toMatchObject({ total: '1380.00', vat: '180.00', recoverable_vat: recoverable, cost });
      const wrong = await fx.fromDocument(buy.document, recoverable === '0.00' ? '1200.00' : '1380.00', '2026-01-01');
      expect(wrong.json, name).toMatchObject({ code: 'ASSET_COST_MISMATCH', details: { expected_cost: cost } });
      const draft = ok(await fx.fromDocument(buy.document, cost, '2026-01-01'));
      ok(await co.req('POST', `/assets/${draft.id}/approve`, {}), 200);
      ok(await buy.recognise(cost, recoverable), 200);
    }
    expect(await fx.register()).toMatchObject({ reconciled: true });
  });

  it('a draft registered with the VAT is not approved until its cost is right', async () => {
    const { co, fx } = await company('cost2');
    const buy = await fx.purchase('2026-01-01', '1380.00');
    const draft = ok(await fx.fromDocument(buy.document, '1380.00', '2026-01-01'));
    await buy.review('180.00', '180.00');
    expect((await co.req('POST', `/assets/${draft.id}/approve`, {})).json).toMatchObject({ code: 'ASSET_COST_MISMATCH', details: { expected_cost: '1200.00' } });
    ok(await co.req('PATCH', `/assets/${draft.id}`, { acquisition_cost: '1200.00' }, { 'if-match': String(draft.version ?? 1) }), 200);
    ok(await co.req('POST', `/assets/${draft.id}/approve`, {}), 200);
  });

  /** The situation found on Replit: the ledger split the VAT, the register kept the gross 1,380 (23.00 a month instead of 20.00). */
  async function grossAsset(label: string, start = '2026-01-01', fiscalYear?: (co: LedgerCompany) => Promise<string>, split = true) {
    const { co, fx } = await company(label), fy = fiscalYear ? await fiscalYear(co) : co.fy;
    const buy = await fx.purchase(start, '1380.00', fy);
    const asset = ok(await fx.fromDocument(buy.document, '1380.00', start));
    ok(await co.req('POST', `/assets/${asset.id}/approve`, {}), 200);
    await buy.review('180.00', '180.00');
    if (split) ok(await buy.recognise('1200.00', '180.00'), 200);
    return { co, fx, asset, buy, fy };
  }

  it('corrects cost and posted depreciation together: register, ledger and remaining schedule agree', async () => {
    const { co, fx, asset } = await grossAsset('cost3');
    await fx.depreciate(asset, '2026-12-31');
    expect((await fx.register()).accounts.find((x: any) => x.side === 'cost')).toMatchObject({ register: '1380.00', ledger: '1200.00', difference: '-180.00' });
    const preview = ok(await co.req('POST', `/assets/${asset.id}/cost-corrections/preview`, { new_cost: '1200.00' }), 200);
    expect(preview).toMatchObject({ accumulated_before: '276.00', accumulated_after: '240.00', prior_period_amount: '0.00', schedule_basis: 'replay', remaining_periods: 48, ledger_evidence: { basis: 'document_journals', ledger_cost: '1200.00' } });
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections/preview`, { new_cost: '1250.00' })).json.code).toBe('ASSET_COST_POLICY_MISMATCH');
    const body = { new_cost: '1200.00', reason: 'Recoverable VAT was registered in the cost', accounting_date: '2026-12-31' };
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections`, { ...body, prior_period_materiality: 'material', prior_period_basis: 'x' })).status).toBe(400);
    ok(await co.req('POST', `/assets/${asset.id}/cost-corrections`, body));
    expect(await ledgerOf(co, co.fy)).toEqual({ ACCDEP: -240, AP: -1380, DEP: 240, FA: 1200, VATIN: 180 });
    expect(await fx.register()).toMatchObject({ reconciled: true });
    expect(await fx.read(asset)).toMatchObject({ acquisition_cost: '1200.00', net_book_value: '960.00', status: 'active' });
    const rows = await deps(co, asset.id), pending = rows.filter((r) => r.status === 'pending');
    expect(rows.filter((r) => r.status === 'posted').every((r) => r.depreciation_amount === '23.00' && r.adjustment_amount === '-3.00')).toBe(true);
    expect([pending.length, pending[0].opening_nbv, pending[0].depreciation_amount, pending.at(-1).closing_nbv]).toEqual([48, '960.00', '20.00', '0.00']);
    // Later steps continue from the corrected position, and the same correction cannot be repeated.
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections`, body)).status).toBe(400);
    expect(ok(await co.req('GET', `/assets/${asset.id}/cost-corrections`), 200).corrections).toHaveLength(1);
    await expect(h.q('DELETE FROM asset_cost_corrections WHERE company_id=$1', [co.id])).rejects.toThrow(/append-only/);
    ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-12-31' }));
    ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect(await ledgerOf(co, co.fy)).toEqual({ AP: -1380, DEP: 240, LOSS: 960, VATIN: 180 });
  });

  it('refuses to move the register when the ledger itself carries the gross cost, or carries nothing to support it', async () => {
    const { co, asset, buy } = await grossAsset('cost4', '2026-01-01', undefined, false);
    const before = await co.trialBalance();
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections/preview`, { new_cost: '1200.00' })).json.code).toBe('ASSET_COST_LEDGER_DIFFERS');
    await h.postedJournal(co.id, co.fy, '2026-01-01', co.owner.id, [[co.a.fa, '1380.00', '0'], [co.a.ap, '0', '1380.00']], { source_type: 'obligation', source_id: buy.obligation });
    const refused = await co.req('POST', `/assets/${asset.id}/cost-corrections`, { new_cost: '1200.00', reason: 'x', accounting_date: '2026-06-30' });
    expect(refused.json).toMatchObject({ code: 'ASSET_COST_LEDGER_DIFFERS', details: { ledger_cost: '1380.00', expected_cost: '1200.00' } });
    expect(before).toEqual({}); expect(await h.count('SELECT COUNT(*)::text n FROM asset_cost_corrections WHERE company_id=$1', [co.id])).toBe(0);
  });

  /** 2025 closed with 12 months at 23.00 and carried forward; 3 months posted in 2026. Correction: 36.00 for 2025 and 9.00 for 2026. */
  async function closedYear(label: string) {
    let fy25 = '';
    const s = await grossAsset(label, '2025-01-01', async (co) => (fy25 = await h.fiscalYear(co.id, 'FY25', '2025-01-01', '2025-12-31')));
    await s.fx.depreciate(s.asset, '2025-12-31', { 2025: fy25 });
    await h.postedJournal(s.co.id, s.co.fy, '2026-01-01', s.co.owner.id, [[s.co.a.fa, '1200.00', '0'], [s.co.a.vatIn, '180.00', '0'], [s.co.a.accdep, '0', '276.00'], [s.co.a.ap, '0', '1380.00'], [s.co.a.retained, '276.00', '0']], { entry_type: 'opening_balance' });
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [fy25]);
    await s.fx.depreciate(s.asset, '2026-03-31');
    return { ...s, fy25, closedLedger: () => h.q('SELECT j.id,j.accounting_date,l.account_id,l.debit,l.credit FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id WHERE j.fiscal_year_id=$1 ORDER BY j.id,l.sequence', [fy25]) };
  }

  it('closed year, not material: the whole effect goes to the current year, with the assessment on record', async () => {
    const { co, fx, asset, closedLedger } = await closedYear('cost5');
    const history = await closedLedger();
    const body = { new_cost: '1200.00', reason: 'VAT in cost', accounting_date: '2026-04-15' };
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections`, body)).json).toMatchObject({ code: 'ASSET_PRIOR_PERIOD_ASSESSMENT_REQUIRED', details: { prior_period_amount: '-36.00' } });
    ok(await co.req('POST', `/assets/${asset.id}/cost-corrections`, { ...body, prior_period_materiality: 'not_material', prior_period_basis: 'Below the threshold' }));
    expect(await ledgerOf(co, co.fy)).toEqual({ ACCDEP: -300, AP: -1380, DEP: 24, FA: 1200, RE: 276, VATIN: 180 });
    expect(await fx.register()).toMatchObject({ reconciled: true });
    expect(await closedLedger()).toEqual(history);
  });

  it('closed year, material: needs the approved restatement of that year, then opening equity and comparatives are restated', async () => {
    const { co, fx, asset, fy25, closedLedger } = await closedYear('cost6');
    const history = await closedLedger();
    const body = { new_cost: '1200.00', reason: 'VAT in cost', accounting_date: '2026-04-15', prior_period_materiality: 'material', prior_period_basis: 'Above the threshold' };
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections`, body)).json.code).toBe('ASSET_RETAINED_EARNINGS_ACCOUNT_REQUIRED');
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections`, { ...body, retained_earnings_account_id: co.a.gain })).json.code).toBe('ASSET_RETAINED_EARNINGS_ACCOUNT_INVALID');
    const full = { ...body, retained_earnings_account_id: co.a.retained };
    // A retained earnings entry alone is not enough (Owner policy 5).
    const refused = await co.req('POST', `/assets/${asset.id}/cost-corrections`, full);
    expect(refused.json).toMatchObject({ code: 'ASSET_RESTATEMENT_REQUIRED', details: { required: [{ fiscal_year_id: fy25, balances: [{ account_id: co.a.accdep, debit: '36.00', credit: '0.00' }, { account_id: co.a.dep, debit: '0.00', credit: '36.00' }] }] } });
    const wrong = await fx.restate(fy25, [{ account_id: co.a.retained, debit: '36.00' }, { account_id: co.a.capital, credit: '36.00' }], 'WRONG-1');
    expect((await co.req('POST', `/assets/${asset.id}/cost-corrections`, { ...full, restatement_ids: [wrong] })).json.code).toBe('ASSET_RESTATEMENT_REQUIRED');
    const right = await fx.restate(fy25, [{ account_id: co.a.accdep, debit: '36.00' }, { account_id: co.a.dep, credit: '36.00' }], 'RIGHT-1');
    ok(await co.req('POST', `/assets/${asset.id}/cost-corrections`, { ...full, restatement_ids: [wrong, right] }));
    // 36.00 to opening retained earnings, 9.00 to this year's expense.
    expect(await ledgerOf(co, co.fy)).toEqual({ ACCDEP: -300, AP: -1380, DEP: 60, FA: 1200, RE: 240, VATIN: 180 });
    expect(await fx.register()).toMatchObject({ reconciled: true });
    expect(await closedLedger()).toEqual(history);
    const comparative = ok(await co.req('GET', `/financial-statements/comparative?statement=profit_or_loss&fiscal_year_id=${co.fy}&comparative_fiscal_year_id=${fy25}`), 200);
    expect(comparative.totals.profit_or_loss).toMatchObject({ prior_original: '-276.00', prior_restatement: '36.00', prior_restated: '-240.00' });
    const equity = ok(await co.req('GET', `/financial-statements/changes-in-equity?fiscal_year_id=${co.fy}`), 200);
    expect(equity).toMatchObject({ opening_equity: '-276.00', prior_period_adjustments: '36.00', restated_opening_equity: '-240.00', direct_equity_movements: '0.00', reconciliation: { balanced: true } });
  });

  it('a late disposal of a closed year: assessment required, material effect restated, never a silent current-year entry', async () => {
    const { co, fx, asset, fy25, closedLedger } = await closedYear('cost7');
    ok(await co.req('POST', `/assets/${asset.id}/cost-corrections`, { new_cost: '1200.00', reason: 'VAT in cost', accounting_date: '2026-04-15', prior_period_materiality: 'not_material', prior_period_basis: 'small' }));
    const history = await closedLedger();
    const body = { disposal_type: 'scrap_write_off', disposal_date: '2025-06-30', accounting_date: '2026-04-20', excess_depreciation_acknowledged: true };
    expect((await fx.dispose(asset, { ...body, accounting_date: undefined })).json.code).toBe('FISCAL_YEAR_CLOSED');
    expect((await fx.dispose(asset, body)).json.code).toBe('ASSET_PRIOR_PERIOD_ASSESSMENT_REQUIRED');
    ok(await fx.dispose(asset, { ...body, prior_period_materiality: 'material', prior_period_basis: 'Large', retained_earnings_account_id: co.a.retained }));
    const preview = await fx.preview(asset);
    expect(preview.required_restatements.map((y: any) => y.balances.map((b: any) => [b.account.code, b.debit, b.credit]))).toEqual([[['FA', '0.00', '1200.00'], ['ACCDEP', '240.00', '0.00'], ['DEP', '0.00', '120.00']]]);
    expect((await fx.post(asset, {})).json.code).toBe('ASSET_RESTATEMENT_REQUIRED');
    const id = await fx.restate(fy25, [{ account_id: co.a.fa, credit: '1200.00' }, { account_id: co.a.accdep, debit: '240.00' }, { account_id: co.a.dep, credit: '120.00' }, { account_id: co.a.loss, debit: '1080.00' }], 'LATE-1');
    ok(await fx.post(asset, { restatement_ids: [id] }), 200);
    const now = await ledgerOf(co, co.fy);
    // Opening 276 less the immaterial correction already expensed: the loss of 1,080 and the 120 of excess depreciation went to retained earnings.
    expect(now).toMatchObject({ AP: -1380, VATIN: 180, RE: 276 + 1080 - 120 }); expect(now).not.toHaveProperty('FA'); expect(now).not.toHaveProperty('ACCDEP'); expect(now).not.toHaveProperty('LOSS');
    expect(await closedLedger()).toEqual(history);
    expect(await fx.register()).toMatchObject({ reconciled: true });
  });
});
