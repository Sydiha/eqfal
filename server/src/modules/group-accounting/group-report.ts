import { cents, money } from '../accounting/cutover-supplements';

export type RunAccount = { group_account_id: string; code: string; name_en: string; name_ar: string; account_type: string; statement_category: string };
export type RunBalance = { company_id: string; group_account_id: string; debit: string; credit: string };
export type RunCompany = { company_id: string; role: string; company_name: string; company_name_ar: string | null };
export type AdjLine = { group_account_id: string; debit: string; credit: string };

export const DISCLAIMER = {
  label: 'preliminary_group_aggregation',
  not_consolidated_statements: true,
  internal_review_only: true,
  notes: ['no_automated_eliminations', 'no_non_controlling_interests', 'no_goodwill_or_acquisition_accounting', 'associates_and_joint_arrangements_not_included', 'sar_only'],
};

/** Natural sign: debit-normal types (asset, expense) = debit - credit; credit-normal types = credit - debit. */
const natural = (type: string, debit: string, credit: string) => (type === 'asset' || type === 'expense' ? cents(debit) - cents(credit) : cents(credit) - cents(debit));

const BS = ['current_asset', 'non_current_asset', 'current_liability', 'non_current_liability', 'equity'] as const;
const IS = ['revenue', 'cost_of_sales', 'operating_expense', 'finance_income', 'finance_expense', 'other_income', 'other_expense'] as const;

type Col = { by_company: Record<string, string>; aggregated: string; adjustments: string; adjusted: string };
const col = (companies: string[], by: Map<string, bigint>, adj: bigint): Col => {
  const agg = [...by.values()].reduce((a, b) => a + b, 0n);
  return { by_company: Object.fromEntries(companies.map((c) => [c, money(by.get(c) ?? 0n)])), aggregated: money(agg), adjustments: money(adj), adjusted: money(agg + adj) };
};

/** Pure, exact (integer halalas) report from a run's immutable snapshot plus its approved adjustment lines. */
export function buildReport(accounts: RunAccount[], companies: RunCompany[], balances: RunBalance[], adjLines: AdjLine[]) {
  const ids = companies.map((c) => c.company_id);
  const meta = new Map(accounts.map((a) => [a.group_account_id, a]));
  const perAccount = new Map<string, { by: Map<string, bigint>; adj: bigint }>();
  for (const a of accounts) perAccount.set(a.group_account_id, { by: new Map(), adj: 0n });
  for (const b of balances) { const e = perAccount.get(b.group_account_id)!; e.by.set(b.company_id, (e.by.get(b.company_id) ?? 0n) + natural(meta.get(b.group_account_id)!.account_type, b.debit, b.credit)); }
  for (const l of adjLines) { perAccount.get(l.group_account_id)!.adj += natural(meta.get(l.group_account_id)!.account_type, l.debit, l.credit); }

  const lines = accounts.filter((a) => { const e = perAccount.get(a.group_account_id)!; return e.by.size > 0 || e.adj !== 0n; })
    .map((a) => ({ ...a, ...col(ids, perAccount.get(a.group_account_id)!.by, perAccount.get(a.group_account_id)!.adj) }));
  const rawByCat = (cats: readonly string[]) => {
    const by = new Map<string, bigint>(); let adj = 0n;
    for (const a of accounts) if (cats.includes(a.statement_category)) { const e = perAccount.get(a.group_account_id)!; for (const [c, v] of e.by) by.set(c, (by.get(c) ?? 0n) + v); adj += e.adj; }
    return { by, adj };
  };
  const combine = (parts: Array<[1n | -1n, { by: Map<string, bigint>; adj: bigint }]>) => {
    const by = new Map<string, bigint>(); let adj = 0n;
    for (const [s, p] of parts) { for (const [c, v] of p.by) by.set(c, (by.get(c) ?? 0n) + s * v); adj += s * p.adj; }
    return { by, adj };
  };
  const sectionOf = (cat: string) => ({ category: cat, accounts: lines.filter((l) => l.statement_category === cat), total: col(ids, rawByCat([cat]).by, rawByCat([cat]).adj) });

  const net = combine([[1n, rawByCat(['revenue', 'finance_income', 'other_income'])], [-1n, rawByCat(['cost_of_sales', 'operating_expense', 'finance_expense', 'other_expense'])]]);
  const gross = combine([[1n, rawByCat(['revenue'])], [-1n, rawByCat(['cost_of_sales'])]]);
  const assets = rawByCat(['current_asset', 'non_current_asset']);
  const liabilities = rawByCat(['current_liability', 'non_current_liability']);
  const equityAccounts = rawByCat(['equity']);
  const equity = combine([[1n, equityAccounts], [1n, net]]);
  const difference = combine([[1n, assets], [-1n, liabilities], [-1n, equity]]);
  const balanced = [...difference.by.values()].every((v) => v === 0n) && difference.adj === 0n;
  const aggregatedDifference = [...difference.by.values()].reduce((a, b) => a + b, 0n);

  return {
    disclaimer: DISCLAIMER,
    companies,
    accounts: lines,
    balance_sheet: {
      sections: BS.map(sectionOf),
      total_assets: col(ids, assets.by, assets.adj),
      total_liabilities: col(ids, liabilities.by, liabilities.adj),
      period_earnings: col(ids, net.by, net.adj),
      total_equity_including_period_earnings: col(ids, equity.by, equity.adj),
      accounting_equation: { difference: col(ids, difference.by, difference.adj), balanced: balanced && aggregatedDifference === 0n },
    },
    income_statement: {
      sections: IS.map(sectionOf),
      gross_profit: col(ids, gross.by, gross.adj),
      net_profit: col(ids, net.by, net.adj),
    },
  };
}

/** Trial balance totals of a snapshot (debits must equal credits per company before a run can be approved). */
export function snapshotBalanced(balances: RunBalance[], companies: string[]) {
  return companies.every((c) => {
    const rows = balances.filter((b) => b.company_id === c);
    return rows.reduce((t, b) => t + cents(b.debit), 0n) === rows.reduce((t, b) => t + cents(b.credit), 0n);
  });
}
