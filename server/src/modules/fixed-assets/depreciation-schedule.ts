import { PoolClient } from 'pg';

type QueryRunner = Pick<PoolClient, 'query'>;

/** Exact halalas of a non-negative money value; null when it is not one. */
export const cents = (x: unknown): bigint | null => {
  if (typeof x !== 'string' && typeof x !== 'number') return null;
  const m = /^(0|[1-9]\d{0,15})(?:\.(\d{1,2}))?$/.exec(String(x).trim());
  return m ? BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0')) : null;
};
/** Exact halalas of a database amount that may be negative. */
export const signedCents = (x: string): bigint => (x.startsWith('-') ? -cents(x.slice(1))! : cents(x)!);
export const money = (x: bigint): string => `${x < 0n ? '-' : ''}${(x < 0n ? -x : x) / 100n}.${String((x < 0n ? -x : x) % 100n).padStart(2, '0')}`;

export type ScheduleRow = { periodStart: string; periodEnd: string; openingNbv: string; amount: string; accumulated: string; closingNbv: string };
export type ScheduleBasis = { cost: string; residual: string; opening: string; life: number; start: string };
export type ApprovedEstimateChange = { effective_from: string; new_remaining_useful_life_months: number | null; new_residual_value: string | null };
export type EntryRow = { id: string; period_start: string; period_end: string; status: 'pending' | 'posted'; depreciation_amount: string; adjusted: string; fiscal_year_id: string | null };

