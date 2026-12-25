import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { DateContextProvider, useDateContext, pickDefaultPeriodId, isMonthOnlyPeriodId } from '../DateContext';

// Pin 'today' (Date only, so waitFor timers keep working) for deterministic default-period tests.
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-07-15T09:00:00Z')); });
afterAll(() => { vi.useRealTimers(); });

// Mock fetch
global.fetch = vi.fn();

const mockFiscalYears = [
  {
    id: 'fy-2026',
    company_id: 'company-1',
    name: '2026 FY',
    start_date: '2026-01-01',
    end_date: '2026-12-31',
    status: 'active'
  }
];

const mockPeriods = [
  {
    id: 'period-july-2026',
    fiscal_year_id: 'fy-2026',
    period_start: '2026-07-01',
    period_end: '2026-07-31',
    status: 'open'
  }
];

describe('DateContext', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    (global.fetch as any).mockResolvedValueOnce({
      ok: true,
      json: async () => mockFiscalYears
    });
    (global.fetch as any).mockResolvedValueOnce({
      ok: true,
      json: async () => mockPeriods
    });
  });

  afterEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('initializes with default fiscal year containing today', async () => {
    const TestComponent = () => {
      const { selectedFiscalYearId } = useDateContext();
      return <div>{selectedFiscalYearId}</div>;
    };

    render(
      <DateContextProvider companyId="company-1">
        <TestComponent />
      </DateContextProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('fy-2026')).toBeInTheDocument();
    });
  });

  it('respects persisted fiscal year selection', async () => {
    localStorage.setItem('eqfal_selectedFiscalYearId_company-1', 'fy-2026');

    const TestComponent = () => {
      const { selectedFiscalYearId } = useDateContext();
      return <div>{selectedFiscalYearId}</div>;
    };

    render(
      <DateContextProvider companyId="company-1">
        <TestComponent />
      </DateContextProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('fy-2026')).toBeInTheDocument();
    });
  });

  it('stores selected period in company-scoped localStorage', async () => {
    const TestComponent = () => {
      const { onSelectPeriod } = useDateContext();
      return (
        <button onClick={() => onSelectPeriod('period-july-2026', 'specific')}>
          Select Period
        </button>
      );
    };

    render(
      <DateContextProvider companyId="company-1">
        <TestComponent />
      </DateContextProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Select Period')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Select Period'));

    await waitFor(() => {
      expect(localStorage.getItem('eqfal_selectedPeriodId_company-1')).toBe('period-july-2026');
    });
  });

  it('provides available fiscal years', async () => {
    const TestComponent = () => {
      const { availableFiscalYears } = useDateContext();
      return (
        <div>
          {availableFiscalYears.map(y => (
            <span key={y.id}>{y.name}</span>
          ))}
        </div>
      );
    };

    render(
      <DateContextProvider companyId="company-1">
        <TestComponent />
      </DateContextProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('2026 FY')).toBeInTheDocument();
    });
  });

  it('provides available periods for selected year', async () => {
    const TestComponent = () => {
      const { availablePeriodsForSelectedYear } = useDateContext();
      return (
        <div>
          {availablePeriodsForSelectedYear.map(p => (
            <span key={p.id}>{p.id}</span>
          ))}
        </div>
      );
    };

    render(
      <DateContextProvider companyId="company-1">
        <TestComponent />
      </DateContextProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('period-july-2026')).toBeInTheDocument();
    });
  });

  it('throws error when used outside provider', () => {
    const TestComponent = () => {
      useDateContext();
      return <div>Test</div>;
    };

    // Suppress console.error for this test
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => {
      render(<TestComponent />);
    }).toThrow('useDateContext must be used within DateContextProvider');

    consoleErrorSpy.mockRestore();
  });

  it('handles switching period mode to all', async () => {
    const TestComponent = () => {
      const { onSelectPeriod, periodMode } = useDateContext();
      return (
        <>
          <div>{periodMode}</div>
          <button onClick={() => onSelectPeriod('', 'all')}>
            Select All
          </button>
        </>
      );
    };

    render(
      <DateContextProvider companyId="company-1">
        <TestComponent />
      </DateContextProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('specific')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Select All'));

    await waitFor(() => {
      expect(screen.getByText('all')).toBeInTheDocument();
    });

    expect(localStorage.getItem('eqfal_periodMode_company-1')).toBe('all');
  });

  it('uses company-scoped localStorage keys', async () => {
    const TestComponent = () => {
      const { onSelectPeriod } = useDateContext();
      return (
        <button onClick={() => onSelectPeriod('period-july-2026', 'specific')}>
          Select
        </button>
      );
    };

    render(
      <DateContextProvider companyId="company-1">
        <TestComponent />
      </DateContextProvider>
    );

    fireEvent.click(screen.getByText('Select'));

    // Verify company-1 has the value
    expect(localStorage.getItem('eqfal_selectedPeriodId_company-1')).toBe('period-july-2026');

    // Verify company-2 does not have this value (isolated storage)
    expect(localStorage.getItem('eqfal_selectedPeriodId_company-2')).toBeNull();
  });
});

