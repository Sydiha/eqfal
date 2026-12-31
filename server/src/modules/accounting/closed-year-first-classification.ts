import { PoolClient } from 'pg';
import { cashFlowAvailability, computeCashFlowStatement, CashFlowSection } from './cash-flow-statement';

/**
 * Owner policy 6 (PR-2): an account that was never given a cash flow category may receive its FIRST one although it has activity in a closed year. The statement of each such
 * year must have been refused until now (so nothing published changes), or must stay exactly the same. Approved packages are never touched, and a package finalized over an
 * available statement is not made to drift.
 */
export type FirstClassificationIssue = { code: 'ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_APPROVED' | 'ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_FINALIZED' | 'ACCOUNT_FIRST_CLASSIFICATION_CHANGES_STATEMENT'; fiscal_years: Year[] };
type Year = { id: string; name: string };
type Snapshot = { available: boolean; blockers: Array<{ code: string; count: number }>; totals: Record<string, string> | null; content: string };

async function snapshot(client: PoolClient, companyId: string, yearId: string): Promise<Snapshot> {
  try {
    const statement = await computeCashFlowStatement(client, companyId, yearId) as Record<string, unknown> & { sections: CashFlowSection[] };
    // A row that nets to zero states nothing; it may appear once an entry and its reversal are both classified.
    const sections = statement.sections.map((section) => ({ ...section, accounts: section.accounts.filter((row) => Number(row.amount) !== 0) }));
    return { available: true, blockers: [], totals: Object.fromEntries(sections.map((section) => [section.category, section.total])), content: JSON.stringify({ ...statement, sections }) };
  } catch {
    // Refusals of the statement become its blockers; any other failure is rethrown there.
    return { available: false, blockers: (await cashFlowAvailability(client, companyId, yearId)).blockers, totals: null, content: '' };
  }
}

/** Runs inside the classification transaction: `apply` writes the category between the two readings. The years are locked by the caller. */
export async function closedYearImpact(client: PoolClient, companyId: string, years: Year[], apply: () => Promise<void>) {
  const packages = new Map((await client.query<{ fiscal_year_id: string; status: string }>(
    'SELECT fiscal_year_id,status FROM annual_closing_packages WHERE company_id=$1 AND fiscal_year_id=ANY($2::uuid[])', [companyId, years.map((year) => year.id)])).rows.map((row) => [row.fiscal_year_id, row.status]));
  const before = new Map<string, Snapshot>();
  for (const year of years) before.set(year.id, await snapshot(client, companyId, year.id));
  await apply();
  const impact = [], issues: FirstClassificationIssue[] = [];
  const issue = (code: FirstClassificationIssue['code'], failing: Year[]) => { if (failing.length) issues.push({ code, fiscal_years: failing.map(({ id, name }) => ({ id, name })) }); };
  const changed: Year[] = [];
  for (const year of years) {
    const was = before.get(year.id)!, now = await snapshot(client, companyId, year.id);
    if (was.available && was.content !== now.content) changed.push(year);
    impact.push({ fiscal_year_id: year.id, name: year.name, package_status: packages.get(year.id) ?? null, before: { available: was.available, blockers: was.blockers, totals: was.totals }, after: { available: now.available, blockers: now.blockers, totals: now.totals } });
  }
  issue('ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_APPROVED', years.filter((year) => packages.get(year.id) === 'approved'));
  issue('ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_FINALIZED', years.filter((year) => ['finalized', 'handed_off', 'reviewed'].includes(packages.get(year.id) ?? '') && before.get(year.id)!.available));
  issue('ACCOUNT_FIRST_CLASSIFICATION_CHANGES_STATEMENT', changed);
  return { impact, issues };
}

/** What the money was for: the posted cash entries that use the account, with their source and their other accounts. The decision is taken from these, never from the account code. */
export async function classificationEvidence(client: PoolClient, companyId: string, accountId: string) {
  return (await client.query<{ journal_id: string; accounting_date: string; fiscal_year: string; description: string; reference: string | null; source_type: string | null; amount: string; other_accounts: unknown }>(
    `SELECT j.id journal_id,j.accounting_date::text,f.name fiscal_year,j.description,j.reference,j.source_type,SUM(l.debit-l.credit)::numeric(18,2)::text amount,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('code',x.code,'name',x.name,'name_ar',x.name_ar,'name_en',x.name_en,'amount',(o.debit-o.credit)::text,'cash',x.cash_role<>'non_cash') ORDER BY x.code),'[]'::jsonb)
               FROM journal_lines o JOIN accounts x ON x.id=o.account_id AND x.company_id=o.company_id WHERE o.journal_entry_id=j.id AND o.company_id=$1 AND o.account_id<>$2) other_accounts
       FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id AND l.account_id=$2 JOIN fiscal_years f ON f.id=j.fiscal_year_id AND f.company_id=j.company_id
      WHERE j.company_id=$1 AND j.status='posted' AND EXISTS(SELECT 1 FROM journal_lines c JOIN accounts a ON a.id=c.account_id AND a.company_id=c.company_id WHERE c.journal_entry_id=j.id AND c.company_id=$1 AND a.cash_role<>'non_cash')
      GROUP BY j.id,f.name ORDER BY j.accounting_date,j.id LIMIT 50`, [companyId, accountId])).rows;
}
