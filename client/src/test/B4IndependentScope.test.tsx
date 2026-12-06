import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MantineProvider } from '@mantine/core';
import i18n from '../i18n';
import { EmployeeBonusBalances } from '../components/EmployeeBonusBalances';
import { Partners } from '../components/Partners';
import { AuditLog } from '../components/AuditLog';
import { HistoricalRecords } from '../components/HistoricalRecords';
import { Documents } from '../components/Documents';
import { IndependentScopeNote, type IndependentScopePage } from '../components/IndependentScopeNote';
import { CompanyProvider, useCompany } from '../context/CompanyContext';
import { buildYearMonths, DateContext, type DateContextState } from '../context/DateContext';

// Wave 02 / B4: bonus register entitlement-period column + scope indicators on independent pages.
const COMPANIES = [{ id: 'company-a', name: 'Alpha Co' }, { id: 'company-b', name: 'Beta Co' }];
const FY = { id: 'fy1', company_id: 'company-a', name: 'FY 2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' as const };
const ctx = (mode: 'all' | 'specific'): DateContextState => ({
  companyId: 'company-a', selectedFiscalYearId: 'fy1', availableFiscalYears: [FY], selectedPeriodId: mode === 'all' ? null : 'month:2026-02',
  availablePeriodsForSelectedYear: buildYearMonths(FY, []), periodMode: mode, isLoading: false, error: null,
  onSelectFiscalYear: async () => {}, onSelectPeriod: () => {}, loadFiscalYears: async () => {}, loadPeriodsForYear: async () => [],
});
const bonuses = [
  { id: 'b1', display_name: 'Sara', period_start: '2025-01-01', period_end: '2025-03-31', amount: '100.00', approved_at: '2025-04-01', accounting_date: '2025-04-02', settled: '0.00', outstanding: '100.00' },
  { id: 'b2', display_name: 'Ali', period_start: '2026-07-01', period_end: '2026-09-30', amount: '50.00', approved_at: null, accounting_date: null, settled: '0.00', outstanding: null },
];
const stubFetch = () => { const f = vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/accounts' ? { accounts: [] } : { bonuses, partners: [], entries: [], total: 0, actions: [], entity_types: [], actors: [], periods: [], documents: [] }), { status: 200 })); vi.stubGlobal('fetch', f); return f; };
beforeEach(async () => { await i18n.changeLanguage('en'); window.history.replaceState(null, '', '/'); });
afterEach(() => vi.unstubAllGlobals());

describe('bonus register', () => {
  it('shows the stored entitlement period per record and stays cumulative under any global period', async () => {
    for (const mode of ['specific', 'all'] as const) {
      const f = stubFetch();
      const { unmount } = render(<MantineProvider><DateContext.Provider value={ctx(mode)}><EmployeeBonusBalances onUnauthorized={vi.fn()} /></DateContext.Provider></MantineProvider>);
      const table = (await screen.findAllByRole('table'))[0]!;
      expect(within(table).getByRole('columnheader', { name: 'Entitlement period' })).toBeInTheDocument();
      const periods = within(table).getAllByTestId('bonus-entitlement-period').map(c => c.textContent);
      expect(periods).toEqual(['2025-01-01 – 2025-03-31', '2026-07-01 – 2026-09-30']); // outside the selected FY: still listed
      expect(f.mock.calls.every(([u]) => !/period|month|fiscal/i.test(String(u)))).toBe(true);
      expect(screen.getByTestId('independent-scope-bonuses')).toBeInTheDocument();
      unmount();
    }
  });
  it('renders the Arabic column and note', async () => {
    await i18n.changeLanguage('ar'); stubFetch();
    render(<MantineProvider><EmployeeBonusBalances onUnauthorized={vi.fn()} /></MantineProvider>);
    expect(await screen.findByRole('columnheader', { name: 'فترة الاستحقاق' })).toBeInTheDocument();
    expect(screen.getByTestId('independent-scope-bonuses')).toHaveTextContent('تراكمي');
  });
});

describe('independent page scope notes', () => {
  const pages: IndependentScopePage[] = ['documents', 'auditLog', 'historicalRecords', 'partners', 'bonuses'];
  it.each(['en', 'ar'])('has a note for every independent page in %s, without a global period control', async lang => {
    await i18n.changeLanguage(lang);
    for (const p of pages) {
      const { unmount } = render(<CompanyProvider allowedCompanies={COMPANIES} initialCompanyId="company-a"><IndependentScopeNote page={p} /></CompanyProvider>);
      const note = screen.getByTestId(`independent-scope-${p}`);
      expect(note).toHaveTextContent('Alpha Co');
      expect(note.textContent).not.toMatch(/independentScope/);
      expect(within(note).queryByRole('combobox')).toBeNull();
      unmount();
    }
  });
  it('is rendered once by each real page and follows company switching', async () => {
    stubFetch();
    let switchTo: (id: string) => void = () => {};
    const Probe = () => { switchTo = useCompany().setActiveCompany; return null; };
    const caps = { canCreatePartner: false, canEditPartner: false, canDisablePartner: false, canCreateOwnership: false, canEditOwnership: false, canConfirmOwnership: false };
    const wrap = (n: React.ReactNode) => <MantineProvider><CompanyProvider allowedCompanies={COMPANIES} initialCompanyId="company-a"><Probe />{n}</CompanyProvider></MantineProvider>;
    const cases: [IndependentScopePage, React.ReactNode][] = [
      ['partners', <Partners canView {...caps} onUnauthorized={vi.fn()} />],
      ['auditLog', <AuditLog canView onUnauthorized={vi.fn()} />],
      ['historicalRecords', <HistoricalRecords canManage canApprove onUnauthorized={vi.fn()} />],
      ['documents', <Documents canView canSubmit={false} canReview={false} canApprove={false} canUpload={false} canEdit={false} canCapitalise={false} onCapitalise={vi.fn()} onUnauthorized={vi.fn()} />],
    ];
    for (const [page, node] of cases) {
      const { unmount } = render(wrap(node));
      await waitFor(() => expect(screen.getAllByTestId(`independent-scope-${page}`)).toHaveLength(1));
      expect(screen.getByTestId('independent-scope-company')).toHaveTextContent('Alpha Co');
      act(() => switchTo('company-b'));
      await waitFor(() => expect(screen.getByTestId('independent-scope-company')).toHaveTextContent('Beta Co'));
      unmount();
    }
  });
});

describe('company switching with an in-flight bonus request', () => {
  it('never shows company A bonuses after switching to B, even when A resolves late', async () => {
    const row = (id: string, name: string) => ({ ...bonuses[0]!, id, display_name: name });
    let releaseA: (r: Response) => void = () => {};
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/accounts') return Promise.resolve(new Response(JSON.stringify({ accounts: [] }), { status: 200 }));
      calls += 1;
      if (calls === 1) return new Promise<Response>(resolve => { releaseA = resolve; }); // company A, delayed
      return Promise.resolve(new Response(JSON.stringify({ bonuses: [row('bb', 'Bonus of B')] }), { status: 200 }));
    }));
    let switchTo: (id: string) => void = () => {};
    // Same boundary as App.tsx: the page subtree is keyed by companyKey.
    const Boundary = () => { const { companyKey, setActiveCompany } = useCompany(); switchTo = setActiveCompany; return <div key={companyKey}><EmployeeBonusBalances onUnauthorized={vi.fn()} /></div>; };
    render(<MantineProvider><CompanyProvider allowedCompanies={COMPANIES} initialCompanyId="company-a"><Boundary /></CompanyProvider></MantineProvider>);
    await waitFor(() => expect(calls).toBe(1));
    act(() => switchTo('company-b'));
    expect((await screen.findAllByText('Bonus of B')).length).toBeGreaterThan(0);
    await act(async () => { releaseA(new Response(JSON.stringify({ bonuses: [row('aa', 'Bonus of A')] }), { status: 200 })); await Promise.resolve(); });
    expect(screen.getAllByText('Bonus of B').length).toBeGreaterThan(0);
    expect(screen.queryAllByText('Bonus of A')).toHaveLength(0);
    expect(screen.getByTestId('independent-scope-company')).toHaveTextContent('Beta Co');
  });
});