describe('DateContext default year at the fiscal-year boundary', () => {
  const years = [
    { id: 'fy-2026', company_id: 'company-1', name: 'FY 2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open' },
    { id: 'fy-2027', company_id: 'company-1', name: 'FY 2027', start_date: '2027-01-01', end_date: '2027-12-31', status: 'open' },
  ];
  afterEach(() => { vi.setSystemTime(new Date('2026-07-15T09:00:00Z')); localStorage.clear(); });

  it.each([
    ['midday on the last day', '2026-12-31T09:00:00Z', 'fy-2026'],
    ['one second before midnight in Riyadh', '2026-12-31T20:59:59Z', 'fy-2026'],
    ['midnight in Riyadh', '2026-12-31T21:00:00Z', 'fy-2027'],
  ])('%s', async (_label, instant, expected) => {
    localStorage.clear();
    vi.setSystemTime(new Date(instant));
    (global.fetch as any) = vi.fn(async (url: string) => ({ ok: true, json: async () => (url === '/api/fiscal-years' ? years : []) }));
    const Probe = () => <div data-testid="year">{useDateContext().selectedFiscalYearId}</div>;
    render(<DateContextProvider companyId="company-1"><Probe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent(expected));
  });
});

describe('DateContext full-year months', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    (global.fetch as any).mockResolvedValueOnce({ ok: true, json: async () => mockFiscalYears });
    (global.fetch as any).mockResolvedValueOnce({ ok: true, json: async () => mockPeriods });
  });

  it('lists January-December although only one monthly-close record exists, keeping the real period selected by default', async () => {
    const TestComponent = () => {
      const { availablePeriodsForSelectedYear, selectedPeriodId, onSelectPeriod, periodMode } = useDateContext();
      return (
        <div>
          <span data-testid="count">{availablePeriodsForSelectedYear.length}</span>
          <span data-testid="selected">{periodMode === 'all' ? 'all' : selectedPeriodId}</span>
          <span data-testid="ids">{availablePeriodsForSelectedYear.map(p => p.id).join(',')}</span>
          <button onClick={() => onSelectPeriod('month:2026-02', 'specific')}>feb</button>
          <button onClick={() => onSelectPeriod('', 'all')}>all</button>
        </div>
      );
    };
    render(<DateContextProvider companyId="company-1"><TestComponent /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('12'));
    expect(screen.getByTestId('ids').textContent).toContain('month:2026-01');
    expect(screen.getByTestId('ids').textContent).toContain('period-july-2026');
    expect(screen.getByTestId('ids').textContent).not.toContain('month:2026-07');
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('period-july-2026'));

    fireEvent.click(screen.getByText('feb'));
    expect(screen.getByTestId('selected')).toHaveTextContent('month:2026-02');
    fireEvent.click(screen.getByText('all'));
    expect(screen.getByTestId('selected')).toHaveTextContent('all');
    expect(screen.getByTestId('count')).toHaveTextContent('12');
  });
});

