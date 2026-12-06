import type { FinancialScope } from '../context/financialScope';

/**
 * Wave 02 / B3: maps the global financial scope (DateContext → financialScope) onto the EXISTING accounting report APIs.
 * Nothing here computes amounts; it only chooses the fiscal year and date parameters each report already accepts.
 *
 * Real date semantics of the existing endpoints (server/src/modules/accounting):
 * - trial-balance / general-ledger: sum (or running-sum) of posted lines with accounting_date in [start, end] of the fiscal year.
 *   There is no separate opening row, so a month-only range would drop the opening balance and earlier movements. To keep opening,
 *   running and closing balances, month mode requests the fiscal year to date: [fiscal-year start, selected period end].
 * - financial-position: balances as of `as_of_date` → the selected period end (fiscal-year end in all-periods mode).
 * - profit-or-loss: movements in [start, end] → the selected period, or fiscal year to date (cumulative basis).
 * - changes-in-equity / cash-flow: opening at `start`, movements in [start, end] → the selected period.
 * All-periods mode sends exactly what the legacy defaults sent for the whole fiscal year, so identical scopes give identical results.
 * Generated `month:` period ids are never sent: only fiscal_year_id and calendar dates are.
 */
export interface ScopeYear { id: string; name: string; start_date: string; end_date: string }
export type ReportKind = 'trial' | 'ledger' | 'financialPosition' | 'profitOrLoss' | 'changesInEquity' | 'cashFlow';
export type ProfitBasis = 'period' | 'ytd';

export type ResolvedReportScope =
  | { status: 'pending' | 'unavailable' }
  | {
      status: 'ready';
      mode: 'month' | 'year';
      year: ScopeYear;
      /** Selected period clamped to the fiscal-year boundaries (non-calendar years included). */
      periodStart: string;
      periodEnd: string;
      month: string | null;
      generated: boolean;
      key: string;
    };

const lastDayOfMonth = (month: string) => {
  const [y, m] = month.slice(0, 7).split('-').map(Number) as [number, number];
  const day = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month.slice(0, 7)}-${String(day).padStart(2, '0')}`;
};

export function resolveReportScope(scope: FinancialScope, years: ScopeYear[]): ResolvedReportScope {
  if (!scope.ready || !scope.fiscalYearId) return { status: 'pending' };
  // The fiscal year must be one the accounting API itself returned for the active company; otherwise show nothing.
  const year = years.find((y) => y.id === scope.fiscalYearId);
  if (!year) return { status: 'unavailable' };
  if (scope.mode === 'year') {
    return { status: 'ready', mode: 'year', year, periodStart: year.start_date, periodEnd: year.end_date, month: null, generated: false, key: scope.key };
  }
  const month = scope.month!;
  const start = month < year.start_date ? year.start_date : month;
  const monthEnd = lastDayOfMonth(month);
  const end = monthEnd > year.end_date ? year.end_date : monthEnd;
  if (start > end) return { status: 'unavailable' };
  return { status: 'ready', mode: 'month', year, periodStart: start, periodEnd: end, month, generated: scope.generated, key: scope.key };
}

export interface ReportRequest {
  /** Query string after the endpoint path, starting with `?`. */
  query: string;
  start?: string;
  end?: string;
  asOf?: string;
}

const q = (params: Record<string, string>) => `?${Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;

export function reportRequest(kind: ReportKind, scope: Extract<ResolvedReportScope, { status: 'ready' }>, basis: ProfitBasis = 'period'): ReportRequest {
  const fy = scope.year;
  const base = { fiscal_year_id: fy.id };
  if (kind === 'trial' || kind === 'ledger') {
    // All periods: unchanged legacy request (server defaults to the whole fiscal year).
    if (scope.mode === 'year') return { query: q(base), start: fy.start_date, end: fy.end_date };
    return { query: q({ ...base, start_date: fy.start_date, end_date: scope.periodEnd }), start: fy.start_date, end: scope.periodEnd };
  }
  if (kind === 'financialPosition') return { query: q({ ...base, as_of_date: scope.periodEnd }), asOf: scope.periodEnd };
  const start = kind === 'profitOrLoss' && basis === 'ytd' ? fy.start_date : scope.periodStart;
  return { query: q({ ...base, start_date: start, end_date: scope.periodEnd }), start, end: scope.periodEnd };
}
