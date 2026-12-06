import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import i18n from '../i18n';
import { Accounting } from '../components/Accounting';
import { buildYearMonths, DateContext, type DateContextState, type FiscalYear, type Period } from '../context/DateContext';
import { deriveFinancialScope } from '../context/financialScope';
import { resolveReportScope } from '../components/accounting-report-scope';
import { externalPeriodNotice, firstAcceptedMonth, rangeAccepted } from '../components/report-external-period';
import { ApiError, parseApiError } from '../api/apiError';

// Wave 02 acceptance fixes #3 (cut-over range refusals explained) and #4 (reversed journal date range). Fiscal year July → June.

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
const ui = () => <Accounting canView canCreateChart={false} canEditChart={false} canCreateJournal canEditJournal canPost onUnauthorized={vi.fn()} />;
const openTab = async (name: string) => fireEvent.click(await screen.findByRole('tab', { name }));
const run = () => fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
const FEB: Sel = { fy: FYA_ID, mode: 'specific', period: 'p-2026-02' };


const D = '2025-12-15'; // cutover date; activation pins the cut-over start to the fiscal-year start (2025-07-01)
const refuse = (code: string, date: string | null = D) =>
  Promise.resolve(new Response(JSON.stringify({ error: 'server text', code, ...(date ? { cutover_date: date } : {}) }), { status: 409 }));
const month = (m: string): Sel => ({ fy: FYA_ID, mode: 'specific', period: `month:${m}` });
const notice = () => screen.findByTestId('ac-external-period');

