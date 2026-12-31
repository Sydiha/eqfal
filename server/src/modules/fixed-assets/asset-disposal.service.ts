import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { postJournalInTransaction } from '../accounting/journal-posting';
import {
  DisposalJournalBlockedError, DisposalPlan, ExcessEntry, linkRestatements, loadExcessDepreciation, lockProceedsSource, otherProceeds, planAssetDisposal, requiredDisposalRestatements,
} from '../accounting/asset-disposal-posting';
import { assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { pendingLineAssetCost } from '../invoices/purchase-lines';
import { AssetRuleError } from './asset-rule-error';
import { cents, effective, insertPendingRows, loadApprovedChanges, loadEntries, money, replaySchedule, runBalances, signedCents } from './depreciation-schedule';

export type DisposalInput = {
  type: 'sale' | 'scrap_write_off' | 'other'; date: string; proceeds: string; reason: string; saleDocumentId: string | null; obligationId: string | null; cashAccountId: string | null;
  accountingDate: string | null; excessAcknowledged: boolean; materiality: 'not_material' | 'material' | null; basis: string | null; retainedAccountId: string | null;
};
type AssetRow = { id: string; status: string; acquisition_cost: string; acquisition_date: string; opening_accumulated_depreciation: string; residual_value: string; useful_life_months: number | null; depreciation_start_date: string | null };
const ASSET = `SELECT id,status,acquisition_cost::text,acquisition_date::text,opening_accumulated_depreciation::text,residual_value::text,useful_life_months,depreciation_start_date::text FROM fixed_assets WHERE id=$1 AND company_id=$2 FOR UPDATE`;
const rule = (code: string, message: string, details?: Record<string, unknown>) => new AssetRuleError(409, code, message, details);
const invalid = (message: string) => new AssetRuleError(400, 'ASSET_DISPOSAL_INVALID', message);
export class AssetNotFoundError extends Error {}

/** Account that may carry the retained-earnings side of a material prior-period correction. */
export async function assertRetainedEarningsAccount(client: PoolClient, companyId: string, accountId: string) {
  if (!(await client.query("SELECT 1 FROM accounts WHERE id=$1 AND company_id=$2 AND is_active AND account_type='equity' AND statement_category='equity'", [accountId, companyId])).rowCount) {
    throw new AssetRuleError(400, 'ASSET_RETAINED_EARNINGS_ACCOUNT_INVALID', 'Choose an active equity account for retained earnings');
  }
}

/** Creates a balanced journal for a source and posts it through the single posting path. */
export async function postSourceJournal(
  client: PoolClient, companyId: string, actor: string, input: { date: string; description: string; reference: string | null; sourceType: string; sourceId: string; lines: Array<{ account_id: string; debit: bigint; credit: bigint; memo?: string }> },
  internal: Parameters<typeof postJournalInTransaction>[4] = {}, beforePost?: (journalId: string) => Promise<void>,
) {
  const year = (await client.query<{ id: string }>('SELECT id FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [companyId, input.date])).rows[0];
  if (!year) throw rule('ASSET_FISCAL_YEAR_MISSING', 'No fiscal year covers the accounting date');
  const journal = (await client.query<{ id: string }>(
    `INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,reference,source_type,source_id,entry_type,status,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,'standard','draft',$8) RETURNING id`,
    [companyId, year.id, input.date, input.description.slice(0, 500), input.reference, input.sourceType, input.sourceId, actor])).rows[0]!;
  let sequence = 1;
  for (const line of input.lines) {
    await client.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [companyId, journal.id, line.account_id, money(line.debit), money(line.credit), line.memo ?? null, sequence++]);
  }
  await beforePost?.(journal.id);
  return postJournalInTransaction(client, companyId, actor, journal.id, internal);
}

/**
 * Posts one correction of depreciation that is already posted. The depreciation rows stay as they were; the correction is linked to each of them.
 * `parts` are signed changes of accumulated depreciation; the closed-year part goes to `retainedAccountId` when the error is material, otherwise to the expense account.
 */
export async function postDepreciationAdjustment(
  client: PoolClient, companyId: string, actor: string,
  input: { assetId: string; reference: string; label: string; date: string; owner: { disposal_id: string } | { cost_correction_id: string }; parts: Array<{ entry_id: string; amount: bigint; prior: boolean }>;
    accounts: { accumulated: string; expense: string; retained: string | null } },
) {
  const total = input.parts.reduce((sum, x) => sum + x.amount, 0n), retained = input.accounts.retained ? input.parts.filter((x) => x.prior).reduce((sum, x) => sum + x.amount, 0n) : 0n;
  if (total === 0n) throw rule('ASSET_ADJUSTMENT_EMPTY', 'The depreciation correction is zero');
  const id = randomUUID(), expense = total - retained;
  const line = (account_id: string, net: bigint) => ({ account_id, debit: net > 0n ? net : 0n, credit: net < 0n ? -net : 0n });
  const lines = [line(input.accounts.accumulated, -total), ...(expense !== 0n ? [line(input.accounts.expense, expense)] : []), ...(retained !== 0n ? [line(input.accounts.retained!, retained)] : [])];
  const journal = await postSourceJournal(client, companyId, actor,
    { date: input.date, description: `${input.label}: ${input.reference}`, reference: input.reference, sourceType: 'asset_depreciation_adjustment', sourceId: id, lines }, { depreciationAdjustmentId: id },
    async (journalId) => {
      await client.query('INSERT INTO asset_depreciation_adjustments(id,company_id,asset_id,disposal_id,cost_correction_id,accounting_date,amount,journal_entry_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [id, companyId, input.assetId, 'disposal_id' in input.owner ? input.owner.disposal_id : null, 'cost_correction_id' in input.owner ? input.owner.cost_correction_id : null, input.date, money(total), journalId, actor]);
      for (const part of input.parts) await client.query('INSERT INTO asset_depreciation_adjustment_lines(company_id,adjustment_id,depreciation_entry_id,amount) VALUES($1,$2,$3,$4)', [companyId, id, part.entry_id, money(part.amount)]);
    });
  await new AuditLogRepository().logEvent({ company_id: companyId, actor_user_id: actor, action: 'asset.depreciation.adjust', entity_type: 'fixed_asset', entity_id: input.assetId, before_data: null,
    after_data: { adjustment_id: id, journal_entry_id: journal.id, amount: money(total), prior_period_to_retained_earnings: money(retained), ...input.owner } }, client);
  return { id, journal_entry_id: journal.id, accounting_date: input.date, amount: money(total) };
}

const closedPeriod = async (client: PoolClient, companyId: string, date: string) => (await client.query<{ year_closed: boolean; month_closed: boolean }>(
  `SELECT EXISTS(SELECT 1 FROM fiscal_years WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN start_date AND end_date) year_closed,
          EXISTS(SELECT 1 FROM monthly_close_periods WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN period_start AND period_end) month_closed`, [companyId, date])).rows[0]!;
const excessView = (rows: ExcessEntry[]) => ({ total: money(rows.reduce((sum, x) => sum + signedCents(x.amount), 0n)), entries: rows.map((x) => ({ period_end: x.period_end, amount: x.amount, fiscal_year_closed: x.year_closed })) });

export class AssetDisposalService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}
  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try { await client.query('BEGIN'); const value = await fn(client); await client.query('COMMIT'); return value; }
    catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      const code = (error as { code?: string }).code;
      if (code === '23505') throw rule('ASSET_DISPOSAL_DUPLICATE', 'This disposal or its journal already exists');
      if (code === '23503' || code === '23514') throw invalid('Invalid disposal relationship');
      throw error;
    } finally { client.release(); }
  }

  /** Net amount, without VAT, that the proceeds source carries, less what other disposals already took from it. */
  private async assertProceedsSource(client: PoolClient, companyId: string, input: DisposalInput, proceeds: bigint) {
    const sources = [input.saleDocumentId, input.obligationId, input.cashAccountId].filter(Boolean).length;
    if (sources > 1) throw invalid('Choose one source for the proceeds');
    if (input.type === 'sale' && !input.saleDocumentId && !input.obligationId) throw rule('ASSET_DISPOSAL_SALE_SOURCE_REQUIRED', 'A sale needs its approved sale document or its recognised receivable');
    if (proceeds > 0n && !sources) throw rule('ASSET_DISPOSAL_PROCEEDS_SOURCE_REQUIRED', 'Proceeds need a sale document, a recognised receivable or a cash account');
    if (input.cashAccountId) {
      if (proceeds === 0n) throw invalid('A cash account is only used with proceeds');
      const account = (await client.query<{ linked: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM bank_account_ledger_links l WHERE l.company_id=a.company_id AND l.account_id=a.id) linked FROM accounts a WHERE a.id=$1 AND a.company_id=$2 AND a.is_active AND a.cash_role<>'non_cash'`, [input.cashAccountId, companyId])).rows[0];
      if (!account) throw invalid('Choose an active cash account');
      if (account.linked) throw rule('ASSET_DISPOSAL_BANK_RECEIPT_NEEDS_RECEIVABLE', 'Money received in a bank account must come through a receivable that the bank transaction settles');
      return;
    }
    if (!sources) return;
    const source = { source_sale_document_id: input.saleDocumentId, source_obligation_id: input.obligationId };
    let net: bigint | null;
    if (input.saleDocumentId) {
      const document = (await client.query<{ net: string | null }>(
        `SELECT (d.total_amount-COALESCE((SELECT i.vat_amount FROM invoice_source_links l JOIN invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id AND i.status='approved' AND i.direction='sales' WHERE l.company_id=d.company_id AND l.document_id=d.id LIMIT 1),
                  (SELECT r.vat_amount FROM document_vat_reviews r WHERE r.company_id=d.company_id AND r.document_id=d.id AND r.review_status='reviewed'),0))::numeric(18,2)::text net
           FROM documents d WHERE d.id=$1 AND d.company_id=$2 AND d.document_type='sale' AND d.status='approved'`, [input.saleDocumentId, companyId])).rows[0];
      if (!document) throw new AssetNotFoundError();
      net = document.net === null ? null : signedCents(document.net);
    } else {
      const obligation = (await client.query<{ net: string; document_id: string | null }>(
        `SELECT (o.original_amount-COALESCE((SELECT i.vat_amount FROM invoices i WHERE i.id=o.invoice_id AND i.company_id=o.company_id),0))::numeric(18,2)::text net,o.document_id
           FROM obligations o WHERE o.id=$1 AND o.company_id=$2 AND o.direction='receivable' AND o.verification_status='confirmed' AND NOT o.is_cancelled AND o.source_type<>'opening_balance'`, [input.obligationId, companyId])).rows[0];
      if (!obligation) throw new AssetNotFoundError();
      if (obligation.document_id) throw rule('ASSET_DISPOSAL_USE_SALE_DOCUMENT', 'This receivable comes from a document; choose the sale document instead');
      net = signedCents(obligation.net);
    }
    await lockProceedsSource(client, companyId, source);
    const used = await otherProceeds(client, companyId, source);
    if (net !== null && used + proceeds > net) {
      throw rule('ASSET_DISPOSAL_PROCEEDS_EXCEED_SOURCE', 'The proceeds exceed the net amount, without VAT, that the linked sale or receivable still carries', { available: money(net > used ? net - used : 0n) });
    }
  }

  async dispose(companyId: string, actor: string, assetId: string, input: DisposalInput) {
    return this.tx(async (client) => {
      const today = (await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today`)).rows[0]!.today;
      if (input.date > today || (input.accountingDate ?? input.date) > today) throw invalid('The disposal cannot be dated in the future');
      if (input.accountingDate !== null && input.accountingDate < input.date) throw invalid('The accounting date cannot precede the disposal date');
      const period = await closedPeriod(client, companyId, input.date), closed = period.year_closed || period.month_closed;
      // The actual date never moves. Only when its period is closed is the entry recorded on a later, open date.
      if (!closed && input.accountingDate !== null && input.accountingDate !== input.date) throw invalid('The period of the disposal date is open, so the entry is recorded on that date');
      const accountingDate = input.accountingDate ?? input.date;
      // While the fiscal year of the disposal is still open, its effect belongs to that year.
      if (!period.year_closed && accountingDate !== input.date && !(await client.query(
        'SELECT 1 FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date AND $3::date BETWEEN start_date AND end_date', [companyId, input.date, accountingDate])).rowCount) {
        throw invalid('The fiscal year of the disposal is still open, so the entry must be recorded in that year');
      }
      await assertAccountingDateWritable(companyId, accountingDate, client);

      const asset = (await client.query<AssetRow>(ASSET, [assetId, companyId])).rows[0];
      if (!asset) throw new AssetNotFoundError();
      if (asset.status !== 'active' && asset.status !== 'fully_depreciated') throw rule('ASSET_NOT_DISPOSABLE', 'Asset cannot be disposed');
      const lineCost = await pendingLineAssetCost(client, companyId, assetId);
      if (lineCost !== null) throw rule('ASSET_COST_CORRECTION_REQUIRED', 'A note changed the cost of the invoice line: post the note and correct the cost of the asset first', { expected_cost: lineCost });
      if (input.date < asset.acquisition_date) throw invalid('The disposal date cannot precede the acquisition date');
      if ((await client.query("SELECT 1 FROM asset_depreciation_entries WHERE company_id=$1 AND asset_id=$2 AND period_end<=$3 AND status='pending' LIMIT 1", [companyId, assetId, input.date])).rowCount) {
        throw rule('ASSET_DISPOSAL_DEPRECIATION_PENDING', 'Required depreciation must be posted before disposal');
      }
      if ((await client.query("SELECT 1 FROM journal_entries j JOIN asset_depreciation_entries e ON e.id=j.source_id AND e.company_id=j.company_id WHERE j.company_id=$1 AND j.source_type='asset_depreciation' AND j.status='draft' AND e.asset_id=$2 LIMIT 1", [companyId, assetId])).rowCount) {
        throw rule('ASSET_DEPRECIATION_DRAFT_EXISTS', 'A draft depreciation journal exists for this asset; post it or delete it first');
      }
      const proceeds = cents(input.proceeds)!;
      await this.assertProceedsSource(client, companyId, input, proceeds);

      const excess = await loadExcessDepreciation(client, companyId, assetId, input.date);
      if (excess.length && !input.excessAcknowledged) {
        throw rule('ASSET_DISPOSAL_EXCESS_DEPRECIATION', 'Depreciation was already posted after this disposal date; posting the disposal will also post its correction', excessView(excess));
      }
      const prior = period.year_closed || excess.some((x) => x.year_closed);
      if (prior && (!input.materiality || !input.basis)) throw rule('ASSET_PRIOR_PERIOD_ASSESSMENT_REQUIRED', 'The disposal belongs to a closed fiscal year: record whether its effect is material, and why (IAS 8)');
      if (!prior && (input.materiality || input.basis || input.retainedAccountId)) throw invalid('A prior-period assessment applies only to a closed fiscal year');
      if ((input.materiality === 'material') !== (input.retainedAccountId !== null)) throw rule('ASSET_RETAINED_EARNINGS_ACCOUNT_REQUIRED', 'A material prior-period effect needs a retained earnings account, and only then');
      if (input.retainedAccountId) await assertRetainedEarningsAccount(client, companyId, input.retainedAccountId);

      const charged = (await client.query<{ v: string }>('SELECT asset_effective_depreciation($1,$2,$3)::numeric(18,2)::text v', [companyId, assetId, input.date])).rows[0]!.v;
      const nbv = cents(asset.acquisition_cost)! - cents(asset.opening_accumulated_depreciation)! - signedCents(charged), gain = proceeds - nbv;
      const disposal = (await client.query(
        `INSERT INTO asset_disposals(company_id,asset_id,disposal_type,disposal_date,accounting_date,disposal_proceeds,source_sale_document_id,source_obligation_id,proceeds_cash_account_id,reason,nbv_at_disposal,calculated_gain_loss,
           prior_period_materiality,prior_period_basis,retained_earnings_account_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *,disposal_date::text,accounting_date::text`,
        [companyId, assetId, input.type, input.date, accountingDate === input.date ? null : accountingDate, money(proceeds), input.saleDocumentId, input.obligationId, input.cashAccountId, input.reason, money(nbv), money(gain),
          input.materiality, input.basis, input.retainedAccountId, actor])).rows[0];
      await client.query("DELETE FROM asset_depreciation_entries WHERE company_id=$1 AND asset_id=$2 AND status='pending' AND period_end>$3", [companyId, assetId, input.date]);
      await client.query("UPDATE fixed_assets SET status='disposed',disposed_at=NOW(),updated_at=NOW() WHERE id=$1 AND company_id=$2", [assetId, companyId]);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'asset.dispose', entity_type: 'fixed_asset', entity_id: assetId, before_data: asset,
        after_data: { ...disposal, excess_depreciation: excess.length ? excessView(excess) : null }, reason: input.reason }, client);
      return disposal;
    });
  }

  private async disposalOf(client: Pick<PoolClient, 'query'>, companyId: string, assetId: string) {
    const row = (await client.query<{ id: string; accounting_date: string; journal_id: string | null; journal_status: string | null }>(
      `SELECT d.id,COALESCE(d.accounting_date,d.disposal_date)::text accounting_date,j.id journal_id,j.status journal_status FROM asset_disposals d
         LEFT JOIN journal_entries j ON j.company_id=d.company_id AND j.source_type='asset_disposal' AND j.source_id=d.id WHERE d.company_id=$1 AND d.asset_id=$2`, [companyId, assetId])).rows[0];
    if (!row) throw new AssetNotFoundError();
    return row;
  }

  /** What posting would record, what it still needs, or why it cannot be posted now. */
  async preview(companyId: string, assetId: string) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const disposal = await this.disposalOf(client, companyId, assetId);
      const base = { disposal_id: disposal.id, accounting_date: disposal.accounting_date, journal_entry_id: disposal.journal_id, journal_status: disposal.journal_status };
      let body: Record<string, unknown> = {};
      if (disposal.journal_status !== 'posted') {
        try {
          const plan = await planAssetDisposal(client, companyId, disposal.id);
          const required = await requiredDisposalRestatements(client, companyId, plan);
          const ids = [...new Set([...disposalLines(plan, null).map((x) => x.account_id), ...required.flatMap((y) => y.balances.map((b) => b.account_id))].filter(Boolean))];
          const accounts = new Map((await client.query<{ id: string; code: string; name: string; name_ar: string | null; name_en: string | null }>('SELECT id,code,name,name_ar,name_en FROM accounts WHERE company_id=$1 AND id=ANY($2::uuid[])', [companyId, ids])).rows.map((x) => [x.id, x]));
          const amounts = (net: bigint) => ({ debit: net > 0n ? money(net) : '0.00', credit: net < 0n ? money(-net) : '0.00' });
          body = {
            blocker: null, gain_loss: money(plan.gainLoss), result_category: plan.resultCategory, excess_depreciation: excessView(plan.excess),
            lines: disposalLines(plan, null).map((x) => ({ role: x.role, account: accounts.get(x.account_id) ?? null, ...amounts(x.debit - x.credit) })),
            required_restatements: required.map((y) => ({ fiscal_year_id: y.fiscal_year_id, name: y.name, balances: y.balances.map((b) => ({ account: accounts.get(b.account_id) ?? null, ...amounts(b.amount) })) })),
          };
        } catch (error) {
          if (!(error instanceof DisposalJournalBlockedError)) throw error;
          body = { blocker: { code: error.code, message: error.message, details: error.details ?? null }, lines: [], required_restatements: [] };
        }
      }
      await client.query('COMMIT');
      return { ...base, ...body };
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
  }

  /** One transaction: corrections of the excess depreciation, then the derecognition journal. Either everything is posted or nothing. */
  async post(companyId: string, actor: string, assetId: string, input: { resultAccountId: string | null; restatementIds: string[] }) {
    return this.tx(async (client) => {
      const disposal = await this.disposalOf(client, companyId, assetId);
      await assertAccountingDateWritable(companyId, disposal.accounting_date, client);
      const plan = await planAssetDisposal(client, companyId, disposal.id, true);
      // Read again under the lock: a concurrent request may have posted or drafted the journal meanwhile.
      const journalNow = (await this.disposalOf(client, companyId, assetId));
      if (journalNow.journal_status === 'posted') throw rule('ASSET_DISPOSAL_ALREADY_POSTED', 'The disposal journal is already posted');
      if (journalNow.journal_id) throw rule('ASSET_DISPOSAL_JOURNAL_DRAFT_EXISTS', 'A draft journal exists for this disposal; delete it or post it from the journals screen');
      const needsAccount = plan.resultCategory === 'other_income' || plan.resultCategory === 'other_expense';
      if (needsAccount) {
        if (!input.resultAccountId) throw rule('ASSET_DISPOSAL_RESULT_ACCOUNT_REQUIRED', 'Choose the account of the gain or loss', { result_category: plan.resultCategory });
        if (!(await client.query('SELECT 1 FROM accounts WHERE id=$1 AND company_id=$2 AND is_active AND statement_category=$3', [input.resultAccountId, companyId, plan.resultCategory])).rowCount) {
          throw rule('ASSET_DISPOSAL_RESULT_ACCOUNT_INVALID', plan.resultCategory === 'other_income' ? 'A disposal gain is posted to an "other income" account, not to sales' : 'A disposal loss is posted to an "other expense" account', { result_category: plan.resultCategory });
        }
      }
      await linkRestatements(client, companyId, await requiredDisposalRestatements(client, companyId, plan), input.restatementIds, { disposal_id: disposal.id });

      // Each excess month is corrected on its own month end while that month is open, otherwise on the accounting date of the disposal.
      const groups = new Map<string, ExcessEntry[]>();
      for (const entry of plan.excess) {
        const date = entry.year_closed || entry.month_closed ? disposal.accounting_date : entry.period_end;
        groups.set(date, [...(groups.get(date) ?? []), entry]);
      }
      const adjustments = [];
      for (const [date, entries] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
        adjustments.push(await postDepreciationAdjustment(client, companyId, actor, {
          assetId, reference: plan.row.asset_number, label: 'Depreciation after disposal reversed', date, owner: { disposal_id: disposal.id },
          parts: entries.map((x) => ({ entry_id: x.id, amount: -signedCents(x.amount), prior: x.year_closed })),
          accounts: { accumulated: plan.row.accumulated_depreciation_account_id!, expense: plan.row.depreciation_expense_account_id!, retained: plan.row.retained_earnings_account_id },
        }));
      }
      const journal = await postSourceJournal(client, companyId, actor, {
        date: disposal.accounting_date, description: `Asset disposal: ${plan.row.asset_number} ${plan.row.asset_name}`, reference: plan.row.asset_number, sourceType: 'asset_disposal', sourceId: disposal.id,
        lines: disposalLines(plan, input.resultAccountId),
      });
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'asset.disposal.post', entity_type: 'fixed_asset', entity_id: assetId, before_data: null,
        after_data: { disposal_id: disposal.id, journal_entry_id: journal.id, gain_loss: money(plan.gainLoss), adjustments, restatement_ids: input.restatementIds } }, client);
      return { disposal_id: disposal.id, journal_entry_id: journal.id, accounting_date: disposal.accounting_date, gain_loss: money(plan.gainLoss), adjustments };
    });
  }

  /** Withdraws a disposal that never reached the ledger: the asset returns to the register with the schedule it had. */
  async cancel(companyId: string, actor: string, assetId: string, reason: string) {
    return this.tx(async (client) => {
      const asset = (await client.query<AssetRow>(ASSET, [assetId, companyId])).rows[0];
      if (!asset) throw new AssetNotFoundError();
      const disposal = await this.disposalOf(client, companyId, assetId);
      if (disposal.journal_id) throw rule(disposal.journal_status === 'posted' ? 'ASSET_DISPOSAL_ALREADY_POSTED' : 'ASSET_DISPOSAL_JOURNAL_DRAFT_EXISTS', 'A disposal with a journal cannot be cancelled; delete its draft journal first');
      const before = (await client.query('DELETE FROM asset_disposals WHERE id=$1 AND company_id=$2 RETURNING *,disposal_date::text,accounting_date::text', [disposal.id, companyId])).rows[0];
      const restored = await this.restoreSchedule(client, companyId, asset);
      const status = asset.useful_life_months && !restored ? 'fully_depreciated' : 'active';
      await client.query('UPDATE fixed_assets SET status=$3,disposed_at=NULL,updated_at=NOW() WHERE id=$1 AND company_id=$2', [assetId, companyId, status]);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'asset.disposal.cancel', entity_type: 'fixed_asset', entity_id: assetId, before_data: before, after_data: { status, restored_periods: restored }, reason }, client);
      return { asset_id: assetId, status, restored_periods: restored };
    });
  }
  private async restoreSchedule(client: PoolClient, companyId: string, asset: AssetRow): Promise<number> {
    if (!asset.useful_life_months || !asset.depreciation_start_date) return 0;
    const existing = await loadEntries(client, companyId, asset.id), last = existing[existing.length - 1]?.period_end ?? '';
    const schedule = replaySchedule({ cost: asset.acquisition_cost, residual: asset.residual_value, opening: asset.opening_accumulated_depreciation, life: asset.useful_life_months, start: asset.depreciation_start_date }, await loadApprovedChanges(client, companyId, asset.id));
    const rows = schedule?.filter((x) => x.periodEnd > last);
    const charged = existing.reduce((sum, x) => sum + effective(x), 0n), expected = schedule?.filter((x) => x.periodEnd <= last).reduce((sum, x) => sum + cents(x.amount)!, 0n);
    if (!rows || charged !== expected) throw rule('ASSET_SCHEDULE_NOT_REPRODUCIBLE', 'The depreciation schedule before the disposal cannot be rebuilt exactly');
    await insertPendingRows(client, companyId, asset.id, runBalances(cents(asset.acquisition_cost)!, cents(asset.opening_accumulated_depreciation)! + charged, rows.map((x) => ({ ...x, amount: cents(x.amount)! }))));
    return rows.length;
  }
}

export function disposalLines(plan: DisposalPlan, resultAccountId: string | null) {
  const accumulated = signedCents(plan.row.accumulated), result = plan.gainLoss;
  return [
    ...(accumulated > 0n ? [{ role: 'accumulated_depreciation', account_id: plan.row.accumulated_depreciation_account_id!, debit: accumulated, credit: 0n }] : []),
    ...plan.proceeds.map((x) => ({ role: 'proceeds', account_id: x.account_id, debit: cents(x.amount)!, credit: 0n })),
    ...(result < 0n ? [{ role: 'loss', account_id: plan.resultCategory === 'retained_earnings' ? plan.row.retained_earnings_account_id! : resultAccountId!, debit: -result, credit: 0n }] : []),
    { role: 'asset_cost', account_id: plan.row.asset_account_id!, debit: 0n, credit: cents(plan.row.acquisition_cost)! },
    ...(result > 0n ? [{ role: 'gain', account_id: plan.resultCategory === 'retained_earnings' ? plan.row.retained_earnings_account_id! : resultAccountId!, debit: 0n, credit: result }] : []),
  ];
}
