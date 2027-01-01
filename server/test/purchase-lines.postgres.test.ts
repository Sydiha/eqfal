import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assetFixture } from './helpers/asset-fixture';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, LedgerCompany, ok } from './helpers/ledger-company';

// G-22, reverse-charge VAT and import VAT: one test per tax case, through the real routes; each one checks the entry, the VAT ledger, the payable and the return.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
type Line = Record<string, unknown>;
const full = { vat_recoverability: 'fully_recoverable' }, none = { vat_recoverability: 'non_recoverable' }, part = (percent: string) => ({ vat_recoverability: 'partially_recoverable', vat_recoverable_percent: percent });
const std = (net: string, extra: Line = full): Line => ({ description: 'standard', quantity: '1', unit_price: net, vat_rate: '15', vat_treatment: 'standard', ...extra });
const reverse = (net: string, extra: Line = full): Line => ({ ...std(net, extra), description: 'reverse', vat_treatment: 'reverse_charge' });
const customs = (base: string, extra: Line = full): Line => ({ ...std('0', extra), description: 'customs', vat_treatment: 'import', vat_base_amount: base });
const outside = (net: string, extra: Line = {}): Line => ({ description: 'outside', quantity: '1', unit_price: net, vat_rate: '0', vat_treatment: 'out_of_scope', treatment_note: 'n', ...extra });

