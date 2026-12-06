import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import i18n from '../i18n';
import { EmployeeCostCenter } from '../components/EmployeeCostCenter';
import { MonthlyPayroll } from '../components/MonthlyPayroll';
import { buildYearMonths, DateContext, type DateContextState, type FiscalYear, type Period } from '../context/DateContext';
import { deriveFinancialScope } from '../context/financialScope';

// Wave 02 / B2: Employee Costs, Employee Cost Payments and Monthly Payroll follow the global DateContext.

const fy = (id: string, name: string, s: string, e: string): FiscalYear => ({ id, company_id: 'c1', name, start_date: s, end_date: e, status: 'open' });
const FY25 = fy('fy25', 'FY 2025', '2025-01-01', '2025-12-31');
const FY26 = fy('fy26', 'FY 2026', '2026-01-01', '2026-12-31');
const YEARS = [FY25, FY26];
// Only March 2026 has a real monthly-close record; every other month is a generated `month:` entry.
const REAL: Period[] = [{ id: 'p-2026-03', fiscal_year_id: 'fy26', period_start: '2026-03-01', period_end: '2026-03-31', status: 'open' }];

type Sel = { company?: string; fy: string; mode: 'all' | 'specific'; period: string | null };
const makeCtx = (s: Sel): DateContextState => {
  const year = YEARS.find(y => y.id === s.fy);
  const real = s.fy === 'fy26' ? REAL : [];
  return {
    companyId: s.company ?? 'c1', selectedFiscalYearId: s.fy, availableFiscalYears: YEARS, selectedPeriodId: s.period,
    availablePeriodsForSelectedYear: buildYearMonths(year, real), periodMode: s.mode, isLoading: false, error: null,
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

const employee = { id: 'e1', employee_number: 'E1', display_name: 'Employee One', employment_start: '2025-01-01', employment_end: null, is_active: true, version: 1 };
const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
const row = (name: string) => ({ employee_id: 'e1', employee_number: 'E1', display_name: name, category: 'employer_gosi', nature: 'employer_cost', allocation_month: '2026-03-01', currency_code: 'SAR', amount: '10.00' });
const eccCaps = ['employee.view', 'employee_cost.view', 'employee_cost.payment.view', 'bank.view'];

function mockEcc(handler?: (url: string) => Promise<Response> | null) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const custom = handler?.(url);
    if (custom) return custom;
    if (url === '/api/employees') return ok({ employees: [employee] });
    if (url === '/api/employee-costs/fiscal-years') return ok({ fiscal_years: YEARS });
    if (url === '/api/employee-costs') return ok({ records: [] });
    if (url.includes('/reports/') || url.includes('/reconciliation/')) return ok({ rows: [] });
    return ok({});
  }));
  return urls;
}
const requested = (urls: string[], part: string) => urls.filter(u => u.includes(part));

beforeEach(async () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-15T09:00:00Z')); sessionStorage.clear(); await i18n.changeLanguage('en'); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('deriveFinancialScope', () => {
  it('maps a real period, a generated month and all-periods mode without leaking generated ids', () => {
    const real = deriveFinancialScope(makeCtx({ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }));
    expect(real).toMatchObject({ mode: 'month', fiscalYearId: 'fy26', month: '2026-03-01', periodId: 'p-2026-03', generated: false, ready: true });
    const generated = deriveFinancialScope(makeCtx({ fy: 'fy26', mode: 'specific', period: 'month:2026-04' }));
    expect(generated).toMatchObject({ month: '2026-04-01', periodId: null, generated: true, ready: true });
    const all = deriveFinancialScope(makeCtx({ fy: 'fy26', mode: 'all', period: null }));
    expect(all).toMatchObject({ mode: 'year', fiscalYearId: 'fy26', month: null, ready: true });
    expect(new Set([real.key, generated.key, all.key]).size).toBe(3);
  });

  it('is not ready for a period of another fiscal year (stale selection) and changes key per company', () => {
    expect(deriveFinancialScope(makeCtx({ fy: 'fy25', mode: 'specific', period: 'p-2026-03' })).ready).toBe(false);
    expect(deriveFinancialScope(makeCtx({ fy: 'fy26', mode: 'specific', period: null })).ready).toBe(false);
    const a = deriveFinancialScope(makeCtx({ company: 'c1', fy: 'fy26', mode: 'all', period: null }));
    const b = deriveFinancialScope(makeCtx({ company: 'c2', fy: 'fy26', mode: 'all', period: null }));
    expect(a.key).not.toBe(b.key);
  });
});

