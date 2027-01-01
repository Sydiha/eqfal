import type { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { hasPrivilegedFinancialAuthority } from '../memberships/privileged-financial-authority';
import { installmentError, withInstallmentTx } from './advance-installment-errors';

/**
 * ADVANCE-PLAN-01 / PR-B: salary advance installment plans (migration 138).
 *
 * Plans and installments are scheduling intent only. Nothing here creates,
 * selects, reserves, posts or releases payroll recoveries, journals or bank
 * records; money still moves only through the existing payroll recovery
 * lifecycle (126). Payroll proposals and cap enforcement belong to PR-C.
 *
 * Lock order matches the 138 recovery link trigger: advance -> installments -> plans.
 * `row_version` is the PostgreSQL row version (xmin) used for optimistic locking.
 */
export type PlanInput = {
  idempotencyKey: string;
  method: 'fixed' | 'percentage';
  fixedAmount: string | null;
  percentage: string | null;
  firstMonth: string;
  agreementDate: string | null;
  agreementReference: string | null;
  agreementDocumentId: string | null;
  supersedesPlanId: string | null;
};

type PlanRow = {
  id: string; advance_id: string; employee_id: string; method: 'fixed' | 'percentage'; fixed_amount: string | null; percentage: string | null;
  first_month: string; agreement_date: string | null; agreement_reference: string | null; agreement_document_id: string | null;
  supersedes_plan_id: string | null; status: 'draft' | 'approved' | 'superseded' | 'cancelled'; idempotency_key: string; created_by: string; row_version: string;
} & Record<string, unknown>;

type AdvanceRow = { id: string; employee_id: string; status: string; issue_date: string; issue_month: string };

const PLAN_COLUMNS = `id,company_id,advance_id,employee_id,method,fixed_amount::text,percentage::text,first_month::text,agreement_date::text,agreement_reference,agreement_document_id,
 supersedes_plan_id,status,idempotency_key,created_by,created_at::text,approved_by,approved_at::text,ended_by,ended_at::text,end_reason,xmin::text row_version`;
/** Payroll recovery state of an installment, derived from the recovery lifecycle (never stored): posted > reserved > selected. */
const RECOVERY_COLUMNS = `,(SELECT r.status FROM payroll_employee_advance_recoveries r WHERE r.company_id=i.company_id AND r.installment_id=i.id AND r.status IN('selected','reserved','posted')
   ORDER BY CASE r.status WHEN 'posted' THEN 1 WHEN 'reserved' THEN 2 ELSE 3 END LIMIT 1) recovery_status,
 (SELECT r.amount::text FROM payroll_employee_advance_recoveries r WHERE r.company_id=i.company_id AND r.installment_id=i.id AND r.status IN('selected','reserved','posted')
   ORDER BY CASE r.status WHEN 'posted' THEN 1 WHEN 'reserved' THEN 2 ELSE 3 END LIMIT 1) recovery_amount`;
const INSTALLMENT_COLUMNS = `i.id,i.plan_id,i.advance_id,i.employee_id,i.due_month::text,i.status,i.wage_base_amount::text,i.agreed_amount::text,i.policy_id,i.policy_cap_amount::text,
 i.net_available_amount::text,i.proposed_amount::text,i.limited_by,i.reason,i.created_by,i.created_at::text,i.updated_by,i.updated_at::text${RECOVERY_COLUMNS}`;
/** Same freeze rule as guard_employee_advance_installment (138). */
const NOT_FROZEN = `NOT EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=i.company_id AND r.installment_id=i.id AND r.status IN('reserved','posted'))
 AND NOT EXISTS(SELECT 1 FROM payroll_drafts d WHERE d.company_id=i.company_id AND d.period_month=i.due_month AND d.status NOT IN ('draft','reversed'))`;
/** Recognized advance balance, same derivation as the salary advance list (126 corrections included). */
const BALANCE = `a.amount-COALESCE((SELECT sum(r.amount) FROM payroll_employee_advance_recoveries r WHERE r.company_id=a.company_id AND r.advance_id=a.id AND r.status='posted'),0)
 +COALESCE((SELECT sum(c.amount) FROM payroll_recovery_corrections c JOIN payroll_employee_advance_recoveries r ON r.id=c.recovery_id AND r.company_id=c.company_id WHERE c.company_id=a.company_id AND r.advance_id=a.id AND c.status='posted'),0)`;
export const MAX_SCHEDULE_MONTHS = 60;

const planMissing = () => installmentError(404, 'ADVANCE_INSTALLMENT_PLAN_NOT_FOUND', 'Installment plan not found');
const advanceMissing = () => installmentError(404, 'EMPLOYEE_SALARY_ADVANCE_NOT_FOUND', 'Employee salary advance not found');
const stale = () => installmentError(409, 'ADVANCE_INSTALLMENT_PLAN_CONFLICT', 'Installment plan has changed; refresh and retry');
const recoveryActive = () => installmentError(409, 'ADVANCE_INSTALLMENT_RECOVERY_ACTIVE', 'Release the selected or reserved payroll recovery first');
const terms = (p: PlanRow) => ({
  method: p.method, fixed_amount: p.fixed_amount, percentage: p.percentage, first_month: p.first_month, agreement_date: p.agreement_date,
  agreement_reference: p.agreement_reference, agreement_document_id: p.agreement_document_id, supersedes_plan_id: p.supersedes_plan_id,
});
const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 10);
};
const monthsBetween = (from: string, to: string) => {
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  return (ty - fy) * 12 + (tm - fm);
};
const cents = (v: string) => { const [w, f = ''] = v.split('.'); return BigInt(w!) * 100n + BigInt((f + '00').slice(0, 2)); };

