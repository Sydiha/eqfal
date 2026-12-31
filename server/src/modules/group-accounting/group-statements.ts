import { Pool, PoolClient } from 'pg';
import { fingerprint } from '../annual-closing/annual-package.service';
import { CashFlowStatementService } from '../accounting/cash-flow-statement';
import { FinancialStatementsService } from '../accounting/financial-statements';
import { cents, money } from '../accounting/cutover-supplements';
import { AdjLine, RunAccount, RunBalance, RunCompany, buildReport } from './group-report';

export const STATEMENT_DISCLAIMER = { label: 'preliminary_group_aggregation', not_consolidated_statements: true, internal_review_only: true, currency: 'SAR' };

export class SourceDriftError extends Error { constructor() { super('Company ledgers changed while the run was being captured'); } }
type Blocked = { status: 'blocked'; code: string };
export type CompanyStatements = {
  company_id: string;
  inputs_fingerprint: string;
  equity: Blocked | { status: 'ok'; opening_equity: string; direct_equity_movements: string; current_period_earnings: string; closing_equity: string };
  cash_flow: Blocked | { status: 'ok'; operating: string; investing: string; financing: string; net_change: string; opening_cash: string; closing_cash: string };
};

/** Fingerprint of everything the company equity / cash-flow statements read (posted lines, dates, entry types, account classification, year bounds). */
export async function statementInputFingerprint(r: Pick<Pool | PoolClient, 'query'>, companyId: string, fiscalYearId: string): Promise<string> {
  const rows = (await r.query<{ x: string }>(
    `SELECT concat_ws(':', j.id, j.accounting_date, j.entry_type, l.id, l.account_id, l.debit, l.credit, a.cash_role, a.cash_flow_category, a.statement_category, a.account_type, a.is_contra) AS x
       FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
      WHERE j.company_id=$1 AND j.fiscal_year_id=$2 AND j.status='posted' ORDER BY 1`, [companyId, fiscalYearId])).rows.map((x) => x.x);
  const fy = (await r.query<{ y: string }>('SELECT concat_ws(\':\', id, start_date, end_date, status) y FROM fiscal_years WHERE id=$1 AND company_id=$2', [fiscalYearId, companyId])).rows[0]?.y ?? '';
  return fingerprint({ fy, rows });
}

/** Company statements of the closed fiscal year, captured once with the run (a closed year does not move). A statement that cannot be produced or does not reconcile is recorded as blocked, never estimated. */
export async function captureCompanyStatements(db: Pool, companies: Array<{ company_id: string; fiscal_year_id: string }>): Promise<CompanyStatements[]> {
  const fs = new FinancialStatementsService(db), cf = new CashFlowStatementService(db);
  const out: CompanyStatements[] = [];
  for (const c of companies) {
    const before = await statementInputFingerprint(db, c.company_id, c.fiscal_year_id);
    let equity: CompanyStatements['equity'];
    try {
      const e = await fs.changesInEquity(c.company_id, c.fiscal_year_id) as { opening_equity: string; restated_opening_equity?: string; direct_equity_movements: string; current_period_earnings: string; closing_equity: string; reconciliation: { balanced: boolean } };
      equity = e.reconciliation.balanced ? { status: 'ok', opening_equity: e.restated_opening_equity ?? e.opening_equity, direct_equity_movements: e.direct_equity_movements, current_period_earnings: e.current_period_earnings, closing_equity: e.closing_equity } : { status: 'blocked', code: 'COMPANY_EQUITY_UNRECONCILED' };
    } catch { equity = { status: 'blocked', code: 'COMPANY_EQUITY_UNAVAILABLE' }; }
    let cash: CompanyStatements['cash_flow'];
    try {
      const s = await cf.statement(c.company_id, c.fiscal_year_id) as { operating_cash_flow: string; investing_cash_flow: string; financing_cash_flow: string; net_change_in_cash_and_cash_equivalents: string; opening_cash_and_cash_equivalents: string; closing_cash_and_cash_equivalents: string; pre_cutover?: unknown };
      cash = s.pre_cutover ? { status: 'blocked', code: 'COMPANY_CASH_FLOW_CUTOVER_YEAR' }
        : { status: 'ok', operating: s.operating_cash_flow, investing: s.investing_cash_flow, financing: s.financing_cash_flow, net_change: s.net_change_in_cash_and_cash_equivalents, opening_cash: s.opening_cash_and_cash_equivalents, closing_cash: s.closing_cash_and_cash_equivalents };
    } catch { cash = { status: 'blocked', code: 'COMPANY_CASH_FLOW_BLOCKED' }; }
    // The statements run on their own connections, so a verifiable equivalent of one snapshot: the inputs must be identical before and after.
    if (before !== await statementInputFingerprint(db, c.company_id, c.fiscal_year_id)) throw new SourceDriftError();
    out.push({ company_id: c.company_id, inputs_fingerprint: before, equity, cash_flow: cash });
  }
  return out;
}