describe('Employee Cost Center follows the global context', () => {
  it('requests the selected month, generated months, all-periods annual and the new fiscal year with correct parameters', async () => {
    const urls = mockEcc();
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><EmployeeCostCenter capabilities={eccCaps} onUnauthorized={() => {}} /></Harness>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Reports' }));
    await waitFor(() => expect(urls).toContain('/api/employee-costs/reports/monthly?fiscal_year_id=fy26&month=2026-03-01'));
    expect(screen.queryByLabelText('Allocation month')).toBeNull(); // no duplicate date controls
    expect(screen.getByTestId('ecc-scope')).toHaveTextContent('March 2026');

    await change({ fy: 'fy26', mode: 'specific', period: 'month:2026-04' });
    await waitFor(() => expect(urls).toContain('/api/employee-costs/reports/monthly?fiscal_year_id=fy26&month=2026-04-01'));
    expect(screen.getByTestId('ecc-scope')).toHaveTextContent('No monthly-close record');
    expect(urls.some(u => u.includes('month%3A') || u.includes('month:2026'))).toBe(false);

    await change({ fy: 'fy26', mode: 'all', period: null });
    await waitFor(() => expect(urls).toContain('/api/employee-costs/reports/annual?fiscal_year_id=fy26'));
    expect(screen.getByTestId('ecc-scope')).toHaveTextContent('all periods');

    await change({ fy: 'fy25', mode: 'specific', period: 'month:2025-12' });
    await waitFor(() => expect(urls).toContain('/api/employee-costs/reports/monthly?fiscal_year_id=fy25&month=2025-12-01'));
  });

  it('never requests data for a stale or pending context', async () => {
    const urls = mockEcc();
    render(<Harness initial={{ fy: 'fy25', mode: 'specific', period: 'p-2026-03' }}><EmployeeCostCenter capabilities={eccCaps} onUnauthorized={() => {}} /></Harness>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Reports' }));
    await screen.findByTestId('ecc-scope');
    expect(screen.getByTestId('ecc-scope')).toHaveTextContent('Loading the selected period');
    expect(requested(urls, '/reports/')).toHaveLength(0);
  });

  it('ignores an older response after rapid context changes (out of order)', async () => {
    const pending: Record<string, (r: Response) => void> = {};
    mockEcc(url => url.includes('/reports/monthly') ? new Promise<Response>(resolve => { pending[url] = resolve; }) : null);
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><EmployeeCostCenter capabilities={eccCaps} onUnauthorized={() => {}} /></Harness>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Reports' }));
    const march = '/api/employee-costs/reports/monthly?fiscal_year_id=fy26&month=2026-03-01';
    const april = '/api/employee-costs/reports/monthly?fiscal_year_id=fy26&month=2026-04-01';
    await waitFor(() => expect(pending[march]).toBeTruthy());
    await change({ fy: 'fy26', mode: 'specific', period: 'month:2026-04' });
    await waitFor(() => expect(pending[april]).toBeTruthy());
    await act(async () => { pending[april]!(ok({ rows: [row('April Person')] })); });
    expect(await screen.findByText(/April Person/)).toBeInTheDocument();
    await act(async () => { pending[march]!(ok({ rows: [row('March Person')] })); });
    expect(screen.queryByText(/March Person/)).toBeNull();
    expect(screen.getByText(/April Person/)).toBeInTheDocument();
  });

  it('clears the previous scope rows while the next scope loads', async () => {
    const pending: Record<string, (r: Response) => void> = {};
    mockEcc(url => url.includes('fiscal_year_id=fy26&month=2026-03-01') && url.includes('/reports/') ? Promise.resolve(ok({ rows: [row('March Person')] })) : url.includes('/reports/') ? new Promise<Response>(resolve => { pending[url] = resolve; }) : null);
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><EmployeeCostCenter capabilities={eccCaps} onUnauthorized={() => {}} /></Harness>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Reports' }));
    expect(await screen.findByText(/March Person/)).toBeInTheDocument();
    await change({ fy: 'fy26', mode: 'all', period: null });
    expect(screen.queryByText(/March Person/)).toBeNull();
  });

  it('follows the header on the payments reconciliation tab', async () => {
    const urls = mockEcc();
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><EmployeeCostCenter capabilities={eccCaps} onUnauthorized={() => {}} /></Harness>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Payments and settlements' }));
    await waitFor(() => expect(urls).toContain('/api/employee-costs/reconciliation/monthly?fiscal_year_id=fy26&month=2026-03-01'));
    expect(screen.queryByLabelText('Allocation month')).toBeNull();
    await change({ fy: 'fy26', mode: 'all', period: null });
    await waitFor(() => expect(urls).toContain('/api/employee-costs/reconciliation/annual?fiscal_year_id=fy26'));
    expect(screen.getByTestId('ecc-payments-scope')).toHaveTextContent('FY 2026');
  });

  it('shows the Arabic scope label', async () => {
    await i18n.changeLanguage('ar');
    mockEcc();
    render(<Harness initial={{ fy: 'fy26', mode: 'all', period: null }}><EmployeeCostCenter capabilities={eccCaps} onUnauthorized={() => {}} /></Harness>);
    fireEvent.click(await screen.findByRole('tab', { name: /التقارير/ }));
    expect(await screen.findByTestId('ecc-scope')).toHaveTextContent('كل الفترات');
    expect(screen.getByTestId('ecc-scope')).toHaveTextContent('النطاق');
  });
});

const draftFor = (month: string, id = `d-${month}`, status = 'draft') => ({ id, period_month: `${month}-01`, currency_code: 'SAR', version: 1, status, approved_at: null, approved_by_email: null, gross_earnings: '100.00', employee_deductions: '0.00', employer_contributions: '0.00', net_payable: '100.00' });
function mockPayroll(opts: { hold?: Record<string, (r: Response) => void>; draftMonths?: string[] } = {}) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === 'POST' && url === '/api/payroll/drafts') return ok({ draft: draftFor(String(JSON.parse(String(init!.body)).month).slice(0, 7)), employees: [], available_employees: [] });
    if (method === 'POST' && url.endsWith('/approve')) return ok({ draft: { ...draftFor('2026-04', 'd-2026-04', 'approved'), version: 2, approved_by_email: 'a@example.test', approved_at: '2026-11-15T09:00:00Z' }, employees: [{ id: 'l1', employee_id: 'e1', employee_number: 'E1', display_name: 'Employee One', version: 1, salary: '100.00', allowances: '0.00', legacy_allowances: '0.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00', gross_earnings: '100.00', net_payable: '100.00' }], available_employees: [] });
    if (url.startsWith('/api/payroll/drafts?month=')) {
      if (opts.hold?.[url] !== undefined || opts.hold && url in opts.hold) return new Promise<Response>(resolve => { opts.hold![url] = resolve; });
      const month = url.slice(-10);
      const has = opts.draftMonths?.includes(month.slice(0, 7));
      return ok({ draft: has ? draftFor(month.slice(0, 7)) : null, employees: has ? [{ id: 'l1', employee_id: 'e1', employee_number: 'E1', display_name: 'Employee One', version: 1, salary: '100.00', allowances: '0.00', legacy_allowances: '0.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00', gross_earnings: '100.00', net_payable: '100.00' }] : [], available_employees: [], period_eligibility: { eligible: true } });
    }
    if (url === '/api/fiscal-years') return ok({ fiscalYears: YEARS });
    return ok({});
  }));
  return calls;
}
const draftCalls = (calls: Array<{ url: string }>) => calls.filter(c => c.url.startsWith('/api/payroll/drafts?month=')).map(c => c.url.slice('/api/payroll/drafts?month='.length));
const payrollCaps = ['payroll.view', 'payroll.edit', 'payroll.approve', 'fiscal_year.view'];

