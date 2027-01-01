import type { PoolClient } from 'pg';

/**
 * ADVANCE-PLAN-01 / PR-C: payroll integration of salary advance installment plans (migration 138).
 *
 * This module only proposes and validates `selected` payroll recoveries. Money still
 * moves exclusively through the existing lifecycle selected -> reserved -> posted
 * (migration 126, payroll approval and payroll-accounting.ts); no journal, balance or
 * posting path is added or changed here.
 *
 * Rules (owner-approved design ADVANCE_PLAN_01_FINAL_FLEXIBLE_INSTALLMENTS):
 * - All money is integer halalas (BigInt). Percentages are applied with floor (round down).
 * - proposed = max(0, min(agreed, advance balance, deduction policy cap, available net)).
 * - Policy values are user-entered and approved (payroll_deduction_policies); nothing is hardcoded.
 *   No approved policy in force => no automatic proposal (fail safe).
 * - No catch-up: each month proposes only its own agreed amount.
 * - Several advances: installment due month, then advance issue date (then id) order;
 *   the policy cap and the available net are consumed in that order.
 * - Existing selected or reserved recoveries are never released or replaced here,
 *   except by an explicit refresh request, which reports what it released.
 *
 * Callers must hold the payroll draft row lock (FOR UPDATE) and the employee line lock.
 * Lock order: draft -> line -> advances (by id) -> installments -> plans, matching 126/138 triggers.
 */

export class AdvanceRecoveryPolicyError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details: Record<string, unknown> = {}) { super(code); }
}

type Queryable = Pick<PoolClient, 'query'>;
export type PayrollLine = { salary: string; allowances: string; bonus: string; overtime: string; deductions: string; /** Signed differences of earlier runs: part of the net pay, never of the wage base. */ prior_period_earnings?: string };
export type DeductionPolicy = { id: string; wage_base: 'basic' | 'basic_plus_fixed_allowances' | 'gross_earnings'; advance_recovery_max_pct: string; total_deductions_max_pct: string | null };
export type LimitedBy = 'none' | 'policy' | 'net' | 'balance';

export const cents = (v: string) => {
  const neg = v.startsWith('-'); const [w, f = ''] = (neg ? v.slice(1) : v).split('.');
  const r = BigInt(w!) * 100n + BigInt((f + '00').slice(0, 2));
  return neg ? -r : r;
};
export const decimal = (v: bigint) => { const neg = v < 0n; const a = neg ? -v : v; return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };
/** floor(amount x pct / 100) in halalas; pct has at most two decimals. */
export const percentOf = (amount: bigint, pct: string) => (amount <= 0n ? 0n : (amount * cents(pct)) / 10000n);
const min = (...v: bigint[]) => v.reduce((a, b) => (b < a ? b : a));
const max0 = (v: bigint) => (v < 0n ? 0n : v);

export function wageBase(line: PayrollLine, base: DeductionPolicy['wage_base']) {
  const salary = cents(line.salary), allowances = cents(line.allowances);
  if (base === 'basic') return salary;
  if (base === 'basic_plus_fixed_allowances') return salary + allowances;
  return salary + allowances + cents(line.bonus) + cents(line.overtime);
}

/** Employee-level limits for all advance recoveries of one payroll line. `cap` is null when no policy applies. */
export function employeeLimits(line: PayrollLine, policy: DeductionPolicy | null) {
  const gross = cents(line.salary) + cents(line.allowances) + cents(line.bonus) + cents(line.overtime) + cents(line.prior_period_earnings ?? '0');
  const net = gross - cents(line.deductions);
  if (!policy) return { base: null as bigint | null, net, cap: null as bigint | null };
  const base = wageBase(line, policy.wage_base);
  let cap = percentOf(base, policy.advance_recovery_max_pct);
  if (policy.total_deductions_max_pct) cap = min(cap, percentOf(base, policy.total_deductions_max_pct) - cents(line.deductions));
  return { base, net, cap: max0(cap) };
}

/** Pure proposal calculation for one installment (design section 4). */
export function proposeAmount(agreed: bigint, balance: bigint, cap: bigint, net: bigint): { proposed: bigint; limitedBy: LimitedBy } {
  const proposed = max0(min(agreed, balance, cap, net));
  if (proposed >= agreed) return { proposed, limitedBy: 'none' };
  const limitedBy: LimitedBy = balance <= proposed ? 'balance' : cap <= proposed ? 'policy' : 'net';
  return { proposed, limitedBy };
}

