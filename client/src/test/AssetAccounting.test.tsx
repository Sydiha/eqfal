import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FixedAssets } from '../components/FixedAssets';
import { FirstCashFlowClassification } from '../components/FirstCashFlowClassification';
import { statementExport } from '../export/reportExport';
import i18n from '../i18n';
import { ASSET_ACCOUNTING_ERROR_CODES, assetAccountingAr, assetAccountingEn } from '../i18n/locales/assetAccounting';

const category = { id: 'c', name_ar: 'أجهزة', name_en: 'Equipment', default_useful_life_months: 12, asset_account_id: 'fa', accumulated_depreciation_account_id: 'acc', depreciation_expense_account_id: 'dep' };
const account = (id: string, type: string, statement: string, extra = {}) => ({ id, code: id.toUpperCase(), name: id, account_type: type, is_active: true, statement_category: statement, cash_role: 'non_cash', ...extra });
const accounts = [account('fa', 'asset', 'non_current_asset'), account('gain', 'revenue', 'other_income'), account('sales', 'revenue', 'revenue'), account('loss', 'expense', 'other_expense'), account('re', 'equity', 'equity'), account('cash', 'asset', 'current_asset', { cash_role: 'cash' })];
const asset = (extra: object = {}) => ({ id: 'a1', asset_category_id: 'c', asset_number: 'FA-1', name: 'Printer', description: null, source_type: 'manual_opening', source_document_id: null, source_reference: 'R', category_name_ar: 'أجهزة', category_name_en: 'Equipment', acquisition_cost: '1150.00',
  acquisition_date: '2026-01-01', placed_in_service_date: '2026-01-01', depreciation_start_date: '2026-01-01', residual_value: '0.00', opening_accumulated_depreciation: '0.00', posted_depreciation: '100.00', net_book_value: '1050.00', useful_life_months: 12, status: 'active', ...extra });
const ref = (id: string) => ({ id, code: id.toUpperCase(), name: id, name_ar: null, name_en: null });
type Reply = [status: number, body: unknown];

/** `routes` maps "METHOD url" to one reply or a list used in order. */
function api(current: object, routes: Record<string, Reply | Reply[]> = {}) {
  const calls: Array<{ key: string; body: any }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : null });
    const route = routes[key];
    const [status, body] = (route ? (Array.isArray(route[0]) ? ((route as Reply[]).length > 1 ? (route as Reply[]).shift()! : (route as Reply[])[0]!) : route as Reply) : undefined)
      ?? ({ 'GET /api/assets': [200, { assets: [current] }], 'GET /api/assets/a1': [200, current], 'GET /api/asset-categories': [200, { categories: [category] }], 'GET /api/accounts': [200, { accounts }], 'GET /api/sales': [200, { sales: [] }],
        'GET /api/obligations': [200, { obligations: [{ id: 'claim', direction: 'receivable', document_id: null, verification_status: 'confirmed', is_cancelled: false, source_type: 'manual', counterparty_name: 'Insurer', original_amount: '900.00', recognized_on: '2026-02-01' }] }],
        'GET /api/assets/a1/depreciation': [200, { entries: [] }], 'GET /api/assets/a1/cost-corrections': [200, { corrections: [] }] } as Record<string, Reply>)[key] ?? [404, { error: 'missing' }];
    return new Response(JSON.stringify(body), { status });
  }));
  return calls;
}
const props = { canView: true, canCreate: true, canEdit: true, canCancel: true, canManagePolicy: false, canApprove: true, canDispose: true, onUnauthorized: vi.fn(), capabilities: ['accounting.view', 'accounting.journal.post', 'obligation.view', 'restatement.view'] };
const open = async () => { fireEvent.click((await screen.findByText('FA-1')).closest('tr')!); await screen.findByRole('complementary'); };
beforeEach(async () => { vi.unstubAllGlobals(); window.history.replaceState(null, '', '/?page=assets'); await i18n.changeLanguage('en'); });