const EQUITY_AND_PL = ['equity', 'revenue', 'cost_of_sales', 'operating_expense', 'finance_income', 'finance_expense', 'other_income', 'other_expense'];
const sum = (xs: string[]) => xs.reduce((t, x) => t + cents(x), 0n);

export type RunData = { accounts: RunAccount[]; companies: RunCompany[]; balances: RunBalance[]; adjustments: AdjLine[] };

/** Prior-period adjustments that touch equity or profit make the aggregated opening figures differ from the prior adjusted closing; that carry-forward is an accountant decision, so the statement is blocked. */
export function priorCarryForwardBlocked(prior: { accounts: RunAccount[]; adjustments: AdjLine[] } | null) {
  if (!prior) return false;
  const cat = new Map(prior.accounts.map((a) => [a.group_account_id, a.statement_category]));
  return prior.adjustments.some((l) => EQUITY_AND_PL.includes(cat.get(l.group_account_id) ?? ''));
}

export function buildEquity(run: RunData, per: CompanyStatements[], priorBlocked: boolean) {
  const base = { disclaimer: STATEMENT_DISCLAIMER, statement: 'group_changes_in_equity' };
  const blockers: string[] = [];
  const byCo = new Map(per.map((p) => [p.company_id, p]));
  for (const c of run.companies) { const p = byCo.get(c.company_id); if (!p) blockers.push('GROUP_STATEMENTS_NOT_CAPTURED'); else if (p.equity.status !== 'ok') blockers.push((p.equity as Blocked).code); }
  if (priorBlocked) blockers.push('GROUP_OPENING_ADJUSTMENTS_NOT_CARRIED_FORWARD');
  if (blockers.length) return { ...base, status: 'blocked', blockers: [...new Set(blockers)] };
  const rep = buildReport(run.accounts, run.companies, run.balances, run.adjustments);
  const ok = per.map((p) => p.equity as Extract<CompanyStatements['equity'], { status: 'ok' }>);
  const catOf = new Map(run.accounts.map((a) => [a.group_account_id, a]));
  const equityAdj = run.adjustments.reduce((t, l) => (catOf.get(l.group_account_id)!.statement_category === 'equity' ? t + cents(l.credit) - cents(l.debit) : t), 0n);
  const earningsAdj = cents(rep.income_statement.net_profit.adjustments);
  const opening = sum(ok.map((x) => x.opening_equity)), movements = sum(ok.map((x) => x.direct_equity_movements)), earnings = sum(ok.map((x) => x.current_period_earnings));
  const closing = opening + movements + earnings + equityAdj + earningsAdj;
  const expected = cents(rep.balance_sheet.total_equity_including_period_earnings.adjusted);
  if (closing !== expected) return { ...base, status: 'blocked', blockers: ['GROUP_EQUITY_RECONCILIATION_FAILED'], reconciliation: { expected: money(expected), actual: money(closing), difference: money(closing - expected) } };
  return { ...base, status: 'supported', opening_equity: money(opening), direct_equity_movements: money(movements), aggregated_period_earnings: money(earnings),
    group_adjustments_to_equity: money(equityAdj), group_adjustments_to_earnings: money(earningsAdj), closing_equity: money(closing),
    by_company: run.companies.map((c) => ({ company_id: c.company_id, company_name: c.company_name, ...(byCo.get(c.company_id)!.equity as object) })),
    reconciliation: { expected: money(expected), actual: money(closing), difference: '0.00', balanced: true } };
}

