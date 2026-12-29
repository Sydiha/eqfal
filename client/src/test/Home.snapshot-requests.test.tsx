import React from 'react';
import { screen, waitFor, act } from './test-utils';
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanyProvider } from '../context/CompanyContext';
import { AuthProvider } from '../context/AuthContext';
import { DateContextProvider, useDateContext } from '../context/DateContext';
import { Home } from '../components/Home';
import i18n from '../i18n';

// EQFAL-PERF-001: the Home dashboard must not request /api/manager-financial-snapshot repeatedly while the date
// context (fiscal years -> periods -> default period) is still settling, and must still scope every request correctly.
const FY = { id: '11111111-1111-4111-8111-111111111111', start_date: '2026-01-01', end_date: '2026-12-31' };
const realPeriod = (month: string, id: string) => ({
  id, fiscal_year_id: FY.id, period_start: `2026-${month}-01`, period_end: `2026-${month}-28`, status: 'open', ready: false,
  disclosed_total: 0, has_hidden_blockers: false,
  blockers: { documents: 0, obligations: 0, bank_transactions: 0, vat: 0, ledger: 0, assets: 0, opening_balances: 0, periodic_adjustments: 0 },
});
const snapshotFor = (url: string) => {
  const amount = url.includes('period_id=3333') ? '333.00' : url.includes('period_id=2222') ? '222.00' : '5.00';
  return { metrics: { ...snapshot.metrics, amounts_to_collect: { state: 'available', amount } } };
};
const snapshot = { metrics: {
  bank_balances: { state: 'available', amount: '10.00', accounts: [] }, amounts_to_collect: { state: 'available', amount: '5.00' },
  amounts_to_pay: { state: 'available', amount: '2.00' }, current_month_sales: { state: 'available', amount: '7.00' },
  current_month_purchases_expenses: { state: 'available', amount: '3.00' }, net_profit: { state: 'hidden' } } };
const json = (body: unknown) => new Promise<Response>((r) => setTimeout(() => r(new Response(JSON.stringify(body), { status: 200 })), 15));

let calls: string[] = [];
const delays: Record<string, number> = {};
const install = () => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === '/api/fiscal-years') return json({ fiscalYears: [FY] });
    // Two real monthly-close periods (Jun is "today's" default in most runs; Jan too) - the rest are UI-only months.
    if (url === '/api/monthly-close-periods') return json({ periods: [realPeriod('01', '22222222-2222-4222-8222-222222222222'), realPeriod('06', '33333333-3333-4333-8333-333333333333')] });
    if (url.startsWith('/api/manager-financial-snapshot')) return new Promise<Response>((r) => setTimeout(() => r(new Response(JSON.stringify(snapshotFor(url)), { status: 200 })), delays[url.split('?')[1]?.split('&')[0] ?? ''] ?? 15));
    if (url === '/api/auth/session') return json({ user: { id: 'u1', email: 'u@example.com' }, allowedCompanies: [], activeCompanyId: null, capabilities: [] });
    return json({ alerts: [], transactions: [] });
  }));
};
const snapshotCalls = () => calls.filter((u) => u.startsWith('/api/manager-financial-snapshot'));

let pick: (id: string) => void = () => {};
const Picker = () => { const ctx = useDateContext(); pick = (id) => ctx.onSelectPeriod(id); return null; };
const renderHome = (capabilities: string[], strict = false) => render(
  React.createElement(strict ? React.StrictMode : React.Fragment, null, <AuthProvider>
    <CompanyProvider allowedCompanies={[{ id: 'co-1', name: 'Company One' }]} initialCompanyId="co-1">
      <DateContextProvider companyId="co-1">
        <Picker />
        <Home capabilities={capabilities} navigate={vi.fn()} navigateToDiscovery={vi.fn()} onUnauthorized={vi.fn()} />
      </DateContextProvider>
    </CompanyProvider>
  </AuthProvider>),
);
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 300)); }); };

describe('Home manager-financial-snapshot request volume (EQFAL-PERF-001)', () => {
  beforeEach(async () => { await i18n.changeLanguage('en'); localStorage.clear(); install(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('makes one KPI request and one request per month for the chart, with no repeats on initial load', async () => {
    renderHome(['monthly_close.view', 'document.view', 'obligation.view', 'bank.view']);
    await waitFor(() => expect(snapshotCalls().length).toBeGreaterThan(0));
    await settle();
    const urls = snapshotCalls();
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.length).toBe(12); // 12 months; the KPI request for the selected month shares the chart column call
    // KPI request is always scoped to the settled default period, never an unscoped request.
    expect(urls.some((u) => u === '/api/manager-financial-snapshot')).toBe(false);
    expect(screen.getByRole('heading', { name: 'Financial overview' })).toBeInTheDocument();
  });

  it('does not request the chart without document/obligation access, and the KPI request stays scoped', async () => {
    renderHome(['monthly_close.view', 'bank.view']);
    await waitFor(() => expect(snapshotCalls().length).toBeGreaterThan(0));
    await settle();
    expect(snapshotCalls().length).toBe(1);
    expect(snapshotCalls()[0]).toMatch(/period_id=|month=/);
  });

  it('does not double the requests under React StrictMode (dev double-invoked effects share one call)', async () => {
    renderHome(['monthly_close.view', 'document.view', 'obligation.view', 'bank.view'], true);
    await waitFor(() => expect(snapshotCalls().length).toBeGreaterThan(0));
    await settle();
    expect(snapshotCalls().length).toBe(12);
  });

  it('switching the period refetches only the KPI snapshot, not the whole monthly chart', async () => {
    renderHome(['monthly_close.view', 'document.view', 'obligation.view', 'bank.view']);
    await waitFor(() => expect(snapshotCalls().length).toBe(12));
    await settle();
    const before = calls.length;
    await act(async () => { pick('22222222-2222-4222-8222-222222222222'); });
    await settle();
    expect(snapshotCalls().length).toBe(13);
    expect(calls.slice(before).filter((u) => u.startsWith('/api/manager-financial-snapshot'))).toEqual(['/api/manager-financial-snapshot?period_id=22222222-2222-4222-8222-222222222222']);
  });

  it('a slow response for a previous period never overwrites the current period figures', async () => {
    delays['period_id=22222222-2222-4222-8222-222222222222'] = 400; // January answers late
    renderHome(['monthly_close.view', 'document.view', 'obligation.view', 'bank.view']);
    await waitFor(() => expect(snapshotCalls().length).toBe(12));
    await settle();
    await act(async () => { pick('22222222-2222-4222-8222-222222222222'); });
    await act(async () => { pick('33333333-3333-4333-8333-333333333333'); });
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    expect(screen.queryByText(/222\.00/)).toBeNull();
    expect(screen.getAllByText(/333\.00/).length).toBeGreaterThan(0);
    delete delays['period_id=22222222-2222-4222-8222-222222222222'];
  });
});
