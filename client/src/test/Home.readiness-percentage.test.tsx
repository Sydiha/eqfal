import { screen } from './test-utils';
import { render } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanyProvider } from '../context/CompanyContext';
import { AuthProvider } from '../context/AuthContext';
import { Home } from '../components/Home';
import i18n from '../i18n';
import type { DateContextState } from '../context/DateContext';

const ZERO = { documents: 0, obligations: 0, bank_transactions: 0, vat: 0, ledger: 0, assets: 0, opening_balances: 0, periodic_adjustments: 0 };
const ALL_AREAS = ['document.view', 'obligation.view', 'bank.view', 'vat.view', 'accounting.view', 'asset.view', 'opening_balance.view', 'periodic_adjustment.view'];
const ctx = (): DateContextState => ({
  companyId: 'co-1', selectedFiscalYearId: 'fy',
  availableFiscalYears: [{ id: 'fy', company_id: 'co-1', name: '2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' }],
  selectedPeriodId: 'p1',
  availablePeriodsForSelectedYear: [{ id: 'p1', fiscal_year_id: 'fy', period_start: '2026-03-01', period_end: '2026-03-31', status: 'open' }],
  periodMode: 'specific', isLoading: false, error: null,
  onSelectFiscalYear: async () => {}, onSelectPeriod: () => {}, loadFiscalYears: async () => {}, loadPeriodsForYear: async () => [],
});
const setup = async (caps: string[], period: Record<string, unknown>) => {
  await i18n.changeLanguage('en');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/monthly-close-periods')) {
      return new Response(JSON.stringify({ periods: [{ id: 'p1', fiscal_year_id: 'fy', period_start: '2026-03-01', period_end: '2026-03-31', status: 'open', disclosed_total: 0, has_hidden_blockers: false, ...period }] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));
  render(
    <AuthProvider><CompanyProvider allowedCompanies={[{ id: 'co-1', name: 'Co' }]} initialCompanyId="co-1">
      <Home capabilities={caps} navigate={vi.fn()} navigateToDiscovery={vi.fn()} onUnauthorized={vi.fn()} />
    </CompanyProvider></AuthProvider>,
    { dateContextValue: ctx() },
  );
  return screen.findByTestId('home-ring-subtitle');
};

describe('Home close-readiness percentage', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('counts blocking and ready areas when every area is visible (mixed)', async () => {
    const sub = await setup(['monthly_close.view', ...ALL_AREAS], { ready: false, blockers: { ...ZERO, documents: 2, vat: 1 } });
    expect(sub).toHaveTextContent('6 of 8 areas with no blockers');
    expect(screen.getByText('75%')).toBeInTheDocument();
  });

  it('adds bank reconciliation to the denominator only when the server reports it', async () => {
    const sub = await setup(['monthly_close.view', ...ALL_AREAS], { ready: false, blockers: { ...ZERO, bank_reconciliation: 1 } });
    expect(sub).toHaveTextContent('8 of 9 areas');
  });

  it('shows the percentage as unavailable when restricted areas may hide blockers', async () => {
    const sub = await setup(['monthly_close.view', 'document.view'], { ready: false, has_hidden_blockers: true, blockers: { documents: 0 } });
    expect(sub).toHaveTextContent('Percentage unavailable');
    expect(screen.queryByText('100%')).not.toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('does not compute a partial percentage even when visible areas have blockers', async () => {
    const sub = await setup(['monthly_close.view', 'document.view', 'obligation.view'], { ready: false, blockers: { documents: 1, obligations: 0 } });
    expect(sub).toHaveTextContent('Percentage unavailable');
    expect(screen.queryByText(/\d+%/)).not.toBeInTheDocument();
  });

  it('keeps 100% when the server reports the whole period ready, even with restricted access', async () => {
    await setup(['monthly_close.view', 'document.view'], { ready: true, blockers: { documents: 0 } });
    expect(screen.getByText('100%')).toBeInTheDocument();
  });

  it('shows no percentage for an externally maintained period', async () => {
    const sub = await setup(['monthly_close.view', ...ALL_AREAS], { ready: false, external_period: true, blockers: { ...ZERO } });
    expect(sub).toHaveTextContent('Percentage unavailable');
  });
});