export async function policyInForce(c: Queryable, company: string, month: string) {
  return (await c.query<DeductionPolicy>(`SELECT id,wage_base,advance_recovery_max_pct::text,total_deductions_max_pct::text FROM payroll_deduction_policies
    WHERE company_id=$1 AND status='approved' AND effective_from<=$2 ORDER BY effective_from DESC LIMIT 1`, [company, month])).rows[0] ?? null;
}

const lineSql = 'SELECT salary::text,allowances::text,bonus::text,overtime::text,deductions::text,prior_period_earnings::text FROM payroll_draft_employees WHERE company_id=$1 AND draft_id=$2 AND employee_id=$3';

/**
 * Advance balance still available to this draft: principal - posted + posted corrections
 * - active reservations - selections in other drafts (same derivation as router and 126 trigger).
 */
async function availableBalance(c: Queryable, company: string, advanceId: string, draftId: string) {
  const r = (await c.query<{ v: string }>(`SELECT (a.amount
     -COALESCE((SELECT sum(x.amount) FROM payroll_employee_advance_recoveries x WHERE x.company_id=a.company_id AND x.advance_id=a.id AND x.status='posted'),0)
     +COALESCE((SELECT sum(cr.amount) FROM payroll_recovery_corrections cr JOIN payroll_employee_advance_recoveries x ON x.id=cr.recovery_id AND x.company_id=cr.company_id WHERE cr.company_id=a.company_id AND x.advance_id=a.id AND cr.status='posted'),0)
     -COALESCE((SELECT sum(x.amount) FROM payroll_employee_advance_recoveries x WHERE x.company_id=a.company_id AND x.advance_id=a.id AND x.status='reserved' AND x.expires_at>clock_timestamp()),0)
     -COALESCE((SELECT sum(x.amount) FROM payroll_employee_advance_recoveries x WHERE x.company_id=a.company_id AND x.advance_id=a.id AND x.status='selected' AND x.draft_id<>$3),0))::text v
    FROM employee_salary_advances a WHERE a.id=$1 AND a.company_id=$2`, [advanceId, company, draftId])).rows[0];
  return r ? max0(cents(r.v)) : 0n;
}

type PlanRow = { plan_id: string; advance_id: string; method: 'fixed' | 'percentage'; fixed_amount: string | null; percentage: string | null; issue_date: string };
type InstallmentRow = { id: string; plan_id: string; status: 'due' | 'deferred'; plan_status: string; due_month: string };

export type ProposalOutcome = {
  advance_id: string; installment_id: string | null; due_month: string;
  status: 'proposed' | 'zero' | 'skipped';
  reason?: 'deferred' | 'existing_selection' | 'policy_required' | 'deferred_on_ended_plan' | 'installment_unavailable';
  agreed_amount?: string; balance_amount?: string; policy_cap_amount?: string; net_available_amount?: string;
  proposed_amount?: string; limited_by?: LimitedBy; shortfall_amount?: string; recovery_id?: string;
};

/**
 * Ensures this month's installment row exists for every approved plan of the employee
 * and, when `propose` is true, creates `selected` installment recoveries (unreviewed).
 * Idempotent: an advance that already has a selected recovery in this draft is skipped.
 */
