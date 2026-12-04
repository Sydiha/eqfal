import type { Pool, PoolClient } from 'pg';

/**
 * ADVANCE-PLAN-01 / PR-B domain error. `code` is stable and language neutral so
 * clients can map it to Arabic or English text; `message` is an English fallback.
 */
export class AdvanceInstallmentError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export const installmentError = (status: number, code: string, message: string, details?: Record<string, unknown>) => new AdvanceInstallmentError(status, code, message, details);

type PgError = { code?: string; constraint?: string; message?: string };

/**
 * Maps migration 138 trigger and constraint failures to stable domain codes.
 * The database remains the final authority; services pre-check the common cases
 * so callers normally receive the same code without reaching the trigger.
 */
export function mapInstallmentDbError(e: unknown): AdvanceInstallmentError | null {
  if (e instanceof AdvanceInstallmentError) return e;
  const err = e as PgError;
  const msg = err.message ?? '';
  if (!err.code) return null;
  if (err.code === '40P01' || err.code === '40001') return installmentError(409, 'ADVANCE_INSTALLMENT_RETRY', 'Concurrent change detected; refresh and retry');
  if (err.code === '42501' && /independent approver/.test(msg)) {
    return /deduction policy/.test(msg)
      ? installmentError(403, 'PAYROLL_DEDUCTION_POLICY_SELF_APPROVAL', 'A different user must approve this deduction policy')
      : installmentError(403, 'ADVANCE_INSTALLMENT_PLAN_SELF_APPROVAL', 'A different user must approve this installment plan');
  }
  if (err.code === '23505') {
    if (err.constraint === 'payroll_deduction_policies_effective_uidx') return installmentError(409, 'PAYROLL_DEDUCTION_POLICY_EFFECTIVE_EXISTS', 'An approved deduction policy already starts in this month');
    if (err.constraint === 'employee_advance_installment_plans_approved_uidx') return installmentError(409, 'ADVANCE_INSTALLMENT_PLAN_ACTIVE_EXISTS', 'This advance already has an approved installment plan; create a rescheduling plan instead');
    if (err.constraint === 'employee_advance_installment__company_id_created_by_idempot_key') return installmentError(409, 'ADVANCE_INSTALLMENT_IDEMPOTENCY_CONFLICT', 'Idempotency key was already used');
    return installmentError(409, 'ADVANCE_INSTALLMENT_CONFLICT', 'Record already exists; refresh and retry');
  }
  if (err.code === '23503') return installmentError(404, 'ADVANCE_INSTALLMENT_REFERENCE_NOT_FOUND', 'A referenced record was not found in the active company');
  if (err.code === '23514') {
    if (/deduction policy is required/.test(msg)) return installmentError(409, 'ADVANCE_INSTALLMENT_POLICY_REQUIRED', 'An approved payroll deduction policy covering the first month is required');
    if (/requires an issued advance/.test(msg)) return installmentError(409, 'ADVANCE_INSTALLMENT_ADVANCE_NOT_ISSUED', 'The salary advance must be issued first');
    if (/precedes the advance issue month/.test(msg)) return installmentError(409, 'ADVANCE_INSTALLMENT_FIRST_MONTH_BEFORE_ISSUE', 'The first installment month cannot precede the advance issue month');
    if (/no longer editable|closed accounting period/.test(msg)) return installmentError(409, 'ADVANCE_INSTALLMENT_MONTH_LOCKED', 'Payroll for this month is no longer editable or the period is closed');
    if (/superseded plan must be ended first/.test(msg)) return installmentError(409, 'ADVANCE_INSTALLMENT_SUPERSEDE_TARGET_INVALID', 'The plan being rescheduled is no longer the approved plan');
    return installmentError(409, 'ADVANCE_INSTALLMENT_CONFLICT', 'The request no longer matches current state; refresh and retry');
  }
  if (err.code === '55000') {
    if (/release selected or reserved|release the selected/.test(msg)) return installmentError(409, 'ADVANCE_INSTALLMENT_RECOVERY_ACTIVE', 'Release the selected or reserved payroll recovery first');
    if (/frozen by payroll history|month payroll is no longer editable/.test(msg)) return installmentError(409, 'ADVANCE_INSTALLMENT_FROZEN', 'This installment is frozen by payroll history');
    return installmentError(409, 'ADVANCE_INSTALLMENT_IMMUTABLE', 'Approved history is immutable');
  }
  return null;
}

export async function withInstallmentTx<T>(db: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw mapInstallmentDbError(e) ?? e;
  } finally {
    c.release();
  }
}