describe('DateContext fiscal-year request ordering', () => {
  it('moves from FY 2026 to FY 2027 with the new year\'s period context', async () => {
    localStorage.clear();
    const years = [
      { ...mockFiscalYears[0], id: 'fy-2026', name: 'FY 2026' },
      { ...mockFiscalYears[0], id: 'fy-2027', name: 'FY 2027', start_date: '2027-01-01', end_date: '2027-12-31' },
    ];
    let requestIndex = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      requestIndex++;
      if (requestIndex === 1) return Promise.resolve(new Response(JSON.stringify(years)));
      if (requestIndex === 2) return Promise.resolve(new Response(JSON.stringify([{ ...mockPeriods[0], fiscal_year_id: 'fy-2026' }])));
      if (requestIndex === 3) return Promise.resolve(new Response(JSON.stringify([{ id: 'period-2027', fiscal_year_id: 'fy-2027', period_start: '2027-11-01', period_end: '2027-11-30', status: 'open' }])));
      throw new Error(`Unexpected request ${requestIndex}`);
    }));
    const Probe = () => {
      const { selectedFiscalYearId, selectedPeriodId, onSelectFiscalYear } = useDateContext();
      return <><span data-testid="year">{selectedFiscalYearId}</span><span data-testid="period">{selectedPeriodId}</span><button onClick={() => void onSelectFiscalYear('fy-2027')}>Switch to FY 2027</button></>;
    };
    render(<DateContextProvider companyId="company-1"><Probe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('fy-2026'));
    fireEvent.click(screen.getByRole('button', { name: 'Switch to FY 2027' }));
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2027-01'));
    expect(screen.getByTestId('year')).toHaveTextContent('fy-2027');
  });

  it('keeps the latest FY selection and periods when requests resolve out of order', async () => {
    localStorage.clear();
    const years = [
      { ...mockFiscalYears[0], id: 'fy-2026', name: 'FY 2026' },
      { ...mockFiscalYears[0], id: 'fy-2027', name: 'FY 2027', start_date: '2027-01-01', end_date: '2027-12-31' },
    ];
    let requestIndex = 0;
    let resolveOld!: (response: Response) => void;
    let resolveLatest!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => {
      requestIndex++;
      if (requestIndex === 1) return Promise.resolve(new Response(JSON.stringify(years)));
      if (requestIndex === 2) return Promise.resolve(new Response(JSON.stringify([{ ...mockPeriods[0], fiscal_year_id: 'fy-2026' }])));
      if (requestIndex === 3) return new Promise<Response>(resolve => { resolveOld = resolve; });
      if (requestIndex === 4) return new Promise<Response>(resolve => { resolveLatest = resolve; });
      throw new Error(`Unexpected request ${requestIndex}`);
    }));

    const Probe = () => {
      const { selectedFiscalYearId, selectedPeriodId, onSelectFiscalYear } = useDateContext();
      return <><span data-testid="year">{selectedFiscalYearId}</span><span data-testid="period">{selectedPeriodId}</span>
        <button onClick={() => void onSelectFiscalYear('fy-2027')}>FY 2027</button>
        <button onClick={() => void onSelectFiscalYear('fy-2026')}>FY 2026</button></>;
    };
    render(<DateContextProvider companyId="company-1"><Probe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('period-july-2026'));

    fireEvent.click(screen.getByRole('button', { name: 'FY 2027' }));
    fireEvent.click(screen.getByRole('button', { name: 'FY 2026' }));
    resolveLatest(new Response(JSON.stringify([{ id: 'period-2026-new', fiscal_year_id: 'fy-2026', period_start: '2026-11-01', period_end: '2026-11-30', status: 'open' }])));
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
    resolveOld(new Response(JSON.stringify([{ id: 'period-2027-old', fiscal_year_id: 'fy-2027', period_start: '2027-11-01', period_end: '2027-11-30', status: 'open' }])));

    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('fy-2026'));
    expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07');
  });
});

const fy = (id: string, start: string, end: string) => ({ ...mockFiscalYears[0], id, name: id, start_date: start, end_date: end });
const per = (id: string, fyId: string, start: string, end: string) => ({ id, fiscal_year_id: fyId, period_start: start, period_end: end, status: 'open' });
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));

function routedFetch(routes: Record<string, () => Promise<Response>>) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const handler = routes[url];
    if (!handler) throw new Error(`Unexpected request ${url}`);
    return handler();
  }));
}

const StateProbe = () => {
  const c = useDateContext();
  return <>
    <span data-testid="company">{c.companyId}</span>
    <span data-testid="year">{c.selectedFiscalYearId ?? 'none'}</span>
    <span data-testid="period">{c.periodMode === 'all' ? 'all' : (c.selectedPeriodId ?? 'none')}</span>
    <span data-testid="years">{c.availableFiscalYears.map(y => y.id).join(',')}</span>
    <span data-testid="loading">{String(c.isLoading)}</span>
    <button onClick={() => void c.onSelectFiscalYear('fy-2027')}>fy27</button>
    <button onClick={() => void c.onSelectFiscalYear('fy-2025')}>fy25</button>
    <button onClick={() => void c.onSelectFiscalYear('fy-2026')}>fy26</button>
    <button onClick={() => c.onSelectPeriod('', 'all')}>all</button>
    <button onClick={() => c.onSelectPeriod('month:2026-03', 'specific')}>mar</button>
  </>;
};

