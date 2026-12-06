import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
const doc = (id: string) => ({ id: `${id}-doc`, status: 'approved', original_filename: `${id}.pdf`, document_type: 'sale', document_date: '2026-02-01', counterparty_name: 'X', total_amount: '10.00', review_id: 'r', tax_date: '2026-02-01', treatment: 'standard', taxable_amount: '10.00', vat_amount: '1.00', review_status: 'reviewed', review_note: null, version: 1 });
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
  it('clears an earlier AUTOMATIC selection when the new header month has no unique match (no implicit first period)', async () => {
    stub([full(vp('q1', '2026-01-01', '2026-03-31')), full(vp('q2', '2026-04-01', '2026-06-30'))]);
    const { rerender } = render(ui(ctx('month:2026-02')));
    await waitFor(() => expect(select().value).toBe('q1'));
    rerender(ui(ctx('month:2026-09')));
    await waitFor(() => expect(select().value).toBe(''));
    expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('none is selected');
    expect(screen.queryByText('Readiness')).not.toBeInTheDocument();
  });
  it('never defaults to the first period on load when the header month has no match or is ambiguous', async () => {
    stub([full(vp('a', '2026-01-01', '2026-03-31')), full(vp('b', '2026-02-01', '2026-02-28'))]);
    render(ui(ctx('month:2026-02')));
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('More than one VAT period contains 2026-02'));
    expect(select().value).toBe('');
    expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('none is selected');
  });
  it('keeps a MANUAL choice across refreshes in the same header scope and across later unmatched scopes, labelled as manual', async () => {
    const list = [full(vp('q1', '2026-01-01', '2026-03-31')), full(vp('q2', '2026-04-01', '2026-06-30'))];
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/vat-periods') return new Response(JSON.stringify({ periods: list }), { status: 200 });
      if (url === '/api/fiscal-years') return new Response(JSON.stringify({ fiscalYears: [] }), { status: 200 });
      if (init?.method === 'POST') return new Response('{}', { status: 200 });
      const m = /^\/api\/vat-periods\/(.+)$/.exec(url);
      return new Response(JSON.stringify({ period: list.find(p => p.id === m![1]), documents: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', f);
    const { rerender } = render(ui(ctx('month:2026-02')));
    await waitFor(() => expect(select().value).toBe('q1'));
    fireEvent.change(select(), { target: { value: 'q2' } });
    await waitFor(() => expect(f).toHaveBeenCalledWith('/api/vat-periods/q2', expect.anything()));
    expect(select().value).toBe('q2');
    expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('different from the header month 2026-02');
    // refresh inside the same header scope: a new context object with the same scope, then a real data refresh (close period)
    rerender(ui(ctx('month:2026-02')));
    fireEvent.click(screen.getByRole('button', { name: 'Close VAT period' }));
    await waitFor(() => expect(f.mock.calls.filter(([u]) => u === '/api/vat-periods').length).toBeGreaterThan(1));
    expect(select().value).toBe('q2');
    // header month with no match: the manual choice stays and is described truthfully
    rerender(ui(ctx('month:2026-09')));
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('No VAT period fully contains 2026-09'));
    expect(select().value).toBe('q2');
    // header month with a unique match: the header wins again
    rerender(ui(ctx('month:2026-05')));
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('matched to the header month 2026-05'));
  });
  it('ignores a late response for a previously selected VAT period', async () => {
    const list = [full(vp('q1', '2026-01-01', '2026-03-31')), full(vp('q2', '2026-04-01', '2026-06-30'))];
    const resolvers: Record<string, () => void> = {};
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/vat-periods') return new Response(JSON.stringify({ periods: list }), { status: 200 });
      if (url === '/api/fiscal-years') return new Response(JSON.stringify({ fiscalYears: [] }), { status: 200 });
      const id = /^\/api\/vat-periods\/(.+)$/.exec(url)![1]!;
      if (id === 'q1') await new Promise<void>(r => { resolvers.q1 = r; });
      return new Response(JSON.stringify({ period: list.find(p => p.id === id), documents: [{ ...doc(id) }] }), { status: 200 });
    }));
    render(ui(ctx('month:2026-02')));
    await waitFor(() => expect(resolvers.q1).toBeDefined());
    fireEvent.change(select(), { target: { value: 'q2' } });
    expect(await screen.findByRole('cell', { name: 'q2.pdf' })).toBeInTheDocument();
    await act(async () => { resolvers.q1!(); });
    expect(screen.queryByRole('cell', { name: 'q1.pdf' })).not.toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'q2.pdf' })).toBeInTheDocument();
  });
  it('shows an all-periods note and no automatic selection, in Arabic too', async () => {
    stub([full(vp('q1', '2026-01-01', '2026-03-31'))]);
    await i18n.changeLanguage('ar');
    render(ui(ctx(null)));
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('كل فترات السنة المالية'));
  });
  it('company switch (remount, as App does) shows only that company\'s VAT periods and documents; late old-company responses are discarded', async () => {
    const byCompany: Record<string, { list: ReturnType<typeof full>[]; hold?: boolean }> = {
      'company-a': { list: [full(vp('a-q1', '2026-01-01', '2026-03-31'))], hold: true },
      'company-b': { list: [full(vp('b-q1', '2026-01-01', '2026-03-31')), full(vp('b-q2', '2026-04-01', '2026-06-30'))] },
    };
    let current = 'company-a'; const release: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const who = current, data = byCompany[who]!;
      if (url === '/api/fiscal-years') return new Response(JSON.stringify({ fiscalYears: [] }), { status: 200 });
      if (url === '/api/vat-periods') return new Response(JSON.stringify({ periods: data.list }), { status: 200 });
      const id = /^\/api\/vat-periods\/(.+)$/.exec(url)![1]!;
      if (data.hold) await new Promise<void>(r => release.push(r));
      return new Response(JSON.stringify({ period: data.list.find(p => p.id === id), documents: [doc(id)] }), { status: 200 });
    }));
    const tree = (c: string) => <MantineProvider><DateContext.Provider value={ctx(c === 'company-a' ? 'month:2026-02' : 'month:2026-05', c)}><Vat key={c} canView canReview canClose canReopen onUnauthorized={vi.fn()} /></DateContext.Provider></MantineProvider>;
    const { rerender } = render(tree('company-a'));
    await waitFor(() => expect(release.length).toBe(1)); // company A's detail response is still pending
    current = 'company-b';
    rerender(tree('company-b'));
    expect(await screen.findByRole('cell', { name: 'b-q2.pdf' })).toBeInTheDocument();
    expect(select().value).toBe('b-q2');
    await act(async () => { release.forEach(r => r()); });
    expect(screen.queryByRole('cell', { name: 'a-q1.pdf' })).not.toBeInTheDocument();
    expect(Array.from(select().options).map(o => o.value)).toEqual(['b-q1', 'b-q2']);
  });
  it('fiscal-year change re-evaluates: new year matches its own period, an unmatched year clears the automatic selection', async () => {
    const FY2 = { ...FY, id: 'fy2', name: 'FY 2027', start_date: '2027-01-01', end_date: '2027-12-31' };
    const yearCtx = (id: 'fy1' | 'fy2', periodId: string | null): DateContextState => ({ ...ctx(periodId), selectedFiscalYearId: id, availableFiscalYears: [FY, FY2], availablePeriodsForSelectedYear: buildYearMonths(id === 'fy1' ? FY : FY2, []) });
    const ui2 = (v: DateContextState) => <MantineProvider><DateContext.Provider value={v}><Vat canView canReview canClose canReopen onUnauthorized={vi.fn()} /></DateContext.Provider></MantineProvider>;
    stub([full(vp('p26', '2026-01-01', '2026-03-31')), full(vp('p27', '2027-01-01', '2027-03-31'))]);
    const { rerender } = render(ui2(yearCtx('fy1', 'month:2026-02')));
    await waitFor(() => expect(select().value).toBe('p26'));
    rerender(ui2(yearCtx('fy2', 'month:2027-02')));
    await waitFor(() => expect(select().value).toBe('p27'));
    rerender(ui2(yearCtx('fy2', 'month:2027-08')));
    await waitFor(() => expect(select().value).toBe(''));
    expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('No VAT period fully contains 2027-08');
    rerender(ui2(yearCtx('fy1', null))); // all periods of FY 2026: nothing is selected automatically
    await waitFor(() => expect(screen.getByTestId('vat-scope-note')).toHaveTextContent('all periods of the fiscal year'));
    expect(select().value).toBe('');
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

describe('Vat details are bound to the selected period', () => {
  it('does not show period A documents or totals under period B while B is loading, then shows B', async () => {
    await i18n.changeLanguage('en'); window.history.replaceState(null, '', '/');
    const list = [full(vp('pa', '2026-01-01', '2026-03-31')), full(vp('pb', '2026-04-01', '2026-06-30'))];
    const mk = (id: string, vat: string) => ({ ...doc(id), vat_amount: vat });
    let releaseB: () => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/vat-periods') return new Response(JSON.stringify({ periods: list }), { status: 200 });
      if (url === '/api/fiscal-years') return new Response(JSON.stringify({ fiscalYears: [] }), { status: 200 });
      const id = /^\/api\/vat-periods\/(.+)$/.exec(url)![1]!;
      if (id === 'pb') await new Promise<void>(r => { releaseB = r; });
      return new Response(JSON.stringify({ period: list.find(p => p.id === id), documents: [mk(id, id === 'pa' ? '111.00' : '222.00')] }), { status: 200 });
    }));
    render(<MantineProvider><DateContext.Provider value={ctx('month:2026-02')}><Vat canView canReview canClose canReopen onUnauthorized={vi.fn()} /></DateContext.Provider></MantineProvider>);
    expect(await screen.findByRole('cell', { name: 'pa.pdf' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Output VAT/ })).toHaveTextContent('111.00');
    const sel = document.querySelector('.vat-periods__select select') as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: 'pb' } });
    await waitFor(() => expect(sel.value).toBe('pb'));
    expect(screen.queryByRole('cell', { name: 'pa.pdf' })).not.toBeInTheDocument();
    expect(screen.queryByText('111.00')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Output VAT/ })).not.toBeInTheDocument();
    expect(screen.getByText('Loading details of the selected VAT period…')).toBeInTheDocument();
    await act(async () => { releaseB(); });
    expect(await screen.findByRole('cell', { name: 'pb.pdf' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Output VAT/ })).toHaveTextContent('222.00');
    expect(screen.queryByRole('cell', { name: 'pa.pdf' })).not.toBeInTheDocument();
  });
});
