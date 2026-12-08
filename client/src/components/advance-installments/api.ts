// ADVANCE-PLAN-01 / PR-D: shared client helpers for the deduction policy, installment plan
// and payroll proposal APIs added in PR-B and PR-C. UI integration only: every write goes to
// an existing endpoint and the server stays the authority for validation and permissions.

export class InstallmentApiError extends Error {
  constructor(readonly code: string, readonly status: number, readonly details: Record<string, unknown> = {}) { super(code); }
}

/** Thrown after onUnauthorized() so callers can stop without showing a second error. */
export const AUTH_ERROR = 'AUTH';

export async function apiRequest<T>(url: string, onUnauthorized: () => void, method = 'GET', body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin' };
  if (body !== undefined) { init.headers = { 'content-type': 'application/json' }; init.body = JSON.stringify(body); }
  const r = await fetch(url, init);
  if (r.status === 401) { onUnauthorized(); throw new InstallmentApiError(AUTH_ERROR, 401); }
  const data = await r.json().catch(() => ({})) as Record<string, unknown>;
  if (!r.ok) {
    const code = typeof data['code'] === 'string' ? data['code'] : r.status === 403 ? 'FORBIDDEN' : 'UNKNOWN';
    throw new InstallmentApiError(code, r.status, (data['details'] as Record<string, unknown>) ?? {});
  }
  return data as T;
}

export const errorCode = (e: unknown) => e instanceof InstallmentApiError ? e.code : 'UNKNOWN';

/** Known server codes that have their own translated, actionable message under `installmentErrors.*`. */
const KNOWN_ERRORS = new Set([
  'FORBIDDEN', 'DB_UNAVAILABLE',
  'PAYROLL_DEDUCTION_POLICY_INVALID', 'PAYROLL_DEDUCTION_POLICY_NOT_FOUND', 'PAYROLL_DEDUCTION_POLICY_CONFLICT',
  'PAYROLL_DEDUCTION_POLICY_IMMUTABLE', 'PAYROLL_DEDUCTION_POLICY_SELF_APPROVAL', 'PAYROLL_DEDUCTION_POLICY_EFFECTIVE_EXISTS',
  'ADVANCE_INSTALLMENT_PLAN_INVALID', 'ADVANCE_INSTALLMENT_PLAN_NOT_FOUND', 'EMPLOYEE_SALARY_ADVANCE_NOT_FOUND',
  'ADVANCE_INSTALLMENT_PLAN_CONFLICT', 'ADVANCE_INSTALLMENT_RECOVERY_ACTIVE', 'ADVANCE_INSTALLMENT_RECOVERY_SELECTED', 'ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET',
  'ADVANCE_INSTALLMENT_IDEMPOTENCY_CONFLICT', 'ADVANCE_INSTALLMENT_ADVANCE_NOT_ISSUED', 'ADVANCE_INSTALLMENT_FIRST_MONTH_BEFORE_ISSUE',
  'ADVANCE_INSTALLMENT_POLICY_REQUIRED', 'ADVANCE_INSTALLMENT_SUPERSEDE_TARGET_INVALID', 'ADVANCE_INSTALLMENT_ACTIVE_EXISTS',
  'ADVANCE_INSTALLMENT_PLAN_ACTIVE_EXISTS', 'ADVANCE_INSTALLMENT_PLAN_SELF_APPROVAL', 'ADVANCE_INSTALLMENT_AGREEMENT_REQUIRED',
  'ADVANCE_INSTALLMENT_CANCEL_REQUIRES_APPROVER', 'ADVANCE_INSTALLMENT_PLAN_NOT_APPROVED', 'ADVANCE_INSTALLMENT_SCHEDULE_RANGE_INVALID',
  'ADVANCE_INSTALLMENT_MONTH_OUTSIDE_PLAN', 'ADVANCE_INSTALLMENT_FROZEN', 'ADVANCE_INSTALLMENT_MONTH_LOCKED', 'ADVANCE_INSTALLMENT_RETRY',
  'ADVANCE_INSTALLMENT_REFERENCE_NOT_FOUND', 'ADVANCE_INSTALLMENT_CONFLICT', 'ADVANCE_INSTALLMENT_IMMUTABLE',
  'PAYROLL_INVALID', 'PAYROLL_NOT_FOUND', 'PAYROLL_CONFLICT', 'PAYROLL_ALREADY_APPROVED',
  'PAYROLL_DEDUCTION_POLICY_REQUIRED', 'PAYROLL_DEDUCTION_LIMIT_EXCEEDED', 'PAYROLL_RECOVERY_PROPOSAL_STALE',
  'PAYROLL_RECOVERY_PROPOSAL_UNREVIEWED', 'PAYROLL_RECOVERY_NOTHING_TO_REVIEW', 'PAYROLL_RECOVERY_REVIEW_MISMATCH',
  'PAYROLL_RECOVERY_PROPOSAL_REPLACE_CONFIRM_REQUIRED', 'PAYROLL_ADVANCE_BALANCE_EXCEEDED',
]);

