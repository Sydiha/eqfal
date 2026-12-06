import { act, render, screen, waitFor } from '@testing-library/react';
import { render as renderWithDate } from './test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MantineProvider } from '@mantine/core';
import i18n from '../i18n';
import { Vat } from '../components/Vat';
import { FixedAssets } from '../components/FixedAssets';
import { AnnualClosing } from '../components/AnnualClosing';
import { buildYearMonths, DateContext, type DateContextState } from '../context/DateContext';
import { deriveFinancialScope } from '../context/financialScope';
import { matchVatPeriod } from '../context/vatPeriodMatch';

// Wave 02 / B6: VAT period follows the header month by date containment; scope notes on Fixed Assets / Annual Closing.
const FY = { id: 'fy1', company_id: 'company-a', name: 'FY 2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' };
const ctx = (periodId: string | null, companyId = 'company-a'): DateContextState => ({
  companyId, selectedFiscalYearId: 'fy1', availableFiscalYears: [FY], selectedPeriodId: periodId,
  availablePeriodsForSelectedYear: buildYearMonths(FY, []), periodMode: periodId ? 'specific' : 'all', isLoading: false, error: null,
  onSelectFiscalYear: async () => {}, onSelectPeriod: () => {}, loadFiscalYears: async () => {}, loadPeriodsForYear: async () => [],
});
const scopeOf = (id: string | null) => deriveFinancialScope(ctx(id));
const vp = (id: string, s: string, e: string) => ({ id, period_start: s, period_end: e });
const blockers = { unapproved_documents: 0, missing_reviews: 0, pending_reviews: 0, vat_recoverability_pending: 0, vat_ledger_mismatches: 0, vat_adjustments_pending: 0, total: 0 };
const full = (p: ReturnType<typeof vp>) => ({ ...p, fiscal_year_id: 'fy1', status: 'open', ready: true, blockers });

describe('matchVatPeriod', () => {
  const monthly = [vp('m1', '2026-01-01', '2026-01-31'), vp('m2', '2026-02-01', '2026-02-28'), vp('m3', '2026-03-01', '2026-03-31')];
  const quarterly = [vp('q1', '2026-01-01', '2026-03-31'), vp('q2', '2026-04-01', '2026-06-30')];
  it('matches monthly periods by full containment, including month-end boundaries', () => {
    expect(matchVatPeriod(scopeOf('month:2026-02'), monthly)).toEqual({ kind: 'match', id: 'm2' });
    expect(matchVatPeriod(scopeOf('month:2026-03'), monthly)).toEqual({ kind: 'match', id: 'm3' });
  });
  it('matches the quarter containing a month, with first and last day boundaries', () => {
    expect(matchVatPeriod(scopeOf('month:2026-01'), quarterly)).toEqual({ kind: 'match', id: 'q1' });
    expect(matchVatPeriod(scopeOf('month:2026-03'), quarterly)).toEqual({ kind: 'match', id: 'q1' });
    expect(matchVatPeriod(scopeOf('month:2026-04'), quarterly)).toEqual({ kind: 'match', id: 'q2' });
  });
  it('never selects a period that only partly covers the month', () => {
    expect(matchVatPeriod(scopeOf('month:2026-03'), [vp('x', '2026-03-01', '2026-03-30')])).toEqual({ kind: 'none', month: '2026-03-01' });
    expect(matchVatPeriod(scopeOf('month:2026-03'), [vp('x', '2026-03-02', '2026-03-31')])).toEqual({ kind: 'none', month: '2026-03-01' });
  });
  it('reports missing and ambiguous matches explicitly', () => {
    expect(matchVatPeriod(scopeOf('month:2026-07'), quarterly)).toEqual({ kind: 'none', month: '2026-07-01' });
    expect(matchVatPeriod(scopeOf('month:2026-02'), [...quarterly, vp('m2', '2026-02-01', '2026-02-28')])).toEqual({ kind: 'ambiguous', month: '2026-02-01', ids: ['q1', 'm2'] });
  });
  it('does nothing in all-period mode or when the scope is not ready', () => {
    expect(matchVatPeriod(scopeOf(null), quarterly)).toEqual({ kind: 'year' });
    expect(matchVatPeriod(null, quarterly)).toEqual({ kind: 'pending' });
    expect(matchVatPeriod(deriveFinancialScope({ ...ctx('month:2026-02'), isLoading: true }), quarterly)).toEqual({ kind: 'pending' });
  });
  it('ignores global ids: a VAT period with the same id as the header period is not matched by id', () => {
    expect(matchVatPeriod(scopeOf('month:2026-02'), [vp('month:2026-02', '2026-05-01', '2026-05-31')])).toEqual({ kind: 'none', month: '2026-02-01' });
  });
});

