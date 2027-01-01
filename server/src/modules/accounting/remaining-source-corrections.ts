import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { insertZeroPostedRows, loadEntries, restoredSchedule, runBalances, cents, effective, insertPendingRows, money } from '../fixed-assets/depreciation-schedule';
import { postDepreciationAdjustment } from '../fixed-assets/asset-disposal.service';
import { firstOpenDate } from './correction-dates';
import { reverseJournalInTransaction } from './journal-reversal';
import { SourceCorrectionError } from './source-correction-error';

/**
 * G-08, second part: what each remaining posted source needs around its linked reversal. `SourceCorrectionService` owns the transaction, the permission, the date and the correction record;
 * a source here locks its rows, refuses what has to be corrected first, and then puts its own record in the state "no longer posted".
 * Owner policies (2027-01-01, experimental operation): payments before their origin; a payroll run only while its month is open; a disposal only inside its open fiscal year, with the
 * depreciation corrections it posted; a VAT correction unless a restatement of a closed year relies on it. Depreciation itself is never reversed (see asset-cost-correction.service.ts).
 */
export const REMAINING_SOURCES = ['personal_payment', 'personal_payment_reimbursement', 'payroll', 'payroll_settlement', 'asset_disposal', 'vat_correction'] as const;
export type RemainingSource = (typeof REMAINING_SOURCES)[number];
export type CorrectionContext = { companyId: string; actor: string; sourceId: string; journalId: string; originalDate: string; reason: string; replace: boolean };
export type PreparedCorrection = {
  amount: string; obligationId: string | null; documentId: string | null; bankTransactionId: string | null; snapshot: Record<string, unknown>; createdAt: Date; notBefore: string | null;
  /** Last date the reversal may take; `code` and `message` say what to do when no open date is left up to it. */
  latest?: { date: string; code: string; message: string };
  /** Between the posted reversal and the correction record. */
  apply(reversal: { id: string; date: string }): Promise<Record<string, unknown> | void>;
  /** After the correction record: entries that refer to it. */
  after?(correctionId: string, reversalDate: string): Promise<Record<string, unknown> | void>;
};
const refuse = (code: string, message: string, details?: Record<string, unknown>) => new SourceCorrectionError(409, code, message, details);
const done = () => refuse('CORRECTION_ALREADY_DONE', 'This entry was already corrected');
const audit = new AuditLogRepository();

const journalTotal = async (c: PoolClient, x: CorrectionContext) =>
  (await c.query<{ total: string }>('SELECT SUM(debit)::numeric(18,2)::text total FROM journal_lines WHERE company_id=$1 AND journal_entry_id=$2', [x.companyId, x.journalId])).rows[0]!.total;