export async function proposeForEmployee(c: PoolClient, o: { company: string; draftId: string; month: string; employeeId: string; actor: string; propose: boolean; refresh: boolean }) {
  const warnings: string[] = []; const outcomes: ProposalOutcome[] = []; let released: { id: string; advance_id: string; amount: string; reviewed: boolean }[] = [];
  const line = (await c.query<PayrollLine>(lineSql, [o.company, o.draftId, o.employeeId])).rows[0];
  if (!line) return { outcomes, warnings: ['PAYROLL_LINE_MISSING'], released, policy_id: null as string | null };
  const plans = (await c.query<PlanRow>(`SELECT p.id plan_id,p.advance_id,p.method,p.fixed_amount::text,p.percentage::text,a.issue_date::text
    FROM employee_advance_installment_plans p JOIN employee_salary_advances a ON a.id=p.advance_id AND a.company_id=p.company_id
    WHERE p.company_id=$1 AND p.employee_id=$2 AND p.status='approved' AND a.status='issued' AND p.first_month<=$3
    ORDER BY a.issue_date,a.id`, [o.company, o.employeeId, o.month])).rows;
  if (!plans.length) return { outcomes, warnings, released, policy_id: null };
  for (const id of plans.map(p => p.advance_id).sort()) await c.query('SELECT 1 FROM employee_salary_advances WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, o.company]);

  if (o.propose && o.refresh) {
    released = (await c.query<{ id: string; advance_id: string; amount: string; reviewed: boolean }>(`UPDATE payroll_employee_advance_recoveries SET status='released',ended_at=clock_timestamp(),end_reason='installment_proposal_refreshed'
      WHERE company_id=$1 AND draft_id=$2 AND employee_id=$3 AND status='selected' AND origin='installment' RETURNING id,advance_id,amount::text,reviewed_by IS NOT NULL reviewed`, [o.company, o.draftId, o.employeeId])).rows;
  }
  const selected = (await c.query<{ advance_id: string; amount: string }>("SELECT advance_id,amount::text FROM payroll_employee_advance_recoveries WHERE company_id=$1 AND draft_id=$2 AND employee_id=$3 AND status='selected'", [o.company, o.draftId, o.employeeId])).rows;
  const selectedAdvances = new Set(selected.map(r => r.advance_id));
  const used = selected.reduce((s, r) => s + cents(r.amount), 0n);
  const policy = await policyInForce(c, o.company, o.month);
  if (!policy) warnings.push('PAYROLL_DEDUCTION_POLICY_REQUIRED');
  const limits = employeeLimits(line, policy);
  let remainingCap = limits.cap === null ? 0n : max0(limits.cap - used);
  let remainingNet = max0(limits.net - used);

  for (const plan of plans) {
    let row = (await c.query<InstallmentRow>(`SELECT i.id,i.plan_id,i.status,p.status plan_status,i.due_month::text FROM employee_advance_installments i
      JOIN employee_advance_installment_plans p ON p.id=i.plan_id AND p.company_id=i.company_id
      WHERE i.company_id=$1 AND i.advance_id=$2 AND i.due_month=$3 FOR UPDATE OF i`, [o.company, plan.advance_id, o.month])).rows[0];
    const fixedAgreed = plan.method === 'fixed' ? plan.fixed_amount : null;
    if (!row) {
      row = (await c.query<InstallmentRow>(`INSERT INTO employee_advance_installments(company_id,plan_id,advance_id,employee_id,due_month,status,agreed_amount,created_by,updated_by)
        VALUES($1,$2,$3,$4,$5,'due',$6,$7,$7) RETURNING id,plan_id,status,'approved' plan_status,due_month::text`, [o.company, plan.plan_id, plan.advance_id, o.employeeId, o.month, fixedAgreed, o.actor])).rows[0]!;
    } else if (row.plan_id !== plan.plan_id) {
      // A month left on a cancelled or superseded plan. A due, unused month is adopted
      // (same rule as the explicit schedule). A deferred month is never reset silently.
      if (row.status === 'deferred') { outcomes.push({ advance_id: plan.advance_id, installment_id: row.id, due_month: o.month, status: 'skipped', reason: 'deferred_on_ended_plan' }); warnings.push('ADVANCE_INSTALLMENT_DEFERRED_ON_ENDED_PLAN'); continue; }
      if (selectedAdvances.has(plan.advance_id) || !['cancelled', 'superseded'].includes(row.plan_status)) { outcomes.push({ advance_id: plan.advance_id, installment_id: row.id, due_month: o.month, status: 'skipped', reason: selectedAdvances.has(plan.advance_id) ? 'existing_selection' : 'installment_unavailable' }); continue; }
      await c.query(`UPDATE employee_advance_installments SET plan_id=$3,agreed_amount=$4,wage_base_amount=NULL,policy_id=NULL,policy_cap_amount=NULL,net_available_amount=NULL,proposed_amount=NULL,limited_by=NULL,updated_by=$5
        WHERE id=$1 AND company_id=$2`, [row.id, o.company, plan.plan_id, fixedAgreed, o.actor]);
      row = { ...row, plan_id: plan.plan_id, plan_status: 'approved' };
    }
    const base: ProposalOutcome = { advance_id: plan.advance_id, installment_id: row.id, due_month: o.month, status: 'skipped' };
    if (row.status === 'deferred') { outcomes.push({ ...base, reason: 'deferred' }); continue; }
    if (selectedAdvances.has(plan.advance_id)) { outcomes.push({ ...base, reason: 'existing_selection' }); continue; }
    if (!policy || limits.base === null) { outcomes.push({ ...base, reason: 'policy_required' }); continue; }
    if (!o.propose) continue;
    const agreed = plan.method === 'fixed' ? cents(plan.fixed_amount!) : percentOf(limits.base, plan.percentage!);
    const balance = await availableBalance(c, o.company, plan.advance_id, o.draftId);
    const { proposed, limitedBy } = proposeAmount(agreed, balance, remainingCap, remainingNet);
    // Snapshot is only rewritten while no recovery of this draft uses the installment.
    await c.query(`UPDATE employee_advance_installments SET wage_base_amount=$3,agreed_amount=$4,policy_id=$5,policy_cap_amount=$6,net_available_amount=$7,proposed_amount=$8,limited_by=$9,updated_by=$10
      WHERE id=$1 AND company_id=$2`, [row.id, o.company, decimal(limits.base), decimal(agreed), policy.id, decimal(remainingCap), decimal(remainingNet), decimal(proposed), limitedBy, o.actor]);
    const out: ProposalOutcome = { ...base, status: proposed > 0n ? 'proposed' : 'zero', agreed_amount: decimal(agreed), balance_amount: decimal(balance), policy_cap_amount: decimal(remainingCap),
      net_available_amount: decimal(remainingNet), proposed_amount: decimal(proposed), limited_by: limitedBy, shortfall_amount: decimal(agreed - proposed) };
    if (proposed > 0n) {
      out.recovery_id = (await c.query<{ id: string }>(`INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,installment_id,origin)
        VALUES($1,$2,$3,$4,$5,'selected',$6,$7,'installment') RETURNING id`, [o.company, o.draftId, o.employeeId, plan.advance_id, decimal(proposed), o.actor, row.id])).rows[0]!.id;
      remainingCap -= proposed; remainingNet -= proposed;
    }
    outcomes.push(out);
  }
  return { outcomes, warnings: [...new Set(warnings)], released, policy_id: policy?.id ?? null };
}

/**
 * Deduction policy check for a set of recoveries of one employee line (manual selection
 * and payroll approval). With a policy in force, the total may not exceed the policy cap
 * or the net. Without one, advances under an approved installment plan fail safe;
 * other manual recoveries keep the pre-138 behaviour (design section 6).
 */
export async function assertEmployeeRecoveriesWithinPolicy(c: Queryable, o: { company: string; draftId: string; month: string; employeeId: string; recoveries: { advance_id: string; amount: string; installment_id?: string | null }[] }) {
  if (!o.recoveries.length) return;
  const line = (await c.query<PayrollLine>(lineSql, [o.company, o.draftId, o.employeeId])).rows[0];
  if (!line) throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_INVALID', { employee_id: o.employeeId });
  const policy = await policyInForce(c, o.company, o.month);
  const total = o.recoveries.reduce((s, r) => s + cents(r.amount), 0n);
  if (!policy) {
    const planned = (await c.query(`SELECT 1 FROM employee_advance_installment_plans WHERE company_id=$1 AND status='approved' AND advance_id=ANY($2::uuid[]) LIMIT 1`, [o.company, o.recoveries.map(r => r.advance_id)])).rowCount;
    if (planned || o.recoveries.some(r => r.installment_id)) throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_DEDUCTION_POLICY_REQUIRED', { employee_id: o.employeeId, period_month: o.month });
    return;
  }
  const limits = employeeLimits(line, policy);
  if (total > limits.cap! || total > limits.net) {
    throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_DEDUCTION_LIMIT_EXCEEDED', { employee_id: o.employeeId, policy_id: policy.id, requested_amount: decimal(total), policy_cap_amount: decimal(limits.cap!), net_available_amount: decimal(max0(limits.net)) });
  }
}

export type StaleProposal = { recovery_id: string; employee_id: string; advance_id: string; installment_id: string; reasons: string[] };

/**
 * Recomputes every selected automatic (installment) proposal of a draft from the current
 * payroll line, plan terms and policy in force, and compares it with the stored calculation
 * evidence. Any difference in wage base, agreed amount, policy version, policy cap or
 * available net (or a link that is no longer due/approved) makes the proposal stale, even
 * when the old amount would still fit the current cap. Read-only: nothing is rewritten.
 * Order and cap/net consumption mirror proposeForEmployee: manual selections first, then
 * installment proposals by due month, advance issue date, advance id.
 */
export async function findStaleProposals(c: Queryable, company: string, draftId: string, month: string, employeeId?: string): Promise<StaleProposal[]> {
  const rows = (await c.query<{ id: string; employee_id: string; advance_id: string; amount: string; origin: string; installment_id: string | null;
    i_status: string | null; plan_status: string | null; method: string | null; fixed_amount: string | null; percentage: string | null;
    wage_base_amount: string | null; agreed_amount: string | null; policy_id: string | null; policy_cap_amount: string | null; net_available_amount: string | null; proposed_amount: string | null }>(
    `SELECT r.id,r.employee_id,r.advance_id,r.amount::text,r.origin,r.installment_id,i.status i_status,p.status plan_status,p.method,p.fixed_amount::text,p.percentage::text,
       i.wage_base_amount::text,i.agreed_amount::text,i.policy_id,i.policy_cap_amount::text,i.net_available_amount::text,i.proposed_amount::text
     FROM payroll_employee_advance_recoveries r
     JOIN employee_salary_advances a ON a.id=r.advance_id AND a.company_id=r.company_id
     LEFT JOIN employee_advance_installments i ON i.id=r.installment_id AND i.company_id=r.company_id
     LEFT JOIN employee_advance_installment_plans p ON p.id=i.plan_id AND p.company_id=i.company_id
     WHERE r.company_id=$1 AND r.draft_id=$2 AND r.status='selected' AND ($3::uuid IS NULL OR r.employee_id=$3)
     ORDER BY r.employee_id,i.due_month NULLS FIRST,a.issue_date,a.id`, [company, draftId, employeeId ?? null])).rows;
  if (!rows.some(r => r.origin === 'installment')) return [];
  const policy = await policyInForce(c, company, month);
  const out: StaleProposal[] = [];
  const employees = [...new Set(rows.map(r => r.employee_id))];
  for (const emp of employees) {
    const list = rows.filter(r => r.employee_id === emp);
    const auto = list.filter(r => r.origin === 'installment');
    if (!auto.length) continue;
    const line = (await c.query<PayrollLine>(lineSql, [company, draftId, emp])).rows[0];
    const limits = line ? employeeLimits(line, policy) : null;
    let used = list.filter(r => r.origin !== 'installment').reduce((s, r) => s + cents(r.amount), 0n);
    for (const r of auto) {
      const reasons: string[] = [];
      if (r.i_status !== 'due' || r.plan_status !== 'approved') reasons.push('INSTALLMENT_NOT_DUE');
      if (!line || !limits) reasons.push('PAYROLL_LINE_MISSING');
      if ((r.policy_id ?? null) !== (policy?.id ?? null)) reasons.push('POLICY_CHANGED');
      if (line && limits && policy && limits.base !== null && limits.cap !== null) {
        const agreed = r.method === 'fixed' ? cents(r.fixed_amount!) : percentOf(limits.base, r.percentage!);
        const cap = max0(limits.cap - used), net = max0(limits.net - used);
        const same = (stored: string | null, now: bigint) => stored !== null && cents(stored) === now;
        if (!same(r.wage_base_amount, limits.base)) reasons.push('WAGE_BASE_CHANGED');
        if (!same(r.agreed_amount, agreed)) reasons.push('AGREED_AMOUNT_CHANGED');
        if (!same(r.policy_cap_amount, cap)) reasons.push('POLICY_CAP_CHANGED');
        if (!same(r.net_available_amount, net)) reasons.push('NET_AVAILABLE_CHANGED');
        if (r.proposed_amount === null || cents(r.amount) > cents(r.proposed_amount) || cents(r.amount) > min(agreed, cap, net)) reasons.push('AMOUNT_EXCEEDS_CURRENT_PROPOSAL');
      }
      if (reasons.length) out.push({ recovery_id: r.id, employee_id: emp, advance_id: r.advance_id, installment_id: r.installment_id!, reasons: [...new Set(reasons)] });
      used += cents(r.amount);
    }
  }
  return out;
}

/**
 * Payroll approval gate (runs under the draft lock, before reservation): every automatic
 * proposal must be explicitly reviewed, every installment link must still be current
 * (same policy version, due month, approved plan), and every employee total must satisfy
 * the policy in force now. Nothing is rewritten; a failure leaves the draft untouched.
 */
export async function assertDraftRecoveriesApprovable(c: Queryable, company: string, draftId: string, month: string) {
  const rows = (await c.query<{ id: string; employee_id: string; advance_id: string; amount: string; origin: string; reviewed: boolean; installment_id: string | null; i_status: string | null; i_policy: string | null; plan_status: string | null }>(
    `SELECT r.id,r.employee_id,r.advance_id,r.amount::text,r.origin,r.reviewed_by IS NOT NULL reviewed,r.installment_id,i.status i_status,i.policy_id i_policy,p.status plan_status
     FROM payroll_employee_advance_recoveries r
     LEFT JOIN employee_advance_installments i ON i.id=r.installment_id AND i.company_id=r.company_id
     LEFT JOIN employee_advance_installment_plans p ON p.id=i.plan_id AND p.company_id=i.company_id
     WHERE r.company_id=$1 AND r.draft_id=$2 AND r.status='selected' ORDER BY r.employee_id,r.advance_id`, [company, draftId])).rows;
  const unreviewed = rows.filter(r => r.origin === 'installment' && !r.reviewed);
  if (unreviewed.length) throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_RECOVERY_PROPOSAL_UNREVIEWED', { employee_ids: [...new Set(unreviewed.map(r => r.employee_id))], recovery_ids: unreviewed.map(r => r.id) });
  const stale = await findStaleProposals(c, company, draftId, month);
  if (stale.length) throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_RECOVERY_PROPOSAL_STALE', {
    required_action: 'refresh_and_review', employee_ids: [...new Set(stale.map(r => r.employee_id))], recovery_ids: stale.map(r => r.recovery_id), proposals: stale });
  const byEmployee = new Map<string, typeof rows>();
  for (const r of rows) byEmployee.set(r.employee_id, [...(byEmployee.get(r.employee_id) ?? []), r]);
  for (const [employeeId, list] of byEmployee) await assertEmployeeRecoveriesWithinPolicy(c, { company, draftId, month, employeeId, recoveries: list });
}

