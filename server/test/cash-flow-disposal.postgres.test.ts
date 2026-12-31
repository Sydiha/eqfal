import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assetFixture } from './helpers/asset-fixture';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, LedgerCompany, ok } from './helpers/ledger-company';

// G-02: proceeds of an asset disposal are investing cash flows when they are collected, not operating receipts from customers.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('cash flow of asset disposals (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  async function company(label: string, options: { vat?: boolean } = {}) {
    const co = await ledgerCompany(h, label, options), fx = assetFixture(h, co);
    await fx.setup();
    ok(await co.journal('2026-01-01', [[co.a.bank, '10000.00', '0'], [co.a.capital, '0', '10000.00']]), 200);
    ok(await co.journal('2026-01-01', [[co.a.fa, '1200.00', '0'], [co.a.bank, '0', '1200.00']]), 200);
    return { co, fx, asset: await fx.approved('1200.00') };
  }
  const flows = async (co: LedgerCompany, query = '') => {
    const s = ok(await co.cashFlow(query), 200), rows: Record<string, number> = {};
    for (const section of s.sections) for (const row of section.accounts) rows[`${section.category}:${row.code}${row.kind ? `:${row.kind}` : ''}`] = Number(row.amount);
    expect(s.reconciliation.balanced).toBe(true);
    return rows;
  };
  const base = { 'financing:CAP': 10000, 'investing:FA': -1200 };

  it('partial collections through the receivable are investing by the net proceeds; the VAT stays operating; shares add up exactly', async () => {
    const { co, fx, asset } = await company('cfd1', { vat: true });
    const sale = await fx.sale('2026-01-20', '1000.00', '150.00'), service = await fx.sale('2026-01-20', '300.00', '45.00');
    ok(await sale.recognise(), 200); ok(await service.recognise(), 200);
    await fx.collect(sale.obligation, '333.33', '2026-02-01');
    await fx.collect(service.obligation, '345.00', '2026-02-02');
    // Until the disposal is in the ledger nothing proves that the money is an asset proceed.
    expect(await flows(co)).toEqual({ ...base, 'operating:AR': 678.33 });
    ok(await fx.dispose(asset, { disposal_type: 'sale', disposal_date: '2026-01-20', disposal_proceeds: '1000.00', source_sale_document_id: sale.document }));
    ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect(await flows(co)).toEqual({ ...base, 'investing:FA:asset_disposal': 289.85, 'operating:AR': 388.48 });
    await fx.collect(sale.obligation, '333.33', '2026-03-01');
    await fx.collect(sale.obligation, '483.34', '2026-04-01');
    expect(await flows(co)).toEqual({ ...base, 'investing:FA:asset_disposal': 1000, 'operating:AR': 495 });
    // Any period: the rounding never drifts between the parts.
    const months = await Promise.all([['2026-02-01', '2026-02-28'], ['2026-03-01', '2026-03-31'], ['2026-04-01', '2026-04-30']].map(([s, e]) => flows(co, `&start_date=${s}&end_date=${e}`)));
    expect(months.reduce((sum, m) => sum + (m['investing:FA:asset_disposal'] ?? 0), 0)).toBeCloseTo(1000, 6);
    // A statement that ended before the disposal entry does not know about it.
    expect(await flows(co, '&start_date=2026-01-01&end_date=2026-01-19')).toEqual(base);
  });

  it('one sale that also contains other goods: only the asset part is investing', async () => {
    const { co, fx, asset } = await company('cfd2');
    const sale = await fx.sale('2026-01-20', '3000.00', '0.00');
    ok(await sale.recognise(), 200);
    ok(await fx.dispose(asset, { disposal_type: 'sale', disposal_date: '2026-01-20', disposal_proceeds: '1500.00', source_sale_document_id: sale.document }));
    ok(await fx.post(asset, { result_account_id: co.a.gain }), 200);
    await fx.collect(sale.obligation, '1000.00', '2026-02-01');
    expect(await flows(co)).toEqual({ ...base, 'investing:FA:asset_disposal': 500, 'operating:AR': 500 });
    expect((await co.trialBalance())['REV']).toBe(-1500);
  });

  it('a year already closed when the presentation was introduced keeps the statement it was closed with', async () => {
    const { co, fx, asset } = await company('cfd5');
    const sale = await fx.sale('2026-01-20', '1000.00', '0.00');
    ok(await sale.recognise(), 200);
    ok(await fx.dispose(asset, { disposal_type: 'sale', disposal_date: '2026-01-20', disposal_proceeds: '1000.00', source_sale_document_id: sale.document }));
    ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    await fx.collect(sale.obligation, '1000.00', '2026-02-01');
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
    expect(await flows(co)).toEqual({ ...base, 'investing:FA:asset_disposal': 1000 });
    await h.q('INSERT INTO cash_flow_presentation_exemptions(fiscal_year_id,company_id) VALUES($1,$2)', [co.fy, co.id]);
    expect(await flows(co)).toEqual({ ...base, 'operating:AR': 1000 });
    await expect(h.q('DELETE FROM cash_flow_presentation_exemptions WHERE fiscal_year_id=$1', [co.fy])).rejects.toThrow('append-only');
  });

  it('insurance claims and cash disposals are investing too, whatever the category of the gain account', async () => {
    const { co, fx, asset } = await company('cfd3');
    const claim = (await h.q<{ id: string }>("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'receivable',$2,900,'2026-01-20','confirmed','manual',$3) RETURNING id", [co.id, co.customer, co.owner.id]))[0]!.id;
    ok(await co.journal('2026-01-20', [[co.a.ar, '900.00', '0'], [co.a.gain, '0', '900.00']], { source_type: 'obligation', source_id: claim }), 200);
    ok(await fx.dispose(asset, { disposal_date: '2026-01-20', disposal_proceeds: '900.00', source_obligation_id: claim }));
    ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    await fx.collect(claim, '900.00', '2026-02-10');
    expect(await flows(co)).toEqual({ ...base, 'investing:FA:asset_disposal': 900 });
    const cash = await h.account(co.id, 'CASH', 'asset', 'current_asset');
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [cash]);
    ok(await co.journal('2026-03-01', [[co.a.fa, '600.00', '0'], [co.a.bank, '0', '600.00']]), 200);
    const second = await fx.approved('600.00', '2026-03-01');
    ok(await fx.dispose(second, { disposal_date: '2026-03-10', disposal_proceeds: '700.00', proceeds_cash_account_id: cash }));
    ok(await fx.post(second, { result_account_id: co.a.gain }), 200);
    await h.q("UPDATE accounts SET cash_flow_category='unmapped' WHERE id=$1", [co.a.gain]);
    expect(await flows(co)).toEqual({ 'financing:CAP': 10000, 'investing:FA': -1800, 'investing:FA:asset_disposal': 1600 });
  });

  it('a mixed manual entry blocks the statement until it is reversed; the pair then leaves it, and ordinary entries are unchanged', async () => {
    const { co } = await company('cfd4');
    const mixed = ok(await co.journal('2026-02-10', [[co.a.bank, '5000.00', '0'], [co.a.expense, '3000.00', '0'], [co.a.fa, '0', '8000.00']]), 200);
    expect((await co.cashFlow()).json.code).toBe('CASH_FLOW_CLASSIFICATION_BLOCKED');
    ok(await co.req('POST', `/journals/${mixed.id}/reverse`, { accounting_date: '2026-02-20', reason: 'wrong entry' }), 201);
    expect(await flows(co)).toEqual(base);
    // The reversal outside the period does not hide the original.
    expect((await co.cashFlow('&start_date=2026-01-01&end_date=2026-02-15')).status).toBe(409);
    const plain = ok(await co.journal('2026-03-10', [[co.a.expense, '70.00', '0'], [co.a.bank, '0', '70.00']]), 200);
    ok(await co.req('POST', `/journals/${plain.id}/reverse`, { accounting_date: '2026-03-20', reason: 'wrong entry' }), 201);
    expect(await flows(co)).toEqual({ ...base, 'operating:EXP': 0 });
  });
});
