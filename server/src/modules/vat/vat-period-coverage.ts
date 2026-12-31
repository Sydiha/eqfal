import type { Pool, PoolClient } from 'pg';
import { loadVatSegments, nextDay, segmentAt, VatSegment } from './vat-ledger-integrity';

/**
 * G-05: every VAT-registered day belongs to one tax period, whether or not the period crosses a fiscal year. A period is a calendar month or quarter (the approved filing
 * frequency), shortened only by the registration window, a change of the filing data, or days whose books are kept outside EQFAL (an active cut-over range, or the days
 * before the company's first fiscal year here): the return of such a quarter also holds figures from outside, so EQFAL covers its own part of it.
 */
type QueryRunner = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
export interface PeriodBounds { start: string; end: string }

export function calendarPeriod(date: string, frequency: 'monthly' | 'quarterly'): PeriodBounds {
  const year = Number(date.slice(0, 4)), month = Number(date.slice(5, 7)) - 1, size = frequency === 'monthly' ? 1 : 3, first = Math.floor(month / size) * size;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { start: iso(new Date(Date.UTC(year, first, 1))), end: iso(new Date(Date.UTC(year, first + size, 0))) };
}
const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string | null) => (b !== null && b < a ? b : a);

/** The only tax period that may contain this day; null when the company is not registered on it or its filing frequency is not recorded. */
export function expectedVatPeriod(segments: readonly VatSegment[], date: string, cutover: PeriodBounds | null = null, booksStart: string | null = null): PeriodBounds | null {
  const segment = segmentAt(segments, date);
  if (!segment?.frequency || (booksStart !== null && date < booksStart) || (cutover && date >= cutover.start && date <= cutover.end)) return null;
  const natural = calendarPeriod(date, segment.frequency);
  const start = later(later(natural.start, segment.from), booksStart ?? natural.start), end = earlier(natural.end, segment.to);
  if (!cutover) return { start, end };
  return { start: cutover.end < date ? later(start, nextDay(cutover.end)) : start, end: cutover.start > date && cutover.start <= end ? new Date(Date.parse(`${cutover.start}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : end };
}

export async function activeCutover(db: QueryRunner, companyId: string): Promise<PeriodBounds | null> {
  return (await db.query<PeriodBounds>(`SELECT from_date::text "start",to_date::text "end" FROM ledger_source_authority WHERE company_id=$1 AND status='active' ORDER BY to_date DESC LIMIT 1`, [companyId])).rows[0] ?? null;
}

export async function firstBooksDay(db: QueryRunner, companyId: string): Promise<string | null> {
  return (await db.query<{ start: string | null }>('SELECT MIN(start_date)::text "start" FROM fiscal_years WHERE company_id=$1', [companyId])).rows[0]?.start ?? null;
}

export interface VatCoverage {
  /** Periods that contain registered days of the range and do not exist yet. */
  missing: PeriodBounds[];
  /** Periods that exist and touch the range, but are open or have no filed return. */
  incomplete: Array<PeriodBounds & { id: string; status: 'open' | 'closed'; return_status: string | null }>;
}

/** Null when the company has no VAT-registered day in the range. */
export async function loadVatCoverage(db: QueryRunner, companyId: string, start: string, end: string): Promise<VatCoverage | null> {
  const segments = await loadVatSegments(db, companyId), cutover = await activeCutover(db, companyId), booksStart = await firstBooksDay(db, companyId);
  const windows = segments.map((s) => ({ start: later(s.from, start), end: earlier(end, s.to), known: Boolean(s.frequency) })).filter((w) => w.start <= w.end);
  if (!windows.length) return null;
  const periods = (await db.query<PeriodBounds & { id: string; status: 'open' | 'closed'; return_status: string | null }>(
    `SELECT p.id,p.period_start::text "start",p.period_end::text "end",p.status,r.status return_status FROM vat_periods p LEFT JOIN vat_returns r ON r.vat_period_id=p.id AND r.company_id=p.company_id
      WHERE p.company_id=$1 AND p.period_start<=$3::date AND p.period_end>=$2::date ORDER BY p.period_start`, [companyId, start, end])).rows;
  const missing: PeriodBounds[] = [];
  for (const window of windows) {
    let cursor = window.start;
    while (cursor <= window.end) {
      if (cutover && cursor >= cutover.start && cursor <= cutover.end) { cursor = nextDay(cutover.end); continue; }
      const covering = periods.find((p) => p.start <= cursor && p.end >= cursor);
      if (covering) { cursor = nextDay(covering.end); continue; }
      const expected = expectedVatPeriod(segments, cursor, cutover, booksStart) ?? { start: cursor, end: window.end };
      if (!missing.some((m) => m.start === expected.start && m.end === expected.end)) missing.push(expected);
      const next = periods.find((p) => p.start > cursor && p.start <= expected.end);
      cursor = next ? next.start : nextDay(expected.end);
    }
  }
  return { missing, incomplete: periods.filter((p) => p.status !== 'closed' || p.return_status !== 'filed') };
}
export const periodList = (periods: readonly PeriodBounds[]) => periods.map((p) => `${p.start}..${p.end}`).join(',');
