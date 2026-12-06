import type { FinancialScope } from './financialScope';

export interface VatPeriodRange { id: string; period_start: string; period_end: string }

export type VatMatch =
  | { kind: 'year' }                                   // "all periods": nothing to match, manual selection stays
  | { kind: 'pending' }                                // global scope not ready: never guess
  | { kind: 'match'; id: string }                      // exactly one VAT period fully contains the month
  | { kind: 'none'; month: string }                    // no VAT period fully contains the month
  | { kind: 'ambiguous'; month: string; ids: string[] };

const lastDay = (month: string) => {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0));
  return d.toISOString().slice(0, 10);
};

/**
 * Date-based match between the global month and VAT periods (monthly, quarterly or any range).
 * A VAT period matches only when it fully contains the calendar month (start <= first day and end >= last day).
 * Ids of the global period and of VAT periods are different id spaces and are never compared.
 */
export function matchVatPeriod(scope: FinancialScope | null, periods: VatPeriodRange[]): VatMatch {
  if (!scope) return { kind: 'pending' };
  if (scope.mode === 'year') return { kind: 'year' };
  if (!scope.ready || !scope.month) return { kind: 'pending' };
  const start = scope.month, end = lastDay(scope.month);
  const hits = periods.filter(p => p.period_start.slice(0, 10) <= start && p.period_end.slice(0, 10) >= end);
  if (hits.length === 1) return { kind: 'match', id: hits[0]!.id };
  if (hits.length === 0) return { kind: 'none', month: scope.month };
  return { kind: 'ambiguous', month: scope.month, ids: hits.map(p => p.id) };
}