/** i18n key for an error; unknown codes fall back to a generic retry message. */
export const errorKey = (e: unknown) => {
  const code = errorCode(e);
  return `installmentErrors.${KNOWN_ERRORS.has(code) ? code : 'UNKNOWN'}`;
};

const MONEY = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const PCT = /^(?:100(?:\.0{1,2})?|[1-9]?\d(?:\.\d{1,2})?)$/;
export const validMoney = (v: string) => MONEY.test(v.trim()) && Number(v) > 0;
export const validPct = (v: string) => PCT.test(v.trim()) && Number(v) > 0;
export const validMonth = (v: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
export const validUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.trim());
export const toMonthDate = (month: string) => `${month}-01`;
export const currentMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
export const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
export const newKey = () => (globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16)));

export type DeductionPolicy = {
  id: string; jurisdiction_code: string; wage_base: 'basic' | 'basic_plus_fixed_allowances' | 'gross_earnings';
  advance_recovery_max_pct: string; total_deductions_max_pct: string | null; effective_from: string; legal_basis_reference: string;
  status: 'draft' | 'approved' | 'retired'; created_by: string; created_at: string; approved_by: string | null; approved_at: string | null;
  retired_by: string | null; retired_at: string | null; retire_reason: string | null; row_version: string;
};

export type InstallmentPlan = {
  id: string; advance_id: string; method: 'fixed' | 'percentage'; fixed_amount: string | null; percentage: string | null;
  first_month: string; agreement_date: string | null; agreement_reference: string | null; agreement_document_id: string | null;
  supersedes_plan_id: string | null; status: 'draft' | 'approved' | 'superseded' | 'cancelled'; created_by: string; created_at: string;
  approved_by: string | null; approved_at: string | null; ended_by: string | null; ended_at: string | null; end_reason: string | null; row_version: string;
};

export type Installment = {
  id: string; plan_id: string; due_month: string; status: string; wage_base_amount: string | null; agreed_amount: string | null;
  policy_id: string | null; policy_cap_amount: string | null; net_available_amount: string | null; proposed_amount: string | null;
  limited_by: string | null; reason: string | null;
  recovery_status?: 'selected' | 'reserved' | 'posted' | null; recovery_amount?: string | null;
};

export type PlansResponse = { advance_id: string; outstanding_amount: string; plans: InstallmentPlan[]; installments: Installment[] };

export type SchedulePreview = {
  warnings: string[]; reset_deferred_months: string[]; would_create_months: string[]; would_adopt_months: string[];
  deferred_months_kept: string[]; skipped_locked_months: string[];
};

export type PayrollInstallment = {
  installment_id: string; employee_id: string; advance_id: string; plan_id: string; method: 'fixed' | 'percentage'; plan_status: string;
  due_month: string; status: string; reason: string | null; issue_date: string; wage_base_amount: string | null; agreed_amount: string | null;
  policy_id: string | null; policy_cap_amount: string | null; net_available_amount: string | null; proposed_amount: string | null;
  limited_by: string | null; shortfall_amount: string | null; recovery_id: string | null; recovery_origin: string | null;
  recovery_amount: string | null; recovery_status: string | null; reviewed_by: string | null; reviewed_at: string | null;
  review_required: boolean; stale: boolean; stale_reasons: string[];
};

export type PayrollInstallmentsResponse = {
  period_month: string; installments: PayrollInstallment[]; review_required: boolean; refresh_required: boolean;
};

export type ProposalOutcome = {
  advance_id: string; installment_id: string | null; due_month: string; status: 'proposed' | 'zero' | 'skipped'; reason?: string;
  agreed_amount?: string; balance_amount?: string; policy_cap_amount?: string; net_available_amount?: string;
  proposed_amount?: string; limited_by?: string; shortfall_amount?: string; recovery_id?: string;
};

export type ProposeResponse = {
  period_month: string; outcomes: ProposalOutcome[]; warnings: string[];
  released: { id: string; advance_id: string; amount: string; reviewed: boolean }[]; policy_id: string | null;
};
