import { lineAssetCost } from '../invoices/purchase-lines';
import { Pool, PoolClient } from 'pg';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';
import { linkRestatements, RequiredRestatement } from '../accounting/asset-disposal-posting';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { AssetNotFoundError, assertRetainedEarningsAccount, postDepreciationAdjustment } from './asset-disposal.service';
import { assetLedgerReconciliation } from './asset-ledger-reconciliation';
import { AssetRuleError } from './asset-rule-error';
import { cents, effective, EntryRow, insertPendingRows, insertZeroPostedRows, loadApprovedChanges, loadEntries, money, replaySchedule, runBalances, ScheduleRow, signedCents } from './depreciation-schedule';
import { documentAssetCost } from './document-asset-cost';

/**
 * Correction of the registered cost of an approved asset (IAS 16 with IAS 8). The general ledger is validated FIRST: the register is only moved to a cost the ledger already
 * carries. Depreciation charged on the wrong cost is corrected by journals, year by year; the original rows and journals stay as they are, and future rows follow the right cost.
 *
 * The same correction covers a useful life, residual value or depreciation start that was WRONG WHEN IT WAS ENTERED (a prior-period error, IAS 8.41-42): every past period is recomputed.
 * New information about an asset is a change in estimate (IAS 8.36): it only changes the coming periods and belongs to `asset-estimate-change.router.ts`. The evidence that the
 * information already existed is therefore mandatory, and is kept with the correction.
 */
export type EstimateFigures = { life: number | null; residual: string | null; start: string | null };
export type CostCorrectionInput = { newCost: string | null; estimates: EstimateFigures; evidence: string | null; reason: string; accountingDate: string; materiality: 'not_material' | 'material' | null; basis: string | null; retainedAccountId: string | null; restatementIds: string[] };
type AssetRow = {
  id: string; asset_number: string; placed_in_service_date: string | null; policy_life: number | null; zero_residual: boolean; status: string; source_type: 'document' | 'manual_opening' | 'invoice_line'; source_document_id: string | null; source_invoice_line_id: string | null; acquisition_cost: string; opening_accumulated_depreciation: string; residual_value: string;
  useful_life_months: number | null; depreciation_start_date: string | null; asset_account_id: string | null; accumulated_account_id: string | null; expense_account_id: string | null;
};
type Year = { id: string; name: string; start_date: string; end_date: string; status: string };
type Estimates = { life: number; residual: string; start: string };
/** `added`: a period the register never had, because the life or the start was wrong. */
type Part = { entry: EntryRow; delta: bigint; year: Year; added?: ScheduleRow };
type Plan = { asset: AssetRow; newCost: bigint; estimates: Estimates | null; parts: Part[]; pending: ReturnType<typeof runBalances>; accumulatedBefore: bigint; accumulatedAfter: bigint; prior: bigint; required: RequiredRestatement[]; evidence: Record<string, unknown>; basis: 'replay' | 'proportional' };
const rule = (code: string, message: string, details?: Record<string, unknown>) => new AssetRuleError(409, code, message, details);
const invalid = (message: string) => new AssetRuleError(400, 'ASSET_COST_CORRECTION_INVALID', message);

