import { render as renderAlone } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import ar from '../i18n/locales/ar';
import en from '../i18n/locales/en';
import { CLOSING_BLOCKER_CODES, CLOSING_ERROR_CODES, CLOSING_WARNING_CODES } from '../i18n/locales/closingControls';
import { AnnualClosing } from '../components/AnnualClosing';
import { InvoiceAccountMappings } from '../components/InvoiceAccountMappings';
import { MonthlyClose } from '../components/MonthlyClose';
import { MonthlyPayroll } from '../components/MonthlyPayroll';
import { fireEvent, render, screen, waitFor, within } from './test-utils';

/** Every blocker this package adds leads the user to its way out. */
type Call = { url: string; method: string; body: any };
function server(routes: (url: string, method: string) => unknown) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = routes(url, init?.method ?? 'GET');
    return reply instanceof Response ? reply : new Response(JSON.stringify(reply ?? {}), { status: 200 });
  }));
  return calls;
}
beforeEach(async () => { await i18n.changeLanguage('en'); vi.restoreAllMocks(); window.history.replaceState({}, '', '/'); });

it.each([['en', en], ['ar', ar]] as const)('%s has a text for every refusal, blocker and warning', (_lang, bundle) => {
  const errors = bundle.errors as unknown as Record<string, any>;
  for (const code of CLOSING_ERROR_CODES) expect(errors[code], code).toBeTruthy();
  for (const code of CLOSING_BLOCKER_CODES) expect(errors.blockers[code], code).toBeTruthy();
  for (const code of CLOSING_WARNING_CODES) expect(errors.warnings[code], code).toBeTruthy();
  for (const code of ['receivable_subledger_difference', 'payable_subledger_difference']) expect(errors.warnings[code]).toMatch(/not ready for real accounting|غير جاهزة للتشغيل المحاسبي الفعلي/);
});

describe('Monthly close', () => {
  const none = { documents: 0, obligations: 0, bank_transactions: 0, vat: 0, ledger: 0, assets: 0, opening_balances: 0, periodic_adjustments: 0 };
  const january = { id: 'jan', fiscal_year_id: 'fy', period_start: '2027-01-01', period_end: '2027-01-31', status: 'closed', ready: true, blockers: none, disclosed_total: 0, has_hidden_blockers: false, needs_revalidation: true };
  const february = { ...january, id: 'feb', period_start: '2027-02-01', period_end: '2027-02-28', status: 'open', ready: false, needs_revalidation: false, blockers: { ...none, payroll: 1, revalidation: 1 }, disclosed_total: 2, warnings: { draft_invoices: 3 } };
  const capabilities = { documents: true, obligations: true, bank: true, vat: true, accounting: true, assets: true, openingBalances: true, periodicAdjustments: true, payroll: true };
  const open = (onNavigate = vi.fn(), refuse = false) => {
    const calls = server((url) => (url.endsWith('/revalidate') ? (refuse ? new Response(JSON.stringify({ code: 'MONTHLY_CLOSE_REVALIDATION_FAILED' }), { status: 409 }) : {}) : url === '/api/monthly-close-periods' ? { periods: [february, january] } : { fiscalYears: [{ id: 'fy', name: 'FY 2027', start_date: '2027-01-01', end_date: '2027-12-31' }] }));
    render(<MonthlyClose canView canViewFiscalYears canCreate canClose canReopen viewCapabilities={capabilities} onNavigate={onNavigate} onUnauthorized={vi.fn()} />);
    return { calls, onNavigate };
  };
  it('leads from the blocked month to payroll and to the earlier month, which is then revalidated', async () => {
    const { calls, onNavigate } = open();
    fireEvent.click(await screen.findByRole('button', { name: /February 2027/ }));
    expect(screen.getByText('Draft invoices dated in this month (3).')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Payroll not posted or corrections pending 1/ }));
    expect(onNavigate).toHaveBeenCalledWith('monthlyPayroll', {});
    fireEvent.click(screen.getByRole('button', { name: /Earlier months to revalidate 1/ }));
    expect(await screen.findByText(/The opening entry of this year was posted after this month was closed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Revalidate month' }));
    await waitFor(() => expect(calls.find((c) => c.url === '/api/monthly-close-periods/jan/revalidate')).toMatchObject({ method: 'POST', body: {} }));
  });
  it('explains in Arabic that a month which fails is reopened by the user, and offers it', async () => {
    await i18n.changeLanguage('ar');
    open(vi.fn(), true);
    fireEvent.click(await screen.findByRole('button', { name: /يناير 2027/ }));
    fireEvent.click(screen.getByRole('button', { name: 'إعادة التحقق من الشهر' }));
    expect(await screen.findByText(/لم يعد الشهر يجتاز فحوص الإقفال/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'إعادة فتح الفترة' })).toBeInTheDocument();
  });
});