describe('Monthly Payroll follows the global context', () => {
  it('uses the header month in specific mode, without a duplicate month control', async () => {
    const calls = mockPayroll({ draftMonths: ['2026-03'] });
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await waitFor(() => expect(draftCalls(calls)).toEqual(['2026-03-01']));
    expect(document.querySelector('input[type="month"]')).toBeNull();
    expect(screen.getByTestId('payroll-scope')).toHaveTextContent('March 2026');
    expect(screen.getByTestId('payroll-scope')).toHaveTextContent('FY 2026');
    expect(screen.queryByTestId('fiscal-year-differs')).toBeNull();
  });

  it('switches to a generated month and creates the draft for the calendar month, never sending a generated period id', async () => {
    const calls = mockPayroll({ draftMonths: ['2026-03'] });
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await screen.findAllByText(/Employee One/);
    await change({ fy: 'fy26', mode: 'specific', period: 'month:2026-04' });
    expect(screen.queryByText(/Employee One/)).toBeNull(); // previous month's data is never shown under the new context
    fireEvent.click(await screen.findByRole('button', { name: 'Create draft' }));
    await waitFor(() => expect(calls.find(c => c.method === 'POST' && c.url === '/api/payroll/drafts')?.body).toEqual({ month: '2026-04-01' }));
    expect(screen.getByTestId('payroll-scope')).toHaveTextContent('No monthly-close record');
    expect(JSON.stringify(calls)).not.toContain('month:2026');
  });

  it('keeps the approval workflow working under the header scope', async () => {
    const calls = mockPayroll({ draftMonths: ['2026-04'] });
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'month:2026-04' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve payroll' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('2026-04');
    fireEvent.click(screen.getByRole('dialog').querySelector('button.primary')!);
    await screen.findByText('Approved');
    expect(calls.find(c => c.url === '/api/payroll/drafts/d-2026-04/approve')?.body).toEqual({ version: 1 });
  });

  it('requires an explicit month in all-periods mode, bounded to the fiscal year, and remembers it', async () => {
    const calls = mockPayroll({ draftMonths: ['2026-06'] });
    const ui = render(<Harness initial={{ fy: 'fy26', mode: 'all', period: null }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    expect(await screen.findByText('Select a payroll month within the selected fiscal year to continue.')).toBeInTheDocument();
    expect(draftCalls(calls)).toHaveLength(0);
    const input = document.querySelector('input[type="month"]') as HTMLInputElement;
    expect([input.value, input.min, input.max]).toEqual(['', '2026-01', '2026-12']);
    expect(screen.getByTestId('payroll-scope')).toHaveTextContent('Choose the payroll month explicitly within FY 2026');
    fireEvent.change(input, { target: { value: '2027-02' } }); // outside the fiscal year: ignored
    expect(draftCalls(calls)).toHaveLength(0);
    fireEvent.change(input, { target: { value: '2026-06' } });
    await waitFor(() => expect(draftCalls(calls)).toEqual(['2026-06-01']));
    expect((await screen.findAllByText(/Employee One/)).length).toBeGreaterThan(0);
    ui.unmount(); // navigation / refresh
    render(<Harness initial={{ fy: 'fy26', mode: 'all', period: null }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await waitFor(() => expect((document.querySelector('input[type="month"]') as HTMLInputElement).value).toBe('2026-06'));
    // another fiscal year has its own (empty) explicit month
    await change({ fy: 'fy25', mode: 'all', period: null });
    await waitFor(() => expect((document.querySelector('input[type="month"]') as HTMLInputElement).value).toBe(''));
    expect(screen.getByText('Select a payroll month within the selected fiscal year to continue.')).toBeInTheDocument();
  });

  it('ignores an older payroll response after the header month changes (out of order)', async () => {
    const hold: Record<string, (r: Response) => void> = { '/api/payroll/drafts?month=2026-03-01': () => {}, '/api/payroll/drafts?month=2026-04-01': () => {} };
    mockPayroll({ hold });
    render(<Harness initial={{ fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await waitFor(() => expect(typeof hold['/api/payroll/drafts?month=2026-03-01']).toBe('function'));
    const resolveMarch = hold['/api/payroll/drafts?month=2026-03-01']!;
    await change({ fy: 'fy26', mode: 'specific', period: 'month:2026-04' });
    const resolveApril = await waitFor(() => { const r = hold['/api/payroll/drafts?month=2026-04-01']; expect(r).toBeTruthy(); return r!; });
    await act(async () => { resolveApril(ok({ draft: draftFor('2026-04'), employees: [{ id: 'l4', employee_id: 'e4', employee_number: 'E4', display_name: 'April Person', version: 1, salary: '1.00', allowances: '0.00', legacy_allowances: '0.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00', gross_earnings: '1.00', net_payable: '1.00' }], available_employees: [], period_eligibility: { eligible: true } })); });
    await act(async () => { resolveMarch(ok({ draft: draftFor('2026-03'), employees: [{ id: 'l3', employee_id: 'e3', employee_number: 'E3', display_name: 'March Person', version: 1, salary: '1.00', allowances: '0.00', legacy_allowances: '0.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00', gross_earnings: '1.00', net_payable: '1.00' }], available_employees: [], period_eligibility: { eligible: true } })); });
    expect((await screen.findAllByText(/April Person/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/March Person/)).toBeNull();
  });

  it('drops the previous company data when the company context changes', async () => {
    const calls = mockPayroll({ draftMonths: ['2026-03'] });
    const ui = render(<Harness initial={{ company: 'c1', fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await screen.findAllByText(/Employee One/);
    await change({ company: 'c2', fy: 'fy26', mode: 'all', period: null });
    expect(screen.queryByText(/Employee One/)).toBeNull();
    expect(screen.getByText('Select a payroll month within the selected fiscal year to continue.')).toBeInTheDocument();
    expect(draftCalls(calls)).toEqual(['2026-03-01']);
    ui.unmount();
  });

  it('shows the Arabic payroll scope label', async () => {
    await i18n.changeLanguage('ar');
    mockPayroll();
    render(<Harness initial={{ fy: 'fy26', mode: 'all', period: null }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    expect(await screen.findByTestId('payroll-scope')).toHaveTextContent('نطاق الرواتب');
    expect(screen.getByTestId('payroll-scope')).toHaveTextContent('اختر شهر الرواتب صراحةً');
  });
});

describe('review hardening: loading state, generated month validation and scope identity', () => {
  it('is never ready while periods load, or for a generated id the year does not offer', () => {
    const ctx = makeCtx({ fy: 'fy26', mode: 'specific', period: 'month:2026-04' });
    expect(deriveFinancialScope({ ...ctx, isLoading: true }).ready).toBe(false);
    expect(deriveFinancialScope({ ...ctx, availablePeriodsForSelectedYear: [] }).ready).toBe(false); // list not rebuilt yet
    expect(deriveFinancialScope(makeCtx({ fy: 'fy26', mode: 'specific', period: 'month:2027-03' })).ready).toBe(false); // outside FY bounds
    expect(deriveFinancialScope(makeCtx({ fy: 'fy26', mode: 'specific', period: 'month:2025-12' })).ready).toBe(false); // another year's month
    expect(deriveFinancialScope({ ...ctx, isLoading: true, periodMode: 'all', selectedPeriodId: null }).ready).toBe(true); // year scope needs no periods
    const clipped = deriveFinancialScope(makeCtx({ fy: 'fy26', mode: 'specific', period: 'month:2026-12' }));
    expect(clipped).toMatchObject({ ready: true, month: '2026-12-01', generated: true });
  });

  function mockQueued() {
    const pending: Array<{ url: string; resolve: (r: Response) => void }> = [];
    const writes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' || init?.method === 'PUT') { writes.push(`${init.method} ${url}`); return ok({ draft: draftFor('2026-03', 'late'), employees: [], available_employees: [] }); }
      if (url.startsWith('/api/payroll/drafts?month=')) return new Promise<Response>(resolve => { pending.push({ url, resolve }); });
      if (url === '/api/fiscal-years') return ok({ fiscalYears: YEARS });
      return ok({});
    }));
    return { pending, writes };
  }
  const person = (name: string) => ({ id: `l-${name}`, employee_id: `e-${name}`, employee_number: 'E', display_name: name, version: 1, salary: '1.00', allowances: '0.00', legacy_allowances: '0.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00', gross_earnings: '1.00', net_payable: '1.00' });
  const body = (name: string, id: string, status = 'draft') => ok({ draft: draftFor('2026-03', id, status), employees: [person(name)], available_employees: [], period_eligibility: { eligible: true } });

  it('refetches and ignores the delayed response when the company changes but the month string is identical', async () => {
    const { pending } = mockQueued();
    render(<Harness initial={{ company: 'c1', fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await waitFor(() => expect(pending).toHaveLength(1));
    await change({ company: 'c2', fy: 'fy26', mode: 'specific', period: 'p-2026-03' });
    await waitFor(() => expect(pending).toHaveLength(2)); // a new request for the same month URL
    await act(async () => { pending[1]!.resolve(await body('Company Two Person', 'd-c2')); });
    expect((await screen.findAllByText(/Company Two Person/)).length).toBeGreaterThan(0);
    await act(async () => { pending[0]!.resolve(await body('Company One Person', 'd-c1')); });
    expect(screen.queryByText(/Company One Person/)).toBeNull();
  });

  it('refetches when only the fiscal year changes (all-periods explicit month kept per fiscal year)', async () => {
    const { pending } = mockQueued();
    sessionStorage.setItem('eqfal.payroll.allModeMonth.c1.fy26', '2026-03');
    render(<Harness initial={{ fy: 'fy26', mode: 'all', period: null }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await waitFor(() => expect(pending).toHaveLength(1));
    await change({ fy: 'fy25', mode: 'all', period: null });
    await act(async () => { pending[0]!.resolve(await body('FY26 Person', 'd-26')); });
    expect(screen.queryByText(/FY26 Person/)).toBeNull();
    expect(screen.getByText('Select a payroll month within the selected fiscal year to continue.')).toBeInTheDocument();
  });

  it('closes the approval dialog and blocks writes with an outdated draft after a same-month scope change', async () => {
    const { pending, writes } = mockQueued();
    render(<Harness initial={{ company: 'c1', fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { pending[0]!.resolve(await body('Company One Person', 'd-c1')); });
    fireEvent.click(await screen.findByRole('button', { name: 'Approve payroll' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(dialog.querySelector('button.primary')!); // submit in flight under company one
    await change({ company: 'c2', fy: 'fy26', mode: 'specific', period: 'p-2026-03' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve payroll' })).toBeNull(); // old draft is gone, nothing to write against
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => { pending[1]!.resolve(await body('Company Two Person', 'd-c2')); });
    expect((await screen.findAllByText(/Company Two Person/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Company One Person/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve payroll' })).toBeInTheDocument();
    expect(writes.every(w => w.includes('/d-c1/'))).toBe(true); // any write targeted only the old draft's own id
  });
  it('ignores a delayed lifecycle response (success or error) after the scope changed, without a stale reload', async () => {
    for (const outcome of ['success', 'error'] as const) {
      const pending: Array<{ url: string; resolve: (r: Response) => void }> = [];
      const lifecycle: Array<(r: Response) => void> = [];
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/lifecycle')) return new Promise<Response>(resolve => { lifecycle.push(resolve); });
        if (url.startsWith('/api/payroll/drafts?month=')) return new Promise<Response>(resolve => { pending.push({ url, resolve }); });
        if (url === '/api/fiscal-years') return ok({ fiscalYears: YEARS });
        return ok({});
      }));
      const ui = render(<Harness initial={{ company: 'c1', fy: 'fy26', mode: 'specific', period: 'p-2026-03' }}><MonthlyPayroll companyId="c1" capabilities={payrollCaps} onUnauthorized={() => {}} /></Harness>);
      await waitFor(() => expect(pending).toHaveLength(1));
      const draftBody = (name: string, id: string) => ok({ draft: draftFor('2026-03', id), employees: [{ ...{ id: 'l', employee_id: 'e', employee_number: 'E', version: 1, salary: '1.00', allowances: '0.00', legacy_allowances: '0.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00', gross_earnings: '1.00', net_payable: '1.00' }, display_name: name }], available_employees: [], period_eligibility: { eligible: true } });
      await act(async () => { pending[0]!.resolve(await draftBody('Company One Person', 'd-c1')); });
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel draft' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(dialog.querySelector('textarea, input[type="text"]')!, { target: { value: 'Reason that is long enough' } });
      fireEvent.click(dialog.querySelector('button.primary')!);
      await waitFor(() => expect(lifecycle).toHaveLength(1));
      await change({ company: 'c2', fy: 'fy26', mode: 'specific', period: 'p-2026-03' });
      await waitFor(() => expect(pending).toHaveLength(2));
      await act(async () => { pending[1]!.resolve(await draftBody('Company Two Person', 'd-c2')); });
      expect((await screen.findAllByText(/Company Two Person/)).length).toBeGreaterThan(0);
      await act(async () => { lifecycle[0]!(outcome === 'success' ? ok({}) : new Response('{"code":"PAYROLL_LIFECYCLE_SEPARATION_OF_DUTIES"}', { status: 403 })); });
      expect(pending).toHaveLength(2); // no stale load() was issued
      expect(screen.getAllByText(/Company Two Person/).length).toBeGreaterThan(0);
      expect(screen.queryByText(/payroll participant cannot perform|lifecycle action failed/i)).toBeNull();
      ui.unmount();
      vi.unstubAllGlobals();
    }
  });
});
