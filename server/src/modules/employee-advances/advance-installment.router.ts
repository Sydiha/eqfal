import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import pool from '../../db/pool';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { DeductionPolicyInput, DeductionPolicyService } from '../payroll/deduction-policy.service';
import { AdvanceInstallmentError } from './advance-installment-errors';
import { AdvanceInstallmentPlanService, PlanInput } from './advance-installment-plan.service';

// ADVANCE-PLAN-01 / PR-B: deduction policy and installment plan APIs (intent only, no payroll effect).
export const advanceInstallmentRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const PCT = /^(?:100(?:\.0{1,2})?|[1-9]?\d(?:\.\d{1,2})?)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const JURISDICTION = /^[A-Z]{2}(-[A-Z0-9]{1,8})?$/;
const WAGE_BASES = ['basic', 'basic_plus_fixed_allowances', 'gross_earnings'] as const;
const read = [requireAuth, requireActiveCompany];
const write = [requireSameOrigin, ...read];
const ctx = (q: Request) => getAuthenticatedContext(q)!;
const company = (q: Request) => ctx(q).activeCompanyId!;
const actor = (q: Request) => ctx(q).user.id;

const unavailable = (res: Response) => { res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return null; };
const policies = (res: Response) => pool ? new DeductionPolicyService(pool) : unavailable(res);
const plans = (res: Response) => pool ? new AdvanceInstallmentPlanService(pool) : unavailable(res);
const route = (fn: (q: Request, res: Response) => Promise<void>): RequestHandler => (q, res, next: NextFunction) => {
  void fn(q, res).catch(e => {
    if (e instanceof AdvanceInstallmentError) { res.status(e.status).json({ error: e.message, code: e.code, ...(e.details ?? {}) }); return; }
    next(e);
  });
};
const invalid = (res: Response, code: string, error: string) => { res.status(400).json({ error, code }); };

function body(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (!required.every(k => keys.includes(k)) || !keys.every(k => required.includes(k) || optional.includes(k))) return null;
  return value as Record<string, unknown>;
}
const id = (v: unknown) => typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null;
const rowVersion = (v: unknown) => typeof v === 'string' && /^\d{1,20}$/.test(v) ? v : null;
const positive = (v: unknown, re: RegExp) => { const s = typeof v === 'number' ? String(v) : v; return typeof s === 'string' && re.test(s) && Number(s) > 0 ? s : null; };
function date(v: unknown) {
  if (typeof v !== 'string' || !DATE.test(v)) return null;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === v ? v : null;
}
const month = (v: unknown) => { const d = date(v); return d && d.endsWith('-01') ? d : null; };
const text = (v: unknown, min: number, max: number) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max ? v.trim() : null;

function policyInput(b: Record<string, unknown> | null): DeductionPolicyInput | null {
  if (!b) return null;
  const jurisdictionCode = typeof b['jurisdiction_code'] === 'string' && JURISDICTION.test(b['jurisdiction_code']) ? b['jurisdiction_code'] : null;
  const wageBase = WAGE_BASES.find(w => w === b['wage_base']) ?? null;
  const advanceRecoveryMaxPct = positive(b['advance_recovery_max_pct'], PCT);
  const totalRaw = b['total_deductions_max_pct'];
  const totalDeductionsMaxPct = totalRaw === null || totalRaw === undefined ? null : positive(totalRaw, PCT);
  const effectiveFrom = month(b['effective_from']);
  const legalBasisReference = text(b['legal_basis_reference'], 3, 1000);
  if (!jurisdictionCode || !wageBase || !advanceRecoveryMaxPct || (totalRaw !== null && totalRaw !== undefined && !totalDeductionsMaxPct) || !effectiveFrom || !legalBasisReference) return null;
  return { jurisdictionCode, wageBase, advanceRecoveryMaxPct, totalDeductionsMaxPct, effectiveFrom, legalBasisReference };
}
const POLICY_KEYS = ['jurisdiction_code', 'wage_base', 'advance_recovery_max_pct', 'effective_from', 'legal_basis_reference'];
const POLICY_INVALID = 'PAYROLL_DEDUCTION_POLICY_INVALID';
const PLAN_INVALID = 'ADVANCE_INSTALLMENT_PLAN_INVALID';

