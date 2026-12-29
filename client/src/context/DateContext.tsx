import React, { createContext, useContext, useEffect, useMemo, useState, useCallback, useRef } from 'react';
import { operationalToday } from '../operational-date';

export interface FiscalYear {
  id: string;
  company_id: string;
  name: string;
  start_date: string; // ISO date
  end_date: string;   // ISO date
  status: string;
}

export interface Period {
  id: string;
  fiscal_year_id: string;
  period_start: string; // ISO date
  period_end: string;   // ISO date
  status: string;
}

export interface DateContextState {
  companyId: string;
  selectedFiscalYearId: string | null;
  availableFiscalYears: FiscalYear[];
  selectedPeriodId: string | null;
  availablePeriodsForSelectedYear: Period[];
  periodMode: 'all' | 'specific';
  isLoading: boolean;
  error: string | null;
  onSelectFiscalYear: (id: string) => Promise<void>;
  onSelectPeriod: (id: string, mode?: 'all' | 'specific') => void;
  loadFiscalYears: () => Promise<void>;
  loadPeriodsForYear: (fiscalYearId: string) => Promise<Period[]>;
}

/** Id prefix for calendar months of a fiscal year that have no monthly-close record yet (UI-only, never persisted to the backend). */
export const MONTH_PERIOD_PREFIX = 'month:';
export const isMonthOnlyPeriodId = (id: string | null | undefined): id is string =>
  typeof id === 'string' && id.startsWith(MONTH_PERIOD_PREFIX);

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Full calendar-month list for a fiscal year: the real monthly-close period when one exists,
 * otherwise a UI-only month entry clipped to the fiscal-year bounds.
 */
export function buildYearMonths(year: FiscalYear | undefined, realPeriods: Period[]): Period[] {
  if (!year) return realPeriods;
  const fyStart = year.start_date.slice(0, 10);
  const fyEnd = year.end_date.slice(0, 10);
  const byMonth = new Map(realPeriods.map(p => [p.period_start.slice(0, 7), p]));
  const months: Period[] = [];
  const cursor = new Date(`${fyStart.slice(0, 7)}-01T00:00:00Z`);
  while (isoDay(cursor) <= fyEnd && months.length < 24) {
    const key = isoDay(cursor).slice(0, 7);
    const real = byMonth.get(key);
    if (real) {
      months.push(real);
    } else {
      const monthStart = isoDay(cursor);
      const monthEnd = isoDay(new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0)));
      months.push({
        id: `${MONTH_PERIOD_PREFIX}${key}`,
        fiscal_year_id: year.id,
        period_start: monthStart < fyStart ? fyStart : monthStart,
        period_end: monthEnd > fyEnd ? fyEnd : monthEnd,
        status: 'not_created',
      });
    }
    cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
  }
  return months;
}

/**
 * Default period for a fiscal year (saved selections are validated by the caller):
 * current year -> period containing today (else the closest earlier one, else the first);
 * past year -> latest period; future year -> earliest period. Empty list -> null.
 */
export function pickDefaultPeriodId(year: FiscalYear | undefined, periods: Period[], today: string = operationalToday()): string | null {
  if (periods.length === 0) return null;
  const sorted = [...periods].sort((a, b) => a.period_start.localeCompare(b.period_start));
  const start = year?.start_date?.slice(0, 10);
  const end = year?.end_date?.slice(0, 10);
  if (start && today < start) return sorted[0].id;
  if (end && today > end) return sorted[sorted.length - 1].id;
  const containing = sorted.find(p => p.period_start.slice(0, 10) <= today && today <= p.period_end.slice(0, 10));
  if (containing) return containing.id;
  const earlier = sorted.filter(p => p.period_start.slice(0, 10) <= today);
  return (earlier.length > 0 ? earlier[earlier.length - 1] : sorted[0]).id;
}

export const DateContext = createContext<DateContextState | undefined>(undefined);

/** Same context, but null when no provider is mounted (screens that only use it for a default). */
export const useOptionalDateContext = () => useContext(DateContext);

export const useDateContext = () => {
  const context = useContext(DateContext);
  if (!context) {
    throw new Error('useDateContext must be used within DateContextProvider');
  }
  return context;
};

interface DateContextProviderProps {
  children: React.ReactNode;
  companyId: string;
}

