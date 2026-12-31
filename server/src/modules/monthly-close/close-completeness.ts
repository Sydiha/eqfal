import type { Pool, PoolClient } from 'pg';

/**
 * G-06 and G-15: records that are not operational sources of the ledger yet but must be settled before a period closes. Used by the monthly close and the year close, so
 * that both ask the same question.
 */
type QueryRunner = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export interface CloseCompleteness {
  /** Draft or approved payroll runs of the range without a posted journal. Cancelled and invalidated runs are out of the books and never count. */
  unposted_payroll_runs: number;
  /** Requested or approved corrections of a payroll advance recovery, by their accounting date. */
  pending_payroll_corrections: number;
  /** Invoices waiting for approval, by issue date, whether or not the company is VAT-registered. */
  submitted_invoices: number;
  /** Notices only. */
  draft_invoices: number;
  /** Documents waiting for review that carry no date: they belong to no month yet, so they are counted for the whole company. */
  undated_documents: number;
  /** Active employees of a company that runs payroll, with no payroll run of a month they worked in. */
  employees_without_payroll: number;
}

const SQL = `/* close-completeness */ SELECT
  (SELECT COUNT(*) FROM payroll_drafts d WHERE d.company_id=$1 AND d.period_month BETWEEN $2::date AND $3::date AND d.status IN ('draft','approved')
     AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.company_id=d.company_id AND j.source_type='payroll' AND j.source_id=d.id AND j.status='posted'))::text unposted_payroll_runs,
  (SELECT COUNT(*) FROM payroll_recovery_corrections c WHERE c.company_id=$1 AND c.accounting_date BETWEEN $2::date AND $3::date AND c.status IN ('pending','approved'))::text pending_payroll_corrections,
  (SELECT COUNT(*) FROM invoices i WHERE i.company_id=$1 AND i.status='submitted' AND i.issue_date BETWEEN $2::date AND $3::date)::text submitted_invoices,
  (SELECT COUNT(*) FROM invoices i WHERE i.company_id=$1 AND i.status='draft' AND i.issue_date BETWEEN $2::date AND $3::date)::text draft_invoices,
  (SELECT COUNT(*) FROM documents d WHERE d.company_id=$1 AND d.document_date IS NULL AND d.status IN ('uploaded','needs_review','incomplete'))::text undated_documents,
  (SELECT COUNT(DISTINCT e.id) FROM employees e JOIN generate_series(date_trunc('month',$2::date),$3::date,interval '1 month') m(first)
      ON e.employment_start<=(m.first+interval '1 month - 1 day')::date AND (e.employment_end IS NULL OR e.employment_end>=m.first::date)
    WHERE e.company_id=$1 AND e.is_active AND EXISTS (SELECT 1 FROM payroll_drafts any_run WHERE any_run.company_id=$1)
      AND NOT EXISTS (SELECT 1 FROM payroll_drafts d JOIN payroll_draft_employees p ON p.company_id=d.company_id AND p.draft_id=d.id
        WHERE d.company_id=$1 AND d.period_month=m.first::date AND d.status IN ('draft','approved') AND p.employee_id=e.id))::text employees_without_payroll`;

export async function loadCloseCompleteness(db: QueryRunner, companyId: string, start: string, end: string): Promise<CloseCompleteness> {
  const row = (await db.query<Record<keyof CloseCompleteness, string>>(SQL, [companyId, start, end])).rows[0];
  const n = (key: keyof CloseCompleteness) => Number(row?.[key] ?? 0);
  return {
    unposted_payroll_runs: n('unposted_payroll_runs'), pending_payroll_corrections: n('pending_payroll_corrections'), submitted_invoices: n('submitted_invoices'),
    draft_invoices: n('draft_invoices'), undated_documents: n('undated_documents'), employees_without_payroll: n('employees_without_payroll'),
  };
}

/**
 * SQL predicate (alias `m` = monthly_close_periods): the month was closed before the opening entry of its fiscal year was posted, and has not been checked again since.
 * Its balances rested on figures that changed afterwards. Months inside an active cut-over range are kept outside EQFAL and are never closed here.
 */
export const NEEDS_REVALIDATION_SQL = `(m.status='closed' AND EXISTS (SELECT 1 FROM journal_entries oj WHERE oj.company_id=m.company_id AND oj.fiscal_year_id=m.fiscal_year_id
  AND oj.entry_type IN ('opening_balance','cutover_balance') AND oj.status='posted' AND oj.posted_at>COALESCE(m.revalidated_at,m.updated_at))
  AND NOT EXISTS (SELECT 1 FROM ledger_source_authority la WHERE la.company_id=m.company_id AND la.status='active' AND m.period_start>=la.from_date AND m.period_end<=la.to_date))`;

/** Closed months of an open fiscal year that still need the check, oldest first; `before` limits them to months that end before that date. */
export async function monthsToRevalidate(db: QueryRunner, companyId: string, fiscalYearId: string, before: string | null = null): Promise<string[]> {
  return (await db.query<{ month: string }>(
    `/* months-to-revalidate */ SELECT to_char(m.period_start,'YYYY-MM') "month" FROM monthly_close_periods m JOIN fiscal_years f ON f.id=m.fiscal_year_id AND f.company_id=m.company_id AND f.status='open'
      WHERE m.company_id=$1 AND m.fiscal_year_id=$2 AND ($3::date IS NULL OR m.period_end<$3::date) AND ${NEEDS_REVALIDATION_SQL} ORDER BY m.period_start`, [companyId, fiscalYearId, before])).rows.map((r) => r.month);
}
