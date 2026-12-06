import { useContext } from 'react';
import { DateContext, isMonthOnlyPeriodId, MONTH_PERIOD_PREFIX, type DateContextState, type FiscalYear } from './DateContext';

/**
 * Financial scope derived from the global DateContext (the only authority for company / fiscal year / period).
 * - mode 'month': a single calendar month (real monthly-close period or a generated `month:` entry).
 * - mode 'year': "all periods" of the selected fiscal year.
 * `month` is always the first day of the calendar month (YYYY-MM-01); a generated `month:` id is never exposed as an API id.
 */
export interface FinancialScope {
  mode: 'month' | 'year';
  fiscalYearId: string | null;
  fiscalYear: FiscalYear | null;
  /** YYYY-MM-01 in month mode, otherwise null. */
  month: string | null;
  /** Real monthly-close period id only; null for generated months and in year mode. */
  periodId: string | null;
  /** True when the month has no monthly-close record yet (UI-only `month:` entry). */
  generated: boolean;
  /** False while the context is loading or its year/period lists do not match yet (never request data then). */
  ready: boolean;
  /** Stable key that changes whenever the effective scope changes. */
  key: string;
}

export function deriveFinancialScope(ctx: DateContextState): FinancialScope {
  const fiscalYear = ctx.availableFiscalYears.find(y => y.id === ctx.selectedFiscalYearId) ?? null;
  const base = { fiscalYearId: fiscalYear?.id ?? null, fiscalYear };
  if (ctx.periodMode === 'all') {
    return { ...base, mode: 'year', month: null, periodId: null, generated: false, ready: !!fiscalYear, key: `${ctx.companyId}|${base.fiscalYearId}|year` };
  }
  const id = ctx.selectedPeriodId;
  const generated = isMonthOnlyPeriodId(id);
  let month: string | null = null;
  // Incomplete context: periods of the selected year are still loading, so a generated month could hide a real monthly-close record.
  if (id && fiscalYear && !ctx.isLoading) {
    // The selected id must be one of the periods actually offered for the selected fiscal year.
    const period = ctx.availablePeriodsForSelectedYear.find(p => p.id === id && p.fiscal_year_id === fiscalYear.id);
    if (period) {
      const candidate = `${period.period_start.slice(0, 7)}-01`;
      const withinYear = candidate.slice(0, 7) >= fiscalYear.start_date.slice(0, 7) && candidate.slice(0, 7) <= fiscalYear.end_date.slice(0, 7);
      // A generated id must agree with its own period entry and the fiscal-year boundaries.
      const consistent = !generated || `${MONTH_PERIOD_PREFIX}${candidate.slice(0, 7)}` === id;
      if (withinYear && consistent) month = candidate;
    }
  }
  const ready = !!fiscalYear && !!month && /^\d{4}-(0[1-9]|1[0-2])-01$/.test(month);
  return { ...base, mode: 'month', month: ready ? month : null, periodId: ready && !generated ? id : null, generated: ready && generated, ready, key: `${ctx.companyId}|${base.fiscalYearId}|${ready ? month : 'pending'}` };
}

/** Returns the scope, or null when rendered outside a DateContextProvider (legacy local controls are then used). */
export function useFinancialScope(): FinancialScope | null {
  const ctx = useContext(DateContext);
  return ctx ? deriveFinancialScope(ctx) : null;
}