export function nextMonth(date: string) { const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 10); }
export function monthEnd(start: string) { const d = new Date(`${start}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); }

export function buildStraightLineSchedule(costValue: string, residualValue: string, openingValue: string, life: number, start: string): ScheduleRow[] {
  const cost = cents(costValue)!, residual = cents(residualValue)!, opening = cents(openingValue)!, base = (cost - residual) / BigInt(life);
  let left = cost - residual - opening, acc = opening, nbv = cost - opening, period = start, periodsLeft = base === 0n ? 1n : BigInt(life) - opening / base;
  const rows: ScheduleRow[] = [];
  while (left > 0n) {
    const amount = periodsLeft <= 1n || base === 0n ? left : base;
    left -= amount; periodsLeft--; acc += amount;
    const closing = nbv - amount;
    rows.push({ periodStart: period, periodEnd: monthEnd(period), openingNbv: money(nbv), amount: money(amount), accumulated: money(acc), closingNbv: money(closing) });
    nbv = closing; period = nextMonth(period);
  }
  return rows;
}

/** Even depreciation of what is left over the remaining months, used from the effective date of an approved estimate change. */
export function buildProspectiveSchedule(openingNbv: string, residualValue: string, months: number, start: string, openingAccumulated: string): ScheduleRow[] | null {
  const nbv = cents(openingNbv)!, residual = cents(residualValue)!, acc0 = cents(openingAccumulated)!;
  if (months <= 0 || residual > nbv) return null;
  let left = nbv - residual, acc = acc0, current = nbv, period = start;
  const base = left / BigInt(months), rows: ScheduleRow[] = [];
  for (let i = 0; i < months; i++) {
    const amount = i === months - 1 ? left : base;
    left -= amount; acc += amount;
    const closing = current - amount;
    rows.push({ periodStart: period, periodEnd: monthEnd(period), openingNbv: money(current), amount: money(amount), accumulated: money(acc), closingNbv: money(closing) });
    current = closing; period = nextMonth(period);
  }
  return rows;
}

/** The schedule the system would have produced for this cost from the first day: the approval schedule, then every approved estimate change in order. */
export function replaySchedule(basis: ScheduleBasis, changes: ApprovedEstimateChange[]): ScheduleRow[] | null {
  let rows = buildStraightLineSchedule(basis.cost, basis.residual, basis.opening, basis.life, basis.start), residual = basis.residual;
  for (const change of [...changes].sort((a, b) => a.effective_from.localeCompare(b.effective_from))) {
    const kept = rows.filter((row) => row.periodEnd < change.effective_from);
    const accumulated = cents(basis.opening)! + kept.reduce((sum, row) => sum + cents(row.amount)!, 0n);
    residual = change.new_residual_value ?? residual;
    const months = change.new_remaining_useful_life_months ?? rows.filter((row) => row.periodStart >= change.effective_from).length;
    const nbv = cents(basis.cost)! - accumulated;
    if (nbv < 0n) return null;
    const rest = buildProspectiveSchedule(money(nbv), residual, months, change.effective_from, money(accumulated));
    if (!rest) return null;
    rows = [...kept, ...rest];
  }
  return rows;
}

/** Depreciation rows of an asset with the total of their posted corrections, locked for the caller. */
export async function loadEntries(client: QueryRunner, companyId: string, assetId: string): Promise<EntryRow[]> {
  return (await client.query<EntryRow>(
    `SELECT e.id,e.period_start::text,e.period_end::text,e.status,e.depreciation_amount::text,
            COALESCE((SELECT SUM(l.amount) FROM asset_depreciation_adjustment_lines l WHERE l.company_id=e.company_id AND l.depreciation_entry_id=e.id),0)::numeric(18,2)::text adjusted,
            (SELECT j.fiscal_year_id FROM journal_entries j WHERE j.id=e.journal_entry_id AND j.company_id=e.company_id) fiscal_year_id
       FROM asset_depreciation_entries e WHERE e.company_id=$1 AND e.asset_id=$2 ORDER BY e.period_start FOR UPDATE OF e`, [companyId, assetId])).rows;
}
export const effective = (row: EntryRow): bigint => cents(row.depreciation_amount)! + signedCents(row.adjusted);

export async function loadApprovedChanges(client: QueryRunner, companyId: string, assetId: string): Promise<ApprovedEstimateChange[]> {
  return (await client.query<ApprovedEstimateChange>(
    `SELECT effective_from::text,new_remaining_useful_life_months,new_residual_value::text FROM asset_estimate_changes
      WHERE company_id=$1 AND asset_id=$2 AND status='approved' ORDER BY asset_estimate_changes.effective_from`, [companyId, assetId])).rows;
}

export async function insertPendingRows(client: QueryRunner, companyId: string, assetId: string, rows: ScheduleRow[]) {
  for (const row of rows) {
    await client.query(
      `INSERT INTO asset_depreciation_entries(company_id,asset_id,period_start,period_end,opening_nbv,depreciation_amount,accumulated_depreciation,closing_nbv)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [companyId, assetId, row.periodStart, row.periodEnd, row.openingNbv, row.amount, row.accumulated, row.closingNbv]);
  }
}
/** Rows for months that can no longer be posted on their own date: nothing is charged on them directly, the amount comes with one linked adjustment entry. */
export async function insertZeroPostedRows(client: QueryRunner, companyId: string, assetId: string, rows: ScheduleRow[]): Promise<string[]> {
  const ids: string[] = [];
  for (const row of rows) {
    const opening = cents(row.accumulated)! - cents(row.amount)!;
    ids.push((await client.query<{ id: string }>(
      `INSERT INTO asset_depreciation_entries(company_id,asset_id,period_start,period_end,opening_nbv,depreciation_amount,accumulated_depreciation,closing_nbv,status)
       VALUES($1,$2,$3,$4,$5,0,$6,$5,'posted') RETURNING id`, [companyId, assetId, row.periodStart, row.periodEnd, row.openingNbv, money(opening)])).rows[0]!.id);
  }
  return ids;
}
export type RestorableAsset = { id: string; acquisition_cost: string; residual_value: string; opening_accumulated_depreciation: string; useful_life_months: number | null; depreciation_start_date: string | null };
/** The periods an asset still has after the last one it holds; null when what it holds is not what the schedule gives. */
export async function restoredSchedule(client: QueryRunner, companyId: string, asset: RestorableAsset): Promise<ScheduleRow[] | null> {
  if (!asset.useful_life_months || !asset.depreciation_start_date) return [];
  const existing = await loadEntries(client, companyId, asset.id), last = existing[existing.length - 1]?.period_end ?? '';
  const schedule = replaySchedule({ cost: asset.acquisition_cost, residual: asset.residual_value, opening: asset.opening_accumulated_depreciation, life: asset.useful_life_months, start: asset.depreciation_start_date }, await loadApprovedChanges(client, companyId, asset.id));
  const charged = existing.reduce((sum, x) => sum + effective(x), 0n), expected = schedule?.filter((x) => x.periodEnd <= last).reduce((sum, x) => sum + cents(x.amount)!, 0n);
  return schedule && charged === expected ? schedule.filter((x) => x.periodEnd > last) : null;
}
/** Re-states the running balances of future rows from what the ledger actually holds, keeping their amounts. */
export function runBalances(cost: bigint, accumulated: bigint, rows: Array<{ periodStart: string; periodEnd: string; amount: bigint }>): ScheduleRow[] {
  let acc = accumulated;
  return rows.map((row) => { const opening = cost - acc; acc += row.amount; return { periodStart: row.periodStart, periodEnd: row.periodEnd, openingNbv: money(opening), amount: money(row.amount), accumulated: money(acc), closingNbv: money(cost - acc) }; });
}