beforeEach(async () => { await i18n.changeLanguage('en'); window.history.replaceState(null, '', '/?page=accounting'); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('cut-over refusal helpers (pure)', () => {
  it('reads cutover_date from the real 409 contract', async () => {
    const error = await parseApiError(new Response(JSON.stringify({ error: 'x', code: 'EXTERNAL_PERIOD_REPORT_UNAVAILABLE', cutover_date: D }), { status: 409 }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.cutoverDate).toBe(D);
    expect((await parseApiError(new Response('{}', { status: 409 }))).cutoverDate).toBeNull();
  });

  it('mirrors the server acceptance rules', () => {
    const year = { id: FYA_ID, name: 'FY', start_date: '2025-07-01', end_date: '2026-06-30' };
    expect(rangeAccepted(false, year, D, '2025-07-01', '2025-12-31')).toBe(true);
    expect(rangeAccepted(false, year, D, '2025-07-01', '2025-11-30')).toBe(false);
    expect(rangeAccepted(false, year, D, '2025-12-01', '2025-12-31')).toBe(false);
    expect(rangeAccepted(false, year, D, '2025-12-16', '2025-12-31')).toBe(true);
    expect(rangeAccepted(true, year, D, '2025-07-01', '2026-06-30')).toBe(false);
    expect(rangeAccepted(true, year, D, '2026-01-01', '2026-01-31')).toBe(true);
    expect(firstAcceptedMonth('trial', year, D, 'period')).toBe('2025-12');
    expect(firstAcceptedMonth('profitOrLoss', year, D, 'period')).toBe('2026-01');
    expect(firstAcceptedMonth('profitOrLoss', year, D, 'ytd')).toBe('2025-12');
    expect(firstAcceptedMonth('cashFlow', year, D, 'period')).toBe('2026-01');
  });

  it('suggests a manual range when the page does not follow the global period', () => {
    const error = new ApiError({ status: 409, code: 'CASH_FLOW_EXTERNAL_PERIOD', cutoverDate: D });
    expect(externalPeriodNotice(error, 'cashFlow', null, 'period')).toEqual({ kind: 'cashFlow', cashFlow: true, cutoverDate: D, suggestion: { type: 'manual' } });
    const scope = resolveReportScope(deriveFinancialScope(makeCtx(month('2025-09'))), YEARS);
    if (scope.status !== 'ready') throw new Error('not ready');
    expect(externalPeriodNotice(new ApiError({ status: 409, code: 'EXTERNAL_PERIOD_REPORT_UNAVAILABLE' }), 'profitOrLoss', scope, 'period').suggestion).toEqual({ type: 'none' });
  });
});

describe('fix #3: monthly reports before the cutover date explain the refusal', () => {
  it('P&L month containing the cutover date recommends year to date (valid there) and shows the date', async () => {
    mock(url => url.includes('profit-or-loss') && url.includes('start_date=2025-12-01') ? refuse('EXTERNAL_PERIOD_REPORT_UNAVAILABLE') : null);
    render(<Harness initial={month('2025-12')}>{ui()}</Harness>);
    await openTab('Profit or Loss');
    run();
    expect(await notice()).toHaveTextContent(`Dates up to ${D} (the cutover date) are maintained outside EQFAL`);
    expect(screen.getByTestId('ac-external-period')).toHaveTextContent('Fiscal year to date (cumulative)');
    expect(screen.queryByText('Unable to load or update accounting.')).toBeNull();
    // Following the advice works and clears the notice.
    fireEvent.change(screen.getByLabelText('Profit or loss basis'), { target: { value: 'ytd' } });
    run();
    await waitFor(() => expect(screen.queryByTestId('ac-external-period')).toBeNull());
    expect(await screen.findByText('12.00')).toBeInTheDocument();
  });

  it('P&L month before the cutover date never recommends an invalid year to date; suggests a supported period', async () => {
    mock(url => url.includes('profit-or-loss') ? refuse('EXTERNAL_PERIOD_REPORT_UNAVAILABLE') : null);
    render(<Harness initial={month('2025-09')}>{ui()}</Harness>);
    await openTab('Profit or Loss');
    run();
    const text = (await notice()).textContent ?? '';
    expect(text).not.toMatch(/Fiscal year to date/);
    expect(text).toContain('Choose 2026-01 or a later period.');
    fireEvent.change(screen.getByLabelText('Profit or loss basis'), { target: { value: 'ytd' } });
    run();
    await waitFor(() => expect(screen.getByTestId('ac-external-period')).toHaveTextContent('Choose 2025-12 or a later period.'));
  });

  it('cash flow uses its own code and only suggests a period after the cutover date', async () => {
    mock(url => url.includes('cash-flow') ? refuse('CASH_FLOW_EXTERNAL_PERIOD') : null);
    render(<Harness initial={month('2025-12')}>{ui()}</Harness>);
    await openTab('Cash Flows');
    run();
    const el = await notice();
    expect(el).toHaveTextContent(`Cash movements up to ${D} (the cutover date)`);
    expect(el).toHaveTextContent('Choose 2026-01 or a later period.');
    expect(el.textContent).not.toMatch(/year to date/i);
  });

  it('trial balance refusal suggests the cutover month; missing date gives a clear message without a guess', async () => {
    let withDate = true;
    mock(url => url.startsWith('/api/trial-balance') ? refuse('EXTERNAL_PERIOD_REPORT_UNAVAILABLE', withDate ? D : null) : null);
    render(<Harness initial={month('2025-09')}>{ui()}</Harness>);
    await openTab('Trial Balance');
    run();
    expect(await notice()).toHaveTextContent('Choose 2025-12 or a later period.');
    withDate = false;
    run();
    await waitFor(() => expect(screen.getByTestId('ac-external-period')).toHaveTextContent('Part of the selected range is maintained outside EQFAL'));
    expect(screen.getByTestId('ac-external-period').textContent).not.toMatch(/Choose|\d{4}-\d{2}/);
  });

  it('clears on a period change and shows in Arabic', async () => {
    mock(url => url.includes('profit-or-loss') && url.includes('2025-09') ? refuse('EXTERNAL_PERIOD_REPORT_UNAVAILABLE') : null);
    await i18n.changeLanguage('ar');
    render(<Harness initial={month('2025-09')}>{ui()}</Harness>);
    await openTab('الربح أو الخسارة');
    fireEvent.click(screen.getByRole('button', { name: 'عرض التقرير' }));
    expect(await notice()).toHaveTextContent(`التواريخ حتى ${D} (تاريخ القطع) محفوظة خارج إقفال`);
    expect(screen.getByTestId('ac-external-period')).toHaveTextContent('اختر الفترة 2026-01 أو فترة لاحقة.');
    change(month('2026-01'));
    await waitFor(() => expect(screen.queryByTestId('ac-external-period')).toBeNull());
  });

  it('other report errors keep the existing generic error', async () => {
    mock(url => url.includes('profit-or-loss') ? Promise.resolve(new Response('{}', { status: 500 })) : null);
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Profit or Loss');
    run();
    expect(await screen.findByText('Unable to load or update accounting.')).toBeInTheDocument();
    expect(screen.queryByTestId('ac-external-period')).toBeNull();
  });
});

describe('fix #4: reversed journal date range', () => {
  const register = async () => (await screen.findByRole('heading', { name: 'Journal register' })).closest('section')!;

  it('both manual bounds reversed: clear message instead of an empty table; correcting restores results', async () => {
    const urls = mock();
    render(<Harness initial={{ fy: FYA_ID, mode: 'all', period: null }}>{ui()}</Harness>);
    await openTab('Journals');
    const reg = await register();
    await within(reg).findByText(/February rent/);
    const before = urls.length;
    fireEvent.change(screen.getByLabelText('From accounting date'), { target: { value: '2026-02-01' } });
    fireEvent.change(screen.getByLabelText('To accounting date'), { target: { value: '2026-01-01' } });
    expect(await within(reg).findByTestId('ac-journal-range-invalid')).toHaveTextContent('The date range is reversed: from 2026-02-01 (manual filter) is after to 2026-01-01 (manual filter).');
    expect(within(reg).queryByText(/rent/)).toBeNull();
    expect(within(reg).queryByText('No journals match the current search and filters.')).toBeNull();
    expect(screen.getByLabelText('From accounting date')).toHaveAttribute('aria-invalid', 'true');
    expect(urls.length).toBe(before); // no request for an invalid range
    fireEvent.change(screen.getByLabelText('To accounting date'), { target: { value: '2026-02-28' } });
    await waitFor(() => expect(within(reg).queryByTestId('ac-journal-range-invalid')).toBeNull());
    expect(within(reg).getByText(/February rent/)).toBeInTheDocument();
  });

  it('mixed manual/header bounds: manual From after the period end is flagged with each source', async () => {
    mock();
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('Journals');
    const reg = await register();
    fireEvent.change(screen.getByLabelText('From accounting date'), { target: { value: '2026-03-10' } });
    expect(await within(reg).findByTestId('ac-journal-range-invalid')).toHaveTextContent('from 2026-03-10 (manual filter) is after to 2026-02-28 (selected period)');
    fireEvent.change(screen.getByLabelText('From accounting date'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('To accounting date'), { target: { value: '2026-01-31' } });
    expect(await within(reg).findByTestId('ac-journal-range-invalid')).toHaveTextContent('from 2026-02-01 (selected period) is after to 2026-01-31 (manual filter)');
    // Clearing the filters returns to the valid period range.
    fireEvent.click(within(reg).getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(within(reg).getByText(/February rent/)).toBeInTheDocument());
  });

  it('shows the validation message in Arabic', async () => {
    mock();
    await i18n.changeLanguage('ar');
    render(<Harness initial={FEB}>{ui()}</Harness>);
    await openTab('القيود اليومية');
    fireEvent.change(screen.getByLabelText('من التاريخ المحاسبي'), { target: { value: '2026-03-10' } });
    expect(await screen.findByTestId('ac-journal-range-invalid')).toHaveTextContent('نطاق التاريخ معكوس: تاريخ البداية 2026-03-10 (فلتر يدوي) بعد تاريخ النهاية 2026-02-28 (الفترة المحددة).');
  });
});
