import type { PoolClient } from 'pg';
import { assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';
import { nextDay } from '../vat/vat-ledger-integrity';

type Runner = Pick<PoolClient, 'query'>;

/**
 * The first date on or after `from` that can still take an entry: open fiscal year and month, kept in EQFAL, and, for an entry with VAT lines, no closed VAT period.
 * Null when there is none up to today.
 */
export async function firstOpenDate(client: Runner, companyId: string, from: string, vat = false): Promise<string | null> {
  const today = (await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today`)).rows[0]!.today;
  let date = from;
  for (let guard = 0; guard < 400 && date <= today; guard += 1) {
    const blocked = (await client.query<{ covered: boolean; until: string | null }>(
      `SELECT EXISTS(SELECT 1 FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date) covered,GREATEST(
         (SELECT MAX(end_date) FROM fiscal_years WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN start_date AND end_date),
         (SELECT MAX(period_end) FROM monthly_close_periods WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN period_start AND period_end),
         (SELECT MAX(to_date) FROM ledger_source_authority WHERE company_id=$1 AND status='active' AND $2::date BETWEEN from_date AND to_date),
         CASE WHEN $3::boolean THEN (SELECT MAX(period_end) FROM vat_periods WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN period_start AND period_end) END)::text until`, [companyId, date, vat])).rows[0]!;
    if (blocked.until) { date = nextDay(blocked.until); continue; }
    if (blocked.covered) return date;
    const next = (await client.query<{ d: string | null }>('SELECT MIN(start_date)::text d FROM fiscal_years WHERE company_id=$1 AND start_date>$2::date', [companyId, date])).rows[0]!.d;
    if (!next) return null;
    date = next;
  }
  return null;
}

/**
 * The date on which a settlement is posted again: the bank date, or the first open date when that month is closed and an earlier settlement of the same bank row was corrected.
 * Null = the bank date (the normal rule, which refuses a closed month, applies).
 */
export async function correctedPostingDate(client: Runner, companyId: string, bankTransactionId: string, bankDate: string): Promise<string | null> {
  const last = (await client.query<{ d: string | null }>('SELECT MAX(reversal_date)::text d FROM posted_source_corrections WHERE company_id=$1 AND bank_transaction_id=$2', [companyId, bankTransactionId])).rows[0]?.d ?? null;
  if (!last) return null;
  const open = await firstOpenDate(client, companyId, bankDate);
  return open && open > bankDate ? open : null;
}

/** Linking a bank row again: its own month must be open, unless an entry of that row was corrected; the new entry then takes the first open date. */
export async function assertBankRowWritable(client: PoolClient, companyId: string, bankTransactionId: string, bankDate: string): Promise<void> {
  await assertAccountingDateWritable(companyId, (await correctedPostingDate(client, companyId, bankTransactionId, bankDate)) ?? bankDate, client);
}
