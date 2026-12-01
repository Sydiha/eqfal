import type { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { hasPrivilegedFinancialAuthority } from '../memberships/privileged-financial-authority';
import { installmentError, withInstallmentTx } from '../employee-advances/advance-installment-errors';

/**
 * ADVANCE-PLAN-01 / PR-B: payroll deduction policies (migration 138).
 * Values are entered and approved by company users. EQFAL stores and later
 * enforces them but does not certify legal compliance. Approved versions are
 * immutable; a change is a new draft with its own effective month.
 * `row_version` is the PostgreSQL row version (xmin) used for optimistic locking.
 */
export type DeductionPolicyInput = {
  jurisdictionCode: string;
  wageBase: 'basic' | 'basic_plus_fixed_allowances' | 'gross_earnings';
  advanceRecoveryMaxPct: string;
  totalDeductionsMaxPct: string | null;
  effectiveFrom: string;
  legalBasisReference: string;
};

const COLUMNS = `id,company_id,jurisdiction_code,wage_base,advance_recovery_max_pct::text,total_deductions_max_pct::text,effective_from::text,legal_basis_reference,status,
 created_by,created_at::text,approved_by,approved_at::text,retired_by,retired_at::text,retire_reason,xmin::text row_version`;

type PolicyRow = { id: string; status: 'draft' | 'approved' | 'retired'; created_by: string; effective_from: string; row_version: string } & Record<string, unknown>;

const missing = () => installmentError(404, 'PAYROLL_DEDUCTION_POLICY_NOT_FOUND', 'Deduction policy not found');
const stale = () => installmentError(409, 'PAYROLL_DEDUCTION_POLICY_CONFLICT', 'Deduction policy has changed; refresh and retry');
const terms = (p: Record<string, unknown>) => ({
  jurisdiction_code: p['jurisdiction_code'], wage_base: p['wage_base'], advance_recovery_max_pct: p['advance_recovery_max_pct'],
  total_deductions_max_pct: p['total_deductions_max_pct'], effective_from: p['effective_from'], legal_basis_reference: p['legal_basis_reference'],
});

export class DeductionPolicyService {
  private audit = new AuditLogRepository();
  constructor(private db: Pool) {}

  private async row(c: Pick<PoolClient, 'query'>, company: string, id: string, lock = false) {
    const row = (await c.query<PolicyRow>(`SELECT ${COLUMNS} FROM payroll_deduction_policies WHERE id=$1 AND company_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, company])).rows[0];
    if (!row) throw missing();
    return row;
  }

  /** All versions, newest effective month first. */
  async list(company: string) {
    const policies = (await this.db.query<PolicyRow>(`SELECT ${COLUMNS} FROM payroll_deduction_policies WHERE company_id=$1 ORDER BY effective_from DESC,created_at DESC,id`, [company])).rows;
    return { policies };
  }

  async get(company: string, id: string) {
    return { policy: await this.row(this.db, company, id) };
  }

  async createDraft(company: string, actor: string, input: DeductionPolicyInput) {
    return withInstallmentTx(this.db, async c => {
      const policy = (await c.query<PolicyRow>(`INSERT INTO payroll_deduction_policies(company_id,jurisdiction_code,wage_base,advance_recovery_max_pct,total_deductions_max_pct,effective_from,legal_basis_reference,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COLUMNS}`,
      [company, input.jurisdictionCode, input.wageBase, input.advanceRecoveryMaxPct, input.totalDeductionsMaxPct, input.effectiveFrom, input.legalBasisReference, actor])).rows[0]!;
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'payroll.deduction_policy.create', entity_type: 'payroll_deduction_policy', entity_id: policy.id, after_data: { status: 'draft', ...terms(policy) } }, c);
      return { policy };
    });
  }

  async updateDraft(company: string, actor: string, id: string, rowVersion: string, input: DeductionPolicyInput) {
    return withInstallmentTx(this.db, async c => {
      const before = await this.row(c, company, id, true);
      if (before.status !== 'draft') throw installmentError(409, 'PAYROLL_DEDUCTION_POLICY_IMMUTABLE', 'Only a draft deduction policy can be edited; create a new version instead');
      if (before.row_version !== rowVersion) throw stale();
      const policy = (await c.query<PolicyRow>(`UPDATE payroll_deduction_policies SET jurisdiction_code=$3,wage_base=$4,advance_recovery_max_pct=$5,total_deductions_max_pct=$6,effective_from=$7,legal_basis_reference=$8
        WHERE id=$1 AND company_id=$2 AND status='draft' RETURNING ${COLUMNS}`,
      [id, company, input.jurisdictionCode, input.wageBase, input.advanceRecoveryMaxPct, input.totalDeductionsMaxPct, input.effectiveFrom, input.legalBasisReference])).rows[0];
      if (!policy) throw stale();
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'payroll.deduction_policy.update', entity_type: 'payroll_deduction_policy', entity_id: id, before_data: terms(before), after_data: terms(policy) }, c);
      return { policy };
    });
  }

  async approve(company: string, actor: string, id: string, rowVersion: string) {
    return withInstallmentTx(this.db, async c => {
      const before = await this.row(c, company, id, true);
      if (before.status !== 'draft' || before.row_version !== rowVersion) throw stale();
      if (before.created_by === actor && !await hasPrivilegedFinancialAuthority(c, company, actor)) {
        throw installmentError(403, 'PAYROLL_DEDUCTION_POLICY_SELF_APPROVAL', 'A different user must approve this deduction policy');
      }
      const clash = await c.query("SELECT 1 FROM payroll_deduction_policies WHERE company_id=$1 AND effective_from=$2 AND status='approved' FOR UPDATE", [company, before.effective_from]);
      if (clash.rowCount) throw installmentError(409, 'PAYROLL_DEDUCTION_POLICY_EFFECTIVE_EXISTS', 'An approved deduction policy already starts in this month; retire it first');
      const policy = (await c.query<PolicyRow>(`UPDATE payroll_deduction_policies SET status='approved',approved_by=$3,approved_at=NOW() WHERE id=$1 AND company_id=$2 AND status='draft' RETURNING ${COLUMNS}`, [id, company, actor])).rows[0];
      if (!policy) throw stale();
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'payroll.deduction_policy.approve', entity_type: 'payroll_deduction_policy', entity_id: id, before_data: { status: 'draft' }, after_data: { status: 'approved', ...terms(policy) } }, c);
      return { policy };
    });
  }

  async retire(company: string, actor: string, id: string, rowVersion: string, reason: string) {
    return withInstallmentTx(this.db, async c => {
      const before = await this.row(c, company, id, true);
      if (before.status !== 'approved' || before.row_version !== rowVersion) throw stale();
      const policy = (await c.query<PolicyRow>(`UPDATE payroll_deduction_policies SET status='retired',retired_by=$3,retired_at=NOW(),retire_reason=$4 WHERE id=$1 AND company_id=$2 AND status='approved' RETURNING ${COLUMNS}`, [id, company, actor, reason])).rows[0];
      if (!policy) throw stale();
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'payroll.deduction_policy.retire', entity_type: 'payroll_deduction_policy', entity_id: id, before_data: { status: 'approved' }, after_data: { status: 'retired', reason } }, c);
      return { policy };
    });
  }
}
