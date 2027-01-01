import { PoolClient } from 'pg';
import { payrollRunBlocker } from '../accounting/remaining-source-corrections';
import { PayrollAccountingError } from './payroll-accounting';
import { cents } from './advance-recovery-proposal';

/**
 * The difference of a posted payroll run that can no longer be reversed, carried by a run in preparation (G-08, Owner decision of 2027-01-01).
 *  - While the posted run can still be reversed it is reversed and prepared again; no difference is accepted for it.
 *  - Within the same fiscal year the difference is charged to the run that carries it.
 *  - A difference of an earlier fiscal year is a prior-period error (IAS 8.41-42): it is charged to the current year only with the written assessment that it is not material.
 *    A material one restates the earlier year and is refused here.
 * A bonus is corrected in its own entitlement, and a deduction or an advance recovery in its own column or correction: a difference only carries earnings or employer contributions.
 */
type Queryable = Pick<PoolClient, 'query'>;
export type DifferenceInput = { originDraftId: string; kind: 'earnings' | 'employer_contributions'; amount: string; reason: string; materiality: 'not_material' | 'material' | null; basis: string | null };
type Origin = { id: string; period_month: string; journal_id: string; journal_date: string; other_year: boolean };
const fail = (code: string, status = 409, details?: unknown) => new PayrollAccountingError(code, status, details);

const postedRuns = async (c: Queryable, companyId: string, month: string, only: string | null) => (await c.query<Origin>(
  `SELECT o.id,o.period_month::text,j.id journal_id,j.accounting_date::text journal_date,
          (SELECT f.id FROM fiscal_years f WHERE f.company_id=$1 AND o.period_month BETWEEN f.start_date AND f.end_date)
            IS DISTINCT FROM (SELECT f.id FROM fiscal_years f WHERE f.company_id=$1 AND $2::date BETWEEN f.start_date AND f.end_date) other_year
     FROM payroll_drafts o JOIN journal_entries j ON j.company_id=o.company_id AND j.source_type='payroll' AND j.source_id=o.id AND j.status='posted'
    WHERE o.company_id=$1 AND o.status='approved' AND o.period_month<$2::date AND ($3::uuid IS NULL OR o.id=$3) ORDER BY o.period_month DESC LIMIT 24`, [companyId, month, only])).rows;

/** The differences a run carries, and the posted runs whose difference it may carry. */
export async function listDifferences(c: Queryable, companyId: string, draftId: string) {
  const draft = (await c.query<{ period_month: string; status: string }>('SELECT period_month::text,status FROM payroll_drafts WHERE id=$1 AND company_id=$2', [draftId, companyId])).rows[0];
  if (!draft) throw fail('PAYROLL_NOT_FOUND', 404);
  const differences = (await c.query(
    `SELECT f.id,f.employee_id,e.employee_number,e.display_name,f.origin_draft_id,o.period_month::text origin_month,f.kind,f.amount::text,f.reason,f.prior_period_materiality,f.prior_period_basis,f.created_at,
            COALESCE(u.display_name,u.email) created_by_name
       FROM payroll_prior_period_differences f JOIN payroll_drafts o ON o.id=f.origin_draft_id AND o.company_id=f.company_id JOIN employees e ON e.id=f.employee_id AND e.company_id=f.company_id LEFT JOIN users u ON u.id=f.created_by
      WHERE f.company_id=$1 AND f.draft_id=$2 ORDER BY e.employee_number,o.period_month,f.kind`, [companyId, draftId])).rows;
  const origins = [];
  if (draft.status === 'draft') for (const o of await postedRuns(c, companyId, draft.period_month, null)) {
    if ((await payrollRunBlocker(c, companyId, o.id, o.journal_id, o.journal_date))?.permanent) origins.push({ id: o.id, period_month: o.period_month, assessment_required: o.other_year });
  }
  return { differences, origins };
}

/** Inside the caller's transaction, with the run in preparation and the employee's line already locked. */
export async function addDifference(c: PoolClient, x: { companyId: string; actor: string; draftId: string; month: string; employeeId: string } & DifferenceInput) {
  // The same lock as the reversal of a run, so the origin cannot be reversed meanwhile.
  const locked = (await c.query('SELECT 1 FROM payroll_drafts WHERE id=$1 AND company_id=$2 FOR SHARE', [x.originDraftId, x.companyId])).rowCount;
  const origin = locked ? (await postedRuns(c, x.companyId, x.month, x.originDraftId))[0] : undefined;
  if (!origin) throw fail('PAYROLL_DIFFERENCE_ORIGIN_INVALID', 404);
  const blocker = await payrollRunBlocker(c, x.companyId, origin.id, origin.journal_id, origin.journal_date);
  if (!blocker?.permanent) throw fail('PAYROLL_DIFFERENCE_REVERSE_RUN', 409, blocker ? { reason: blocker.message } : undefined);
  if (origin.other_year) {
    if (x.materiality === 'material') throw fail('PAYROLL_DIFFERENCE_MATERIAL_RESTATE');
    if (x.materiality !== 'not_material' || !x.basis) throw fail('PAYROLL_DIFFERENCE_ASSESSMENT_REQUIRED', 400);
  } else if (x.materiality || x.basis) throw fail('PAYROLL_DIFFERENCE_ASSESSMENT_NOT_APPLICABLE', 400);
  // What the earlier run recorded, with every difference already carried for it, never goes below zero.
  const recorded = (await c.query<{ amount: string }>(
    `SELECT (COALESCE((SELECT CASE WHEN $4='earnings' THEN p.salary+p.allowances+p.overtime ELSE p.employer_contributions END FROM payroll_draft_employees p WHERE p.company_id=$1 AND p.draft_id=$2 AND p.employee_id=$3),0)
            +COALESCE((SELECT SUM(f.amount) FROM payroll_prior_period_differences f JOIN payroll_drafts d ON d.id=f.draft_id AND d.company_id=f.company_id
                        WHERE f.company_id=$1 AND f.origin_draft_id=$2 AND f.employee_id=$3 AND f.kind=$4 AND d.status IN ('draft','approved')),0))::text amount`, [x.companyId, origin.id, x.employeeId, x.kind])).rows[0]!.amount;
  if (cents(recorded) + cents(x.amount) < 0n) throw fail('PAYROLL_DIFFERENCE_EXCEEDS_RECORDED', 409, { recorded });
  try {
    await c.query('SAVEPOINT payroll_difference');
    const row = (await c.query<{ id: string }>(
      `INSERT INTO payroll_prior_period_differences(company_id,draft_id,employee_id,origin_draft_id,kind,amount,reason,prior_period_materiality,prior_period_basis,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [x.companyId, x.draftId, x.employeeId, origin.id, x.kind, x.amount, x.reason, origin.other_year ? 'not_material' : null, origin.other_year ? x.basis : null, x.actor])).rows[0]!;
    return { id: row.id, origin_month: origin.period_month };
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === '23505') throw fail('PAYROLL_DIFFERENCE_EXISTS');
    if (code === '23514') throw fail('PAYROLL_DIFFERENCE_EXCEEDS_LINE');
    throw e;
  }
}