/** The bank row lost the entry that explained it. Its own month may be closed, so the ordinary reopening is refused there: the correction reopens it. */
async function releaseBankRow(c: PoolClient, x: CorrectionContext, bankTransactionId: string, before: string, next: 'unmatched' | 'matched') {
  if (before === next) return;
  await c.query('UPDATE bank_transactions SET reconciliation_status=$3,reconciled_by_user_id=NULL,reconciled_at=NULL WHERE id=$1 AND company_id=$2', [bankTransactionId, x.companyId, next]);
  if (before === 'reconciled') await audit.logEvent({ company_id: x.companyId, actor_user_id: x.actor, action: 'bank_transaction.reopen_reconciliation', entity_type: 'bank_transaction', entity_id: bankTransactionId,
    before_data: { reconciliation_status: before }, after_data: { reconciliation_status: next }, reason: x.reason }, c);
}
const lockBankRow = async (c: PoolClient, companyId: string, id: string) =>
  (await c.query<{ status: string }>('SELECT reconciliation_status status FROM bank_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0]!.status;

async function reimbursement(c: PoolClient, x: CorrectionContext): Promise<PreparedCorrection> {
  const peek = (await c.query<{ payment_id: string; bank_transaction_id: string }>('SELECT payment_id,bank_transaction_id FROM personal_payment_reimbursements WHERE id=$1 AND company_id=$2', [x.sourceId, x.companyId])).rows[0];
  if (!peek) throw done();
  // Same order as the reimbursement itself: payment, then bank row.
  await c.query('SELECT 1 FROM personal_payments WHERE id=$1 AND company_id=$2 FOR UPDATE', [peek.payment_id, x.companyId]);
  const status = await lockBankRow(c, x.companyId, peek.bank_transaction_id);
  const row = (await c.query<{ row: Record<string, unknown>; created_at: Date; amount: string }>('SELECT to_jsonb(r) "row",r.created_at,r.amount::text FROM personal_payment_reimbursements r WHERE r.id=$1 AND r.company_id=$2 FOR UPDATE', [x.sourceId, x.companyId])).rows[0];
  if (!row) throw done();
  return {
    amount: row.amount, obligationId: null, documentId: null, bankTransactionId: peek.bank_transaction_id, snapshot: row.row, createdAt: row.created_at, notBefore: null,
    async apply(reversal) {
      await c.query('DELETE FROM personal_payment_reimbursements WHERE id=$1 AND company_id=$2', [x.sourceId, x.companyId]);
      await releaseBankRow(c, x, peek.bank_transaction_id, status, 'unmatched');
      await c.query("INSERT INTO personal_payment_events(company_id,payment_id,event_type,actor_user_id,reason,journal_entry_id,reimbursement_id,amount) VALUES($1,$2,'reimbursement_corrected',$3,$4,$5,$6,$7)",
        [x.companyId, peek.payment_id, x.actor, x.reason, reversal.id, x.sourceId, row.amount]);
    },
  };
}

async function personalPayment(c: PoolClient, x: CorrectionContext): Promise<PreparedCorrection> {
  const p = (await c.query<{ row: Record<string, unknown>; created_at: Date; amount: string; status: string; document_id: string | null; obligation_id: string | null }>(
    'SELECT to_jsonb(p) "row",p.created_at,p.amount::text,p.status,p.document_id,p.obligation_id FROM personal_payments p WHERE p.id=$1 AND p.company_id=$2 FOR UPDATE', [x.sourceId, x.companyId])).rows[0];
  if (p?.status !== 'approved') throw done();
  const paid = (await c.query<{ n: number; until: string | null }>(
    `SELECT (SELECT COUNT(*)::int FROM personal_payment_reimbursements WHERE company_id=$1 AND payment_id=$2) n,
            (SELECT MAX(reversal_date)::text FROM posted_source_corrections WHERE company_id=$1 AND source_type='personal_payment_reimbursement' AND snapshot->>'payment_id'=$2::text AND reversal_date>original_date) until`, [x.companyId, x.sourceId])).rows[0]!;
  if (paid.n) throw refuse('CORRECTION_HAS_PAYMENTS', 'Correct the reimbursements of this payment first', { payments: paid.n });
  if (p.obligation_id) await c.query('SELECT 1 FROM obligations WHERE id=$1 AND company_id=$2 FOR UPDATE', [p.obligation_id, x.companyId]);
  return {
    amount: p.amount, obligationId: p.obligation_id, documentId: p.document_id, bankTransactionId: null, snapshot: p.row, createdAt: p.created_at, notBefore: paid.until,
    async apply(reversal) {
      await c.query("UPDATE personal_payments SET status='corrected',version=version+1,updated_at=NOW() WHERE id=$1 AND company_id=$2", [x.sourceId, x.companyId]);
      await c.query("INSERT INTO personal_payment_events(company_id,payment_id,event_type,from_status,to_status,actor_user_id,reason,journal_entry_id,amount) VALUES($1,$2,'corrected','approved','corrected',$3,$4,$5,$6)",
        [x.companyId, x.sourceId, x.actor, x.reason, reversal.id, p.amount]);
    },
  };
}

/** Undoes what an entry took from recognised bonuses. Refused when part of it was already given back by a refund, which relies on this payment. */
async function reverseBonusEntries(c: PoolClient, x: CorrectionContext, reversalJournalId: string) {
  await c.query(
    `INSERT INTO employee_bonus_balance_entries(company_id,entitlement_id,journal_id,idempotency_key,kind,amount,reverses_id,created_by)
     SELECT b.company_id,b.entitlement_id,$3,gen_random_uuid(),'reversal',b.amount,b.id,$4 FROM employee_bonus_balance_entries b WHERE b.company_id=$1 AND b.journal_id=$2 AND b.kind IN ('payroll','bank') ORDER BY b.entitlement_id`,
    [x.companyId, x.journalId, reversalJournalId, x.actor]);
}
export async function hasBonusRefund(c: Pick<PoolClient, 'query'>, companyId: string, journalIds: string[]): Promise<boolean> {
  return ((await c.query(
    "SELECT 1 FROM employee_bonus_balance_entries b JOIN employee_bonus_balance_entries r ON r.company_id=b.company_id AND r.reverses_id=b.id AND r.kind='reversal' WHERE b.company_id=$1 AND b.journal_id=ANY($2::uuid[]) LIMIT 1", [companyId, journalIds])).rowCount ?? 0) > 0;
}

async function payrollSettlement(c: PoolClient, x: CorrectionContext): Promise<PreparedCorrection> {
  const peek = (await c.query<{ bank_transaction_id: string }>('SELECT bank_transaction_id FROM payroll_settlement_allocations WHERE id=$1 AND company_id=$2', [x.sourceId, x.companyId])).rows[0];
  if (!peek) throw done();
  const status = await lockBankRow(c, x.companyId, peek.bank_transaction_id);
  const row = (await c.query<{ row: Record<string, unknown>; created_at: Date; amount: string; origin: string }>(
    `SELECT to_jsonb(p)||jsonb_build_object('liability_journal_id',l.journal_entry_id,'category',l.memo) "row",p.created_at,p.amount::text,l.journal_entry_id origin
       FROM payroll_settlement_allocations p JOIN journal_lines l ON l.id=p.liability_line_id AND l.company_id=p.company_id WHERE p.id=$1 AND p.company_id=$2 FOR UPDATE OF p`, [x.sourceId, x.companyId])).rows[0];
  if (!row) throw done();
  if (await hasBonusRefund(c, x.companyId, [x.journalId, row.origin])) throw refuse('CORRECTION_HAS_DEPENDENTS', 'Part of this bonus payment was already refunded by the employee; the refund relies on it');
  return {
    amount: row.amount, obligationId: null, documentId: null, bankTransactionId: peek.bank_transaction_id, snapshot: row.row, createdAt: row.created_at, notBefore: null,
    async apply(reversal) {
      await c.query('DELETE FROM payroll_settlement_allocations WHERE id=$1 AND company_id=$2', [x.sourceId, x.companyId]);
      await reverseBonusEntries(c, x, reversal.id);
      const left = (await c.query('SELECT 1 FROM payroll_settlement_allocations WHERE company_id=$1 AND bank_transaction_id=$2 LIMIT 1', [x.companyId, peek.bank_transaction_id])).rowCount;
      await releaseBankRow(c, x, peek.bank_transaction_id, status, left ? 'matched' : 'unmatched');
    },
  };
}

const RUN_COLUMNS = 'salary,allowances,legacy_allowances,housing_allowance,transportation_allowance,other_allowance,bonus,overtime,deductions,employer_contributions,prior_period_earnings,prior_period_employer';
const LATER_RUN = 'record the difference of each employee in a later payroll run instead';
export type PayrollRunBlocker = { code: string; message: string; details?: Record<string, unknown>; /** No step inside the run removes it: the difference goes to a later run. */ permanent: boolean };

/** Why the posted entry of a payroll run cannot be reversed now; null when it can. Also decides when a difference may go to a later run. */
export async function payrollRunBlocker(c: Pick<PoolClient, 'query'>, companyId: string, draftId: string, journalId: string, journalDate: string): Promise<PayrollRunBlocker | null> {
  // The run belongs to its own month: reversing it in another one would leave two months wrong.
  if ((await firstOpenDate(c, companyId, journalDate)) !== journalDate) return { code: 'CORRECTION_PAYROLL_MONTH_CLOSED', message: `The month of this payroll run is closed; ${LATER_RUN}`, permanent: true };
  if (await hasBonusRefund(c, companyId, [journalId])) return { code: 'CORRECTION_HAS_DEPENDENTS', message: `Part of a bonus paid by this run was already refunded; ${LATER_RUN}`, permanent: true };
  const n = (await c.query<{ posted: number; open: number; payments: number; later: number }>(
    `SELECT (SELECT COUNT(*)::int FROM payroll_recovery_corrections k JOIN payroll_employee_advance_recoveries r ON r.id=k.recovery_id AND r.company_id=k.company_id WHERE k.company_id=$1 AND r.draft_id=$2 AND k.status='posted') posted,
            (SELECT COUNT(*)::int FROM payroll_recovery_corrections k JOIN payroll_employee_advance_recoveries r ON r.id=k.recovery_id AND r.company_id=k.company_id WHERE k.company_id=$1 AND r.draft_id=$2 AND k.status IN ('pending','approved')) "open",
            (SELECT COUNT(*)::int FROM payroll_settlement_allocations p JOIN journal_lines l ON l.id=p.liability_line_id AND l.company_id=p.company_id WHERE p.company_id=$1 AND l.journal_entry_id=$3) payments,
            (SELECT COUNT(*)::int FROM payroll_prior_period_differences f JOIN payroll_drafts d ON d.id=f.draft_id AND d.company_id=f.company_id WHERE f.company_id=$1 AND f.origin_draft_id=$2 AND d.status<>'reversed') later`, [companyId, draftId, journalId])).rows[0]!;
  if (n.posted) return { code: 'CORRECTION_HAS_DEPENDENTS', message: `An advance recovery of this run was already corrected; ${LATER_RUN}`, permanent: true };
  if (n.open) return { code: 'CORRECTION_HAS_DEPENDENTS', message: 'Withdraw or reject the open corrections of the advance recoveries of this run first', permanent: false };
  if (n.later) return { code: 'CORRECTION_HAS_DEPENDENTS', message: 'A later payroll run already carries a difference of this run; remove it there first', permanent: false };
  if (n.payments) return { code: 'CORRECTION_HAS_PAYMENTS', message: 'Correct the payments of this payroll run first', details: { payments: n.payments }, permanent: false };
  return null;
}

async function payrollRun(c: PoolClient, x: CorrectionContext): Promise<PreparedCorrection> {
  if (x.reason.length < 10) throw new SourceCorrectionError(400, 'PAYMENT_CORRECTION_INVALID', 'A reason of at least 10 characters is required for a payroll run');
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`bonus-payroll-recognition:${x.companyId}`]);
  const d = (await c.query<{ row: Record<string, unknown>; created_at: Date; status: string; period_month: string; currency_code: string }>(
    'SELECT to_jsonb(d) "row",d.created_at,d.status,d.period_month::text,d.currency_code FROM payroll_drafts d WHERE d.id=$1 AND d.company_id=$2 FOR UPDATE', [x.sourceId, x.companyId])).rows[0];
  if (d?.status !== 'approved') throw done();
  // The payable lines too: a payment that is being recorded holds them.
  await c.query('SELECT 1 FROM journal_lines WHERE company_id=$1 AND journal_entry_id=$2 FOR UPDATE', [x.companyId, x.journalId]);
  const blocker = await payrollRunBlocker(c, x.companyId, x.sourceId, x.journalId, x.originalDate);
  if (blocker) throw refuse(blocker.code, blocker.message, blocker.details);
  return {
    amount: await journalTotal(c, x), obligationId: null, documentId: null, bankTransactionId: null, snapshot: d.row, createdAt: d.created_at, notBefore: null,
    latest: { date: x.originalDate, code: 'CORRECTION_PAYROLL_MONTH_CLOSED', message: `The month of this payroll run is closed; ${LATER_RUN}` },
    async apply(reversal) {
      const recoveries = await c.query("UPDATE payroll_employee_advance_recoveries SET status='reversed',ended_at=clock_timestamp(),end_reason=$3 WHERE company_id=$1 AND draft_id=$2 AND status='posted'", [x.companyId, x.sourceId, x.reason]);
      await reverseBonusEntries(c, x, reversal.id);
      await c.query("UPDATE payroll_drafts SET status='reversed',lifecycle_reason=$3,version=version+1,updated_at=NOW() WHERE id=$1 AND company_id=$2", [x.sourceId, x.companyId, x.reason]);
      if (!x.replace) return { reversed_recoveries: recoveries.rowCount };
      // The same lines as a new draft of the month. Advance recoveries are not copied: they are proposed or selected again, then reviewed.
      const id = randomUUID();
      await c.query('INSERT INTO payroll_drafts(id,company_id,period_month,currency_code,created_by) VALUES($1,$2,$3,$4,$5)', [id, x.companyId, d.period_month, d.currency_code, x.actor]);
      await c.query('INSERT INTO payroll_draft_contributors(company_id,draft_id,user_id) VALUES($1,$2,$3)', [x.companyId, id, x.actor]);
      await c.query(`INSERT INTO payroll_draft_employees(company_id,draft_id,employee_id,${RUN_COLUMNS}) SELECT company_id,$3,employee_id,${RUN_COLUMNS} FROM payroll_draft_employees WHERE company_id=$1 AND draft_id=$2`, [x.companyId, x.sourceId, id]);
      await c.query(
        `INSERT INTO payroll_prior_period_differences(company_id,draft_id,employee_id,origin_draft_id,kind,amount,reason,prior_period_materiality,prior_period_basis,created_by)
         SELECT company_id,$3,employee_id,origin_draft_id,kind,amount,reason,prior_period_materiality,prior_period_basis,$4 FROM payroll_prior_period_differences WHERE company_id=$1 AND draft_id=$2`, [x.companyId, x.sourceId, id, x.actor]);
      await audit.logEvent({ company_id: x.companyId, actor_user_id: x.actor, action: 'payroll.draft.create', entity_type: 'payroll_draft', entity_id: id, before_data: null, after_data: { period_month: d.period_month, replaces_draft_id: x.sourceId }, reason: x.reason }, c);
      return { replacement_payroll_draft_id: id, reversed_recoveries: recoveries.rowCount };
    },
  };
}

