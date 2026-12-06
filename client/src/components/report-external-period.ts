import { ApiError } from '../api/apiError';
import { reportRequest, type ProfitBasis, type ReportKind, type ResolvedReportScope, type ScopeYear } from './accounting-report-scope';

/**
 * Acceptance fix #3 (Wave 02): explain the server's cut-over range refusals instead of a generic error.
 * Nothing here changes what the server accepts. It mirrors the existing guards only to choose a suggestion that the server would accept:
 * - EXTERNAL_PERIOD_REPORT_UNAVAILABLE (external-period-guard.ts assertStatementRange; trial balance, ledger, financial position, P&L,
 *   changes in equity): valid when `to >= D` and (`from` = the cut-over start, which activation pins to the fiscal-year start, or `from > D`).
 * - CASH_FLOW_EXTERNAL_PERIOD (assertCashFlowRange): valid only when `from > D`.
 * Both are HTTP 409 with `{ error, code, cutover_date }`.
 */
export const EXTERNAL_PERIOD_REPORT_CODE = 'EXTERNAL_PERIOD_REPORT_UNAVAILABLE';
export const CASH_FLOW_EXTERNAL_PERIOD_CODE = 'CASH_FLOW_EXTERNAL_PERIOD';

export type ExternalPeriodSuggestion =
  | { type: 'ytd' }
  | { type: 'month'; month: string }
  | { type: 'manual' }
  | { type: 'none' };

export interface ExternalPeriodNotice {
  kind: ReportKind;
  cashFlow: boolean;
  cutoverDate: string | null;
  suggestion: ExternalPeriodSuggestion;
}

export const isExternalPeriodError = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status === 409 && (error.code === EXTERNAL_PERIOD_REPORT_CODE || error.code === CASH_FLOW_EXTERNAL_PERIOD_CODE);

const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

/** Same acceptance rule as the server guards, for a fiscal year whose cut-over range starts on the fiscal-year start. */
export function rangeAccepted(cashFlow: boolean, year: ScopeYear, cutoverDate: string, from: string, to: string): boolean {
  if (cashFlow) return from > cutoverDate;
  return to >= cutoverDate && (from === year.start_date || from > cutoverDate);
}

const monthsOf = (year: ScopeYear): string[] => {
  const out: string[] = [];
  let [y, m] = year.start_date.slice(0, 7).split('-').map(Number) as [number, number];
  for (;;) {
    const month = `${y}-${String(m).padStart(2, '0')}-01`;
    if (month.slice(0, 7) > year.end_date.slice(0, 7)) break;
    out.push(month);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
};

const lastDay = (month: string) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${month.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/** First month of the fiscal year whose request (built by the same mapping the page uses) the server would accept, or null. */
export function firstAcceptedMonth(kind: ReportKind, year: ScopeYear, cutoverDate: string, basis: ProfitBasis, key = ''): string | null {
  const cashFlow = kind === 'cashFlow';
  for (const month of monthsOf(year)) {
    const start = month < year.start_date ? year.start_date : month;
    const end = lastDay(month) > year.end_date ? year.end_date : lastDay(month);
    const scope: Extract<ResolvedReportScope, { status: 'ready' }> = { status: 'ready', mode: 'month', year, periodStart: start, periodEnd: end, month, generated: false, key };
    const request = reportRequest(kind, scope, basis);
    const from = request.start ?? year.start_date;
    const to = request.end ?? request.asOf ?? end;
    if (rangeAccepted(cashFlow, year, cutoverDate, from, to)) return month.slice(0, 7);
  }
  return null;
}

/**
 * Build the notice for a refused report. `scope` is the global month/year scope when the page follows it (null for the manual form).
 * Year to date is recommended only for profit or loss in month mode when the year-to-date range would itself be accepted.
 */
export function externalPeriodNotice(
  error: ApiError,
  kind: ReportKind,
  scope: Extract<ResolvedReportScope, { status: 'ready' }> | null,
  basis: ProfitBasis,
): ExternalPeriodNotice {
  const cashFlow = error.code === CASH_FLOW_EXTERNAL_PERIOD_CODE;
  const raw = error.cutoverDate;
  const cutoverDate = isDate(raw) ? raw : null;
  let suggestion: ExternalPeriodSuggestion = { type: 'none' };
  if (cutoverDate && !scope) suggestion = { type: 'manual' };
  else if (cutoverDate && scope && scope.mode === 'month') {
    const ytd = kind === 'profitOrLoss' && basis === 'period'
      && rangeAccepted(false, scope.year, cutoverDate, scope.year.start_date, scope.periodEnd);
    if (ytd) suggestion = { type: 'ytd' };
    else {
      const month = firstAcceptedMonth(kind, scope.year, cutoverDate, basis, scope.key);
      if (month) suggestion = { type: 'month', month };
    }
  }
  return { kind, cashFlow, cutoverDate, suggestion };
}