// ── Payroll deduction policies ───────────────────────────────────────────────
advanceInstallmentRouter.get('/payroll/deduction-policies', ...read, requireCapability('payroll.view'), route(async (q, res) => {
  const s = policies(res); if (s) res.json(await s.list(company(q)));
}));
advanceInstallmentRouter.get('/payroll/deduction-policies/:id', ...read, requireCapability('payroll.view'), route(async (q, res) => {
  const pid = id(q.params['id']); if (!pid) return invalid(res, POLICY_INVALID, 'Invalid deduction policy id');
  const s = policies(res); if (s) res.json(await s.get(company(q), pid));
}));
advanceInstallmentRouter.post('/payroll/deduction-policies', ...write, requireCapability('payroll.view'), requireCapability('payroll.deduction_policy.manage'), route(async (q, res) => {
  const input = policyInput(body(q.body, POLICY_KEYS, ['total_deductions_max_pct']));
  if (!input) return invalid(res, POLICY_INVALID, 'Invalid deduction policy');
  const s = policies(res); if (s) res.status(201).json(await s.createDraft(company(q), actor(q), input));
}));
advanceInstallmentRouter.put('/payroll/deduction-policies/:id', ...write, requireCapability('payroll.view'), requireCapability('payroll.deduction_policy.manage'), route(async (q, res) => {
  const b = body(q.body, [...POLICY_KEYS, 'row_version'], ['total_deductions_max_pct']);
  const pid = id(q.params['id']), v = rowVersion(b?.['row_version']), input = policyInput(b);
  if (!pid || !v || !input) return invalid(res, POLICY_INVALID, 'Invalid deduction policy');
  const s = policies(res); if (s) res.json(await s.updateDraft(company(q), actor(q), pid, v, input));
}));
advanceInstallmentRouter.post('/payroll/deduction-policies/:id/approve', ...write, requireCapability('payroll.view'), requireCapability('payroll.deduction_policy.approve'), route(async (q, res) => {
  const b = body(q.body, ['row_version']), pid = id(q.params['id']), v = rowVersion(b?.['row_version']);
  if (!pid || !v) return invalid(res, POLICY_INVALID, 'Invalid approval request');
  const s = policies(res); if (s) res.json(await s.approve(company(q), actor(q), pid, v));
}));
advanceInstallmentRouter.post('/payroll/deduction-policies/:id/retire', ...write, requireCapability('payroll.view'), requireCapability('payroll.deduction_policy.approve'), route(async (q, res) => {
  const b = body(q.body, ['row_version', 'reason']), pid = id(q.params['id']), v = rowVersion(b?.['row_version']), reason = text(b?.['reason'], 10, 1000);
  if (!pid || !v || !reason) return invalid(res, POLICY_INVALID, 'Invalid retirement request');
  const s = policies(res); if (s) res.json(await s.retire(company(q), actor(q), pid, v, reason));
}));

