import { screen, waitFor } from './test-utils';
import { render } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanyProvider } from '../context/CompanyContext';
import { AuthProvider } from '../context/AuthContext';
import { Home } from '../components/Home';
import i18n from '../i18n';
import type { DateContextState } from '../context/DateContext';

const snapshot = {
  metrics: {
    bank_balances: { state: 'hidden' },
    amounts_to_collect: { state: 'available', amount: '100' },
    amounts_to_pay: { state: 'available', amount: '300' },
    current_month_sales: { state: 'available', amount: '400' },
    current_month_purchases_expenses: { state: 'available', amount: '500' },
  },
};
const ctx = (over: Partial<DateContextState> = {}): DateContextState => ({
  companyId: 'co-1', selectedFiscalYearId: 'fy',
  availableFiscalYears: [{ id: 'fy', company_id: 'co-1', name: '2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' }],
  selectedPeriodId: 'p-mar',
  availablePeriodsForSelectedYear: [{ id: 'p-mar', fiscal_year_id: 'fy', period_start: '2026-03-01', period_end: '2026-03-31', status: 'open' }],
  periodMode: 'specific', isLoading: false, error: null,
  onSelectFiscalYear: async () => {}, onSelectPeriod: () => {}, loadFiscalYears: async () => {}, loadPeriodsForYear: async () => [],
  ...over,
});
const CAPS = ['bank.view', 'obligation.view', 'document.view', 'accounting.view'];
const setup = async (lang: string, profit: string | null) => {
  await i18n.changeLanguage(lang);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/manager-financial-snapshot')) return new Response(JSON.stringify(snapshot), { status: 200 });
    if (url.startsWith('/api/financial-statements/profit-or-loss')) {
      return profit === null ? new Response('{}', { status: 403 }) : new Response(JSON.stringify({ statement: 'profit_or_loss', profit_or_loss: profit }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));
  return render(
    <AuthProvider><CompanyProvider allowedCompanies={[{ id: 'co-1', name: 'Co' }]} initialCompanyId="co-1">
      <Home capabilities={CAPS} navigate={vi.fn()} navigateToDiscovery={vi.fn()} onUnauthorized={vi.fn()} />
    </CompanyProvider></AuthProvider>,
    { dateContextValue: ctx() },
  );
};
const card = (name: RegExp) => screen.getByText(name).closest('.home__kpi-card') as HTMLElement;

describe('Home net profit presentation and layout', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('shows a positive profit as green with the profit label', async () => {
    await setup('en', '1250.50');
    await waitFor(() => expect(card(/^Net Profit$/)).toHaveClass('is-profit'));
    expect(card(/^Net Profit$/)).toHaveTextContent('1,250.50');
  });

  it('shows a loss as red with the loss label and an LTR-isolated minus sign (Arabic RTL)', async () => {
    await setup('ar', '-1250.50');
    await waitFor(() => expect(screen.getByText('صافي الخسارة')).toBeInTheDocument());
    const kpi = card(/^صافي الخسارة$/);
    expect(kpi).toHaveClass('is-loss');
    const amount = kpi.querySelector('bdi.home__money')!;
    expect(amount).toHaveAttribute('dir', 'ltr');
    expect(amount.textContent).toBe('-1,250.50');
  });

  it('keeps zero neutral and an unavailable profit unstyled', async () => {
    await setup('en', '0.00');
    await waitFor(() => expect(card(/^Net Profit$/)).toHaveClass('is-zero'));
    await setup('en', null);
    await waitFor(() => expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0));
  });

  it('labels revenue and expenses as operational document totals, not accounting figures', async () => {
    await setup('en', '10.00');
    expect(await screen.findByText('Operational Revenue')).toBeInTheDocument();
    expect(screen.getByText('Operational Expenses')).toBeInTheDocument();
    expect(screen.getAllByText(/approved documents and invoices, incl\. VAT/).length).toBe(2);
    expect(screen.getByText(/accounting \(ledger\)/)).toBeInTheDocument();
  });

  it('places Quick Access directly after the KPI cards and before the Action Center', async () => {
    await setup('en', '10.00');
    const kpi = (await screen.findByLabelText('Financial indicators')) as HTMLElement;
    const quick = screen.getByRole('heading', { name: 'Quick Access' }).closest('section')!;
    const row = document.querySelector('.home__row--main')!;
    expect(kpi.compareDocumentPosition(quick) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(quick.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