const CASH_SAFE_CATEGORIES = ['intercompany_loan', 'intercompany_balance', 'intercompany_dividend'];
export function buildCashFlow(run: RunData, per: CompanyStatements[], intercompanyTransactions: number, approvedCategories: string[]) {
  const base = { disclaimer: STATEMENT_DISCLAIMER, statement: 'group_cash_flow' };
  const blockers: string[] = [];
  const byCo = new Map(per.map((p) => [p.company_id, p]));
  for (const c of run.companies) { const p = byCo.get(c.company_id); if (!p) blockers.push('GROUP_STATEMENTS_NOT_CAPTURED'); else if (p.cash_flow.status !== 'ok') blockers.push((p.cash_flow as Blocked).code); }
  // Intercompany cash movements are internal to the group; classifying/removing them is an accountant decision, so any such activity blocks the statement.
  if (intercompanyTransactions > 0) blockers.push('GROUP_CASH_FLOW_INTERCOMPANY_ACTIVITY');
  if (approvedCategories.some((k) => !CASH_SAFE_CATEGORIES.includes(k))) blockers.push('GROUP_CASH_FLOW_ADJUSTMENTS_UNSUPPORTED');
  if (blockers.length) return { ...base, status: 'blocked', blockers: [...new Set(blockers)] };
  const ok = per.map((p) => p.cash_flow as Extract<CompanyStatements['cash_flow'], { status: 'ok' }>);
  const operating = sum(ok.map((x) => x.operating)), investing = sum(ok.map((x) => x.investing)), financing = sum(ok.map((x) => x.financing));
  const opening = sum(ok.map((x) => x.opening_cash)), closing = sum(ok.map((x) => x.closing_cash));
  const net = operating + investing + financing;
  if (opening + net !== closing) return { ...base, status: 'blocked', blockers: ['GROUP_CASH_FLOW_RECONCILIATION_FAILED'] };
  return { ...base, status: 'supported', operating_cash_flow: money(operating), investing_cash_flow: money(investing), financing_cash_flow: money(financing), net_change_in_cash: money(net),
    opening_cash: money(opening), closing_cash: money(closing), by_company: run.companies.map((c) => ({ company_id: c.company_id, company_name: c.company_name, ...(byCo.get(c.company_id)!.cash_flow as object) })),
    reconciliation: { expected: money(opening + net), actual: money(closing), difference: '0.00', balanced: true } };
}

/** Current run against the prior approved run, with the prior period shown three ways: original (as approved), approved restatement overlay, restated. */
export function buildComparative(cur: RunData, prior: RunData, restatementLines: AdjLine[]) {
  const same = [...cur.companies.map((c) => c.company_id)].sort().join() === [...prior.companies.map((c) => c.company_id)].sort().join();
  if (!same) return { status: 'blocked', blockers: ['GROUP_COMPARATIVE_PERIMETER_DIFFERS'] };
  const a = buildReport(cur.accounts, cur.companies, cur.balances, cur.adjustments);
  const orig = buildReport(prior.accounts, prior.companies, prior.balances, prior.adjustments);
  const rest = buildReport(prior.accounts, prior.companies, prior.balances, [...prior.adjustments, ...restatementLines]);
  const pick = (r: typeof a) => ({ total_assets: r.balance_sheet.total_assets.adjusted, total_liabilities: r.balance_sheet.total_liabilities.adjusted, total_equity: r.balance_sheet.total_equity_including_period_earnings.adjusted, net_profit: r.income_statement.net_profit.adjusted });
  const ids = new Map<string, { code: string; name_en: string; name_ar: string; statement_category: string }>();
  for (const x of [...cur.accounts, ...prior.accounts]) ids.set(x.group_account_id, x);
  const val = (r: typeof a, id: string) => r.accounts.find((l) => l.group_account_id === id)?.adjusted ?? '0.00';
  const lines = [...ids.entries()].map(([id, m]) => {
    const c = val(a, id), o = val(orig, id), s = val(rest, id);
    return { group_account_id: id, code: m.code, name_en: m.name_en, name_ar: m.name_ar, statement_category: m.statement_category, current: c, prior_original: o,
      prior_restatement: money(cents(s) - cents(o)), prior_restated: s, variance_vs_restated: money(cents(c) - cents(s)) };
  }).filter((l) => [l.current, l.prior_original, l.prior_restated].some((v) => cents(v) !== 0n)).sort((x, y) => x.code.localeCompare(y.code));
  const [pc, po, pr] = [pick(a), pick(orig), pick(rest)];
  const totals = Object.fromEntries((Object.keys(pc) as Array<keyof typeof pc>).map((k) => [k, { current: pc[k], prior_original: po[k], prior_restatement: money(cents(pr[k]) - cents(po[k])), prior_restated: pr[k], variance_vs_restated: money(cents(pc[k]) - cents(pr[k])) }]));
  return { status: 'supported', disclaimer: STATEMENT_DISCLAIMER, has_restatement: restatementLines.length > 0, totals, lines };
}