/** Records explicit review of exactly the listed unreviewed automatic proposals of one employee. */
export async function confirmProposals(c: Queryable, o: { company: string; draftId: string; month: string; employeeId: string; actor: string; recoveryIds: string[] }) {
  const pending = (await c.query<{ id: string; advance_id: string; amount: string }>(`SELECT id,advance_id,amount::text FROM payroll_employee_advance_recoveries
    WHERE company_id=$1 AND draft_id=$2 AND employee_id=$3 AND status='selected' AND origin='installment' AND reviewed_by IS NULL ORDER BY id FOR UPDATE`, [o.company, o.draftId, o.employeeId])).rows;
  if (!pending.length) throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_RECOVERY_NOTHING_TO_REVIEW');
  const want = [...new Set(o.recoveryIds.map(x => x.toLowerCase()))].sort();
  if (want.length !== o.recoveryIds.length || want.join(',') !== pending.map(p => p.id).join(',')) {
    throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_RECOVERY_REVIEW_MISMATCH', { pending_recovery_ids: pending.map(p => p.id) });
  }
  // A proposal whose calculation evidence no longer matches the payroll line cannot be reviewed; refresh first.
  const stale = (await findStaleProposals(c, o.company, o.draftId, o.month, o.employeeId)).filter(x => want.includes(x.recovery_id));
  if (stale.length) throw new AdvanceRecoveryPolicyError(409, 'PAYROLL_RECOVERY_PROPOSAL_STALE', { required_action: 'refresh_and_review', employee_ids: [o.employeeId], recovery_ids: stale.map(x => x.recovery_id), proposals: stale });
  await c.query(`UPDATE payroll_employee_advance_recoveries SET reviewed_by=$4,reviewed_at=clock_timestamp() WHERE company_id=$1 AND draft_id=$2 AND id=ANY($3::uuid[])`, [o.company, o.draftId, want, o.actor]);
  return pending;
}