describe('Vat page follows the header month', () => {
  const stub = (list: ReturnType<typeof full>[]) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/vat-periods') return new Response(JSON.stringify({ periods: list }), { status: 200 });
    if (url === '/api/fiscal-years') return new Response(JSON.stringify({ fiscalYears: [] }), { status: 200 });
    const m = /^\/api\/vat-periods\/(.+)$/.exec(url);
    if (m) return new Response(JSON.stringify({ period: list.find(p => p.id === m[1]), documents: [] }), { status: 200 });
    return new Response('{}', { status: 200 });
  }));
  const ui = (value: DateContextState) => <MantineProvider><DateContext.Provider value={value}><Vat canView canReview canClose canReopen onUnauthorized={vi.fn()} /></DateContext.Provider></MantineProvider>;
  const select = () => document.querySelector('.vat-periods__select select') as HTMLSelectElement;
  beforeEach(async () => { await i18n.changeLanguage('en'); window.history.replaceState(null, '', '/'); });
  afterEach(() => vi.unstubAllGlobals());

  it('selects the quarterly VAT period containing the header month and re-syncs when the month changes', async () => {
    stub([full(vp('q1', '2026-01-01', '2026-03-31')), full(vp('q2', '2026-04-01', '2026-06-30'))]);
    const { rerender } = render(ui(ctx('month:2026-02')));
    await waitFor(() => expect(select().value).toBe('q1'));
    expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('VAT period matched to the header month 2026-02');
    rerender(ui(ctx('month:2026-05')));
    await waitFor(() => expect(select().value).toBe('q2'));
  });
  it('keeps a manual choice and says so; does not auto-select when nothing contains the month', async () => {
    stub([full(vp('q1', '2026-01-01', '2026-03-31')), full(vp('q2', '2026-04-01', '2026-06-30'))]);
    const { rerender } = render(ui(ctx('month:2026-02')));
    await waitFor(() => expect(select().value).toBe('q1'));
    rerender(ui(ctx('month:2026-09')));
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('No VAT period fully contains 2026-09'));
    expect(select().value).toBe('q1'); // previous selection is kept, clearly labelled as the user's own
  });
  it('does not auto-select on ambiguous matches and explains it', async () => {
    stub([full(vp('a', '2026-01-01', '2026-03-31')), full(vp('b', '2026-02-01', '2026-02-28'))]);
    render(ui(ctx('month:2026-02')));
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('More than one VAT period contains 2026-02'));
    expect(select().value).toBe('a'); // default first period, not a header match
  });
  it('shows an all-periods note and no automatic selection, in Arabic too', async () => {
    stub([full(vp('q1', '2026-01-01', '2026-03-31'))]);
    await i18n.changeLanguage('ar');
    render(ui(ctx(null)));
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('كل فترات السنة المالية'));
  });
  it('re-applies the match after a company change', async () => {
    stub([full(vp('q1', '2026-01-01', '2026-03-31')), full(vp('q2', '2026-04-01', '2026-06-30'))]);
    const { rerender } = render(ui(ctx('month:2026-02', 'company-a')));
    await waitFor(() => expect(select().value).toBe('q1'));
    rerender(ui(ctx('month:2026-05', 'company-b')));
    await waitFor(() => expect(select().value).toBe('q2'));
  });
});

describe('B6 scope notes', () => {
  beforeEach(async () => { await i18n.changeLanguage('en'); window.history.replaceState(null, '', '/'); });
  afterEach(() => vi.unstubAllGlobals());
  it('Fixed Assets states that the register, depreciation and NBV are cumulative', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/assets' ? { assets: [] } : { categories: [], accounts: [], sales: [] }), { status: 200 })));
    render(<FixedAssets canView canCreate={false} canEdit={false} canCancel={false} canManagePolicy={false} canApprove={false} canDispose={false} onUnauthorized={vi.fn()} />);
    const note = await screen.findByTestId('independent-scope-fixedAssets');
    expect(note).toHaveTextContent(/accumulated depreciation and net book value up to today/);
    await act(async () => { await i18n.changeLanguage('ar'); });
    expect(screen.getByTestId('independent-scope-fixedAssets')).toHaveTextContent('القيمة الدفترية');
  });
  it('Annual Closing shows exactly one local-year note', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/fiscal-years' ? { fiscalYears: [] } : {}), { status: 200 })));
    renderWithDate(<AnnualClosing canView canViewPackage={false} canCreatePackage={false} canCreatePackageSnapshot={false} onUnauthorized={vi.fn()} />);
    expect(await screen.findAllByTestId('independent-scope-annualClosing')).toHaveLength(1);
  });
});
