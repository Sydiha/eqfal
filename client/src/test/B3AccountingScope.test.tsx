import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import i18n from '../i18n';
import { Accounting } from '../components/Accounting';
import { buildYearMonths, DateContext, type DateContextState, type FiscalYear, type Period } from '../context/DateContext';
import { deriveFinancialScope } from '../context/financialScope';
import { reportRequest, resolveReportScope } from '../components/accounting-report-scope';

// Wave 02 / B3: AccountingCore reports follow the global DateContext (non-calendar fiscal years July → June).

const FYA_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FYB_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const fy = (id: string, name: string, s: string, e: string): FiscalYear => ({ id, company_id: 'c1', name, start_date: s, end_date: e, status: 'open' });
const FYA = fy(FYA_ID, 'FY 2025/26', '2025-07-01', '2026-06-30');
const FYB = fy(FYB_ID, 'FY 2026/27', '2026-07-01', '2027-06-30');
const YEARS = [FYA, FYB];
// Only February 2026 has a real monthly-close record; other months are generated `month:` entries.
const REAL: Period[] = [{ id: 'p-2026-02', fiscal_year_id: FYA_ID, period_start: '2026-02-01', period_end: '2026-02-28', status: 'open' }];

type Sel = { company?: string; fy: string; mode: 'all' | 'specific'; period: string | null; loading?: boolean };
const makeCtx = (s: Sel): DateContextState => {
  const year = YEARS.find(y => y.id === s.fy);
  return {
    companyId: s.company ?? 'c1', selectedFiscalYearId: s.fy, availableFiscalYears: YEARS, selectedPeriodId: s.period,
    availablePeriodsForSelectedYear: buildYearMonths(year, s.fy === FYA_ID ? REAL : []), periodMode: s.mode, isLoading: !!s.loading, error: null,
    onSelectFiscalYear: async () => {}, onSelectPeriod: () => {}, loadFiscalYears: async () => {}, loadPeriodsForYear: async () => [],
  };
};
let setSel: (s: Sel) => void = () => {};
function Harness({ initial, children }: { initial: Sel; children: ReactNode }) {
  const [sel, set] = useState(initial);
  setSel = set;
  return <DateContext.Provider value={makeCtx(sel)}>{children}</DateContext.Provider>;
}
const change = (s: Sel) => act(() => { setSel(s); });

const ACC = '11111111-1111-4111-8111-111111111111';
const accounts = [{ id: ACC, code: '1000', name: 'Bank', account_type: 'asset' as const, parent_account_id: null, is_active: true }];
const journals = [
  { id: 'j-jan', fiscal_year_id: FYA_ID, accounting_date: '2026-01-15', description: 'January rent', reference: null, entry_type: 'standard', status: 'posted' },
  { id: 'j-feb', fiscal_year_id: FYA_ID, accounting_date: '2026-02-10', description: 'February rent', reference: null, entry_type: 'standard', status: 'posted' },
];
const trialRow = (credit: string) => ({ ...accounts[0], account_id: ACC, debit_movement: '0.00', credit_movement: credit, debit_balance: '0.00', credit_balance: credit });
const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });

function mock(handler?: (url: string) => Promise<Response> | null) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const custom = handler?.(url);
    if (custom) return custom;
    if (url === '/api/accounts') return ok({ accounts });
    if (url === '/api/fiscal-years') return ok({ fiscalYears: YEARS });
    if (url === '/api/journals') return ok({ journals });
    if (url.startsWith('/api/trial-balance')) return ok({ accounts: [trialRow('100.00')] });
    if (url.startsWith('/api/general-ledger')) return ok({ activity: [{ accounting_date: '2025-07-01', journal_id: 'j-open', reference: 'OB', description: 'Opening', line_id: 'l0', debit: '0.00', credit: '50.00', running_balance: '-50.00' }] });
    if (url.startsWith('/api/financial-statements/financial-position')) return ok({ statement: 'financial_position', sections: [], current_period_earnings: '0.00', accounting_equation: { balanced: true } });
    if (url.startsWith('/api/financial-statements/profit-or-loss')) return ok({ statement: 'profit_or_loss', sections: [], profit_or_loss: '12.00' });
    if (url.startsWith('/api/financial-statements/changes-in-equity')) return ok({ statement: 'changes_in_equity', sections: [], opening_equity: '0.00', direct_equity_movements: '0.00', current_period_earnings: '0.00', closing_equity: '0.00', reconciliation: { expected: '0', actual: '0', difference: '0', balanced: true } });
    if (url.startsWith('/api/financial-statements/cash-flow')) return ok({ statement: 'cash_flow', sections: [], opening_cash_and_cash_equivalents: '0.00', net_change_in_cash_and_cash_equivalents: '0.00', closing_cash_and_cash_equivalents: '0.00', reconciliation: { expected: '0', actual: '0', difference: '0', balanced: true } });
    return ok({ sources: [] });
  }));
  return urls;
}
const reportUrls = (urls: string[]) => urls.filter(u => /trial-balance|general-ledger|financial-statements/.test(u));
const ui = () => <Accounting canView canCreateChart={false} canEditChart={false} canCreateJournal canEditJournal canPost onUnauthorized={vi.fn()} />;
const openTab = async (name: string) => fireEvent.click(await screen.findByRole('tab', { name }));
const run = () => fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
const FEB: Sel = { fy: FYA_ID, mode: 'specific', period: 'p-2026-02' };

