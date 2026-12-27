import { PoolClient } from 'pg';

/**
 * EQFAL-CUSTODY-003: the custody balance must be sufficient on every accounting date from the movement date on, not only today (migration 149 enforces the same
 * rule in the database). Dates are the journal dates: payment_date, document_date (legacy allocation), bank transaction date (funding, return), reversal_date.
 * Callers hold the custody row lock (FOR UPDATE).
 */
export const CUSTODY_HISTORICAL_BALANCE_CODE = 'CUSTODY_HISTORICAL_BALANCE_INSUFFICIENT';
export const CUSTODY_DOCUMENT_DATE_REQUIRED_CODE = 'CUSTODY_ALLOCATION_DOCUMENT_DATE_REQUIRED';

export type CustodyMovementKind = 'payment' | 'allocation' | 'return';

/** Returns null when the movement keeps every date non-negative, otherwise a message naming the date, the lowest available amount and the amount needed. */
export async function custodyHistoricalShortfall(
  db: Pick<PoolClient, 'query'>, custodyId: string, companyId: string, date: string, amountCents: bigint,
): Promise<string | null> {
  const row = (await db.query<{ available: string }>(
    'SELECT (custody_min_balance_from($1,$2,$3::date))::text available', [custodyId, companyId, date])).rows[0]!;
  const [w = '0', f = ''] = row.available.replace('-', '').split('.');
  const abs = BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
  const availableCents = row.available.startsWith('-') ? -abs : abs;
  if (availableCents >= amountCents) return null;
  const fmt = (v: bigint) => `${v < 0n ? '-' : ''}${(v < 0n ? -v : v) / 100n}.${((v < 0n ? -v : v) % 100n).toString().padStart(2, '0')}`;
  return `The custody balance would be negative on ${date} or on a later date (lowest available ${fmt(availableCents)}, needed ${fmt(amountCents)}); use a date on or after the date the funds are released`;
}
