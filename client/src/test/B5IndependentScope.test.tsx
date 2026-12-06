import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { SalesInvoices } from '../components/SalesInvoices';
import { BankingWorkspace } from '../components/BankingWorkspace';
import { CompanyProvider } from '../context/CompanyContext';
import { buildYearMonths, DateContext, type DateContextState } from '../context/DateContext';

vi.mock('../components/BankTransactionsView', () => ({ BankTransactionsView: () => <div>transactions-content</div> }));
vi.mock('../components/Banking', () => ({ Banking: () => <div>core-content</div> }));
vi.mock('../components/SettlementPanel', () => ({ SettlementPanel: () => <div>settlements-content</div> }));
vi.mock('../components/CustodyPanel', () => ({ CustodyPanel: () => <div>custody-content</div> }));
vi.mock('../components/BankStatementReconciliation', () => ({ BankStatementReconciliation: () => <div>reconciliation-content</div> }));

// Wave 02 / B5: Sales, Purchases and Banking stay independent of the global financial period; only a scope note is added.
const COMPANIES = [{ id: 'company-a', name: 'Alpha Co' }, { id: 'company-b', name: 'Beta Co' }];
const FY = { id: 'fy1', company_id: 'company-a', name: 'FY 2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' as const };
const ctx = (periodId: string | null): DateContextState => ({
  companyId: 'company-a', selectedFiscalYearId: 'fy1', availableFiscalYears: [FY], selectedPeriodId: periodId,
  availablePeriodsForSelectedYear: buildYearMonths(FY, []), periodMode: periodId ? 'specific' : 'all', isLoading: false, error: null,
  onSelectFiscalYear: async () => {}, onSelectPeriod: () => {}, loadFiscalYears: async () => {}, loadPeriodsForYear: async () => [],
});
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
const stub = () => { const f = vi.fn(async (u: string) => json(String(u).startsWith('/api/invoices?') || u === '/api/invoices' ? { invoices: [], total: 0, limit: 100, offset: 0 } : { customers: [], suppliers: [], items: [] })); vi.stubGlobal('fetch', f); return f; };
const tree = (c: DateContextState, node: React.ReactNode) => <MantineProvider><CompanyProvider allowedCompanies={COMPANIES} initialCompanyId="company-a"><DateContext.Provider value={c}>{node}</DateContext.Provider></CompanyProvider></MantineProvider>;
const invoiceCalls = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map(c => String(c[0])).filter(u => u.startsWith('/api/invoices?') || u === '/api/invoices');

beforeEach(async () => { await i18n.changeLanguage('en'); window.history.replaceState(null, '', '/'); });
afterEach(() => vi.unstubAllGlobals());

describe('Sales / Purchases scope', () => {
  it.each([['sales', 'sales'], ['purchase', 'purchases']] as const)('%s: one note, and changing the global period leaves requests and local filters untouched', async (dir, page) => {
    const f = stub();
    const caps = { canView: true, canCreate: false, canEdit: false, canSubmit: false, onUnauthorized: vi.fn(), direction: dir };
    const { rerender } = render(tree(ctx('month:2026-02'), <SalesInvoices {...caps} />));
    expect(await screen.findAllByTestId(`independent-scope-${page}`)).toHaveLength(1);
    expect(screen.getByTestId(`independent-scope-${page}`)).toHaveTextContent('Alpha Co');
    expect(screen.getByTestId(`independent-scope-${page}`)).toHaveTextContent('Issued from/to');
    const from = screen.getByLabelText('Issued from') as HTMLInputElement;
    fireEvent.change(from, { target: { value: '2026-05-01' } });
    await waitFor(() => expect(invoiceCalls(f).some(u => u.includes('2026-05-01'))).toBe(true));
    const before = invoiceCalls(f).length;
    rerender(tree(ctx('month:2026-09'), <SalesInvoices {...caps} />));
    rerender(tree(ctx(null), <SalesInvoices {...caps} />));
    expect((screen.getByLabelText('Issued from') as HTMLInputElement).value).toBe('2026-05-01');
    expect(invoiceCalls(f).length).toBe(before); // no refetch caused by the global period
    expect(invoiceCalls(f).every(u => !/month|period|fiscal/i.test(u))).toBe(true);
    expect(invoiceCalls(f)[0]).not.toMatch(/from=|to=/);
  });
  it('renders the Arabic notes', async () => {
    await i18n.changeLanguage('ar'); stub();
    render(tree(ctx(null), <SalesInvoices canView canCreate={false} canEdit={false} canSubmit={false} onUnauthorized={vi.fn()} direction="purchase" />));
    expect(await screen.findByTestId('independent-scope-purchases')).toHaveTextContent('فواتير المشتريات');
    expect(screen.getByTestId('independent-scope-purchases')).toHaveTextContent('عوامل التصفية في الصفحة');
  });
});

describe('Banking scope', () => {
  const props = { canView: true, canImport: true, canManage: true, canMatch: true, canReconcile: true, canSettle: true, canViewCustody: true, canManageCustody: true, canCloseCustody: true, canManageStatements: true, onUnauthorized: vi.fn() };
  const sections: [string, string][] = [['transactions', 'bankTransactions'], ['import', 'bankImport'], ['accounts', 'bankAccounts'], ['settlements', 'bankSettlements'], ['custody', 'bankCustody'], ['reconciliation', 'bankReconciliation']];
  it.each(['en', 'ar'])('shows exactly one matching note per section in %s and ignores the global period', async lang => {
    await i18n.changeLanguage(lang);
    const f = stub();
    for (const [section, page] of sections) {
      window.history.replaceState(null, '', `/?page=banks&section=${section}`);
      const { unmount, rerender } = render(tree(ctx('month:2026-02'), <BankingWorkspace {...props} />));
      expect(screen.getAllByRole('note')).toHaveLength(1);
      const note = screen.getByTestId(`independent-scope-${page}`);
      expect(note).toHaveTextContent('Alpha Co');
      expect(note.textContent).not.toMatch(/independentScope/);
      const text = note.textContent;
      rerender(tree(ctx(null), <BankingWorkspace {...props} />));
      expect(screen.getByTestId(`independent-scope-${page}`).textContent).toBe(text);
      unmount();
    }
    expect(f.mock.calls.length).toBe(0);
  });
  it('describes local scopes without claiming filters are ignored', async () => {
    window.history.replaceState(null, '', '/?page=banks&section=transactions');
    render(tree(ctx(null), <BankingWorkspace {...props} />));
    expect(screen.getByTestId('independent-scope-bankTransactions')).toHaveTextContent('date filters on this page apply');
    window.history.replaceState(null, '', '/?page=banks&section=reconciliation');
    render(tree(ctx(null), <BankingWorkspace {...props} />));
    expect(screen.getByTestId('independent-scope-bankReconciliation')).toHaveTextContent('statement date you set');
  });
});