beforeEach(async () => { await i18n.changeLanguage('en'); window.history.replaceState(null, '', '/?page=accounting'); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('accounting report scope mapping (pure)', () => {
  it('maps month, generated month and all-periods modes onto real fiscal-year boundaries', () => {
    const feb = resolveReportScope(deriveFinancialScope(makeCtx(FEB)), YEARS);
    expect(feb).toMatchObject({ status: 'ready', mode: 'month', periodStart: '2026-02-01', periodEnd: '2026-02-28', generated: false });
    const aug = resolveReportScope(deriveFinancialScope(makeCtx({ fy: FYA_ID, mode: 'specific', period: 'month:2025-08' })), YEARS);
    expect(aug).toMatchObject({ status: 'ready', periodStart: '2025-08-01', periodEnd: '2025-08-31', generated: true });
    const all = resolveReportScope(deriveFinancialScope(makeCtx({ fy: FYB_ID, mode: 'all', period: null })), YEARS);
    expect(all).toMatchObject({ status: 'ready', mode: 'year', periodStart: '2026-07-01', periodEnd: '2027-06-30' });
    // Not offered by the accounting API for this company → unavailable, never a guess.
    expect(resolveReportScope(deriveFinancialScope(makeCtx(FEB)), [FYB]).status).toBe('unavailable');
    expect(resolveReportScope(deriveFinancialScope(makeCtx({ ...FEB, loading: true })), YEARS).status).toBe('pending');
  });

  it('builds the date parameters each existing endpoint expects and never a generated id', () => {
    const feb = resolveReportScope(deriveFinancialScope(makeCtx(FEB)), YEARS);
    if (feb.status !== 'ready') throw new Error('not ready');
    expect(reportRequest('trial', feb).query).toBe(`?fiscal_year_id=${FYA_ID}&start_date=2025-07-01&end_date=2026-02-28`);
    expect(reportRequest('ledger', feb).query).toBe(`?fiscal_year_id=${FYA_ID}&start_date=2025-07-01&end_date=2026-02-28`);
    expect(reportRequest('financialPosition', feb).query).toBe(`?fiscal_year_id=${FYA_ID}&as_of_date=2026-02-28`);
    expect(reportRequest('profitOrLoss', feb, 'period').query).toBe(`?fiscal_year_id=${FYA_ID}&start_date=2026-02-01&end_date=2026-02-28`);
    expect(reportRequest('profitOrLoss', feb, 'ytd').query).toBe(`?fiscal_year_id=${FYA_ID}&start_date=2025-07-01&end_date=2026-02-28`);
    expect(reportRequest('changesInEquity', feb).query).toBe(`?fiscal_year_id=${FYA_ID}&start_date=2026-02-01&end_date=2026-02-28`);
    expect(reportRequest('cashFlow', feb).query).toBe(`?fiscal_year_id=${FYA_ID}&start_date=2026-02-01&end_date=2026-02-28`);
    const all = resolveReportScope(deriveFinancialScope(makeCtx({ fy: FYA_ID, mode: 'all', period: null })), YEARS);
    if (all.status !== 'ready') throw new Error('not ready');
    // All periods: the exact legacy request for trial balance / ledger.
    expect(reportRequest('trial', all).query).toBe(`?fiscal_year_id=${FYA_ID}`);
    expect(reportRequest('financialPosition', all).query).toBe(`?fiscal_year_id=${FYA_ID}&as_of_date=2026-06-30`);
    expect(reportRequest('profitOrLoss', all).query).toBe(`?fiscal_year_id=${FYA_ID}&start_date=2025-07-01&end_date=2026-06-30`);
    const gen = resolveReportScope(deriveFinancialScope(makeCtx({ fy: FYA_ID, mode: 'specific', period: 'month:2025-08' })), YEARS);
    if (gen.status !== 'ready') throw new Error('not ready');
    for (const k of ['trial', 'ledger', 'financialPosition', 'profitOrLoss', 'changesInEquity', 'cashFlow'] as const) expect(reportRequest(k, gen).query).not.toMatch(/month/);
  });
});

describe('AccountingCore follows the global financial context', () => {
  it('trial balance: fiscal year to date for a month (opening kept), legacy request in all-periods mode, no local year control', async () => {
    const urls = mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Trial Balance');
    expect(screen.queryByLabelText('Fiscal year')).toBeNull();
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('FY 2025/26 — period 2026-02-01 to 2026-02-28');
    run();
    await screen.findByText('1000 — Bank');
    expect(reportUrls(urls)).toEqual([`/api/trial-balance?fiscal_year_id=${FYA_ID}&start_date=2025-07-01&end_date=2026-02-28`]);
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('fiscal year to date 2025-07-01 to 2026-02-28');

    await change({ fy: FYA_ID, mode: 'all', period: null });
    expect(screen.queryByText('1000 — Bank')).toBeNull(); // previous scope's result is dropped
    run();
    await screen.findByText('1000 — Bank');
    expect(reportUrls(urls)[1]).toBe(`/api/trial-balance?fiscal_year_id=${FYA_ID}`);
  });

  it('identical scope gives the identical request and result as before B3 (all periods vs legacy controls)', async () => {
    const legacyUrls = mock();
    const legacy = render(ui());
    await openTab('Trial Balance');
    fireEvent.change(screen.getByLabelText('Fiscal year'), { target: { value: FYA_ID } });
    run();
    const legacyRow = (await screen.findByText('1000 — Bank')).closest('tr')!.textContent;
    const legacyRequest = reportUrls(legacyUrls)[0];
    legacy.unmount();
    vi.unstubAllGlobals();
    const urls = mock();
    render(<Harness initial={{ fy: FYA_ID, mode: 'all', period: null }}>{ui()}</Harness>);
    await openTab('Trial Balance');
    run();
    const row = (await screen.findByText('1000 — Bank')).closest('tr')!.textContent;
    expect(reportUrls(urls)[0]).toBe(legacyRequest);
    expect(row).toBe(legacyRow);
  });

  it('general ledger keeps opening and running balances (year to date up to the period end)', async () => {
    const urls = mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('General Ledger');
    run();
    await screen.findByText('Opening');
    expect(reportUrls(urls)[0]).toBe(`/api/general-ledger?fiscal_year_id=${FYA_ID}&start_date=2025-07-01&end_date=2026-02-28&account_id=${ACC}`);
    expect(screen.getAllByText('-50.00').length).toBeGreaterThan(0);
  });

  it('balance sheet uses the selected period end as of date; fiscal-year end in all-periods mode', async () => {
    const urls = mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Financial Position');
    run();
    await screen.findByText('Accounting equation');
    expect(reportUrls(urls)[0]).toBe(`/api/financial-statements/financial-position?fiscal_year_id=${FYA_ID}&as_of_date=2026-02-28`);
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('as of 2026-02-28');
    await change({ fy: FYB_ID, mode: 'all', period: null });
    run();
    await waitFor(() => expect(reportUrls(urls)[1]).toBe(`/api/financial-statements/financial-position?fiscal_year_id=${FYB_ID}&as_of_date=2027-06-30`));
  });

  it('income statement supports the selected period and the cumulative (year to date) basis', async () => {
    const urls = mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Profit or Loss');
    run();
    await waitFor(() => expect(reportUrls(urls)[0]).toBe(`/api/financial-statements/profit-or-loss?fiscal_year_id=${FYA_ID}&start_date=2026-02-01&end_date=2026-02-28`));
    fireEvent.change(screen.getByLabelText('Profit or loss basis'), { target: { value: 'ytd' } });
    run();
    await waitFor(() => expect(reportUrls(urls)[1]).toBe(`/api/financial-statements/profit-or-loss?fiscal_year_id=${FYA_ID}&start_date=2025-07-01&end_date=2026-02-28`));
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('cumulative 2025-07-01 to 2026-02-28');
  });

  it('changes in equity and cash flow use the selected period range; generated months never leak a month: id', async () => {
    const urls = mock();
    render(<Harness initial={{ fy: FYA_ID, mode: 'specific', period: 'month:2025-08' }}>{ui()}</Harness>);
    await openTab('Changes in Equity');
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('no monthly-close record');
    run();
    await waitFor(() => expect(reportUrls(urls)[0]).toBe(`/api/financial-statements/changes-in-equity?fiscal_year_id=${FYA_ID}&start_date=2025-08-01&end_date=2025-08-31`));
    await openTab('Cash Flows');
    run();
    await waitFor(() => expect(reportUrls(urls)[1]).toBe(`/api/financial-statements/cash-flow?fiscal_year_id=${FYA_ID}&start_date=2025-08-01&end_date=2025-08-31`));
    expect(urls.some(u => u.includes('month:') || u.includes('month%3A'))).toBe(false);
  });

  it('switching company clears results and the new label never shows the old data', async () => {
    mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Trial Balance');
    run();
    await screen.findByText('1000 — Bank');
    await change({ ...FEB, company: 'c2' });
    expect(screen.queryByText('1000 — Bank')).toBeNull();
  });

  it('ignores a delayed response after a rapid context change', async () => {
    let release: (r: Response) => void = () => {};
    mock(url => url.startsWith('/api/trial-balance') && url.includes('2026-02-28') ? new Promise<Response>(r => { release = r; }) : null);
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Trial Balance');
    run();
    await change({ fy: FYB_ID, mode: 'all', period: null });
    await act(async () => { release(ok({ accounts: [trialRow('999.00')] })); });
    expect(screen.queryByText('999.00')).toBeNull();
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('FY 2026/27 — all periods');
  });

  it('does not request data while the context is pending or the fiscal year is unavailable', async () => {
    const urls = mock();
    render(<Harness initial={{ ...FEB, loading: true }}>{ui()}</Harness>);
    await openTab('Trial Balance');
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('Loading the selected period');
    expect(screen.getByRole('button', { name: 'Run report' })).toBeDisabled();
    expect(reportUrls(urls)).toHaveLength(0);
  });

  it('independent override is clearly marked and resets to the global scope', async () => {
    const urls = mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Profit or Loss');
    fireEvent.click(screen.getByRole('button', { name: 'Custom range' }));
    expect(screen.getByTestId('ac-report-override')).toHaveTextContent('ignores the global period selection');
    fireEvent.change(screen.getByLabelText('Fiscal year'), { target: { value: FYA_ID } });
    fireEvent.change(screen.getByLabelText('From accounting date'), { target: { value: '2025-09-01' } });
    fireEvent.change(screen.getByLabelText('To accounting date'), { target: { value: '2025-09-30' } });
    run();
    await waitFor(() => expect(reportUrls(urls)[0]).toBe(`/api/financial-statements/profit-or-loss?fiscal_year_id=${FYA_ID}&start_date=2025-09-01&end_date=2025-09-30`));
    fireEvent.click(screen.getByRole('button', { name: 'Return to global scope' }));
    expect(screen.queryByLabelText('Fiscal year')).toBeNull();
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('period 2026-02-01 to 2026-02-28');
  });

  it('journals default to the selected period without changing entry dates; explicit filters override', async () => {
    mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Journals');
    const register = (await screen.findByRole('heading', { name: 'Journal register' })).closest('section')!;
    const note = () => within(register).getByTestId('ac-journal-scope');
    expect(note()).toHaveTextContent('Effective date range: from 2026-02-01 (selected period) to 2026-02-28 (selected period).');
    expect(within(register).queryByText(/January rent/)).toBeNull();
    expect(within(register).getByText(/February rent/)).toBeInTheDocument();
    // Partial manual override: From is manual, To still comes from the period, and the note says so explicitly.
    fireEvent.change(screen.getByLabelText('From accounting date'), { target: { value: '2026-01-01' } });
    await waitFor(() => expect(within(register).getByText(/January rent/)).toBeInTheDocument());
    expect(note()).toHaveTextContent('from 2026-01-01 (manual filter) to 2026-02-28 (selected period)');
    // Both bounds manual.
    fireEvent.change(screen.getByLabelText('To accounting date'), { target: { value: '2026-01-31' } });
    await waitFor(() => expect(within(register).queryByText(/February rent/)).toBeNull());
    expect(note()).toHaveTextContent('from 2026-01-01 (manual filter) to 2026-01-31 (manual filter)');
    // Only To manual.
    fireEvent.change(screen.getByLabelText('From accounting date'), { target: { value: '' } });
    await waitFor(() => expect(note()).toHaveTextContent('from 2026-02-01 (selected period) to 2026-01-31 (manual filter)'));
    expect(within(register).queryByText(/January rent|February rent/)).toBeNull();
    // Journal creation defaults to the context fiscal year.
    expect(screen.getAllByLabelText('Fiscal year')[0]).toHaveValue(FYA_ID);
  });

  it('keeps the global scope after a remount (navigation/refresh) and drops any override', async () => {
    mock();
    const first = render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Trial Balance');
    fireEvent.click(screen.getByRole('button', { name: 'Choose another fiscal year' }));
    first.unmount();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    expect(await screen.findByTestId('ac-report-scope')).toHaveTextContent('period 2026-02-01 to 2026-02-28');
  });

  it('shows the effective scope in Arabic', async () => {
    await i18n.changeLanguage('ar');
    mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('ميزان المراجعة');
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('نطاق التقرير:');
    expect(screen.getByTestId('ac-report-scope')).toHaveTextContent('الفترة من 2026-02-01 إلى 2026-02-28');
  });

  it('chart of accounts stays independent of the monthly filter', async () => {
    const urls = mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    expect(await screen.findByText(/Bank/)).toBeInTheDocument();
    await change({ fy: FYB_ID, mode: 'all', period: null });
    expect(screen.getByText(/Bank/)).toBeInTheDocument();
    expect(urls.filter(u => u.startsWith('/api/accounts'))).toEqual(['/api/accounts']);
  });

  it('switching statement tabs while a request is pending never shows the previous tab\'s delayed response', async () => {
    let releasePl: (r: Response) => void = () => {};
    const urls = mock(url => url.startsWith('/api/financial-statements/profit-or-loss') ? new Promise<Response>(r => { releasePl = r; }) : null);
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Profit or Loss');
    run();
    await waitFor(() => expect(reportUrls(urls)).toHaveLength(1));
    await openTab('Financial Position');
    run();
    await screen.findByText('Accounting equation');
    await act(async () => { releasePl(ok({ statement: 'profit_or_loss', sections: [], profit_or_loss: '777.00' })); });
    expect(screen.getByText('Accounting equation')).toBeInTheDocument();
    await openTab('Profit or Loss');
    expect(screen.queryByText('777.00')).toBeNull();
  });

  it('a delayed response that arrives after leaving the tab (no new run) is discarded', async () => {
    let releasePl: (r: Response) => void = () => {};
    const urls = mock(url => url.startsWith('/api/financial-statements/profit-or-loss') ? new Promise<Response>(r => { releasePl = r; }) : null);
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Profit or Loss');
    run();
    await waitFor(() => expect(reportUrls(urls)).toHaveLength(1));
    await openTab('Changes in Equity');
    await act(async () => { releasePl(ok({ statement: 'profit_or_loss', sections: [], profit_or_loss: '777.00' })); });
    expect(screen.queryByText('777.00')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Profit or Loss', level: 2 })).toBeNull();
  });

  it('trial balance and ledger overrides only offer another fiscal year, never a custom date range', async () => {
    const urls = mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Trial Balance');
    expect(screen.queryByRole('button', { name: 'Custom range' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Choose another fiscal year' }));
    expect(screen.getByTestId('ac-report-override')).toHaveTextContent('custom date ranges are not supported');
    expect(screen.queryByLabelText('From accounting date')).toBeNull();
    fireEvent.change(screen.getByLabelText('Fiscal year'), { target: { value: FYB_ID } });
    run();
    await screen.findByText('1000 — Bank');
    expect(reportUrls(urls)[0]).toBe(`/api/trial-balance?fiscal_year_id=${FYB_ID}`);
  });
});