describe('asset disposal accounting', () => {
  it('disposes against a receivable, and asks for the closed-period entry date and the depreciation confirmation only when the server needs them', async () => {
    const calls = api(asset(), { 'POST /api/assets/a1/dispose': [[409, { error: 'closed', code: 'ACCOUNTING_PERIOD_CLOSED' }], [409, { error: 'x', code: 'ASSET_DISPOSAL_EXCESS_DEPRECIATION', details: { total: '200.00', entries: [] } }], [201, {}]] });
    render(<FixedAssets {...props} />); await open();
    fireEvent.click(screen.getByRole('button', { name: 'Dispose' }));
    const form = within(screen.getByLabelText('Disposal Type').closest('form')!), submit = () => fireEvent.click(form.getByRole('button', { name: 'Dispose' }));
    fireEvent.change(form.getByLabelText('Disposal Type'), { target: { value: 'other' } });
    fireEvent.change(form.getByLabelText('Disposal Date'), { target: { value: '2026-02-10' } });
    fireEvent.change(form.getByLabelText('Disposal Proceeds'), { target: { value: '900' } });
    fireEvent.change(form.getByLabelText('Reason'), { target: { value: 'Stolen, insured' } });
    fireEvent.change(await form.findByLabelText(/Or a recognised receivable/), { target: { value: 'claim' } });
    expect(form.getByLabelText('Source Sale Document')).toBeDisabled();
    expect(form.queryByLabelText('Entry date')).not.toBeInTheDocument();
    submit();
    fireEvent.change(await form.findByLabelText('Entry date'), { target: { value: '2026-04-05' } });
    submit();
    expect(await form.findByText(/Depreciation of 200.00 was posted after this date/)).toBeInTheDocument();
    fireEvent.click(form.getByRole('checkbox')); submit();
    await waitFor(() => expect(calls.filter((x) => x.key.endsWith('/dispose'))).toHaveLength(3));
    expect(calls.filter((x) => x.key.endsWith('/dispose'))[2]!.body).toEqual({ disposal_type: 'other', disposal_date: '2026-02-10', disposal_proceeds: '900.00', source_sale_document_id: null, source_obligation_id: 'claim', reason: 'Stolen, insured', accounting_date: '2026-04-05', excess_depreciation_acknowledged: true });
  });

  it('shows the disposal entry, offers only other-income accounts for a gain, and posts it', async () => {
    const lines = [{ role: 'proceeds', account: ref('ar'), debit: '1500.00', credit: '0.00' }, { role: 'accumulated_depreciation', account: ref('acc'), debit: '100.00', credit: '0.00' }, { role: 'asset_cost', account: ref('fa'), debit: '0.00', credit: '1150.00' }, { role: 'gain', account: null, debit: '0.00', credit: '450.00' }];
    const pending = { accounting_date: '2026-02-10', journal_entry_id: null, journal_status: null, blocker: null, result_category: 'other_income', excess_depreciation: { total: '0.00', entries: [] }, lines, required_restatements: [] };
    const calls = api(asset({ status: 'disposed', disposal_type: 'sale', disposal_date: '2026-02-10', disposal_proceeds: '1500.00' }), { 'GET /api/assets/a1/disposal': [[200, pending], [200, { ...pending, journal_entry_id: 'j', journal_status: 'posted' }]], 'POST /api/assets/a1/disposal/post': [200, {}] });
    render(<FixedAssets {...props} />); await open();
    const section = within(await screen.findByRole('region', { name: 'Disposal entry' }));
    const gain = section.getByLabelText('Gain account (other income)');
    expect(within(gain).getAllByRole('option').map((x) => x.textContent)).toEqual(['Choose', 'GAIN — gain']);
    fireEvent.change(gain, { target: { value: 'gain' } });
    fireEvent.click(section.getByRole('button', { name: 'Post disposal entry' }));
    expect(await screen.findByText('The disposal entry is posted, dated 2026-02-10.')).toBeInTheDocument();
    expect(calls.find((x) => x.key === 'POST /api/assets/a1/disposal/post')!.body).toEqual({ result_account_id: 'gain', restatement_ids: [] });
    expect(screen.queryByRole('button', { name: 'Withdraw disposal' })).not.toBeInTheDocument();
  });

  it('explains why an entry cannot be posted, and withdraws the disposal with a reason', async () => {
    const calls = api(asset({ status: 'disposed' }), { 'GET /api/assets/a1/disposal': [200, { accounting_date: '2026-02-10', journal_entry_id: null, journal_status: null, blocker: { code: 'ASSET_DISPOSAL_PROCEEDS_NOT_POSTED', message: 'raw', details: null }, lines: [], required_restatements: [] }], 'POST /api/assets/a1/disposal/cancel': [200, {}] });
    render(<FixedAssets {...props} />); await open();
    expect(await screen.findByText('Post the entry of the sale or the receivable first.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post disposal entry' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw disposal' }));
    fireEvent.change(screen.getByLabelText('Reason for withdrawing'), { target: { value: 'Wrong asset' } });
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw disposal' }));
    await waitFor(() => expect(calls.find((x) => x.key.endsWith('/cancel'))?.body).toEqual({ reason: 'Wrong asset' }));
  });

  it('corrects a cost only after its effect is shown, with the IAS 8 assessment for closed years', async () => {
    const preview = { cost_before: '1150.00', cost_after: '1000.00', accumulated_before: '1150.00', accumulated_after: '1000.00', prior_period_amount: '-150.00', depreciation: [{ fiscal_year_id: 'y', name: 'FY25', closed: true, charged: '1150.00', correct: '1000.00', correction: '-150.00' }],
      required_restatements: [{ fiscal_year_id: 'y', name: 'FY25', balances: [{ account: ref('acc'), debit: '150.00', credit: '0.00' }] }] };
    const calls = api(asset(), { 'POST /api/assets/a1/cost-corrections/preview': [200, preview], 'POST /api/assets/a1/cost-corrections': [201, {}], 'GET /api/restatements': [200, [{ id: 'r1', title: 'Restate FY25', status: 'approved', fiscal_year_id: 'y' }, { id: 'r2', title: 'Draft', status: 'draft', fiscal_year_id: 'y' }]] });
    render(<FixedAssets {...props} />); await open();
    fireEvent.click(screen.getByRole('button', { name: 'Correct an error' }));
    fireEvent.change(await screen.findByLabelText('Correct cost, without recoverable VAT'), { target: { value: '1,000' } });
    expect(screen.queryByRole('button', { name: 'Post the correction' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check the effect' }));
    expect(await screen.findByText('FY25 (closed)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Entry date'), { target: { value: '2026-03-01' } }); fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'VAT was capitalised' } });
    fireEvent.change(screen.getByLabelText('Effect on closed fiscal years'), { target: { value: 'material' } });
    fireEvent.change(screen.getByLabelText('Retained earnings account'), { target: { value: 're' } }); fireEvent.change(screen.getByLabelText('Basis of the assessment'), { target: { value: 'Above 5%' } });
    const restatement = await screen.findByRole('combobox', { name: 'Approved restatement of FY25' });
    await waitFor(() => expect(within(restatement).getAllByRole('option')).toHaveLength(2));
    fireEvent.change(restatement, { target: { value: 'r1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post the correction' }));
    await waitFor(() => expect(calls.find((x) => x.key === 'POST /api/assets/a1/cost-corrections')?.body).toEqual({ new_cost: '1000.00', reason: 'VAT was capitalised', accounting_date: '2026-03-01', restatement_ids: ['r1'], prior_period_materiality: 'material', prior_period_basis: 'Above 5%', retained_earnings_account_id: 're' }));
  });

  it('corrects a life and start date entered wrong only with evidence, sends only what was entered, and lists the correction', async () => {
    const estimates = { life_before: 12, life_after: 24, residual_before: '0.00', residual_after: '0.00', start_before: '2026-01-01', start_after: '2026-02-01' };
    const calls = api(asset(), { 'POST /api/assets/a1/cost-corrections/preview': [200, { cost_before: '1150.00', cost_after: '1150.00', accumulated_before: '100.00', accumulated_after: '50.00', prior_period_amount: '0.00', depreciation: [], required_restatements: [], estimates }], 'POST /api/assets/a1/cost-corrections': [201, {}],
      'GET /api/assets/a1/cost-corrections': [200, { corrections: [{ id: 'k', cost_before: '1150.00', cost_after: '1150.00', accounting_date: '2026-03-01', reason: 'Typing error', ...estimates, estimate_error_evidence: 'Supplier file says 24 months' }] }] });
    render(<FixedAssets {...props} />); await open();
    expect(await screen.findByText(/Useful life \(months\): from 12 to 24\. Depreciation start date: from 2026-01-01 to 2026-02-01\. Supplier file/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Correct an error' }));
    const check = () => fireEvent.click(screen.getByRole('button', { name: 'Check the effect' }));
    check(); expect(await screen.findByText('Enter at least one figure to correct.')).toBeInTheDocument();
    const life = screen.getByLabelText('Correct useful life, in months');
    fireEvent.change(life, { target: { value: '2.5' } }); check(); expect(await screen.findByText(/whole number of months/)).toBeInTheDocument();
    fireEvent.change(life, { target: { value: '24' } }); fireEvent.change(screen.getByLabelText('Correct depreciation start date'), { target: { value: '2026-02-01' } }); check();
    fireEvent.change(await screen.findByLabelText(/Evidence that the right figure/), { target: { value: 'Supplier file says 24 months' } });
    fireEvent.change(screen.getByLabelText('Entry date'), { target: { value: '2026-03-01' } }); fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Typing error' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post the correction' }));
    const figures = { new_useful_life_months: 24, new_depreciation_start_date: '2026-02-01' };
    await waitFor(() => expect(calls.find((x) => x.key === 'POST /api/assets/a1/cost-corrections')?.body).toEqual({ ...figures, estimate_error_evidence: 'Supplier file says 24 months', reason: 'Typing error', accounting_date: '2026-03-01', restatement_ids: [] }));
    expect(calls.filter((x) => x.key.endsWith('/preview')).map((x) => x.body)).toEqual([figures]);
  });

  it('creates an asset from a document at its cost without recoverable VAT, and shows the split first', async () => {
    window.history.replaceState(null, '', '/?page=assets&assetDocument=doc1');
    const calls = api(asset(), { 'GET /api/asset-document-cost/doc1': [200, { total: '1150.00', vat: '150.00', recoverable_vat: '100.00', cost: '1050.00' }], 'GET /api/purchases': [200, { purchases: [{ id: 'doc1', total_amount: '1150.00', document_date: '2026-01-05' }] }], 'POST /api/assets/from-document': [201, {}] });
    render(<FixedAssets {...props} />); await screen.findByText('FA-1');
    fireEvent.click(screen.getByRole('button', { name: 'Capitalise as Fixed Asset' }));
    expect((await screen.findByText('Non-recoverable VAT (in the cost)')).closest('div')).toHaveTextContent('50.00');
    fireEvent.change(screen.getByLabelText('Asset name'), { target: { value: 'Printer' } }); fireEvent.change(screen.getByLabelText('Placed-in-service date'), { target: { value: '2026-01-05' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.find((x) => x.key === 'POST /api/assets/from-document')?.body).toMatchObject({ document_id: 'doc1', acquisition_cost: '1050.00', acquisition_date: '2026-01-05' }));
  });

  it('compares the register with the ledger as a warning, in Arabic', async () => {
    await i18n.changeLanguage('ar');
    api(asset(), { 'GET /api/asset-ledger-reconciliation': [200, { reconciled: false, accounts: [{ account_id: 'fa', ...ref('fa'), side: 'cost', register: '1150.00', ledger: '1000.00', difference: '-150.00', reconciled: false }] }] });
    render(<FixedAssets {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'مطابقة السجل مع الدفتر' }));
    expect(await screen.findByText('توجد حسابات مختلفة. هذا تنبيه للمراجعة ولا يوقف أي عمل.')).toBeInTheDocument();
    expect(screen.getAllByText(/150\.00/).length).toBeGreaterThan(0);
  });
});

describe('cash flow presentation', () => {
  it('names disposal proceeds apart from purchases on the same account and states the VAT presentation', () => {
    const t = i18n.getFixedT('en') as unknown as (key: string) => string, row = (amount: string, kind?: string) => ({ account_id: 'fa', code: '1500', name: 'Equipment', amount, ...(kind ? { kind } : {}) });
    const out = JSON.stringify(statementExport({ ar: false, company: 'X', generatedAt: '2026-12-31 00:00', t, kind: 'cashFlow', accountName: (a) => a.name, yearName: '2026', startDate: '2026-01-01', endDate: '2026-12-31', data: { statement: 'cash_flow', sections: [{ category: 'investing', accounts: [row('-1200.00'), row('1000.00', 'asset_disposal')], total: '-200.00' }] } }));
    expect(out).toContain('1500 — Equipment"'); expect(out).toContain('Proceeds from disposal of assets: 1500 — Equipment'); expect(out).toContain('VAT presentation');
  });
});

describe('first cash flow classification over a closed year', () => {
  const evidence = [{ journal_id: 'j', accounting_date: '2025-03-01', description: 'Machine deposit', reference: null, amount: '400.00', other_accounts: [{ code: 'BANK', name: 'Bank', name_ar: null, name_en: null, amount: '-400.00' }] }];
  const effect = (issues: object[] = []): Reply => [200, { issues, evidence, fiscal_years: [{ fiscal_year_id: 'y', name: 'FY25', before: { available: false, blockers: [{ code: 'cash_flow_unmapped_accounts', count: 1 }] }, after: { available: true, blockers: [] } }] }];
  const url = '/api/accounts/odd/first-cash-flow-classification';
  it('shows the entries first, then the effect of the chosen activity, and approves with a reason', async () => {
    const calls = api({}, { [`POST ${url}`]: [[200, { issues: [], evidence, fiscal_years: [] }], effect()] }), done = vi.fn();
    render(<FirstCashFlowClassification account={{ id: 'odd', code: '1250', name: 'Odd', name_ar: null, name_en: null }} onDone={done} onClose={vi.fn()} onUnauthorized={vi.fn()} />);
    const approve = screen.getByRole('button', { name: 'Approve the classification' });
    expect(await screen.findByText('Machine deposit')).toBeInTheDocument(); expect(approve).toBeDisabled(); expect(screen.queryByText('Effect on closed years')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Cash flow activity'), { target: { value: 'investing' } });
    expect(await screen.findByText('Blocked (1 entries)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Reason and evidence'), { target: { value: 'Deposit for a machine' } }); fireEvent.click(approve);
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(calls.map((x) => x.body)).toEqual([{ cash_flow_category: null, confirm: false }, { cash_flow_category: 'investing', confirm: false }, { cash_flow_category: 'investing', confirm: true, reason: 'Deposit for a machine' }]);
  });
  it('cannot be approved over an approved package', async () => {
    api({}, { [`POST ${url}`]: effect([{ code: 'ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_APPROVED', fiscal_years: [{ id: 'y', name: 'FY25' }] }]) });
    render(<FirstCashFlowClassification account={{ id: 'odd', code: '1250', name: 'Odd', name_ar: null, name_en: null }} onDone={vi.fn()} onClose={vi.fn()} onUnauthorized={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Cash flow activity'), { target: { value: 'operating' } });
    expect(await screen.findByText(/The annual package .* is approved/)).toBeInTheDocument(); expect(screen.getByRole('button', { name: 'Approve the classification' })).toBeDisabled();
  });
});

it('has every text and error in both languages', () => {
  const en = assetAccountingEn.assetAccounting, ar = assetAccountingAr.assetAccounting;
  expect(Object.keys(ar)).toEqual(Object.keys(en)); expect(Object.keys(ar.errors)).toEqual(ASSET_ACCOUNTING_ERROR_CODES);
  for (const value of [...Object.values(ar.errors), ...Object.values(ar).filter((x) => typeof x === 'string')]) expect(value).toMatch(/[\u0600-\u06FF]/);
});