describeDatabase('purchase invoice lines: accounts, assets, reverse charge, import VAT (PostgreSQL, HTTP)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); }, 60_000);
  afterAll(() => h.close());
  let serial = 0;
  async function company(label: string, options: { vat?: boolean } = { vat: true }) {
    const co = await ledgerCompany(h, label, options), fx = assetFixture(h, co); await fx.setup();
    for (const [k, v] of [['receivable', co.a.ar], ['payable', co.a.ap], ['sales_revenue', co.a.revenue], ['purchase_expense', co.a.expense]] as const) ok(await co.req('PUT', `/invoice-account-mappings/${k}`, { account_id: v }), 200);
    const rent = await h.account(co.id, 'RENT', 'expense', 'operating_expense'); await h.q("UPDATE accounts SET cash_flow_category='operating' WHERE id=$1", [rent]);
    ok(await co.journal('2026-01-01', [[co.a.bank, '50000.00', '0'], [co.a.capital, '0', '50000.00']]), 200);
    return { co, fx, rent };
  }
  const create = (co: LedgerCompany, lines: Line[], date = '2026-02-10', extra: Line = {}) => co.req('POST', '/invoices', { direction: 'purchase', counterparty_id: co.supplier, issue_date: date, tax_point_date: date, external_reference: `S-${++serial}`, lines, ...extra });
  const entry = (journal: string) => h.q<{ code: string; amount: string; memo: string | null }>('SELECT a.code,(l.debit-l.credit)::text amount,l.memo FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE l.journal_entry_id=$1 ORDER BY l.sequence', [journal]).then((r) => r.map((x) => [x.code, x.amount, x.memo]));
  async function submit(co: LedgerCompany, lines: Line[], date?: string, extra?: Line) {
    const draft = ok(await create(co, lines, date, extra)).invoice;
    return ok(await co.req('POST', `/invoices/${draft.id}/submit`, { version: draft.version }), 200).invoice;
  }
  async function invoice(co: LedgerCompany, lines: Line[], date?: string, extra?: Line) {
    const submitted = await submit(co, lines, date, extra);
    const approved = ok(await co.req('POST', `/invoices/${submitted.id}/approve`, { version: submitted.version }), 200);
    ok(await co.req('POST', `/journals/${approved.journal_id}/post`, {}), 200);
    const read = ok(await co.req('GET', `/invoices/${submitted.id}`), 200).invoice;
    return { id: submitted.id as string, obligation: approved.obligation_id as string, journal: approved.journal_id as string, lines: read.lines as any[], total: read.total_amount as string };
  }
  const addNote = (co: LedgerCompany, id: string, type: 'credit' | 'debit', lines: Line[], date = '2026-02-20') => co.req('POST', `/invoices/${id}/adjustments`, { adjustment_type: type, external_number: `N-${++serial}`, adjustment_date: date, reason: 'r', lines });
  const noteLine = (treatment: string, net: string | null, extra: Line = full): Line => ({ description: 'n', vat_treatment: treatment, vat_rate: treatment === 'out_of_scope' ? '0' : '15', ...(net === null ? {} : { net_amount: net }), ...extra });
  async function note(co: LedgerCompany, id: string, type: 'credit' | 'debit', lines: Line[], date?: string) {
    const n = ok(await addNote(co, id, type, lines, date)).adjustment;
    const done = ok(await co.req('POST', `/invoice-adjustments/${n.id}/approve`, { version: n.version }), 200);
    ok(await co.req('POST', `/journals/${done.journal_id}/post`, {}), 200);
    return { id: n.id as string, journal: done.journal_id as string };
  }
  /** The VAT ledger and the payables register agree with the ledger; returns the VAT totals. */
  async function agree(co: LedgerCompany) {
    const { integrity } = ok(await co.req('GET', '/vat-ledger-differences?start_date=2026-01-01&end_date=2026-12-31'), 200);
    expect(integrity.unresolved).toEqual([]);
    expect(ok(await co.req('GET', '/subledger-reconciliation?as_of_date=2026-12-31'), 200).payable.difference).toBe('0.00');
    return [integrity.totals.reported_output, integrity.totals.reported_input];
  }
  /** The VAT period of the first quarter (a note needs one before it can be approved). */
  const vatPeriod = async (co: LedgerCompany) => (await h.q<{ id: string }>('SELECT id FROM vat_periods WHERE company_id=$1', [co.id]))[0]?.id
    ?? ok(await co.req('POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' })).id as string;
  /** Files the VAT return of the first quarter and closes February; every figure passes the real gates. */
  async function vatReturn(co: LedgerCompany) {
    const period = { id: await vatPeriod(co) };
    ok(await co.req('POST', `/vat-periods/${period.id}/close`, {}), 200);
    const report = ok(await co.req('GET', `/vat-periods/${period.id}/report`), 200);
    const filed = ok(await co.req('POST', '/vat-returns', { vat_period_id: period.id }));
    ok(await co.req('POST', `/vat-returns/${filed.id}/approve`, { version: filed.version }), 200);
    expect((await co.owner.client.req('GET', `/vat-periods/${period.id}/working-paper.xlsx`)).status).toBe(200);
    return report;
  }
  async function closeMonths(co: LedgerCompany, months: string[]) {
    for (const m of months) {
      const end = new Date(Date.UTC(2026, Number(m), 0)).toISOString().slice(0, 10);
      const found = (await h.q<{ id: string }>('SELECT id FROM monthly_close_periods WHERE company_id=$1 AND period_start=$2', [co.id, `2026-${m}-01`]))[0]?.id ?? ok(await co.req('POST', '/monthly-close-periods', { fiscal_year_id: co.fy, period_start: `2026-${m}-01`, period_end: end })).id;
      const r = await co.req('POST', `/monthly-close-periods/${found}/close`, {});
      if (r.status !== 200) return r.json;
    }
    return null;
  }

  it('each line posts to its own account; without one, to the mapped purchase account; VAT that is not recovered stays in the cost of its line', async () => {
    const { co, rent } = await company('pl-acc');
    const options = ok(await co.req('GET', '/invoices/purchase-accounts'), 200), codes = options.accounts.map((x: any) => x.code);
    expect(codes).toEqual(expect.arrayContaining(['EXP', 'RENT'])); for (const never of ['BANK', 'AP', 'AR', 'VATIN', 'VATOUT', 'FA', 'ACCDEP']) expect(codes).not.toContain(never);
    const inv = await invoice(co, [std('1000.00', { ...full, account_id: rent }), std('500.00', part('40')), std('100.00', { ...none, account_id: rent }), outside('50.00')]);
    expect(await entry(inv.journal)).toEqual([['RENT', '1115.00', null], ['EXP', '595.00', null], ['VATIN', '180.00', 'VAT_INPUT'], ['AP', '-1890.00', null]]);
    expect(inv.lines[0].account.code).toBe('RENT');
    expect(await agree(co)).toEqual(['0.00', '180.00']);
    // A purchase whose lines all have an account does not need the default mapping.
    await h.q("DELETE FROM invoice_account_mappings WHERE company_id=$1 AND mapping_key='purchase_expense'", [co.id]);
    await invoice(co, [std('10.00', { ...full, account_id: rent })]);
    const other = await submit(co, [std('10.00')]);
    expect((await co.req('POST', `/invoices/${other.id}/approve`, { version: other.version })).status).toBe(409);
  });

  it('refuses accounts that belong to another control, a wrong VAT rate, and purchase-only fields on sales', async () => {
    const { co, fx } = await company('pl-ref'), code = async (lines: Line[], extra?: Line) => (await create(co, lines, undefined, extra)).json.code;
    const stranger = await company('pl-ref2');
    for (const bad of [co.a.vatIn, co.a.bank, co.a.ap, co.a.fa, co.a.accdep, co.a.revenue, stranger.rent]) expect(await code([std('1.00', { ...full, account_id: bad })])).toBe('INVOICE_LINE_ACCOUNT_INVALID');
    expect(await code([std('1.00', { ...full, asset_category_id: stranger.fx.category() })])).toBe('INVOICE_LINE_ASSET_CATEGORY_INVALID');
    for (const line of [std('1.00', full), reverse('1.00'), customs('1.00')]) expect(await code([{ ...line, vat_rate: '5' }])).toBe('INVOICE_VAT_RATE_MISMATCH');
    for (const line of [std('1.00', { account_id: co.a.expense }), std('1.00', { asset_category_id: fx.category() }), reverse('1.00', {}), customs('1.00', {})]) expect((await create(co, [line], undefined, { direction: 'sales', counterparty_id: co.customer })).status).toBe(400);
    expect((await create(co, [std('1.00', { ...full, vat_base_amount: '1.00' })])).status).toBe(400); // a base belongs to import VAT only
    expect((await create(co, [customs('0.00')])).status).toBe(400);
    const missing = ok(await create(co, [reverse('10.00', {})])).invoice;
    expect((await co.req('POST', `/invoices/${missing.id}/submit`, { version: missing.version })).json.code).toBe('INVOICE_VAT_INCOMPLETE');
  });

  it('reverse charge: the supplier is owed the net only; output VAT and recoverable input VAT are both posted and reported', async () => {
    const { co, rent } = await company('pl-rc');
    const inv = await invoice(co, [reverse('1000.00', { ...full, account_id: rent }), reverse('2000.00', part('50')), reverse('100.00', none), std('200.00')]);
    expect(inv.total).toBe('3330.00');
    expect(await entry(inv.journal)).toEqual([['RENT', '1000.00', null], ['EXP', '2465.00', null], ['VATIN', '300.00', 'VAT_INPUT'], ['VATIN', '30.00', 'VAT_INPUT'], ['VATOUT', '-465.00', 'VAT_OUTPUT'], ['AP', '-3330.00', null]]);
    expect(inv.lines[0]).toMatchObject({ vat_rate: '0.00', vat_amount: '0.00', self_vat_rate: '15.00', self_vat_amount: '150.00', total_amount: '1000.00' });
    expect(await agree(co)).toEqual(['465.00', '330.00']);
    expect(await closeMonths(co, ['01', '02'])).toBeNull();
    const report = await vatReturn(co);
    expect(report.totals).toMatchObject({ output_vat: 465, input_vat: 495, recoverable_input_vat: 330, non_recoverable_input_vat: 165, net_vat: 135 });
    expect(report.treatments.reverse_charge).toMatchObject({ count: 1, taxable_amount: 3100, vat_amount: 465 });
    expect(report.treatments.standard).toMatchObject({ taxable_amount: 200, vat_amount: 30 }); expect(report.treatments.import).toBeUndefined();
  });

  it('import VAT: the value declared to customs is the base, only the VAT and the fees are owed to customs', async () => {
    const { co, rent } = await company('pl-imp');
    const goods = await invoice(co, [outside('10000.00', { account_id: rent })]); // the goods, billed by the foreign supplier without VAT
    const inv = await invoice(co, [customs('10500.00', { ...part('80'), account_id: rent }), outside('525.00', { account_id: rent })]);
    expect(inv.total).toBe('2100.00');
    expect(await entry(goods.journal)).toEqual([['RENT', '10000.00', null], ['AP', '-10000.00', null]]);
    expect(await entry(inv.journal)).toEqual([['RENT', '840.00', null], ['VATIN', '1260.00', 'VAT_INPUT'], ['AP', '-2100.00', null]]);
    const clean = await invoice(co, [customs('1000.00')]); expect(await entry(clean.journal)).toEqual([['VATIN', '150.00', 'VAT_INPUT'], ['AP', '-150.00', null]]);
    expect(await agree(co)).toEqual(['0.00', '1410.00']);
    const report = await vatReturn(co);
    expect(report.totals).toMatchObject({ output_vat: 0, input_vat: 1725, recoverable_input_vat: 1410, net_vat: -1410 });
    expect(report.treatments.import).toMatchObject({ count: 2, taxable_amount: 11500, vat_amount: 1725 });
  });

  it('a company that is not VAT-registered cannot use reverse charge or recover import VAT; import VAT as a cost is accepted', async () => {
    const { co } = await company('pl-nonvat', {});
    expect((await create(co, [reverse('10.00', none)])).json.code).toBe('INVOICE_VAT_REGISTRATION_REQUIRED');
    expect((await create(co, [customs('10.00')])).json.code).toBe('INVOICE_VAT_REGISTRATION_REQUIRED');
    expect(await entry((await invoice(co, [customs('100.00', none)])).journal)).toEqual([['EXP', '15.00', null], ['AP', '-15.00', null]]);
  });

  it('notes of reverse charge and import VAT mirror the invoice, and never exceed it', async () => {
    const { co, rent } = await company('pl-note'); await vatPeriod(co);
    const inv = await invoice(co, [reverse('1000.00', { ...part('50'), account_id: rent }), std('100.00')]);
    const credit = await note(co, inv.id, 'credit', [noteLine('reverse_charge', '400.00', part('50'))]);
    expect((await entry(credit.journal)).sort()).toEqual([['AP', '400.00', null], ['RENT', '-430.00', null], ['VATIN', '-30.00', 'VAT_INPUT'], ['VATOUT', '60.00', 'VAT_OUTPUT']]);
    expect((await addNote(co, inv.id, 'credit', [noteLine('reverse_charge', '600.01', part('50'))])).json.code).toBe('INVOICE_ADJUSTMENT_EXCEEDS_ORIGINAL');
    const debit = await note(co, inv.id, 'debit', [noteLine('reverse_charge', '10.00', part('50'))]);
    expect(await entry(debit.journal)).toEqual([['RENT', '10.75', null], ['VATIN', '0.75', 'VAT_INPUT'], ['VATOUT', '-1.50', 'VAT_OUTPUT'], ['AP', '-10.00', null]]);
    const duty = await invoice(co, [customs('1000.00')]);
    const back = await note(co, duty.id, 'credit', [noteLine('import', null, { ...full, vat_base_amount: '200.00' })]);
    expect((await entry(back.journal)).sort()).toEqual([['AP', '30.00', null], ['VATIN', '-30.00', 'VAT_INPUT']]);
    expect((await addNote(co, duty.id, 'credit', [noteLine('import', null, { ...full, vat_base_amount: '800.01' })])).json.code).toBe('INVOICE_ADJUSTMENT_EXCEEDS_ORIGINAL');
    expect(await agree(co)).toEqual(['91.50', '180.75']);
    expect(await closeMonths(co, ['01', '02'])).toBeNull();
    expect((await vatReturn(co)).totals).toMatchObject({ output_vat: 91.5, recoverable_input_vat: 180.75, net_vat: -89.25 });
  });

  it('an asset is bought once: the invoice posts the cost, creates the draft, and no other path can enter it again', async () => {
    const { co, fx } = await company('pl-asset'), category = fx.category();
    const document = await co.document('purchase', '2300.00', '2026-02-10', co.supplier);
    const inv = await invoice(co, [std('2000.00', { ...part('50'), asset_category_id: category })], undefined, { source_document_id: document });
    expect(await entry(inv.journal)).toEqual([['FA', '2150.00', null], ['VATIN', '150.00', 'VAT_INPUT'], ['AP', '-2300.00', null]]);
    const draft = inv.lines[0].asset; expect(draft.status).toBe('draft');
    expect((await fx.fromDocument(document, '2150.00', '2026-02-10')).json.code).toBe('ASSET_REGISTERED_FROM_INVOICE');
    expect(await closeMonths(co, ['01'])).toBeNull(); expect(await closeMonths(co, ['02'])).toMatchObject({ code: 'MONTHLY_CLOSE_BLOCKED' }); // the draft asset has to be finished first
    const patch = async (body: Line) => { const a = ok(await co.req('GET', `/assets/${draft.id}`), 200); return co.req('PATCH', `/assets/${draft.id}`, body, { 'if-match': String(a.version ?? 1) }); };
    expect((await patch({ acquisition_cost: '2000.00' })).json).toMatchObject({ code: 'ASSET_COST_MISMATCH', details: { expected_cost: '2150.00' } });
    expect((await patch({ acquisition_date: '2026-02-11', placed_in_service_date: '2026-02-11' })).json.code).toBe('ASSET_INVOICE_DATE_FIXED');
    ok(await patch({ useful_life_months: 60, residual_value: '0.00', depreciation_start_date: '2026-02-01' }), 200);
    // The draft is cancelled by mistake: it is registered again from the invoice line, once.
    ok(await co.req('POST', `/assets/${draft.id}/cancel`, { reason: 'x' }), 200);
    expect(await closeMonths(co, ['02']), 'the ledger has the cost, the register has no asset').toMatchObject({ code: 'MONTHLY_CLOSE_BLOCKED' });
    expect(ok(await co.req('GET', '/monthly-close-periods'), 200).periods.find((m: any) => m.period_start === '2026-02-01').blockers.assets).toBe(1);
    const again = ok(await co.req('POST', '/assets/from-invoice-line', { invoice_line_id: inv.lines[0].id }));
    expect((await co.req('POST', '/assets/from-invoice-line', { invoice_line_id: inv.lines[0].id })).status).toBe(409);
    ok(await co.req('PATCH', `/assets/${again.id}`, { useful_life_months: 60, residual_value: '0.00', depreciation_start_date: '2026-02-01' }, { 'if-match': String(again.version ?? 1) }), 200);
    ok(await co.req('POST', `/assets/${again.id}/approve`, {}), 200);
    expect(JSON.stringify(await fx.register())).not.toMatch(/"difference":"-?(?!0\.00")[0-9]/);
    expect(await agree(co)).toEqual(['0.00', '150.00']);
    await fx.depreciate(again, '2026-02-28'); expect(await closeMonths(co, ['02'])).toBeNull();
    const stranger = await company('pl-asset2');
    expect((await stranger.co.req('POST', '/assets/from-invoice-line', { invoice_line_id: inv.lines[0].id })).status).toBe(404);
  });

  it('an asset under reverse charge costs the VAT that is not recovered, and only the net is paid to the supplier', async () => {
    const { co, fx } = await company('pl-asset-rc');
    const inv = await invoice(co, [reverse('1000.00', { ...none, asset_category_id: fx.category() }), std('100.00')]);
    expect(await entry(inv.journal)).toEqual([['FA', '1150.00', null], ['EXP', '100.00', null], ['VATIN', '15.00', 'VAT_INPUT'], ['VATOUT', '-150.00', 'VAT_OUTPUT'], ['AP', '-1115.00', null]]);
    const tx = await co.bankTx('2026-02-15', '-1115.00');
    const settlement = (await h.q<{ id: string }>('INSERT INTO obligation_settlements(company_id,obligation_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,1115,$4) RETURNING id', [co.id, inv.obligation, tx, co.owner.id]))[0]!.id;
    ok(await co.journal('2026-02-15', [[co.a.ap, '1115.00', '0'], [co.a.bank, '0', '1115.00']], { source_type: 'obligation_settlement', source_id: settlement }), 200);
    const flow = ok(await co.cashFlow(), 200); expect(flow.reconciliation.balanced).toBe(true);
    expect(flow.sections.find((s: any) => s.category === 'investing').accounts.map((x: any) => Number(x.amount))).toEqual([-1000]);
    expect(await agree(co)).toEqual(['150.00', '15.00']);
  });

  it('a credit note on an asset line lowers the cost of that asset; the full return needs the asset to leave the register first', async () => {
    const { co, fx } = await company('pl-asset-note'), quarter = await vatPeriod(co), asset = { asset_category_id: fx.category() };
    const inv = await invoice(co, [std('2000.00', { ...full, ...asset }), std('1200.00', { ...full, ...asset }), std('300.00')]), [a, b] = inv.lines;
    expect((await addNote(co, inv.id, 'credit', [noteLine('standard', '100.00')])).json.code).toBe('INVOICE_ADJUSTMENT_LINE_REQUIRED');
    expect((await addNote(co, inv.id, 'credit', [noteLine('standard', '2000.00', { ...full, invoice_line_id: a.id })])).json.code).toBe('INVOICE_ADJUSTMENT_ASSET_RETURN');
    expect((await addNote(co, inv.id, 'credit', [noteLine('standard', '2000.01', { ...full, invoice_line_id: a.id })])).json.code).toBe('INVOICE_ADJUSTMENT_EXCEEDS_ORIGINAL');
    const life = { useful_life_months: 60, residual_value: '0.00', depreciation_start_date: '2026-02-01' }, finish = async (id: string, extra: Line = {}) => { const x = ok(await co.req('GET', `/assets/${id}`), 200); ok(await co.req('PATCH', `/assets/${id}`, { ...life, ...extra }, { 'if-match': String(x.version ?? 1) }), 200); return co.req('POST', `/assets/${id}/approve`, {}); };
    // Before approval: the draft follows the note.
    const lower = await note(co, inv.id, 'credit', [noteLine('standard', '200.00', { ...full, invoice_line_id: a.id })]);
    expect((await entry(lower.journal)).sort()).toEqual([['AP', '230.00', null], ['FA', '-200.00', null], ['VATIN', '-30.00', 'VAT_INPUT']]);
    const stale = ok(await co.req('GET', `/assets/${a.asset.id}`), 200);
    expect((await co.req('PATCH', `/assets/${a.asset.id}`, life, { 'if-match': String(stale.version ?? 1) })).json).toMatchObject({ code: 'ASSET_COST_MISMATCH', details: { expected_cost: '1800.00' } });
    ok(await finish(a.asset.id, { acquisition_cost: '1800.00' }), 200);
    // After approval: the cost correction accepts exactly the cost of the line after its notes.
    ok(await finish(b.asset.id), 200);
    await note(co, inv.id, 'credit', [noteLine('standard', '300.00', { ...full, invoice_line_id: b.id })]);
    const correct = (cost: string) => co.req('POST', `/assets/${b.asset.id}/cost-corrections`, { new_cost: cost, reason: 'Supplier discount', accounting_date: '2026-02-28' });
    expect((await correct('1000.00')).json.code).toBe('ASSET_COST_POLICY_MISMATCH');
    ok(await correct('900.00'));
    expect(JSON.stringify(await fx.register())).not.toMatch(/"difference":"-?(?!0\.00")[0-9]/);
    // The rest goes back after the asset was written off: the credit belongs to the result of the disposal, not to an asset that is gone.
    await fx.depreciate(b.asset, '2026-02-28'); ok(await fx.dispose(b.asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-02-28' })); ok(await fx.post(b.asset, { result_account_id: co.a.loss }), 200);
    const back = await note(co, inv.id, 'credit', [noteLine('standard', '900.00', { ...full, invoice_line_id: b.id })], '2026-03-05');
    expect((await entry(back.journal)).sort()).toEqual([['AP', '1035.00', null], ['LOSS', '-900.00', null], ['VATIN', '-135.00', 'VAT_INPUT']]);
    expect(JSON.stringify(await fx.register())).not.toMatch(/"difference":"-?(?!0\.00")[0-9]/);
    expect(quarter).toBeTruthy(); expect(await agree(co)).toEqual(['0.00', '315.00']);
  });

  it('a note on an asset that left without gain or loss goes to other income or other expense in its own period, and the disposal is then not reversible', async () => {
    const { co, fx } = await company('pl-asset-even'); await vatPeriod(co); const inv = await invoice(co, [std('1200.00', { ...full, asset_category_id: fx.category() }), std('300.00')]), line = inv.lines[0];
    const draft = ok(await co.req('GET', `/assets/${line.asset.id}`), 200);
    ok(await co.req('PATCH', `/assets/${draft.id}`, { useful_life_months: 60, residual_value: '0.00', depreciation_start_date: '2026-02-01' }, { 'if-match': String(draft.version ?? 1) }), 200); ok(await co.req('POST', `/assets/${draft.id}/approve`, {}), 200);
    await fx.depreciate(line.asset, '2026-02-28'); const cash = await h.account(co.id, 'CASH', 'asset', 'current_asset'); await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [cash]);
    const disposal = ok(await fx.dispose(line.asset, { disposal_date: '2026-02-28', disposal_proceeds: '1180.00', proceeds_cash_account_id: cash })); ok(await fx.post(line.asset), 200);
    const on = (net: string, extra: Line = {}) => [noteLine('standard', net, { ...full, invoice_line_id: line.id, ...extra })];
    // One eligible account: it is used without asking. Purchases are never touched.
    expect((await entry((await note(co, inv.id, 'credit', on('100.00'), '2026-03-05')).journal)).sort()).toEqual([['AP', '115.00', null], ['GAIN', '-100.00', null], ['VATIN', '-15.00', 'VAT_INPUT']]);
    expect((await entry((await note(co, inv.id, 'debit', on('40.00'), '2026-03-06')).journal)).sort()).toEqual([['AP', '-46.00', null], ['LOSS', '40.00', null], ['VATIN', '6.00', 'VAT_INPUT']]);
    const other = await h.account(co.id, 'GAIN2', 'revenue', 'other_income');
    const asked = (await addNote(co, inv.id, 'credit', on('50.00'), '2026-03-07')).json; expect(asked.code).toBe('INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_REQUIRED'); expect(asked.details.accounts.map((x: any) => x.code)).toEqual(['GAIN', 'GAIN2']);
    for (const wrong of [co.a.expense, co.a.revenue, co.a.loss, co.a.ap]) expect((await addNote(co, inv.id, 'credit', on('50.00', { result_account_id: wrong }), '2026-03-07')).json.code).toBe('INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_INVALID');
    expect((await addNote(co, inv.id, 'credit', [noteLine('standard', '50.00', { ...full, invoice_line_id: inv.lines[1].id, result_account_id: other })], '2026-03-07')).json.code).toBe('INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_INVALID');
    expect((await entry((await note(co, inv.id, 'credit', on('50.00', { result_account_id: other }), '2026-03-07')).journal)).sort()).toEqual([['AP', '57.50', null], ['GAIN2', '-50.00', null], ['VATIN', '-7.50', 'VAT_INPUT']]);
    expect(JSON.stringify(await fx.register())).not.toMatch(/"difference":"-?(?!0\.00")[0-9]/); await agree(co);
    const journal = (await h.q<{ id: string }>("SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='asset_disposal' AND source_id=$2", [co.id, disposal.id]))[0]!.id;
    const undo = () => co.req('POST', `/journals/${journal}/correct-source`, { reason: 'Recorded on the wrong asset' }); expect((await undo()).json.code).toBe('CORRECTION_HAS_DEPENDENTS');
    await note(co, inv.id, 'debit', on('110.00'), '2026-03-08'); ok(await undo());
  });

  it('a disposal waits until the register carries the cost after a credit note, before it is recorded and before it is posted', async () => {
    const { co, fx } = await company('pl-asset-disp'); await vatPeriod(co);
    const inv = await invoice(co, [std('1000.00', { ...full, asset_category_id: fx.category() })]), asset = inv.lines[0].asset, line = { ...full, invoice_line_id: inv.lines[0].id };
    const x = ok(await co.req('GET', `/assets/${asset.id}`), 200);
    ok(await co.req('PATCH', `/assets/${asset.id}`, { useful_life_months: 60, residual_value: '0.00', depreciation_start_date: '2026-03-01' }, { 'if-match': String(x.version ?? 1) }), 200); ok(await co.req('POST', `/assets/${asset.id}/approve`, {}), 200);
    const scrap = () => fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-02-25' });
    const correct = (cost: string) => co.req('POST', `/assets/${asset.id}/cost-corrections`, { new_cost: cost, reason: 'Credit note', accounting_date: '2026-02-24' });
    await note(co, inv.id, 'credit', [noteLine('standard', '200.00', line)]);
    expect((await scrap()).json).toMatchObject({ code: 'ASSET_COST_CORRECTION_REQUIRED', details: { expected_cost: '800.00' } });
    ok(await correct('800.00')); ok(await scrap());
    await note(co, inv.id, 'credit', [noteLine('standard', '100.00', line)]); // between recording and posting
    expect((await fx.post(asset, { result_account_id: co.a.loss })).json.code).toBe('ASSET_COST_CORRECTION_REQUIRED');
    ok(await co.req('POST', `/assets/${asset.id}/disposal/cancel`, { reason: 'cost changed' }), 200); ok(await correct('700.00')); ok(await scrap());
    ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect((await h.q<{ x: string }>("SELECT SUM(l.debit-l.credit)::text x FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE l.account_id=$1 AND j.status='posted'", [co.a.fa]))[0]!.x).toBe('0.00');
    expect(await agree(co)).toEqual(['0.00', '105.00']);
  });

  it('a note keeps the VAT recoverability of the line it corrects', async () => {
    const { co } = await company('pl-note-rec'); await vatPeriod(co);
    const inv = await invoice(co, [std('1000.00'), std('200.00', part('40'))]), [a, b] = inv.lines;
    expect((await addNote(co, inv.id, 'credit', [noteLine('standard', '500.00', { ...none, invoice_line_id: a.id })])).json).toMatchObject({ code: 'INVOICE_ADJUSTMENT_RECOVERABILITY_MISMATCH' });
    expect((await addNote(co, inv.id, 'credit', [noteLine('standard', '50.00', { ...part('60'), invoice_line_id: b.id })])).json.code).toBe('INVOICE_ADJUSTMENT_RECOVERABILITY_MISMATCH');
    expect((await addNote(co, inv.id, 'credit', [noteLine('standard', '50.00', full)])).json.code).toBe('INVOICE_ADJUSTMENT_LINE_REQUIRED');
    await note(co, inv.id, 'credit', [noteLine('standard', '500.00', { ...full, invoice_line_id: a.id }), noteLine('standard', '50.00', { ...part('40'), invoice_line_id: b.id })]);
    expect(await agree(co)).toEqual(['0.00', '84.00']);
  });

  it('the entry of an invoice cannot be posted after its asset line was moved to another account', async () => {
    const { co, fx } = await company('pl-tamper'), sub = await submit(co, [std('100.00', { ...full, asset_category_id: fx.category() })]);
    const approved = ok(await co.req('POST', `/invoices/${sub.id}/approve`, { version: sub.version }), 200);
    // The database already refuses the edit; the posting check is the second guard, so the edit is forced past the triggers.
    const force = async (to: string, from: string) => { const c = await h.db.connect(); try { await c.query('BEGIN'); await c.query("SET LOCAL session_replication_role='replica'"); await c.query('UPDATE journal_lines SET account_id=$2 WHERE journal_entry_id=$1 AND account_id=$3', [approved.journal_id, to, from]); await c.query('COMMIT'); } finally { c.release(); } };
    await force(co.a.expense, co.a.fa);
    expect((await co.req('POST', `/journals/${approved.journal_id}/post`, {})).status).toBe(409);
    await force(co.a.fa, co.a.expense);
    ok(await co.req('POST', `/journals/${approved.journal_id}/post`, {}), 200);
  });

  it('a VAT correction moves the amount only between VAT and an account of the original entry', async () => {
    const { co, rent } = await company('pl-corr');
    const document = await co.document('purchase', '1150.00', '2026-02-10', co.supplier);
    const obligation = ok(await co.req('POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, document_id: document, original_amount: '1150.00', recognized_on: '2026-02-10', verification_status: 'confirmed', source_type: 'document' })).id;
    await h.postedJournal(co.id, co.fy, '2026-02-10', co.owner.id, [[rent, '1150.00', '0'], [co.a.ap, '0', '1150.00']], { source_type: 'obligation', source_id: obligation });
    ok(await co.req('PUT', `/documents/${document}/vat-review`, { tax_date: '2026-02-10', treatment: 'standard', taxable_amount: '1000.00', vat_amount: '150.00', review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: '150.00', recoverability_reason: null }), 200);
    const preview = ok(await co.req('GET', `/vat-corrections/preview?subject_type=document&subject_id=${document}`), 200);
    expect(preview.offset_accounts.map((x: any) => x.code)).toEqual(['RENT']);
    const send = (offset: string) => co.req('POST', '/vat-corrections', { subject_type: 'document', subject_id: document, accounting_date: '2026-02-28', reason: 'late review', offset_account_id: offset, expected_output: '0.00', expected_input: '150.00' });
    expect((await send(co.a.expense)).json).toMatchObject({ code: 'VAT_CORRECTION_OFFSET_NOT_ORIGINAL', details: { accounts: 'RENT' } });
    expect((await send(co.a.ap)).json.code).toBe('VAT_CORRECTION_OFFSET_INVALID');
    ok(await send(rent)); expect(await agree(co)).toEqual(['0.00', '150.00']);
  });

  it('a recurring purchase keeps its line accounts and reverse charge; import VAT and assets cannot recur', async () => {
    const { co, fx, rent } = await company('pl-rec');
    const make = (lines: Line[]) => co.req('POST', '/recurring-invoices', { name: `R${++serial}`, direction: 'purchase', counterparty_id: co.supplier, frequency: 'monthly', start_date: '2031-02-05', lines });
    expect((await make([customs('10.00')])).status).toBe(400); expect((await make([std('10.00', { ...full, asset_category_id: fx.category() })])).status).toBe(400);
    const template = ok(await make([reverse('100.00', { ...full, account_id: rent })])).template;
    expect(template.lines[0]).toMatchObject({ account_id: rent, vat_treatment: 'reverse_charge', vat_rate: '15.00' });
  });
});