// ── Salary advance installment plans ────────────────────────────────────────
const planView = [requireCapability('employee.view'), requireCapability('employee_salary_advance.view')];
advanceInstallmentRouter.get('/employee-salary-advances/:id/installment-plans', ...read, ...planView, route(async (q, res) => {
  const aid = id(q.params['id']); if (!aid) return invalid(res, PLAN_INVALID, 'Invalid advance id');
  const s = plans(res); if (s) res.json(await s.listForAdvance(company(q), aid));
}));
advanceInstallmentRouter.post('/employee-salary-advances/:id/installment-plans', ...write, ...planView, requireCapability('employee_salary_advance.installment.manage'), route(async (q, res) => {
  const b = body(q.body, ['idempotency_key', 'method', 'first_month'], ['fixed_amount', 'percentage', 'agreement_date', 'agreement_reference', 'agreement_document_id', 'supersedes_plan_id']);
  const aid = id(q.params['id']);
  if (!b || !aid) return invalid(res, PLAN_INVALID, 'Invalid installment plan');
  const method = b['method'] === 'fixed' || b['method'] === 'percentage' ? b['method'] : null;
  const fixedAmount = b['fixed_amount'] == null ? null : positive(b['fixed_amount'], MONEY);
  const percentage = b['percentage'] == null ? null : positive(b['percentage'], PCT);
  const opt = <T>(key: string, parse: (v: unknown) => T | null): T | null | false => { const v = b[key]; if (v == null) return null; const p = parse(v); return p === null ? false : p; };
  const agreementDate = opt('agreement_date', date), agreementReference = opt('agreement_reference', v => text(v, 1, 500));
  const agreementDocumentId = opt('agreement_document_id', id), supersedesPlanId = opt('supersedes_plan_id', id);
  const input: PlanInput | null = method && id(b['idempotency_key']) && month(b['first_month'])
    && (method === 'fixed' ? fixedAmount && b['percentage'] == null : percentage && b['fixed_amount'] == null)
    && agreementDate !== false && agreementReference !== false && agreementDocumentId !== false && supersedesPlanId !== false
    ? { idempotencyKey: id(b['idempotency_key'])!, method, fixedAmount: method === 'fixed' ? fixedAmount : null, percentage: method === 'percentage' ? percentage : null,
        firstMonth: month(b['first_month'])!, agreementDate, agreementReference, agreementDocumentId, supersedesPlanId }
    : null;
  if (!input) return invalid(res, PLAN_INVALID, 'Invalid installment plan');
  const s = plans(res); if (!s) return;
  const result = await s.create(company(q), actor(q), aid, input);
  res.status(result.replayed ? 200 : 201).json(result);
}));
advanceInstallmentRouter.get('/employee-salary-advance-installment-plans/:planId', ...read, ...planView, route(async (q, res) => {
  const pid = id(q.params['planId']); if (!pid) return invalid(res, PLAN_INVALID, 'Invalid plan id');
  const s = plans(res); if (s) res.json(await s.get(company(q), pid));
}));
advanceInstallmentRouter.patch('/employee-salary-advance-installment-plans/:planId', ...write, ...planView, requireCapability('employee_salary_advance.installment.manage'), route(async (q, res) => {
  const b = body(q.body, ['row_version', 'method', 'first_month'], ['fixed_amount', 'percentage', 'agreement_date', 'agreement_reference', 'agreement_document_id']);
  const pid = id(q.params['planId']), v = rowVersion(b?.['row_version']);
  if (!b || !pid || !v) return invalid(res, PLAN_INVALID, 'Invalid installment plan');
  const method = b['method'] === 'fixed' || b['method'] === 'percentage' ? b['method'] : null;
  const fixedAmount = b['fixed_amount'] == null ? null : positive(b['fixed_amount'], MONEY);
  const percentage = b['percentage'] == null ? null : positive(b['percentage'], PCT);
  const opt = <T>(key: string, parse: (v: unknown) => T | null): T | null | false => { const x = b[key]; if (x == null) return null; const p = parse(x); return p === null ? false : p; };
  const agreementDate = opt('agreement_date', date), agreementReference = opt('agreement_reference', x => text(x, 1, 500)), agreementDocumentId = opt('agreement_document_id', id);
  const first = month(b['first_month']);
  if (!method || !first || !(method === 'fixed' ? fixedAmount && b['percentage'] == null : percentage && b['fixed_amount'] == null)
    || agreementDate === false || agreementReference === false || agreementDocumentId === false) return invalid(res, PLAN_INVALID, 'Invalid installment plan');
  const s = plans(res); if (!s) return;
  res.json(await s.updateDraft(company(q), actor(q), pid, v, { method, fixedAmount: method === 'fixed' ? fixedAmount : null, percentage: method === 'percentage' ? percentage : null, firstMonth: first, agreementDate, agreementReference, agreementDocumentId }));
}));
advanceInstallmentRouter.post('/employee-salary-advance-installment-plans/:planId/approve', ...write, ...planView, requireCapability('employee_salary_advance.installment.approve'), route(async (q, res) => {
  const b = body(q.body, ['row_version']), pid = id(q.params['planId']), v = rowVersion(b?.['row_version']);
  if (!pid || !v) return invalid(res, PLAN_INVALID, 'Invalid approval request');
  const s = plans(res); if (s) res.json(await s.approve(company(q), actor(q), pid, v));
}));
advanceInstallmentRouter.post('/employee-salary-advance-installment-plans/:planId/cancel', ...write, ...planView, requireCapability('employee_salary_advance.installment.manage'), route(async (q, res) => {
  const b = body(q.body, ['row_version', 'reason']), pid = id(q.params['planId']), v = rowVersion(b?.['row_version']), reason = text(b?.['reason'], 10, 1000);
  if (!pid || !v || !reason) return invalid(res, PLAN_INVALID, 'Invalid cancellation request');
  const s = plans(res); if (s) res.json(await s.cancel(company(q), actor(q), pid, v, reason, ctx(q).capabilities.includes('employee_salary_advance.installment.approve')));
}));
advanceInstallmentRouter.get('/employee-salary-advance-installment-plans/:planId/schedule-preview', ...read, ...planView, route(async (q, res) => {
  const pid = id(q.params['planId']); const through = month(q.query['through_month']);
  if (!pid || !through) return invalid(res, PLAN_INVALID, 'Invalid schedule preview request');
  const s = plans(res); if (s) res.json(await s.schedulePreview(company(q), pid, through));
}));
advanceInstallmentRouter.post('/employee-salary-advance-installment-plans/:planId/schedule', ...write, ...planView, requireCapability('employee_salary_advance.installment.manage'), route(async (q, res) => {
  const b = body(q.body, ['through_month'], ['acknowledge_deferred_reset_months']), pid = id(q.params['planId']), through = month(b?.['through_month']);
  const rawAck = b?.['acknowledge_deferred_reset_months'];
  const ack = rawAck === undefined ? [] : Array.isArray(rawAck) ? rawAck.map(month) : null;
  if (!pid || !through || !ack || ack.length > 60 || ack.some(m => !m)) return invalid(res, PLAN_INVALID, 'Invalid schedule request');
  const s = plans(res); if (s) res.json(await s.schedule(company(q), actor(q), pid, through, ack as string[]));
}));
advanceInstallmentRouter.post('/employee-salary-advance-installment-plans/:planId/installments/defer', ...write, ...planView, requireCapability('employee_salary_advance.installment.manage'), route(async (q, res) => {
  const b = body(q.body, ['due_month', 'reason']), pid = id(q.params['planId']), due = month(b?.['due_month']), reason = text(b?.['reason'], 10, 1000);
  if (!pid || !due || !reason) return invalid(res, PLAN_INVALID, 'Invalid deferral request');
  const s = plans(res); if (s) res.json(await s.defer(company(q), actor(q), pid, due, reason));
}));