describe('Account mapping', () => {
  const account = (id: string, code: string) => ({ id, code, name: code, name_ar: null, name_en: null });
  const rows = [
    { key: 'vat_output', section: 'sales', required_account_type: 'liability', status: 'configured', account: { ...account('a1', '2300'), is_active: true, account_type: 'liability' }, eligible_accounts: [account('a1', '2300'), account('a2', '2310')] },
    { key: 'vat_settlement', section: 'vat', required_account_type: 'liability', status: 'missing', account: null, eligible_accounts: [account('a3', '2320')] },
  ];
  it('has its own VAT section, does not call invoices blocked by it, and records a former account chosen by mistake only when said', async () => {
    const calls = server((url, method) => (method === 'PUT' && url.endsWith('vat_settlement') ? new Response(JSON.stringify({ code: 'VAT_ACCOUNT_SHARED' }), { status: 409 }) : { mappings: rows }));
    render(<InvoiceAccountMappings canView canManage onUnauthorized={vi.fn()} />);
    expect(await screen.findByTestId('mapping-complete')).toBeInTheDocument();
    const settlement = screen.getByTestId('mapping-vat_settlement');
    expect(settlement).toHaveTextContent('VAT settlement with the authority');
    fireEvent.change(within(settlement).getByRole('combobox'), { target: { value: 'a3' } });
    expect(within(settlement).queryByRole('checkbox')).toBeNull();
    fireEvent.click(within(settlement).getByRole('button', { name: /Save/ }));
    expect(await screen.findByText('A VAT account is used for one VAT purpose only. Choose a separate account.')).toBeInTheDocument();
    const output = screen.getByTestId('mapping-vat_output');
    fireEvent.change(within(output).getByRole('combobox'), { target: { value: 'a2' } });
    fireEvent.click(within(output).getByRole('checkbox', { name: /chosen by mistake/ }));
    fireEvent.click(within(output).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ account_id: 'a3' }, { account_id: 'a2', former_account_mapped_by_mistake: true }]));
  });
});

describe('Payroll', () => {
  it('restores a cancelled month as a draft', async () => {
    const draft = { id: 'p1', status: 'cancelled', version: 3, period_month: '2026-05-01', gross_earnings: '0.00', employee_deductions: '0.00', employer_contributions: '0.00', net_payable: '0.00', approved_by_email: null, approved_at: null };
    const calls = server((url) => (url.startsWith('/api/payroll/drafts?') ? { draft, employees: [], available_employees: [], period_eligible: true } : url === '/api/fiscal-years' ? { fiscalYears: [] } : {}));
    // On its own the payroll page follows its own month instead of the header period.
    renderAlone(<MonthlyPayroll capabilities={['payroll.view', 'payroll.edit']} onUnauthorized={vi.fn()} companyId="c" currentUserId="u" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Prepared again after review' } });
    fireEvent.click(within(dialog).getAllByRole('button').at(-1)!);
    await waitFor(() => expect(calls.find((c) => c.url === '/api/payroll/drafts/p1/lifecycle')?.body).toEqual({ action: 'restore', reason: 'Prepared again after review' }));
  });
});

describe('Annual closing', () => {
  it('says what blocks each area in words and leads to payroll', async () => {
    const ready = { ready: true, blocker_count: 0, status: 'ready', summary: {} }, onNavigate = vi.fn();
    server((url) => (url === '/api/fiscal-years' ? { fiscalYears: [{ id: 'fy', name: 'FY 2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' }] } : url === '/api/annual-closing/fy' ? {
      fiscal_year: { id: 'fy', name: 'FY 2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open', monthly_close_policy: 'required' }, ready: false, blocker_count: 4, financial_statements_readiness: { status: 'ready', label: 'FS', label_ar: 'ق' }, zakat_readiness: { status: 'ready' }, package_manifest: [],
      domains: { ledger: ready, vat: { ...ready, ready: false, status: 'blocked', blocker_count: 3, summary: { missing_periods: 1, ledger_differences: 2, missing_period_dates: 'x' } }, payroll: { ...ready, ready: false, status: 'blocked', blocker_count: 1, summary: { unposted_payroll_runs: 1 } } },
    } : {}));
    render(<AnnualClosing canView onNavigate={onNavigate} canNavigate={{ monthlyPayroll: true }} onUnauthorized={vi.fn()} />);
    expect(await screen.findByText('Tax periods not created (1). Create them from the VAT page.')).toBeInTheDocument();
    expect(screen.getByText('VAT items that differ from the ledger (2). Correct them from the VAT page.')).toBeInTheDocument();
    expect(screen.getByText('Payroll months not posted or cancelled (1).')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View payroll' }));
    expect(onNavigate).toHaveBeenCalledWith('monthlyPayroll');
  });
});