describe('pickDefaultPeriodId', () => {
  const y = fy('fy', '2026-01-01', '2026-12-31');
  const months = ['01', '02', '03'].map(m => per(`p${m}`, 'fy', `2026-${m}-01`, `2026-${m}-28`));
  it('current year picks the period containing today', () => {
    expect(pickDefaultPeriodId(y, months, '2026-02-10')).toBe('p02');
  });
  it('current year without a containing period falls back to the closest earlier one, then the first', () => {
    expect(pickDefaultPeriodId(y, months, '2026-06-01')).toBe('p03');
    expect(pickDefaultPeriodId(y, months.slice(1), '2026-01-01')).toBe('p02');
  });
  it('historical year picks the latest period, future year the earliest', () => {
    expect(pickDefaultPeriodId(y, months, '2027-03-01')).toBe('p03');
    expect(pickDefaultPeriodId(y, months, '2025-03-01')).toBe('p01');
  });
  it('returns null for missing periods', () => {
    expect(pickDefaultPeriodId(y, [], '2026-02-10')).toBeNull();
    expect(pickDefaultPeriodId(undefined, [], '2026-02-10')).toBeNull();
  });
});

describe('DateContext company switching and persistence', () => {
  const years = [fy('fy-2025', '2025-01-01', '2025-12-31'), fy('fy-2026', '2026-01-01', '2026-12-31'), fy('fy-2027', '2027-01-01', '2027-12-31')];
  const allPeriods = [per('p-2025-12', 'fy-2025', '2025-12-01', '2025-12-31'), per('p-2026-05', 'fy-2026', '2026-05-01', '2026-05-31')];
  beforeEach(() => localStorage.clear());

  it('selects period containing today for the current year, latest for past years and earliest for future years', async () => {
    routedFetch({ '/api/fiscal-years': () => json(years), '/api/monthly-close-periods': () => json(allPeriods) });
    render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
    fireEvent.click(screen.getByText('fy25'));
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('p-2025-12'));
    fireEvent.click(screen.getByText('fy27'));
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2027-01'));
  });

  it('handles a fiscal year without any periods and a company without fiscal years', async () => {
    routedFetch({ '/api/fiscal-years': () => json([]), '/api/monthly-close-periods': () => json([]) });
    render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
    expect(screen.getByTestId('year')).toHaveTextContent('none');
    expect(screen.getByTestId('period')).toHaveTextContent('none');
  });

  it('restores a valid saved period and ignores an invalid one', async () => {
    routedFetch({ '/api/fiscal-years': () => json(years), '/api/monthly-close-periods': () => json(allPeriods) });
    localStorage.setItem('eqfal_selectedPeriodId_c1', 'month:2026-03');
    const first = render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-03'));
    first.unmount();
    localStorage.setItem('eqfal_selectedPeriodId_c1', 'period-from-another-company');
    render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
    expect(localStorage.getItem('eqfal_selectedPeriodId_c1')).toBe('month:2026-07');
  });

  it('ignores a saved fiscal year that no longer exists', async () => {
    routedFetch({ '/api/fiscal-years': () => json(years), '/api/monthly-close-periods': () => json(allPeriods) });
    localStorage.setItem('eqfal_selectedFiscalYearId_c1', 'fy-deleted');
    render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('fy-2026'));
  });

  it('keeps all-period mode and selections isolated per company, and survives a remount (refresh)', async () => {
    routedFetch({ '/api/fiscal-years': () => json(years), '/api/monthly-close-periods': () => json(allPeriods) });
    const first = render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
    fireEvent.click(screen.getByText('all'));
    first.unmount();
    // refresh: same company keeps all-period mode
    const second = render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('all'));
    second.unmount();
    // another company never inherits it
    render(<DateContextProvider companyId="c2"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
  });

  it('does not expose the previous company context while the new company loads, and resets period mode', async () => {
    let resolveC2!: (r: Response) => void;
    let phase = 1;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/fiscal-years') return phase === 1 ? json(years) : new Promise<Response>(r => { resolveC2 = r; });
      return json(allPeriods);
    }));
    const { rerender } = render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('fy-2026'));
    fireEvent.click(screen.getByText('all'));
    phase = 2;
    rerender(<DateContextProvider companyId="c2"><StateProbe /></DateContextProvider>);
    expect(screen.getByTestId('company')).toHaveTextContent('c2');
    expect(screen.getByTestId('year')).toHaveTextContent('none');
    expect(screen.getByTestId('years')).toHaveTextContent('');
    expect(screen.getByTestId('period')).toHaveTextContent('none');
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    resolveC2(new Response(JSON.stringify([fy('c2-fy', '2026-01-01', '2026-12-31')])));
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('c2-fy'));
    expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07');
  });

  it('ignores an out-of-order fiscal-year response from the previous company', async () => {
    let resolveC1!: (r: Response) => void;
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/fiscal-years') {
        calls++;
        return calls === 1 ? new Promise<Response>(r => { resolveC1 = r; }) : json([fy('c2-fy', '2026-01-01', '2026-12-31')]);
      }
      return json([]);
    }));
    const { rerender } = render(<DateContextProvider companyId="c1"><StateProbe /></DateContextProvider>);
    rerender(<DateContextProvider companyId="c2"><StateProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('c2-fy'));
    resolveC1(new Response(JSON.stringify([fy('c1-fy', '2026-01-01', '2026-12-31')])));
    await new Promise(r => setTimeout(r, 30));
    expect(screen.getByTestId('years')).toHaveTextContent('c2-fy');
    expect(screen.getByTestId('year')).toHaveTextContent('c2-fy');
    expect(localStorage.getItem('eqfal_selectedPeriodId_c1')).toBeNull();
  });
});