export class AdvanceInstallmentPlanService {
  private audit = new AuditLogRepository();
  constructor(private db: Pool) {}

  private async advance(c: Pick<PoolClient, 'query'>, company: string, id: string, lock = false) {
    const row = (await c.query<AdvanceRow>(`SELECT id,employee_id,status,issue_date::text,date_trunc('month',issue_date)::date::text issue_month
      FROM employee_salary_advances WHERE id=$1 AND company_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, company])).rows[0];
    if (!row) throw advanceMissing();
    return row;
  }

  private async plan(c: Pick<PoolClient, 'query'>, company: string, id: string, lock = false) {
    const row = (await c.query<PlanRow>(`SELECT ${PLAN_COLUMNS} FROM employee_advance_installment_plans WHERE id=$1 AND company_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, company])).rows[0];
    if (!row) throw planMissing();
    return row;
  }

  private async hasActiveRecovery(c: PoolClient, company: string, planId: string) {
    return !!(await c.query(`SELECT 1 FROM payroll_employee_advance_recoveries r JOIN employee_advance_installments i ON i.id=r.installment_id AND i.company_id=r.company_id
      WHERE i.company_id=$1 AND i.plan_id=$2 AND r.status IN('selected','reserved') LIMIT 1`, [company, planId])).rowCount;
  }

  private async policyFor(c: Pick<PoolClient, 'query'>, company: string, month: string) {
    return (await c.query<{ id: string; advance_recovery_max_pct: string }>(`SELECT id,advance_recovery_max_pct::text FROM payroll_deduction_policies
      WHERE company_id=$1 AND status='approved' AND effective_from<=$2 ORDER BY effective_from DESC LIMIT 1`, [company, month])).rows[0] ?? null;
  }

  /** Every plan version of one advance (newest first) and its installment schedule. */
  async listForAdvance(company: string, advanceId: string) {
    await this.advance(this.db, company, advanceId);
    const [plans, installments, balance] = await Promise.all([
      this.db.query<PlanRow>(`SELECT ${PLAN_COLUMNS} FROM employee_advance_installment_plans WHERE company_id=$1 AND advance_id=$2 ORDER BY created_at DESC,id`, [company, advanceId]),
      this.db.query(`SELECT ${INSTALLMENT_COLUMNS} FROM employee_advance_installments i WHERE i.company_id=$1 AND i.advance_id=$2 ORDER BY i.due_month`, [company, advanceId]),
      this.db.query<{ outstanding: string }>(`SELECT CASE WHEN a.status='issued' THEN (${BALANCE}) ELSE 0 END::text outstanding FROM employee_salary_advances a WHERE a.id=$1 AND a.company_id=$2`, [advanceId, company]),
    ]);
    return { advance_id: advanceId, outstanding_amount: balance.rows[0]?.outstanding ?? '0.00', plans: plans.rows, installments: installments.rows };
  }

  async get(company: string, planId: string) {
    const plan = await this.plan(this.db, company, planId);
    const installments = (await this.db.query(`SELECT ${INSTALLMENT_COLUMNS} FROM employee_advance_installments i WHERE i.company_id=$1 AND i.plan_id=$2 ORDER BY i.due_month`, [company, planId])).rows;
    return { plan, installments };
  }

  /** Creates a draft plan, or a draft rescheduling version when `supersedesPlanId` names the approved plan. Idempotent per (actor, key). */
  async create(company: string, actor: string, advanceId: string, input: PlanInput) {
    return withInstallmentTx(this.db, async c => {
      const advance = await this.advance(c, company, advanceId, true);
      const replay = (await c.query<PlanRow>(`SELECT ${PLAN_COLUMNS} FROM employee_advance_installment_plans WHERE company_id=$1 AND created_by=$2 AND idempotency_key=$3`, [company, actor, input.idempotencyKey])).rows[0];
      if (replay) {
        const same = replay.advance_id === advanceId && replay.method === input.method
          && (replay.fixed_amount === null ? input.fixedAmount === null : input.fixedAmount !== null && cents(replay.fixed_amount) === cents(input.fixedAmount))
          && (replay.percentage === null ? input.percentage === null : input.percentage !== null && cents(replay.percentage) === cents(input.percentage))
          && replay.first_month === input.firstMonth && replay.agreement_date === input.agreementDate && replay.agreement_reference === input.agreementReference
          && replay.agreement_document_id === input.agreementDocumentId && replay.supersedes_plan_id === input.supersedesPlanId;
        if (!same) throw installmentError(409, 'ADVANCE_INSTALLMENT_IDEMPOTENCY_CONFLICT', 'Idempotency key was already used with a different request');
        return { plan: replay, replayed: true };
      }
      if (advance.status !== 'issued') throw installmentError(409, 'ADVANCE_INSTALLMENT_ADVANCE_NOT_ISSUED', 'The salary advance must be issued first');
      if (input.firstMonth < advance.issue_month) throw installmentError(409, 'ADVANCE_INSTALLMENT_FIRST_MONTH_BEFORE_ISSUE', 'The first installment month cannot precede the advance issue month');
      if (!await this.policyFor(c, company, input.firstMonth)) throw installmentError(409, 'ADVANCE_INSTALLMENT_POLICY_REQUIRED', 'An approved payroll deduction policy covering the first month is required');
      const approved = (await c.query<{ id: string }>("SELECT id FROM employee_advance_installment_plans WHERE company_id=$1 AND advance_id=$2 AND status='approved'", [company, advanceId])).rows[0];
      if (input.supersedesPlanId) {
        if (approved?.id !== input.supersedesPlanId) throw installmentError(409, 'ADVANCE_INSTALLMENT_SUPERSEDE_TARGET_INVALID', 'Only the currently approved plan of this advance can be rescheduled');
      } else if (approved) {
        throw installmentError(409, 'ADVANCE_INSTALLMENT_PLAN_ACTIVE_EXISTS', 'This advance already has an approved installment plan; create a rescheduling plan instead');
      }
      if (input.agreementDocumentId && !(await c.query('SELECT 1 FROM documents WHERE id=$1 AND company_id=$2', [input.agreementDocumentId, company])).rowCount) {
        throw installmentError(404, 'ADVANCE_INSTALLMENT_AGREEMENT_DOCUMENT_NOT_FOUND', 'Agreement document not found in the active company');
      }
      const plan = (await c.query<PlanRow>(`INSERT INTO employee_advance_installment_plans(company_id,advance_id,employee_id,method,fixed_amount,percentage,first_month,agreement_date,agreement_reference,agreement_document_id,supersedes_plan_id,idempotency_key,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${PLAN_COLUMNS}`,
      [company, advanceId, advance.employee_id, input.method, input.fixedAmount, input.percentage, input.firstMonth, input.agreementDate, input.agreementReference, input.agreementDocumentId, input.supersedesPlanId, input.idempotencyKey, actor])).rows[0]!;
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'employee_salary_advance.installment_plan.create', entity_type: 'employee_advance_installment_plan', entity_id: plan.id, after_data: { status: 'draft', advance_id: advanceId, ...terms(plan) } }, c);
      return { plan, replayed: false };
    });
  }

  /**
   * Edits the terms of a DRAFT plan in place (no cancel and recreate). Only drafts: an approved plan
   * is changed through rescheduling. Same validation as create(); optimistic lock on row_version.
   */
  async updateDraft(company: string, actor: string, planId: string, rowVersion: string, input: Omit<PlanInput, 'idempotencyKey' | 'supersedesPlanId'>) {
    return withInstallmentTx(this.db, async c => {
      const peek = await this.plan(c, company, planId);
      const advance = await this.advance(c, company, peek.advance_id, true);
      const plan = await this.plan(c, company, planId, true);
      if (plan.status !== 'draft' || plan.row_version !== rowVersion) throw stale();
      if (advance.status !== 'issued') throw installmentError(409, 'ADVANCE_INSTALLMENT_ADVANCE_NOT_ISSUED', 'The salary advance must be issued first');
      if (input.firstMonth < advance.issue_month) throw installmentError(409, 'ADVANCE_INSTALLMENT_FIRST_MONTH_BEFORE_ISSUE', 'The first installment month cannot precede the advance issue month');
      if (!await this.policyFor(c, company, input.firstMonth)) throw installmentError(409, 'ADVANCE_INSTALLMENT_POLICY_REQUIRED', 'An approved payroll deduction policy covering the first month is required');
      if (input.agreementDocumentId && !(await c.query('SELECT 1 FROM documents WHERE id=$1 AND company_id=$2', [input.agreementDocumentId, company])).rowCount) {
        throw installmentError(404, 'ADVANCE_INSTALLMENT_AGREEMENT_DOCUMENT_NOT_FOUND', 'Agreement document not found in the active company');
      }
      const after = (await c.query<PlanRow>(`UPDATE employee_advance_installment_plans SET method=$3,fixed_amount=$4,percentage=$5,first_month=$6,agreement_date=$7,agreement_reference=$8,agreement_document_id=$9
        WHERE id=$1 AND company_id=$2 AND status='draft' RETURNING ${PLAN_COLUMNS}`,
      [planId, company, input.method, input.fixedAmount, input.percentage, input.firstMonth, input.agreementDate, input.agreementReference, input.agreementDocumentId])).rows[0];
      if (!after) throw stale();
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'employee_salary_advance.installment_plan.update_draft', entity_type: 'employee_advance_installment_plan', entity_id: planId, before_data: terms(plan), after_data: terms(after) }, c);
      return { plan: after };
    });
  }

  /**
   * Approves a draft. For a rescheduling version, atomically supersedes the old
   * plan and moves its not-yet-frozen months from the new first month onward to
   * the new plan (earlier and frozen months stay as history of the old plan).
   */
  async approve(company: string, actor: string, planId: string, rowVersion: string) {
    return withInstallmentTx(this.db, async c => {
      const peek = await this.plan(c, company, planId);
      await this.advance(c, company, peek.advance_id, true);
      if (peek.supersedes_plan_id) {
        await c.query('SELECT 1 FROM employee_advance_installments WHERE company_id=$1 AND plan_id=$2 ORDER BY due_month FOR UPDATE', [company, peek.supersedes_plan_id]);
      }
      const plan = await this.plan(c, company, planId, true);
      if (plan.status !== 'draft' || plan.row_version !== rowVersion) throw stale();
      if (plan.created_by === actor && !await hasPrivilegedFinancialAuthority(c, company, actor)) {
        throw installmentError(403, 'ADVANCE_INSTALLMENT_PLAN_SELF_APPROVAL', 'A different user must approve this installment plan');
      }
      if (!plan.agreement_date || (!plan.agreement_reference && !plan.agreement_document_id)) {
        throw installmentError(409, 'ADVANCE_INSTALLMENT_AGREEMENT_REQUIRED', 'Employee agreement date and a reference or document are required before approval');
      }
      const policy = await this.policyFor(c, company, plan.first_month);
      if (!policy) throw installmentError(409, 'ADVANCE_INSTALLMENT_POLICY_REQUIRED', 'An approved payroll deduction policy covering the first month is required');
      let superseded: PlanRow | null = null;
      if (plan.supersedes_plan_id) {
        const old = await this.plan(c, company, plan.supersedes_plan_id, true);
        if (old.status !== 'approved' || old.advance_id !== plan.advance_id) throw installmentError(409, 'ADVANCE_INSTALLMENT_SUPERSEDE_TARGET_INVALID', 'The plan being rescheduled is no longer the approved plan');
        if (await this.hasActiveRecovery(c, company, old.id)) throw recoveryActive();
        superseded = (await c.query<PlanRow>(`UPDATE employee_advance_installment_plans SET status='superseded',ended_by=$3,ended_at=NOW(),end_reason=$4 WHERE id=$1 AND company_id=$2 AND status='approved' RETURNING ${PLAN_COLUMNS}`,
          [old.id, company, actor, `Superseded by rescheduled installment plan ${plan.id}`])).rows[0] ?? null;
        if (!superseded) throw stale();
      }
      const approved = (await c.query<PlanRow>(`UPDATE employee_advance_installment_plans SET status='approved',approved_by=$3,approved_at=NOW() WHERE id=$1 AND company_id=$2 AND status='draft' RETURNING ${PLAN_COLUMNS}`, [planId, company, actor])).rows[0];
      if (!approved) throw stale();
      let moved: string[] = [];
      if (superseded) {
        moved = (await c.query<{ due_month: string }>(`UPDATE employee_advance_installments i SET plan_id=$3,agreed_amount=$5,wage_base_amount=NULL,policy_id=NULL,policy_cap_amount=NULL,
            net_available_amount=NULL,proposed_amount=NULL,limited_by=NULL,updated_by=$6
          WHERE i.company_id=$1 AND i.plan_id=$2 AND i.due_month>=$4 AND ${NOT_FROZEN} RETURNING i.due_month::text`,
        [company, superseded.id, planId, approved.first_month, approved.method === 'fixed' ? approved.fixed_amount : null, actor])).rows.map(r => r.due_month).sort();
        await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'employee_salary_advance.installment_plan.supersede', entity_type: 'employee_advance_installment_plan', entity_id: superseded.id, before_data: { status: 'approved' }, after_data: { status: 'superseded', superseded_by: planId, moved_months: moved } }, c);
      }
      const warnings: string[] = [];
      const carriedDeferred = moved.length ? (await c.query<{ due_month: string }>(`SELECT due_month::text FROM employee_advance_installments WHERE company_id=$1 AND plan_id=$2 AND status='deferred' AND due_month=ANY($3::date[]) ORDER BY due_month`, [company, planId, moved])).rows.map(r => r.due_month) : [];
      if (carriedDeferred.length) warnings.push('ADVANCE_INSTALLMENT_DEFERRED_MONTHS_CARRIED');
      if (approved.method === 'percentage' && approved.percentage && cents(approved.percentage) > cents(policy.advance_recovery_max_pct)) warnings.push('ADVANCE_INSTALLMENT_EXCEEDS_POLICY_CAP');
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'employee_salary_advance.installment_plan.approve', entity_type: 'employee_advance_installment_plan', entity_id: planId, before_data: { status: 'draft' }, after_data: { status: 'approved', policy_id: policy.id, supersedes_plan_id: approved.supersedes_plan_id, warnings } }, c);
      return { plan: approved, superseded_plan: superseded, moved_months: moved, carried_deferred_months: carriedDeferred, warnings };
    });
  }

  /** Draft plans: installment.manage. Approved plans additionally need installment.approve (checked by the caller flag). */
  async cancel(company: string, actor: string, planId: string, rowVersion: string, reason: string, canApprove: boolean) {
    return withInstallmentTx(this.db, async c => {
      const peek = await this.plan(c, company, planId);
      await this.advance(c, company, peek.advance_id, true);
      const plan = await this.plan(c, company, planId, true);
      if (!['draft', 'approved'].includes(plan.status) || plan.row_version !== rowVersion) throw stale();
      if (plan.status === 'approved') {
        if (!canApprove) throw installmentError(403, 'ADVANCE_INSTALLMENT_CANCEL_REQUIRES_APPROVER', 'Cancelling an approved plan requires installment approval permission');
        if (await this.hasActiveRecovery(c, company, planId)) throw recoveryActive();
      }
      const after = (await c.query<PlanRow>(`UPDATE employee_advance_installment_plans SET status='cancelled',ended_by=$3,ended_at=NOW(),end_reason=$4 WHERE id=$1 AND company_id=$2 AND status=$5 RETURNING ${PLAN_COLUMNS}`,
        [planId, company, actor, reason, plan.status])).rows[0];
      if (!after) throw stale();
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'employee_salary_advance.installment_plan.cancel', entity_type: 'employee_advance_installment_plan', entity_id: planId, before_data: { status: plan.status }, after_data: { status: 'cancelled', reason } }, c);
      return { plan: after };
    });
  }

  /**
   * Adds month rows (status 'due') from the plan's first month through `throughMonth`.
   * Existing months of this plan are kept; unused months of a cancelled or superseded plan
   * are adopted; months whose payroll already left draft are skipped.
   * Rows hold the agreed amount only; caps and proposals are computed in PR-C.
   */
  async schedule(company: string, actor: string, planId: string, throughMonth: string, acknowledgedResetMonths: string[] = []) {
    return withInstallmentTx(this.db, async c => {
      const peek = await this.plan(c, company, planId);
      await this.advance(c, company, peek.advance_id, true);
      await c.query('SELECT 1 FROM employee_advance_installments WHERE company_id=$1 AND advance_id=$2 ORDER BY due_month FOR UPDATE', [company, peek.advance_id]);
      const plan = await this.plan(c, company, planId, true);
      if (plan.status !== 'approved') throw installmentError(409, 'ADVANCE_INSTALLMENT_PLAN_NOT_APPROVED', 'Only an approved plan can be scheduled');
      const span = monthsBetween(plan.first_month, throughMonth);
      if (span < 0 || span >= MAX_SCHEDULE_MONTHS) throw installmentError(400, 'ADVANCE_INSTALLMENT_SCHEDULE_RANGE_INVALID', `Schedule must end on or after the first month and cover at most ${MAX_SCHEDULE_MONTHS} months`);
      const months = Array.from({ length: span + 1 }, (_, i) => addMonths(plan.first_month, i));
      // Months left on a cancelled or superseded plan of this advance are adopted by
      // this approved plan when unused: not frozen (no reserved/posted recovery, payroll
      // still draft) and no selected recovery. The row keeps its id, so the unique
      // (company, advance, month) row and any released recovery history stay intact.
      // PR-C: adoption resets deferred months of the ended plan to due. Report them so
      // the UI can warn; the preview endpoint shows the same list before scheduling.
      const resetDeferred = (await c.query<{ due_month: string }>(`SELECT i.due_month::text FROM employee_advance_installments i JOIN employee_advance_installment_plans p ON p.id=i.plan_id AND p.company_id=i.company_id
        WHERE p.status IN('cancelled','superseded') AND i.status='deferred' AND i.company_id=$1 AND i.advance_id=$2 AND i.due_month=ANY($3::date[]) AND ${NOT_FROZEN}
          AND NOT EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=i.company_id AND r.installment_id=i.id AND r.status='selected') ORDER BY i.due_month`,
      [company, plan.advance_id, months])).rows.map(r => r.due_month);
      // Server-side gate, evaluated against the rows locked above (not the earlier preview): the
      // caller must acknowledge every deferred month that is about to be reset. Nothing is written
      // before this point, so a rejection leaves the database untouched.
      const acknowledged = new Set(acknowledgedResetMonths);
      if (resetDeferred.some(m => !acknowledged.has(m))) {
        throw installmentError(409, 'ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET', 'Scheduling would reset deferred months to due; acknowledge the listed months to continue', { reset_deferred_months: resetDeferred });
      }
      const adopted = (await c.query<{ due_month: string }>(`UPDATE employee_advance_installments i SET plan_id=$3,status='due',reason=NULL,agreed_amount=$5,wage_base_amount=NULL,
          policy_id=NULL,policy_cap_amount=NULL,net_available_amount=NULL,proposed_amount=NULL,limited_by=NULL,updated_by=$6
        FROM employee_advance_installment_plans p
        WHERE p.id=i.plan_id AND p.company_id=i.company_id AND p.status IN('cancelled','superseded')
          AND i.company_id=$1 AND i.advance_id=$2 AND i.due_month=ANY($4::date[]) AND ${NOT_FROZEN}
          AND NOT EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=i.company_id AND r.installment_id=i.id AND r.status='selected')
        RETURNING i.due_month::text`,
      [company, plan.advance_id, planId, months, plan.method === 'fixed' ? plan.fixed_amount : null, actor])).rows.map(r => r.due_month).sort();
      const existing = new Set((await c.query<{ due_month: string }>('SELECT due_month::text FROM employee_advance_installments WHERE company_id=$1 AND advance_id=$2 AND due_month=ANY($3::date[])', [company, plan.advance_id, months])).rows.map(r => r.due_month));
      const locked = new Set((await c.query<{ period_month: string }>("SELECT period_month::text FROM payroll_drafts WHERE company_id=$1 AND period_month=ANY($2::date[]) AND status NOT IN ('draft','reversed')", [company, months])).rows.map(r => r.period_month));
      const toCreate = months.filter(m => !existing.has(m) && !locked.has(m));
      const adoptedSet = new Set(adopted);
      const agreed = plan.method === 'fixed' ? plan.fixed_amount : null;
      if (toCreate.length) {
        await c.query(`INSERT INTO employee_advance_installments(company_id,plan_id,advance_id,employee_id,due_month,status,agreed_amount,created_by,updated_by)
          SELECT $1,$2,$3,$4,m,'due',$5,$6,$6 FROM unnest($7::date[]) m`, [company, planId, plan.advance_id, plan.employee_id, agreed, actor, toCreate]);
      }
      const balance = (await c.query<{ outstanding: string }>(`SELECT (${BALANCE})::text outstanding FROM employee_salary_advances a WHERE a.id=$1 AND a.company_id=$2`, [plan.advance_id, company])).rows[0]!.outstanding;
      const estimated = plan.method === 'fixed' && plan.fixed_amount && cents(plan.fixed_amount) > 0n
        ? Number((cents(balance) + cents(plan.fixed_amount) - 1n) / cents(plan.fixed_amount)) : null;
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'employee_salary_advance.installment.schedule', entity_type: 'employee_advance_installment_plan', entity_id: planId, after_data: { through_month: throughMonth, created_months: toCreate, adopted_months: adopted, reset_deferred_months: resetDeferred, skipped_locked_months: [...locked].sort() } }, c);
      const installments = (await c.query(`SELECT ${INSTALLMENT_COLUMNS} FROM employee_advance_installments i WHERE i.company_id=$1 AND i.plan_id=$2 ORDER BY i.due_month`, [company, planId])).rows;
      return { warnings: resetDeferred.length ? ['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET'] : [], reset_deferred_months: resetDeferred, created_months: toCreate, adopted_months: adopted, skipped_existing_months: months.filter(m => existing.has(m) && !adoptedSet.has(m)), skipped_locked_months: [...locked].sort(), outstanding_amount: balance, estimated_due_months_for_fixed: estimated, installments };
    });
  }

  /**
   * PR-C: read-only impact of `schedule` for the UI, including deferred months of ended
   * plans that scheduling would reset to due. Nothing is written.
   */
  async schedulePreview(company: string, planId: string, throughMonth: string) {
    const plan = await this.plan(this.db, company, planId);
    if (plan.status !== 'approved') throw installmentError(409, 'ADVANCE_INSTALLMENT_PLAN_NOT_APPROVED', 'Only an approved plan can be scheduled');
    const span = monthsBetween(plan.first_month, throughMonth);
    if (span < 0 || span >= MAX_SCHEDULE_MONTHS) throw installmentError(400, 'ADVANCE_INSTALLMENT_SCHEDULE_RANGE_INVALID', `Schedule must end on or after the first month and cover at most ${MAX_SCHEDULE_MONTHS} months`);
    const months = Array.from({ length: span + 1 }, (_, i) => addMonths(plan.first_month, i));
    const rows = (await this.db.query<{ due_month: string; status: string; plan_id: string; plan_status: string; frozen: boolean; selected: boolean }>(`SELECT i.due_month::text,i.status,i.plan_id,p.status plan_status,NOT (${NOT_FROZEN}) frozen,
        EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=i.company_id AND r.installment_id=i.id AND r.status='selected') selected
      FROM employee_advance_installments i JOIN employee_advance_installment_plans p ON p.id=i.plan_id AND p.company_id=i.company_id
      WHERE i.company_id=$1 AND i.advance_id=$2 AND i.due_month=ANY($3::date[]) ORDER BY i.due_month`, [company, plan.advance_id, months])).rows;
    const locked = new Set((await this.db.query<{ period_month: string }>("SELECT period_month::text FROM payroll_drafts WHERE company_id=$1 AND period_month=ANY($2::date[]) AND status NOT IN ('draft','reversed')", [company, months])).rows.map(r => r.period_month));
    const byMonth = new Map(rows.map(r => [r.due_month, r]));
    const adoptable = rows.filter(r => r.plan_id !== planId && ['cancelled', 'superseded'].includes(r.plan_status) && !r.frozen && !r.selected);
    const resetDeferred = adoptable.filter(r => r.status === 'deferred').map(r => r.due_month);
    return {
      warnings: resetDeferred.length ? ['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET'] : [], reset_deferred_months: resetDeferred,
      would_create_months: months.filter(m => !byMonth.has(m) && !locked.has(m)), would_adopt_months: adoptable.map(r => r.due_month),
      deferred_months_kept: rows.filter(r => r.plan_id === planId && r.status === 'deferred').map(r => r.due_month), skipped_locked_months: [...locked].sort(),
    };
  }

  /**
   * Defers one month of an approved plan. The next month is not doubled.
   * Refused while a payroll recovery is selected, reserved or posted for the
   * month, or once payroll for the month left draft (release it through payroll first).
   */
  async defer(company: string, actor: string, planId: string, dueMonth: string, reason: string) {
    return withInstallmentTx(this.db, async c => {
      const peek = await this.plan(c, company, planId);
      await this.advance(c, company, peek.advance_id, true);
      const row = (await c.query<{ id: string; plan_id: string; status: string }>('SELECT id,plan_id,status FROM employee_advance_installments WHERE company_id=$1 AND advance_id=$2 AND due_month=$3 FOR UPDATE', [company, peek.advance_id, dueMonth])).rows[0];
      const plan = await this.plan(c, company, planId, true);
      if (plan.status !== 'approved') throw installmentError(409, 'ADVANCE_INSTALLMENT_PLAN_NOT_APPROVED', 'Only an approved plan can be deferred');
      if (dueMonth < plan.first_month) throw installmentError(409, 'ADVANCE_INSTALLMENT_MONTH_OUTSIDE_PLAN', 'The month is before the plan first month');
      if ((await c.query("SELECT 1 FROM payroll_employee_advance_recoveries r JOIN employee_advance_installments i ON i.id=r.installment_id AND i.company_id=r.company_id WHERE r.company_id=$1 AND i.advance_id=$2 AND i.due_month=$3 AND r.status='posted'", [company, peek.advance_id, dueMonth])).rowCount) {
        throw installmentError(409, 'ADVANCE_INSTALLMENT_ALREADY_RECOVERED', 'This installment was already recovered by posted payroll');
      }
      if ((await c.query("SELECT 1 FROM payroll_drafts WHERE company_id=$1 AND period_month=$2 AND status NOT IN ('draft','reversed')", [company, dueMonth])).rowCount) {
        throw installmentError(409, 'ADVANCE_INSTALLMENT_FROZEN', 'Payroll for this month is no longer editable; return it to draft through payroll first');
      }
      if (row) {
        if (row.plan_id !== planId) throw installmentError(409, 'ADVANCE_INSTALLMENT_MONTH_OUTSIDE_PLAN', 'This month belongs to another plan version');
        const rec = (await c.query<{ status: string }>("SELECT status FROM payroll_employee_advance_recoveries WHERE company_id=$1 AND installment_id=$2 AND status IN('selected','reserved','posted') LIMIT 1", [company, row.id])).rows[0];
        if (rec?.status === 'selected') throw installmentError(409, 'ADVANCE_INSTALLMENT_RECOVERY_SELECTED', 'Remove the selected payroll recovery for this month first');
        if (rec?.status === 'posted') throw installmentError(409, 'ADVANCE_INSTALLMENT_ALREADY_RECOVERED', 'This installment was already recovered by posted payroll');
        if (rec) throw installmentError(409, 'ADVANCE_INSTALLMENT_FROZEN', 'This installment is frozen by payroll history');
        if (row.status === 'deferred') return { installment: (await c.query(`SELECT ${INSTALLMENT_COLUMNS} FROM employee_advance_installments i WHERE i.id=$1 AND i.company_id=$2`, [row.id, company])).rows[0], replayed: true };
        await c.query("UPDATE employee_advance_installments SET status='deferred',reason=$3,proposed_amount=NULL,limited_by=NULL,updated_by=$4 WHERE id=$1 AND company_id=$2", [row.id, company, reason, actor]);
      } else {
        await c.query(`INSERT INTO employee_advance_installments(company_id,plan_id,advance_id,employee_id,due_month,status,agreed_amount,reason,created_by,updated_by)
          VALUES($1,$2,$3,$4,$5,'deferred',$6,$7,$8,$8)`, [company, planId, plan.advance_id, plan.employee_id, dueMonth, plan.method === 'fixed' ? plan.fixed_amount : null, reason, actor]);
      }
      const installment = (await c.query(`SELECT ${INSTALLMENT_COLUMNS} FROM employee_advance_installments i WHERE i.company_id=$1 AND i.advance_id=$2 AND i.due_month=$3`, [company, plan.advance_id, dueMonth])).rows[0];
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'employee_salary_advance.installment.defer', entity_type: 'employee_advance_installment', entity_id: (installment as { id: string }).id, before_data: row ? { status: row.status } : null, after_data: { status: 'deferred', plan_id: planId, due_month: dueMonth, reason } }, c);
      return { installment, replayed: false };
    });
  }
}