export const DateContextProvider: React.FC<DateContextProviderProps> = ({ children, companyId }) => {
  const [selectedFiscalYearId, setSelectedFiscalYearId] = useState<string | null>(null);
  const [selectedPeriodId, setSelectedPeriodId] = useState<string | null>(null);
  const [periodMode, setPeriodMode] = useState<'all' | 'specific'>('specific');
  const [availableFiscalYears, setAvailableFiscalYears] = useState<FiscalYear[]>([]);
  const [realPeriodsForSelectedYear, setRealPeriodsForSelectedYear] = useState<Period[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // EQFAL-PERF-001: false from the first render until the fiscal year, its periods and the default period are all
  // resolved (also while another fiscal year is being selected). Consumers must not request data scoped by a
  // not-yet-resolved year/period, so it is folded into the exposed isLoading.
  const [settled, setSettled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const periodsRequest = useRef(0);
  const yearSelection = useRef(0);
  const yearsRequest = useRef(0);
  // Company whose state is currently held; lags companyId for one render after a switch so the old company's context is never exposed.
  const [scopeCompanyId, setScopeCompanyId] = useState(companyId);
  const periodModeRef = useRef<'all' | 'specific'>('specific');
  const selectedYearRef = useRef<string | null>(null);
  const selectedPeriodRef = useRef<string | null>(null);
  const availableFiscalYearsRef = useRef<FiscalYear[]>([]);
  availableFiscalYearsRef.current = availableFiscalYears;

  // localStorage key helpers
  const getStorageKey = (suffix: string) => `eqfal_${suffix}_${companyId}`;

  // Load fiscal years
  const loadFiscalYears = useCallback(async () => {
    const requestId = ++yearsRequest.current;
    try {
      setIsLoading(true);
      const response = await fetch('/api/fiscal-years');
      if (!response.ok) throw new Error('Failed to load fiscal years');
      const data = await response.json();
      const years = Array.isArray(data) ? data : data.fiscalYears || [];
      if (requestId === yearsRequest.current) setAvailableFiscalYears(years);
      return years;
    } catch (err) {
      if (requestId === yearsRequest.current) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        setError(message);
      }
      throw err;
    } finally {
      if (requestId === yearsRequest.current) setIsLoading(false);
    }
  }, []);

  // Load periods for a specific fiscal year
  const loadPeriodsForYear = useCallback(async (fiscalYearId: string) => {
    const requestId = ++periodsRequest.current;
    setIsLoading(true);
    try {
      const response = await fetch('/api/monthly-close-periods');
      if (!response.ok) throw new Error('Failed to load periods');
      const data = await response.json();
      const allPeriods = Array.isArray(data) ? data : data.periods || [];
      const yearPeriods: Period[] = allPeriods.filter((p: Period) => p.fiscal_year_id === fiscalYearId);
      if (requestId === periodsRequest.current) setRealPeriodsForSelectedYear(yearPeriods);
      return yearPeriods;
    } catch (err) {
      if (requestId === periodsRequest.current) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        setError(message);
      }
      throw err;
    } finally {
      if (requestId === periodsRequest.current) setIsLoading(false);
    }
  }, []);

  // Expose all calendar months of the selected year; months without a monthly-close record are UI-only entries.
  // Derived (not state + effect) so it can never lag one render behind the data it is built from.
  const availablePeriodsForSelectedYear = useMemo<Period[]>(() => {
    const year = availableFiscalYears.find(y => y.id === selectedFiscalYearId);
    return year && typeof year.start_date === 'string' && typeof year.end_date === 'string' && realPeriodsForSelectedYear.every(p => p.fiscal_year_id === year.id)
      ? buildYearMonths(year, realPeriodsForSelectedYear)
      : realPeriodsForSelectedYear;
  }, [availableFiscalYears, selectedFiscalYearId, realPeriodsForSelectedYear]);

  // Determine default fiscal year using approval logic
  const determineDefaultFiscalYear = useCallback((years: FiscalYear[]): FiscalYear | null => {
    if (years.length === 0) return null;

    // Check persisted value first
    const persistedId = localStorage.getItem(getStorageKey('selectedFiscalYearId'));
    if (persistedId) {
      const persisted = years.find(y => y.id === persistedId);
      if (persisted) return persisted;
    }

    // Find fiscal year containing today
    const today = operationalToday();
    const current = years.find(y => y.start_date?.slice(0, 10) <= today && today <= y.end_date?.slice(0, 10));
    if (current) return current;

    // Find most recent by start_date
    return years.reduce((latest, current) =>
      current.start_date > latest.start_date ? current : latest
    );
  }, [companyId]);

  // Initialize fiscal years and selected year on mount or companyId change
  useEffect(() => {
    const selectionId = ++yearSelection.current;
    // Invalidate every in-flight request of the previous company
    yearsRequest.current++;
    periodsRequest.current++;
    selectedYearRef.current = null;
    selectedPeriodRef.current = null;
    // Clear the previous company's date state before fetching the new company's data
    setAvailableFiscalYears([]);
    setSelectedFiscalYearId(null);
    setRealPeriodsForSelectedYear([]);
    setSelectedPeriodId(null);
    setPeriodMode('specific');
    periodModeRef.current = 'specific';
    setError(null);
    setScopeCompanyId(companyId);
    setSettled(false);
    const initialize = async () => {
      try {
        const years = await loadFiscalYears();
        if (selectionId !== yearSelection.current) return;
        const defaultYear = determineDefaultFiscalYear(years);
        if (defaultYear) {
          setSelectedFiscalYearId(defaultYear.id);
          selectedYearRef.current = defaultYear.id;
          const periods = await loadPeriodsForYear(defaultYear.id);
          if (selectionId !== yearSelection.current) return;

          // Restore only a valid saved selection; otherwise use the standard default
          const persistedPeriodId = localStorage.getItem(getStorageKey('periodMode')) === 'all' ? null : localStorage.getItem(getStorageKey('selectedPeriodId'));
          const periodMode = (localStorage.getItem(getStorageKey('periodMode')) === 'all' ? 'all' : 'specific') as 'all' | 'specific';
          periodModeRef.current = periodMode;
          setPeriodMode(periodMode);

          if (periodMode === 'specific') {
            const candidates = buildYearMonths(defaultYear, periods);
            const defaultPeriodId = persistedPeriodId && candidates.some(period => period.id === persistedPeriodId)
              ? persistedPeriodId
              : pickDefaultPeriodId(defaultYear, candidates);
            setSelectedPeriodId(defaultPeriodId);
            selectedPeriodRef.current = defaultPeriodId;
            if (defaultPeriodId) localStorage.setItem(getStorageKey('selectedPeriodId'), defaultPeriodId);
            else localStorage.removeItem(getStorageKey('selectedPeriodId'));
          }
        }
      } catch (err) {
        console.error('Failed to initialize DateContext:', err);
      } finally {
        if (selectionId === yearSelection.current) setSettled(true);
      }
    };

    void initialize();
    return () => { yearSelection.current++; };
  }, [companyId, loadFiscalYears, loadPeriodsForYear, determineDefaultFiscalYear]);

  // Handle fiscal year change
  const onSelectFiscalYear = useCallback(async (id: string) => {
    const selectionId = ++yearSelection.current;
    // Clear the prior period immediately so reports cannot keep using another year's period
    // while the newly selected year's periods are loading.
    setRealPeriodsForSelectedYear([]);
    setSelectedPeriodId(null);
    selectedPeriodRef.current = null;
    setSelectedFiscalYearId(id);
    selectedYearRef.current = id;
    localStorage.setItem(getStorageKey('selectedFiscalYearId'), id);

    let periods: Period[];
    try {
      periods = await loadPeriodsForYear(id);
    } catch (err) {
      if (selectedYearRef.current !== id) return; // superseded: nothing to report
      throw err;
    }
    // A newer fiscal-year choice (or a company switch) owns the state now.
    if (selectedYearRef.current !== id) return;
    if (periodModeRef.current !== 'specific') return;
    const year = availableFiscalYearsRef.current.find(y => y.id === id);
    const candidates = year && typeof year.start_date === 'string' && typeof year.end_date === 'string' ? buildYearMonths(year, periods) : periods;
    // Default only when nothing else was chosen meanwhile, or when the choice made meanwhile belongs to another year.
    const untouched = selectionId === yearSelection.current;
    const chosen = selectedPeriodRef.current;
    if (untouched || (chosen && !candidates.some(p => p.id === chosen))) {
      const nextId = pickDefaultPeriodId(year, candidates);
      setSelectedPeriodId(nextId);
      selectedPeriodRef.current = nextId;
      if (nextId) localStorage.setItem(getStorageKey('selectedPeriodId'), nextId);
      else localStorage.removeItem(getStorageKey('selectedPeriodId'));
    }
  }, [loadPeriodsForYear, companyId]);

  // Handle period change
  const onSelectPeriod = useCallback((id: string, mode: 'all' | 'specific' = 'specific') => {
    yearSelection.current++;
    if (mode === 'all') {
      periodModeRef.current = 'all';
      setPeriodMode('all');
      setSelectedPeriodId(null);
      selectedPeriodRef.current = null;
      localStorage.setItem(getStorageKey('periodMode'), 'all');
      localStorage.removeItem(getStorageKey('selectedPeriodId'));
    } else {
      periodModeRef.current = 'specific';
      setPeriodMode('specific');
      setSelectedPeriodId(id);
      selectedPeriodRef.current = id;
      localStorage.setItem(getStorageKey('periodMode'), 'specific');
      localStorage.setItem(getStorageKey('selectedPeriodId'), id);
    }
  }, [companyId]);

  // During the render right after a company switch the previous company's state is hidden.
  const staleScope = scopeCompanyId !== companyId;
  const value: DateContextState = {
    companyId,
    selectedFiscalYearId: staleScope ? null : selectedFiscalYearId,
    availableFiscalYears: staleScope ? [] : availableFiscalYears,
    selectedPeriodId: staleScope ? null : selectedPeriodId,
    availablePeriodsForSelectedYear: staleScope ? [] : availablePeriodsForSelectedYear,
    periodMode: staleScope ? 'specific' : periodMode,
    isLoading: staleScope ? true : isLoading || !settled,
    error,
    onSelectFiscalYear,
    onSelectPeriod,
    loadFiscalYears,
    loadPeriodsForYear,
  };

  return <DateContext.Provider value={value}>{children}</DateContext.Provider>;
};