async function assetDisposal(c: PoolClient, x: CorrectionContext): Promise<PreparedCorrection> {
  const peek = (await c.query<{ asset_id: string }>('SELECT asset_id FROM asset_disposals WHERE id=$1 AND company_id=$2', [x.sourceId, x.companyId])).rows[0];
  if (!peek) throw done();
  const asset = (await c.query<{ id: string; asset_number: string; acquisition_cost: string; residual_value: string; opening_accumulated_depreciation: string; useful_life_months: number | null; depreciation_start_date: string | null; source_invoice_line_id: string | null; accumulated: string | null; expense: string | null }>(
    `SELECT a.id,a.asset_number,a.acquisition_cost::text,a.residual_value::text,a.opening_accumulated_depreciation::text,a.useful_life_months,a.depreciation_start_date::text,a.source_invoice_line_id,
            COALESCE(p.accumulated_depreciation_account_id,k.accumulated_depreciation_account_id) accumulated,COALESCE(p.depreciation_expense_account_id,k.depreciation_expense_account_id) expense
       FROM fixed_assets a JOIN asset_categories k ON k.id=a.asset_category_id AND k.company_id=a.company_id LEFT JOIN asset_category_depreciation_policies p ON p.id=a.depreciation_policy_version_id AND p.company_id=a.company_id
      WHERE a.id=$1 AND a.company_id=$2 FOR UPDATE OF a`, [peek.asset_id, x.companyId])).rows[0]!;
  const d = (await c.query<{ row: Record<string, unknown>; created_at: Date; materiality: string | null; document_id: string | null; obligation_id: string | null; year_end: string; closed: boolean }>(
    `SELECT to_jsonb(d) "row",d.created_at,d.prior_period_materiality materiality,d.source_sale_document_id document_id,d.source_obligation_id obligation_id,f.end_date::text year_end,
            EXISTS(SELECT 1 FROM fiscal_years y WHERE y.company_id=d.company_id AND y.status='closed' AND (d.disposal_date BETWEEN y.start_date AND y.end_date OR $3::date BETWEEN y.start_date AND y.end_date)) closed
       FROM asset_disposals d JOIN fiscal_years f ON f.company_id=d.company_id AND $3::date BETWEEN f.start_date AND f.end_date WHERE d.id=$1 AND d.company_id=$2 FOR UPDATE OF d`, [x.sourceId, x.companyId, x.originalDate])).rows[0];
  if (!d) throw done();
  const yearClosed = { code: 'CORRECTION_DISPOSAL_YEAR_CLOSED', message: 'A disposal of a closed fiscal year is not reversed: its treatment is a decision of the accountant' };
  if (d.closed || d.materiality !== null) throw refuse(yearClosed.code, yearClosed.message);
  // A note registered after the disposal went to other income or other expense; with the asset back in the register it would belong to its cost.
  if (asset.source_invoice_line_id && (await c.query(
    `SELECT 1 FROM invoice_adjustment_lines l JOIN invoice_adjustments a ON a.id=l.adjustment_id AND a.company_id=l.company_id JOIN journal_entries j ON j.id=$3 AND j.company_id=a.company_id
      WHERE l.company_id=$1 AND l.invoice_line_id=$2 AND a.status='approved' AND a.approved_at>j.posted_at HAVING SUM(CASE a.adjustment_type WHEN 'credit' THEN -l.net_amount ELSE l.net_amount END)<>0`, [x.companyId, asset.source_invoice_line_id, x.journalId])).rowCount) {
    throw refuse('CORRECTION_HAS_DEPENDENTS', 'A credit or debit note was registered on this asset after its disposal; offset it with an opposite note first');
  }
  const adjustments = (await c.query<{ id: string; journal_entry_id: string; accounting_date: string; amount: string; row: Record<string, unknown>; created_at: Date }>(
    `SELECT a.id,a.journal_entry_id,a.accounting_date::text,ABS(a.amount)::text amount,a.created_at,
            to_jsonb(a)||jsonb_build_object('lines',(SELECT jsonb_agg(to_jsonb(l)) FROM asset_depreciation_adjustment_lines l WHERE l.company_id=a.company_id AND l.adjustment_id=a.id)) "row"
       FROM asset_depreciation_adjustments a WHERE a.company_id=$1 AND a.disposal_id=$2 ORDER BY a.accounting_date,a.id`, [x.companyId, x.sourceId])).rows;
  const openDate = async (from: string) => {
    const date = await firstOpenDate(c, x.companyId, from);
    if (date && date <= d.year_end) return date;
    // The depreciation of the running month is dated on its last day, which is still to come.
    try { await assertAccountingDateWritable(x.companyId, from, c); } catch { throw refuse('CORRECTION_NO_OPEN_DATE', 'No open month is left in the fiscal year of the disposal; open one first'); }
    return from;
  };
  return {
    amount: await journalTotal(c, x), obligationId: d.obligation_id, documentId: d.document_id, bankTransactionId: null, createdAt: d.created_at, notBefore: null,
    snapshot: { ...d.row, depreciation_adjustments: adjustments.map((a) => a.row) },
    latest: { date: d.year_end, code: 'CORRECTION_NO_OPEN_DATE', message: 'No open month is left in the fiscal year of the disposal; open one first' },
    async apply() {
      for (const a of adjustments) {
        const date = await openDate(a.accounting_date);
        const reversal = await reverseJournalInTransaction(c, x.companyId, x.actor, a.journal_entry_id, { accountingDate: date, reason: x.reason }, 'asset_depreciation_adjustment');
        await c.query(
          `INSERT INTO posted_source_corrections(company_id,source_type,source_id,original_journal_id,reversal_journal_id,document_id,amount,original_date,reversal_date,reason,snapshot,source_created_at,created_by)
           VALUES($1,'asset_depreciation_adjustment',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [x.companyId, a.id, a.journal_entry_id, reversal.reversal.id, d.document_id, a.amount, a.accounting_date, date, x.reason, JSON.stringify(a.row), a.created_at, x.actor]);
        await c.query('DELETE FROM asset_depreciation_adjustment_lines WHERE company_id=$1 AND adjustment_id=$2', [x.companyId, a.id]);
        await c.query('DELETE FROM asset_depreciation_adjustments WHERE company_id=$1 AND id=$2', [x.companyId, a.id]);
      }
      await c.query('DELETE FROM asset_disposals WHERE id=$1 AND company_id=$2', [x.sourceId, x.companyId]);
      return { reversed_depreciation_adjustments: adjustments.map((a) => a.id) };
    },
    // The asset is in use again, so it is depreciated as if it had never left. Months closed meanwhile are charged by one entry in the first open month.
    async after(correctionId, reversalDate) {
      const rows = await restoredSchedule(c, x.companyId, asset);
      if (!rows) throw refuse('ASSET_SCHEDULE_NOT_REPRODUCIBLE', 'The depreciation schedule before the disposal cannot be rebuilt exactly');
      const closed = new Set((await c.query<{ d: string; year: boolean }>(
        `SELECT x.d::text d,EXISTS(SELECT 1 FROM fiscal_years f WHERE f.company_id=$1 AND f.status='closed' AND x.d BETWEEN f.start_date AND f.end_date) "year" FROM unnest($2::date[]) x(d)
          WHERE EXISTS(SELECT 1 FROM fiscal_years f WHERE f.company_id=$1 AND f.status='closed' AND x.d BETWEEN f.start_date AND f.end_date) OR EXISTS(SELECT 1 FROM monthly_close_periods m WHERE m.company_id=$1 AND m.status='closed' AND x.d BETWEEN m.period_start AND m.period_end)`,
        [x.companyId, rows.map((r) => r.periodEnd)])).rows.map((r) => { if (r.year) throw refuse(yearClosed.code, yearClosed.message); return r.d; }));
      const late = rows.filter((r) => closed.has(r.periodEnd)), rest = rows.filter((r) => !closed.has(r.periodEnd));
      const held = (await loadEntries(c, x.companyId, asset.id)).reduce((sum, e) => sum + effective(e), 0n), opening = cents(asset.opening_accumulated_depreciation)! + held;
      let catchUp: Record<string, unknown> | null = null;
      if (late.length) {
        const entries = await insertZeroPostedRows(c, x.companyId, asset.id, late), last = late[late.length - 1]!.periodEnd;
        catchUp = await postDepreciationAdjustment(c, x.companyId, x.actor, {
          assetId: asset.id, reference: asset.asset_number, label: 'Depreciation of closed months after a reversed disposal', date: await openDate(last > reversalDate ? last : reversalDate), owner: { source_correction_id: correctionId },
          parts: late.map((r, i) => ({ entry_id: entries[i]!, amount: cents(r.amount)!, prior: false })), accounts: { accumulated: asset.accumulated!, expense: asset.expense!, retained: null },
        });
      }
      const charged = late.reduce((sum, r) => sum + cents(r.amount)!, 0n);
      await insertPendingRows(c, x.companyId, asset.id, runBalances(cents(asset.acquisition_cost)!, opening + charged, rest.map((r) => ({ ...r, amount: cents(r.amount)! }))));
      const status = asset.useful_life_months && !rest.length ? 'fully_depreciated' : 'active';
      await c.query('UPDATE fixed_assets SET status=$3,disposed_at=NULL,updated_at=NOW() WHERE id=$1 AND company_id=$2', [asset.id, x.companyId, status]);
      const result = { asset_id: asset.id, status, restored_periods: rest.length, charged_closed_periods: late.length, closed_period_depreciation: money(charged), catch_up_journal_id: (catchUp?.['journal_entry_id'] as string | undefined) ?? null };
      await audit.logEvent({ company_id: x.companyId, actor_user_id: x.actor, action: 'asset.disposal.reverse', entity_type: 'fixed_asset', entity_id: asset.id, before_data: { status: 'disposed', disposal_id: x.sourceId }, after_data: result, reason: x.reason }, c);
      return { asset: result };
    },
  };
}

async function vatCorrection(c: PoolClient, x: CorrectionContext): Promise<PreparedCorrection> {
  const v = (await c.query<{ row: Record<string, unknown>; created_at: Date; document_id: string | null; materiality: string | null; linked: boolean; reversed: boolean }>(
    `SELECT to_jsonb(v) "row",v.created_at,v.document_id,v.prior_period_materiality materiality,EXISTS(SELECT 1 FROM asset_restatement_links k WHERE k.company_id=v.company_id AND k.vat_correction_id=v.id) linked,
            EXISTS(SELECT 1 FROM posted_source_corrections k WHERE k.company_id=v.company_id AND k.source_type='vat_correction' AND k.source_id=v.id) reversed
       FROM vat_corrections v WHERE v.id=$1 AND v.company_id=$2 FOR UPDATE`, [x.sourceId, x.companyId])).rows[0];
  if (!v || v.reversed) throw done();
  if (v.linked || v.materiality === 'material') throw refuse('CORRECTION_VAT_RESTATED', 'This correction carries a restatement of a closed year and is not reversed');
  return { amount: await journalTotal(c, x), obligationId: null, documentId: v.document_id, bankTransactionId: null, snapshot: v.row, createdAt: v.created_at, notBefore: null, async apply() { /* The record stays as history; the difference shows again. */ } };
}

const PREPARE: Record<RemainingSource, (c: PoolClient, x: CorrectionContext) => Promise<PreparedCorrection>> = {
  personal_payment: personalPayment, personal_payment_reimbursement: reimbursement, payroll: payrollRun, payroll_settlement: payrollSettlement, asset_disposal: assetDisposal, vat_correction: vatCorrection,
};
export const isRemainingSource = (kind: string): kind is RemainingSource => (REMAINING_SOURCES as readonly string[]).includes(kind);
export const prepareRemainingCorrection = (c: PoolClient, kind: RemainingSource, x: CorrectionContext) => PREPARE[kind](c, x);
