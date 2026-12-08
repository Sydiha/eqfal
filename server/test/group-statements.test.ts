import { describe, expect, it } from 'vitest';
import { buildCashFlow, buildComparative, buildEquity, priorCarryForwardBlocked, CompanyStatements, RunData } from '../src/modules/group-accounting/group-statements';

const acc = (id: string, category: string, type: string) => ({ group_account_id: id, code: id, name_en: id, name_ar: id, account_type: type, statement_category: category });
const run = (companies: string[], adj: RunData['adjustments'] = []): RunData => ({
  accounts: [acc('cash', 'current_asset', 'asset'), acc('cap', 'equity', 'equity'), acc('rev', 'revenue', 'revenue')],
  companies: companies.map((c) => ({ company_id: c, role: 'subsidiary', company_name: c, company_name_ar: null })),
  balances: companies.flatMap((c) => [{ company_id: c, group_account_id: 'cash', debit: '150.00', credit: '0' }, { company_id: c, group_account_id: 'cap', debit: '0', credit: '100.00' }, { company_id: c, group_account_id: 'rev', debit: '0', credit: '50.00' }]), adjustments: adj,
});
const ok = (c: string): CompanyStatements => ({ company_id: c, equity: { status: 'ok', opening_equity: '0.00', direct_equity_movements: '100.00', current_period_earnings: '50.00', closing_equity: '150.00' },
  cash_flow: { status: 'ok', operating: '50.00', investing: '0.00', financing: '100.00', net_change: '150.00', opening_cash: '0.00', closing_cash: '150.00' } });

describe('group statements (pure rules)', () => {
  it('blocks equity when prior-period adjustments touching equity or profit are not carried forward', () => {
    expect(priorCarryForwardBlocked(null)).toBe(false);
    const prior = run(['a'], [{ group_account_id: 'rev', debit: '1.00', credit: '0' }, { group_account_id: 'cash', debit: '0', credit: '1.00' }]);
    expect(priorCarryForwardBlocked(prior)).toBe(true);
    expect(priorCarryForwardBlocked(run(['a'], [{ group_account_id: 'cash', debit: '1.00', credit: '0' }]))).toBe(false);
    const r = buildEquity(run(['a', 'b']), [ok('a'), ok('b')], true) as { status: string; blockers: string[] };
    expect(r.status).toBe('blocked'); expect(r.blockers).toEqual(['GROUP_OPENING_ADJUSTMENTS_NOT_CARRIED_FORWARD']);
  });
  it('sums supported equity exactly and blocks when a company statement is missing or blocked', () => {
    const r = buildEquity(run(['a', 'b']), [ok('a'), ok('b')], false) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'supported', direct_equity_movements: '200.00', aggregated_period_earnings: '100.00', closing_equity: '300.00' });
    expect((buildEquity(run(['a', 'b']), [ok('a')], false) as { blockers: string[] }).blockers).toContain('GROUP_STATEMENTS_NOT_CAPTURED');
    const blocked: CompanyStatements = { ...ok('b'), equity: { status: 'blocked', code: 'COMPANY_EQUITY_UNRECONCILED' } };
    expect((buildEquity(run(['a', 'b']), [ok('a'), blocked], false) as { blockers: string[] }).blockers).toContain('COMPANY_EQUITY_UNRECONCILED');
  });
  it('blocks cash flow on intercompany activity or adjustments that could move cash classification', () => {
    const d = run(['a', 'b']);
    expect(buildCashFlow(d, [ok('a'), ok('b')], 0, ['intercompany_loan'])).toMatchObject({ status: 'supported', net_change_in_cash: '300.00', closing_cash: '300.00' });
    expect((buildCashFlow(d, [ok('a'), ok('b')], 2, []) as { blockers: string[] }).blockers).toEqual(['GROUP_CASH_FLOW_INTERCOMPANY_ACTIVITY']);
    expect((buildCashFlow(d, [ok('a'), ok('b')], 0, ['goodwill']) as { blockers: string[] }).blockers).toEqual(['GROUP_CASH_FLOW_ADJUSTMENTS_UNSUPPORTED']);
  });
  it('refuses a comparative across different perimeters', () => {
    expect(buildComparative(run(['a', 'b']), run(['a']), [])).toMatchObject({ status: 'blocked', blockers: ['GROUP_COMPARATIVE_PERIMETER_DIFFERS'] });
  });
});