describe('DateContext concurrency edge sequences', () => {
  const years = [fy('fy-2026', '2026-01-01', '2026-12-31'), fy('fy-2027', '2027-01-01', '2027-12-31')];
  beforeEach(() => localStorage.clear());

  const deferred = () => { let resolve!: (r: Response) => void; let reject!: (e: unknown) => void; const promise = new Promise<Response>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  const ErrProbe = () => { const c = useDateContext(); return <><StateProbe /><span data-testid="error">{c.error ?? 'none'}</span></>; };

  it('a rejected fiscal-year request of the previous company cannot set an error, state or loading flag after a switch', async () => {
    const c1 = deferred();
    let calls = 0;
    const c2Periods = deferred();
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/fiscal-years') { calls++; return calls === 1 ? c1.promise : json([fy('c2-fy', '2026-01-01', '2026-12-31')]); }
      return c2Periods.promise;
    }));
    const { rerender } = render(<DateContextProvider companyId="c1"><ErrProbe /></DateContextProvider>);
    rerender(<DateContextProvider companyId="c2"><ErrProbe /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('c2-fy'));
    expect(screen.getByTestId('loading')).toHaveTextContent('true'); // c2 periods still pending
    c1.reject(new Error('c1 failed late'));
    await new Promise(r => setTimeout(r, 30));
    expect(screen.getByTestId('error')).toHaveTextContent('none');
    expect(screen.getByTestId('loading')).toHaveTextContent('true'); // stale rejection did not flip loading off
    expect(screen.getByTestId('year')).toHaveTextContent('c2-fy');
    c2Periods.resolve(new Response(JSON.stringify([])));
    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
  });

  it('a late periods response of the previous company is ignored after a company switch', async () => {
    const oldPeriods = deferred();
    const c2Years = deferred();
    let fyCalls = 0;
    let periodCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/fiscal-years') { fyCalls++; return fyCalls === 1 ? json(years) : c2Years.promise; }
      periodCalls++;
      return periodCalls === 1 ? oldPeriods.promise : new Promise<Response>(() => {});
    }));
    const Periods = () => { const c = useDateContext(); return <span data-testid="ids">{c.availablePeriodsForSelectedYear.map(p => p.id).join(',')}</span>; };
    const { rerender } = render(<DateContextProvider companyId="c1"><StateProbe /><Periods /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('fy-2026'));
    rerender(<DateContextProvider companyId="c2"><StateProbe /><Periods /></DateContextProvider>);
    // c2 fiscal years still pending: the old company's periods arrive in the gap
    oldPeriods.resolve(new Response(JSON.stringify([per('old-company-period', 'fy-2026', '2026-03-01', '2026-03-31')])));
    await new Promise(r => setTimeout(r, 30));
    expect(screen.getByTestId('ids').textContent).not.toContain('old-company-period');
    expect(screen.getByTestId('year')).toHaveTextContent('none');
    c2Years.resolve(new Response(JSON.stringify([fy('c2-fy', '2026-01-01', '2026-12-31')])));
    await waitFor(() => expect(screen.getByTestId('year')).toHaveTextContent('c2-fy'));
    expect(screen.getByTestId('ids').textContent).not.toContain('old-company-period');
  });

  const switchProbe = () => <><StateProbe /><span data-testid="ids"><IdList /></span></>;
  const IdList = () => <>{useDateContext().availablePeriodsForSelectedYear.map(p => p.id).join(',')}</>;
  const setup = () => {
    const pending = deferred();
    let periodCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/fiscal-years') return json(years);
      periodCalls++;
      return periodCalls === 1 ? json([]) : pending.promise;
    }));
    return pending;
  };

  it('switching fiscal year then choosing All periods before the periods arrive keeps year, mode and storage consistent', async () => {
    const pending = setup();
    render(<DateContextProvider companyId="c1">{switchProbe()}</DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
    fireEvent.click(screen.getByText('fy27'));
    fireEvent.click(screen.getByText('all'));
    pending.resolve(new Response(JSON.stringify([per('p-2027-03', 'fy-2027', '2027-03-01', '2027-03-31')])));
    await waitFor(() => expect(screen.getByTestId('ids').textContent).toContain('p-2027-03'));
    expect(screen.getByTestId('year')).toHaveTextContent('fy-2027');
    expect(screen.getByTestId('period')).toHaveTextContent('all');
    expect(localStorage.getItem('eqfal_periodMode_c1')).toBe('all');
    expect(localStorage.getItem('eqfal_selectedPeriodId_c1')).toBeNull();
    expect(localStorage.getItem('eqfal_selectedFiscalYearId_c1')).toBe('fy-2027');
  });

  it('switching fiscal year then choosing a period of the OLD year is replaced by the new year default once periods arrive', async () => {
    const pending = setup();
    render(<DateContextProvider companyId="c1">{switchProbe()}</DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
    fireEvent.click(screen.getByText('fy27'));
    fireEvent.click(screen.getByText('mar')); // month:2026-03 belongs to FY 2026
    pending.resolve(new Response(JSON.stringify([])));
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2027-01'));
    expect(screen.getByTestId('year')).toHaveTextContent('fy-2027');
    expect(localStorage.getItem('eqfal_selectedPeriodId_c1')).toBe('month:2027-01');
  });

  it('keeps a period chosen for the new year while its periods were loading', async () => {
    const pending = setup();
    const Pick = () => { const c = useDateContext(); return <button onClick={() => c.onSelectPeriod('month:2027-05', 'specific')}>may27</button>; };
    render(<DateContextProvider companyId="c1">{switchProbe()}<Pick /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('period')).toHaveTextContent('month:2026-07'));
    fireEvent.click(screen.getByText('fy27'));
    fireEvent.click(screen.getByText('may27'));
    pending.resolve(new Response(JSON.stringify([])));
    await waitFor(() => expect(screen.getByTestId('ids').textContent).toContain('month:2027-12'));
    expect(screen.getByTestId('period')).toHaveTextContent('month:2027-05');
    expect(localStorage.getItem('eqfal_selectedPeriodId_c1')).toBe('month:2027-05');
  });

  it('generated month entries are clearly marked as not real monthly-close records', async () => {
    routedFetch({ '/api/fiscal-years': () => json(years), '/api/monthly-close-periods': () => json([per('real-1', 'fy-2026', '2026-02-01', '2026-02-28')]) });
    const Rows = () => <>{useDateContext().availablePeriodsForSelectedYear.map(p => <span key={p.id} data-testid={`row-${p.id}`}>{p.status}</span>)}</>;
    render(<DateContextProvider companyId="c1"><Rows /></DateContextProvider>);
    await waitFor(() => expect(screen.getByTestId('row-real-1')).toHaveTextContent('open'));
    expect(screen.getByTestId('row-month:2026-01')).toHaveTextContent('not_created');
    expect(isMonthOnlyPeriodId('month:2026-01')).toBe(true);
    expect(isMonthOnlyPeriodId('real-1')).toBe(false);
  });
});
