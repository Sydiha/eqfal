import { screen, waitFor, within } from './test-utils';
import { render } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanyProvider } from '../context/CompanyContext';
import { AuthProvider } from '../context/AuthContext';
import { Home } from '../components/Home';
import i18n from '../i18n';
import type { DateContextState } from '../context/DateContext';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const periodRow = (over: Record<string, unknown> = {}, blockers: Record<string, number> = {}) => ({
  id: 'p-mar', fiscal_year_id: 'fy', period_start: '2026-03-01', period_end: '2026-03-31', status: 'open', ready: false,
  disclosed_total: 0, has_hidden_blockers: false,
  blockers: { documents: 0, obligations: 0, bank_transactions: 0, vat: 0, ledger: 0, assets: 0, opening_balances: 0, periodic_adjustments: 0, ...blockers },
  ...over,
});
const snapshot = (sales: string) => ({ metrics: { current_month_sales: { state: 'available', amount: sales }, current_month_purchases_expenses: { state: 'available', amount: '10.00' } } });
const dateContext = (): DateContextState => ({
  companyId: 'co-1', selectedFiscalYearId: 'fy',
  availableFiscalYears: [{ id: 'fy', company_id: 'co-1', name: '2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' }],
  selectedPeriodId: 'p-mar',
  availablePeriodsForSelectedYear: [
    { id: 'p-feb', fiscal_year_id: 'fy', period_start: '2026-02-01', period_end: '2026-02-28', status: 'open' },
    { id: 'p-mar', fiscal_year_id: 'fy', period_start: '2026-03-01', period_end: '2026-03-31', status: 'open' },
  ],
  periodMode: 'specific', isLoading: false, error: null,
  onSelectFiscalYear: async () => {}, onSelectPeriod: () => {}, loadFiscalYears: async () => {}, loadPeriodsForYear: async () => [],
});
const renderHome = (capabilities: string[]) => render(
  <AuthProvider><CompanyProvider allowedCompanies={[{ id: 'co-1', name: 'Co' }]} initialCompanyId="co-1">
    <Home capabilities={capabilities} navigate={vi.fn()} navigateToDiscovery={vi.fn()} onUnauthorized={vi.fn()} />
  </CompanyProvider></AuthProvider>,
  { dateContextValue: dateContext() },
);
const CLOSE = ['monthly_close.view', 'document.view', 'obligation.view', 'bank.view'];

describe('Home review findings', () => {
  beforeEach(async () => { await i18n.changeLanguage('en'); });

  it('treats a single open blocker as blocking close (no severity threshold)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/monthly-close-periods' ? json({ periods: [periodRow({}, { documents: 1 })] }) : json({})));
    renderHome(CLOSE);
    const card = (await screen.findByRole('heading', { name: 'Monthly Close Readiness' })).closest('section')!;
    expect(within(card).getByText('Close unavailable – 1 blocker')).toBeInTheDocument();
    const legend = card.querySelector('.home__readiness-legend')!;
    expect(legend).toHaveTextContent(/Blocking close\s*1/);
    expect(legend).not.toHaveTextContent('Needs Action');
    expect(card.querySelector('.home__blockers-table tr')!.className).toBe('is-critical');
  });

  it('follows the server readiness flags: ready, closed and external periods', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/monthly-close-periods' ? json({ periods: [periodRow({ ready: true })] }) : json({})));
    const ready = renderHome(CLOSE);
    expect(await screen.findByText('Ready to close')).toBeInTheDocument();
    ready.unmount();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/monthly-close-periods' ? json({ periods: [periodRow({ ready: false, external_period: true })] }) : json({})));
    renderHome(CLOSE);
    expect(await screen.findByText(/cannot be closed here/)).toBeInTheDocument();
    expect(screen.queryByText('Ready to close')).toBeNull();
  });

  it('keeps available months when one month fails and aborts obsolete requests on unmount', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/manager-financial-snapshot?period_id=p-feb')) { if (init?.signal) signals.push(init.signal); return json({ error: 'x' }, 500); }
      if (url.startsWith('/api/manager-financial-snapshot')) { if (init?.signal) signals.push(init.signal); return json(snapshot('250.00')); }
      return json({});
    }));
    const view = renderHome(['document.view', 'obligation.view']);
    const chart = await screen.findByTestId('home-monthly-chart');
    expect(chart.querySelectorAll('.home__chart-bars.is-failed')).toHaveLength(1);
    expect(chart.querySelectorAll('.home__chart-bar--sales:not(.is-missing)')).toHaveLength(1);
    expect(screen.getByText(/Some months could not be loaded/)).toBeInTheDocument();
    view.unmount();
    await waitFor(() => expect(signals.some(s => s.aborted)).toBe(true));
  });

  it('shows the ledger profit-or-loss figure for the selected scope, never an approximation', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/financial-statements/profit-or-loss')) return json({ statement: 'profit_or_loss', profit_or_loss: '1234.50' });
      if (url.startsWith('/api/manager-financial-snapshot')) return json(snapshot('9999.00'));
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderHome(['document.view', 'obligation.view', 'accounting.view']);
    const card = screen.getByText('Net Profit').closest('.home__kpi-card')!;
    await waitFor(() => expect(card).toHaveTextContent('1,234.50'));
    expect(fetchMock).toHaveBeenCalledWith('/api/financial-statements/profit-or-loss?fiscal_year_id=fy&start_date=2026-03-01&end_date=2026-03-31', expect.anything());
  });

  it('keeps Net Profit unavailable without accounting access or when the statement is refused', async () => {
    const fetchMock = vi.fn(async (url: string) => url.startsWith('/api/financial-statements') ? json({ error: 'blocked' }, 409) : url.startsWith('/api/manager-financial-snapshot') ? json(snapshot('500.00')) : json({}));
    vi.stubGlobal('fetch', fetchMock);
    const noAccess = renderHome(['document.view', 'obligation.view']);
    expect(screen.getByText('Net Profit').closest('.home__kpi-card')).toHaveTextContent('Unavailable');
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/api/financial-statements'), expect.anything());
    noAccess.unmount();
    renderHome(['document.view', 'obligation.view', 'accounting.view']);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/financial-statements/profit-or-loss'), expect.anything()));
    expect(screen.getByText('Net Profit').closest('.home__kpi-card')).toHaveTextContent('Unavailable');
  });
});