export class AssetCostCorrectionService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}

  /** The ledger must already carry the new cost. A gross purchase journal is a VAT error of the ledger, and is refused here instead of being hidden in the register. */
  private async ledgerEvidence(client: PoolClient, companyId: string, asset: AssetRow, newCost: bigint): Promise<Record<string, unknown>> {
    if (asset.source_type === 'invoice_line' && asset.source_invoice_line_id) {
      // The cost follows the invoice line and its credit and debit notes; every entry behind it must be posted.
      const line = await lineAssetCost(client, companyId, asset.source_invoice_line_id);
      if (!line) throw new AssetNotFoundError();
      if (cents(line.cost) !== newCost) throw rule('ASSET_COST_POLICY_MISMATCH', 'The new cost must be the cost of the invoice line after its credit and debit notes', { expected_cost: line.cost });
      const journals = (await client.query<{ id: string; status: string }>(
        `SELECT j.id,j.status FROM journal_entries j WHERE j.company_id=$1 AND j.status<>'voided' AND ((j.source_type='obligation' AND j.source_id IN (SELECT o.id FROM obligations o WHERE o.company_id=$1 AND o.invoice_id=$2))
            OR (j.source_type='invoice_adjustment' AND j.source_id IN (SELECT a.id FROM invoice_adjustments a JOIN invoice_adjustment_lines l ON l.adjustment_id=a.id AND l.company_id=a.company_id WHERE a.company_id=$1 AND a.status='approved' AND l.invoice_line_id=$3)))`,
        [companyId, line.invoice_id, line.line_id])).rows;
      if (!journals.length || journals.some((j) => j.status !== 'posted')) throw rule('ASSET_COST_LEDGER_DIFFERS', 'Post the entries of the invoice and its notes first, the register must not be changed alone');
      return { basis: 'invoice_line', invoice_id: line.invoice_id, invoice_line_id: line.line_id, ledger_cost: line.cost, journal_ids: journals.map((j) => j.id) };
    }
    if (asset.source_type === 'document' && asset.source_document_id) {
      const document = (await client.query<{ id: string; total_amount: string; document_date: string }>('SELECT id,total_amount::text,document_date::text FROM documents WHERE id=$1 AND company_id=$2', [asset.source_document_id, companyId])).rows[0];
      if (!document) throw new AssetNotFoundError();
      const policy = await documentAssetCost(client, companyId, document);
      if (cents(policy.cost) !== newCost) throw rule('ASSET_COST_POLICY_MISMATCH', 'The new cost must be the document total without its recoverable VAT', { expected_cost: policy.cost });
      const posted = (await client.query<{ net: string; journals: string[] }>(
        `SELECT COALESCE(SUM(l.debit-l.credit),0)::numeric(18,2)::text net,COALESCE(ARRAY_AGG(DISTINCT j.id::text),'{}') journals FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
          WHERE j.company_id=$1 AND j.status='posted' AND l.account_id=$3 AND (
            (j.source_type='obligation' AND j.source_id IN (SELECT o.id FROM obligations o WHERE o.company_id=$1 AND o.corrected_on IS NULL AND (o.document_id=$2 OR o.invoice_id IN (SELECT il.invoice_id FROM invoice_source_links il WHERE il.company_id=$1 AND il.document_id=$2))))
            OR (j.source_type='document_settlement' AND j.source_id IN (SELECT s.id FROM document_settlements s WHERE s.company_id=$1 AND s.document_id=$2))
            OR (j.source_type='vat_correction' AND j.source_id IN (SELECT v.id FROM vat_corrections v WHERE v.company_id=$1 AND NOT EXISTS(SELECT 1 FROM posted_source_corrections k WHERE k.company_id=$1 AND k.source_type='vat_correction' AND k.source_id=v.id) AND (v.document_id=$2 OR v.invoice_id IN (SELECT il.invoice_id FROM invoice_source_links il WHERE il.company_id=$1 AND il.document_id=$2))))
            OR (j.source_type='custody_allocation' AND j.source_id IN (SELECT a.id FROM custody_document_allocations a WHERE a.company_id=$1 AND a.document_id=$2)))`, [companyId, asset.source_document_id, asset.asset_account_id])).rows[0]!;
      if (posted.journals.length) {
        if (signedCents(posted.net) !== newCost) {
          throw rule('ASSET_COST_LEDGER_DIFFERS', 'The purchase journals carry a different asset cost in the general ledger; correct the ledger first, the register must not be changed alone', { ledger_cost: posted.net, expected_cost: policy.cost });
        }
        return { basis: 'document_journals', document_id: asset.source_document_id, ledger_cost: posted.net, journal_ids: posted.journals, vat: policy };
      }
    }
    const account = (await assetLedgerReconciliation(client, companyId)).accounts.find((x) => x.account_id === asset.asset_account_id && x.side === 'cost');
    if (!account) throw rule('ASSET_ACCOUNTS_INCOMPLETE', 'The asset category accounts are incomplete');
    const size = (x: bigint) => (x < 0n ? -x : x), change = newCost - cents(asset.acquisition_cost)!, before = signedCents(account.difference), after = before - change;
    // The whole change must close an existing difference, on an account that carries at least this asset. A document asset without its own purchase journal must reconcile the account completely.
    const supported = size(before) - size(after) === size(change) && signedCents(account.ledger) >= newCost && (asset.source_type !== 'document' || after === 0n);
    if (!supported) {
      throw rule('ASSET_COST_LEDGER_DIFFERS', 'The general ledger does not support this cost: post or correct the purchase journal first, the register must not be changed alone', { account_code: account.code, register: account.register, ledger: account.ledger, difference_before: money(before), difference_after: money(after) });
    }
    return { basis: 'account_balance', account_id: account.account_id, account_code: account.code, register_before: account.register, ledger: account.ledger, difference_before: money(before), difference_after: money(after) };
  }

  private async plan(client: PoolClient, companyId: string, assetId: string, newCostText: string | null, figures: EstimateFigures, accountingDate: string | null): Promise<Plan> {
    const asset = (await client.query<AssetRow>(
      `SELECT a.id,a.asset_number,a.placed_in_service_date::text,CASE WHEN p.useful_life_mode='fixed' THEN p.useful_life_months END policy_life,COALESCE(p.residual_value_policy='zero',FALSE) zero_residual,a.status,a.source_type,a.source_document_id,a.source_invoice_line_id,a.acquisition_cost::text,a.opening_accumulated_depreciation::text,a.residual_value::text,a.useful_life_months,a.depreciation_start_date::text,
              COALESCE(p.asset_account_id,c.asset_account_id) asset_account_id,COALESCE(p.accumulated_depreciation_account_id,c.accumulated_depreciation_account_id) accumulated_account_id,COALESCE(p.depreciation_expense_account_id,c.depreciation_expense_account_id) expense_account_id
         FROM fixed_assets a JOIN asset_categories c ON c.id=a.asset_category_id AND c.company_id=a.company_id LEFT JOIN asset_category_depreciation_policies p ON p.id=a.depreciation_policy_version_id AND p.company_id=a.company_id
        WHERE a.id=$1 AND a.company_id=$2 FOR UPDATE OF a`, [assetId, companyId])).rows[0];
    if (!asset) throw new AssetNotFoundError();
    if (asset.status !== 'active' && asset.status !== 'fully_depreciated') throw rule('ASSET_COST_CORRECTION_STATUS', 'Only an approved asset still in the register can be corrected; a draft is simply edited');
    const oldCost = cents(asset.acquisition_cost)!, newCost = newCostText === null ? oldCost : cents(newCostText)!, opening = cents(asset.opening_accumulated_depreciation)!;
    const estimates = this.estimates(asset, figures);
    if (newCost <= 0n || (newCost === oldCost && !estimates)) throw invalid('Enter a different, positive cost, or a different life, residual value or start date');
    if ((await client.query(
      `SELECT 1 FROM journal_entries j JOIN asset_depreciation_entries e ON e.id=j.source_id AND e.company_id=j.company_id WHERE j.company_id=$1 AND j.source_type='asset_depreciation' AND j.status='draft' AND e.asset_id=$2 LIMIT 1`, [companyId, assetId])).rowCount) {
      throw rule('ASSET_DEPRECIATION_DRAFT_EXISTS', 'A draft depreciation journal exists for this asset; post it or delete it first');
    }
    const evidence = newCost === oldCost ? { basis: 'cost_unchanged' } : await this.ledgerEvidence(client, companyId, asset, newCost);

    const entries = await loadEntries(client, companyId, assetId), changes = await loadApprovedChanges(client, companyId, assetId);
    const residual = [...changes].reverse().find((x) => x.new_residual_value !== null)?.new_residual_value ?? estimates?.residual ?? asset.residual_value;
    if (estimates && changes.some((x) => x.effective_from <= estimates.start)) throw rule('ASSET_ESTIMATE_ERROR_BEFORE_CHANGE', 'An approved change in estimate takes effect before this start date, so it already replaces these figures');
    if (cents(residual)! > newCost || opening > newCost - cents(residual)!) throw invalid('The new cost is below the residual value plus the opening accumulated depreciation');
    let target = new Map<string, bigint>(), basis: Plan['basis'] = 'replay', missing: ScheduleRow[] = [];
    if (estimates || (asset.useful_life_months && asset.depreciation_start_date && entries.length)) {
      const shared = { residual: asset.residual_value, opening: asset.opening_accumulated_depreciation, life: asset.useful_life_months!, start: asset.depreciation_start_date! };
      const before = replaySchedule({ ...shared, cost: asset.acquisition_cost }, changes), after = replaySchedule({ ...shared, ...(estimates ? { residual: estimates.residual, life: estimates.life, start: estimates.start } : {}), cost: money(newCost) }, changes);
      const amounts = (rows: ScheduleRow[]) => new Map(rows.map((row) => [row.periodEnd, cents(row.amount)!])), held = new Set(entries.map((x) => x.period_end));
      const was = before && amounts(before), now = after && amounts(after);
      const same = was && before.every((row) => held.has(row.periodEnd)) && entries.every((x) => (was.get(x.period_end) ?? 0n) === effective(x));
      missing = after?.filter((row) => !held.has(row.periodEnd)) ?? [];
      if (same && now && (estimates || !missing.length)) target = new Map(entries.map((x) => [x.id, now.get(x.period_end) ?? 0n]));
      else {
        if (estimates) throw rule('ASSET_COST_CORRECTION_NOT_COMPUTABLE', 'The depreciation recorded for this asset does not follow its registered life, residual value and start date, so the difference cannot be computed');
        // The stored rows did not come from the current schedule rules: keep their pattern and scale it to the new depreciable amount (cumulatively, so nothing is lost to rounding).
        basis = 'proportional'; missing = [];
        const oldBase = oldCost - cents(residual)! - opening, newBase = newCost - cents(residual)! - opening;
        if (oldBase <= 0n) throw rule('ASSET_COST_CORRECTION_NOT_COMPUTABLE', 'The depreciation of this asset cannot be recomputed for the new cost');
        let run = 0n, done = 0n;
        for (const entry of entries) { run += effective(entry); const cumulative = (2n * run * newBase + oldBase) / (2n * oldBase); target.set(entry.id, cumulative - done); done = cumulative; }
      }
    }
    const years = (await client.query<Year>('SELECT id,name,start_date::text,end_date::text,status FROM fiscal_years WHERE company_id=$1 ORDER BY start_date', [companyId])).rows;
    const parts: Part[] = [];
    for (const entry of entries) {
      if (entry.status !== 'posted') continue;
      const delta = (target.get(entry.id) ?? 0n) - effective(entry), year = years.find((x) => entry.period_end >= x.start_date && entry.period_end <= x.end_date);
      if (delta !== 0n && year) parts.push({ entry, delta, year });
    }
    // Periods the register never had: the ones already behind the posted depreciation, or in a closed month, are charged by the correction; later ones are posted on their own date.
    const lastPosted = entries.filter((x) => x.status === 'posted').reduce((max, x) => (x.period_end > max ? x.period_end : max), '');
    const shut = new Set(missing.length ? (await client.query<{ d: string }>(
      `SELECT x.d::text d FROM unnest($2::date[]) x(d) WHERE EXISTS(SELECT 1 FROM monthly_close_periods m WHERE m.company_id=$1 AND m.status='closed' AND x.d BETWEEN m.period_start AND m.period_end)
         OR EXISTS(SELECT 1 FROM fiscal_years f WHERE f.company_id=$1 AND f.status='closed' AND x.d BETWEEN f.start_date AND f.end_date)`, [companyId, missing.map((x) => x.periodEnd)])).rows.map((x) => x.d) : []);
    const late = missing.filter((x) => x.periodEnd <= lastPosted || shut.has(x.periodEnd)), coming = missing.filter((x) => !late.includes(x));
    for (const row of late) {
      const year = years.find((x) => row.periodEnd >= x.start_date && row.periodEnd <= x.end_date);
      if (!year) throw rule('ASSET_ESTIMATE_ERROR_NO_YEAR', 'The corrected depreciation starts before the first fiscal year of the company; that part belongs to the opening balances', { period_end: row.periodEnd });
      parts.push({ entry: { id: '', period_start: row.periodStart, period_end: row.periodEnd, status: 'posted', depreciation_amount: '0.00', adjusted: '0.00', fiscal_year_id: year.id }, delta: cents(row.amount)!, year, added: row });
    }
    parts.sort((x, y) => x.entry.period_end.localeCompare(y.entry.period_end));
    const accumulatedBefore = opening + entries.filter((x) => x.status === 'posted').reduce((sum, x) => sum + effective(x), 0n);
    const accumulatedAfter = accumulatedBefore + parts.reduce((sum, x) => sum + x.delta, 0n);
    const pending = runBalances(newCost, accumulatedAfter, entries.filter((x) => x.status === 'pending').map((x) => ({ periodStart: x.period_start, periodEnd: x.period_end, amount: target.get(x.id) ?? 0n }))
      .concat(coming.map((x) => ({ periodStart: x.periodStart, periodEnd: x.periodEnd, amount: cents(x.amount)! }))).filter((x) => x.amount > 0n).sort((x, y) => x.periodStart.localeCompare(y.periodStart)));
    const closed = parts.filter((x) => x.year.status === 'closed'), prior = closed.reduce((sum, x) => sum + x.delta, 0n);
    // Every closed year from the first affected one up to the correction shows a wrong accumulated balance, even when its own expense was right.
    const required = years.filter((y) => y.status === 'closed' && closed.length && y.end_date >= closed[0]!.year.start_date && (accountingDate === null || y.end_date < accountingDate)).map((y) => {
      const cumulative = closed.filter((x) => x.year.end_date <= y.end_date).reduce((sum, x) => sum + x.delta, 0n), own = closed.filter((x) => x.year.id === y.id).reduce((sum, x) => sum + x.delta, 0n);
      return { fiscal_year_id: y.id, name: y.name, balances: [...(cumulative ? [{ account_id: asset.accumulated_account_id!, amount: -cumulative }] : []), ...(own ? [{ account_id: asset.expense_account_id!, amount: own }] : [])] };
    }).filter((y) => y.balances.length);
    return { asset, newCost, estimates, parts, pending, accumulatedBefore, accumulatedAfter, prior, required, evidence, basis };
  }

  /** The corrected figures, complete; null when none of them differs from the register. */
  private estimates(asset: AssetRow, x: EstimateFigures): Estimates | null {
    if (x.life === null && x.residual === null && x.start === null) return null;
    if (!asset.useful_life_months || !asset.depreciation_start_date) throw rule('ASSET_COST_CORRECTION_NOT_COMPUTABLE', 'This asset has no depreciation schedule to correct');
    const next = { life: x.life ?? asset.useful_life_months, residual: x.residual ?? asset.residual_value, start: x.start ?? asset.depreciation_start_date };
    if (next.life === asset.useful_life_months && cents(next.residual) === cents(asset.residual_value) && next.start === asset.depreciation_start_date) return null;
    if (cents(asset.opening_accumulated_depreciation)! > 0n) throw rule('ASSET_ESTIMATE_ERROR_OPENING_BALANCE', 'This asset came with accumulated depreciation from the opening balances, whose periods are not in EQFAL: that error belongs to the opening balances, and the coming periods to a change in estimate');
    if (asset.placed_in_service_date && next.start < `${asset.placed_in_service_date.slice(0, 7)}-01`) throw invalid('Depreciation cannot start before the month the asset was placed in service');
    // The correction brings the record to the approved policy of its category, never away from it.
    if ((x.life !== null && asset.policy_life !== null && next.life !== asset.policy_life) || (x.residual !== null && asset.zero_residual && cents(next.residual) !== 0n)) throw rule('ASSET_ESTIMATE_ERROR_POLICY', 'The approved depreciation policy of this category fixes another useful life or a zero residual value', { useful_life_months: asset.policy_life });
    return next;
  }

  private async view(client: PoolClient, companyId: string, plan: Plan) {
    const ids = [plan.asset.accumulated_account_id, plan.asset.expense_account_id].filter(Boolean);
    const accounts = new Map((await client.query<{ id: string; code: string; name: string; name_ar: string | null; name_en: string | null }>('SELECT id,code,name,name_ar,name_en FROM accounts WHERE company_id=$1 AND id=ANY($2::uuid[])', [companyId, ids])).rows.map((x) => [x.id, x]));
    const byYear = new Map<string, { fiscal_year_id: string; name: string; closed: boolean; charged: bigint; correct: bigint }>();
    for (const part of plan.parts) {
      const row = byYear.get(part.year.id) ?? { fiscal_year_id: part.year.id, name: part.year.name, closed: part.year.status === 'closed', charged: 0n, correct: 0n };
      row.charged += effective(part.entry); row.correct += effective(part.entry) + part.delta; byYear.set(part.year.id, row);
    }
    return {
      estimates: plan.estimates ? { life_before: plan.asset.useful_life_months, life_after: plan.estimates.life, residual_before: plan.asset.residual_value, residual_after: plan.estimates.residual, start_before: plan.asset.depreciation_start_date, start_after: plan.estimates.start } : null,
      cost_before: plan.asset.acquisition_cost, cost_after: money(plan.newCost), accumulated_before: money(plan.accumulatedBefore), accumulated_after: money(plan.accumulatedAfter), prior_period_amount: money(plan.prior),
      depreciation: [...byYear.values()].map((x) => ({ ...x, charged: money(x.charged), correct: money(x.correct), correction: money(x.correct - x.charged) })), remaining_periods: plan.pending.length, schedule_basis: plan.basis, ledger_evidence: plan.evidence,
      required_restatements: plan.required.map((y) => ({ fiscal_year_id: y.fiscal_year_id, name: y.name, balances: y.balances.map((b) => ({ account: accounts.get(b.account_id) ?? null, debit: b.amount > 0n ? money(b.amount) : '0.00', credit: b.amount < 0n ? money(-b.amount) : '0.00' })) })),
    };
  }

  /** Computes the whole correction and rolls back: nothing is written. */
  async preview(companyId: string, assetId: string, newCost: string | null, figures: EstimateFigures = { life: null, residual: null, start: null }) {
    const client = await this.db.connect();
    try { await client.query('BEGIN'); return await this.view(client, companyId, await this.plan(client, companyId, assetId, newCost, figures, null)); }
    finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  }

  async correct(companyId: string, actor: string, assetId: string, input: CostCorrectionInput) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const today = (await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today`)).rows[0]!.today;
      if (input.accountingDate > today) throw invalid('The accounting date cannot be in the future');
      await assertAccountingDateWritable(companyId, input.accountingDate, client);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`asset-estimate:${companyId}:${assetId}`]);
      const plan = await this.plan(client, companyId, assetId, input.newCost, input.estimates, input.accountingDate);
      if (plan.estimates && !input.evidence) throw rule('ASSET_ESTIMATE_ERROR_EVIDENCE_REQUIRED', 'Record the evidence that the right figure was already known when the asset was entered (IAS 8 error). New information is a change in estimate, which applies to the coming periods only');
      if (!plan.estimates && input.evidence) throw invalid('Evidence of an error applies only when the life, residual value or start date is corrected');
      const prior = plan.prior !== 0n;
      if (prior && (!input.materiality || !input.basis)) throw rule('ASSET_PRIOR_PERIOD_ASSESSMENT_REQUIRED', 'Part of the correction belongs to closed fiscal years: record whether it is material, and why (IAS 8)', { prior_period_amount: money(plan.prior) });
      if (!prior && (input.materiality || input.basis || input.retainedAccountId)) throw invalid('A prior-period assessment applies only when closed fiscal years are affected');
      if ((input.materiality === 'material') !== (input.retainedAccountId !== null)) throw rule('ASSET_RETAINED_EARNINGS_ACCOUNT_REQUIRED', 'A material prior-period effect needs a retained earnings account, and only then');
      if (input.retainedAccountId) await assertRetainedEarningsAccount(client, companyId, input.retainedAccountId);

      const correction = (await client.query<{ id: string }>(
        `INSERT INTO asset_cost_corrections(company_id,asset_id,cost_before,cost_after,accumulated_before,accumulated_after,prior_period_amount,prior_period_materiality,prior_period_basis,retained_earnings_account_id,reason,ledger_evidence,accounting_date,created_by,
           life_before,life_after,residual_before,residual_after,start_before,start_after,estimate_error_evidence)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
        [companyId, assetId, plan.asset.acquisition_cost, money(plan.newCost), money(plan.accumulatedBefore), money(plan.accumulatedAfter), money(plan.prior), input.materiality, input.basis, input.retainedAccountId, input.reason,
          JSON.stringify({ ...plan.evidence, schedule_basis: plan.basis }), input.accountingDate, actor,
          ...(plan.estimates ? [plan.asset.useful_life_months, plan.estimates.life, plan.asset.residual_value, plan.estimates.residual, plan.asset.depreciation_start_date, plan.estimates.start, input.evidence] : [null, null, null, null, null, null, null])])).rows[0]!;
      const added = plan.parts.filter((x) => x.added), ids = await insertZeroPostedRows(client, companyId, assetId, added.map((x) => x.added!));
      added.forEach((x, i) => { x.entry.id = ids[i]!; });
      if (input.materiality === 'material') await linkRestatements(client, companyId, plan.required, input.restatementIds, { cost_correction_id: correction.id });

      // One journal per open fiscal year, so each year carries its own expense; the closed-year part goes with the journal of the correction date.
      const groups = new Map<string, Part[]>(), last = new Map<string, string>();
      for (const part of plan.parts) {
        const own = part.year.status === 'closed' || (input.accountingDate >= part.year.start_date && input.accountingDate <= part.year.end_date), key = own ? input.accountingDate : part.year.id;
        groups.set(key, [...(groups.get(key) ?? []), part]); if (!own) last.set(key, part.year.end_date > today ? today : part.year.end_date);
      }
      const adjustments = [];
      for (const [key, parts] of [...groups].sort(([a], [b]) => (last.get(a) ?? a).localeCompare(last.get(b) ?? b))) {
        if (parts.reduce((sum, x) => sum + x.delta, 0n) === 0n) continue;
        const date = last.get(key) ?? key;
        await assertAccountingDateWritable(companyId, date, client);
        adjustments.push(await postDepreciationAdjustment(client, companyId, actor, {
          assetId, reference: plan.asset.asset_number, label: plan.estimates ? 'Depreciation corrected after an error in the asset record' : 'Depreciation corrected after asset cost correction', date, owner: { cost_correction_id: correction.id },
          parts: parts.map((x) => ({ entry_id: x.entry.id, amount: x.delta, prior: x.year.status === 'closed' })),
          accounts: { accumulated: plan.asset.accumulated_account_id!, expense: plan.asset.expense_account_id!, retained: input.retainedAccountId },
        }));
      }
      await client.query("DELETE FROM asset_depreciation_entries WHERE company_id=$1 AND asset_id=$2 AND status='pending'", [companyId, assetId]);
      await insertPendingRows(client, companyId, assetId, plan.pending);
      const status = plan.estimates || plan.asset.useful_life_months ? (plan.pending.length ? 'active' : 'fully_depreciated') : plan.asset.status;
      // The approved figures are guarded in the database: this governed correction opens them for its own update only.
      if (plan.estimates) await client.query("SELECT set_config('eqfal.asset_estimate_change','on',true)");
      await client.query('UPDATE fixed_assets SET acquisition_cost=$3,status=$4,useful_life_months=COALESCE($5,useful_life_months),residual_value=COALESCE($6,residual_value),depreciation_start_date=COALESCE($7,depreciation_start_date),updated_at=NOW() WHERE id=$1 AND company_id=$2',
        [assetId, companyId, money(plan.newCost), status, plan.estimates?.life ?? null, plan.estimates?.residual ?? null, plan.estimates?.start ?? null]);
      if (plan.estimates) await client.query("SELECT set_config('eqfal.asset_estimate_change','off',true)");
      const view = await this.view(client, companyId, plan);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'asset.cost.correct', entity_type: 'fixed_asset', entity_id: assetId, before_data: { acquisition_cost: plan.asset.acquisition_cost, accumulated: money(plan.accumulatedBefore), status: plan.asset.status },
        after_data: { correction_id: correction.id, ...view, status, adjustments, materiality: input.materiality, basis: input.basis, restatement_ids: input.restatementIds, estimate_error_evidence: input.evidence }, reason: input.reason }, client);
      await client.query('COMMIT');
      return { correction_id: correction.id, status, ...view, adjustments };
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
  }

  async list(companyId: string, assetId: string) {
    if (!(await this.db.query('SELECT 1 FROM fixed_assets WHERE id=$1 AND company_id=$2', [assetId, companyId])).rowCount) throw new AssetNotFoundError();
    return { corrections: (await this.db.query(
      `SELECT id,cost_before::text,cost_after::text,accumulated_before::text,accumulated_after::text,prior_period_amount::text,prior_period_materiality,prior_period_basis,reason,ledger_evidence,accounting_date::text,created_at,
              life_before,life_after,residual_before::text,residual_after::text,start_before::text,start_after::text,estimate_error_evidence
         FROM asset_cost_corrections WHERE company_id=$1 AND asset_id=$2 ORDER BY created_at DESC`, [companyId, assetId])).rows };
  }
}
