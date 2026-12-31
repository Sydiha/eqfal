import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, LedgerCompany, ok } from './helpers/ledger-company';

// Owner policy 6: the first cash flow category of an unclassified account that a closed year uses, without touching anything already available or approved.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('first cash flow classification over a closed year (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  /** FY2026 closed with one cash entry against each unmapped account, unless `cash` is false: then they appear in a non-cash entry only. */
  async function company(label: string, options: { cash?: boolean; accounts?: number } = {}) {
    const co = await ledgerCompany(h, label), odd: string[] = [];
    ok(await co.journal('2026-01-01', [[co.a.bank, '10000.00', '0'], [co.a.capital, '0', '10000.00']]), 200);
    for (let i = 0; i < (options.accounts ?? 1); i += 1) {
      const account = await h.account(co.id, `ODD${i}`, 'asset', 'non_current_asset');
      odd.push(account);
      ok(await co.journal('2026-03-01', [[account, '400.00', '0'], [options.cash === false ? co.a.ap : co.a.bank, '0', '400.00']]), 200);
    }
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
    return { co, odd };
  }
  const classify = (co: LedgerCompany, account: string, body: object) => co.req('POST', `/accounts/${account}/first-cash-flow-classification`, body);
  const yes = (category = 'investing') => ({ cash_flow_category: category, confirm: true, reason: 'Paid for equipment not yet in use' });
  const category = async (account: string) => (await h.q<{ c: string }>('SELECT cash_flow_category c FROM accounts WHERE id=$1', [account]))[0]!.c;
  const audits = (account: string) => h.q<{ reason: string; after_data: any; before_data: any }>("SELECT reason,before_data,after_data FROM audit_log WHERE entity_id=$1 AND action='account.cash_flow.first_classification'", [account]);
  const ledger = (co: LedgerCompany) => h.q("SELECT j.id,j.version,j.updated_at::text,f.status,f.updated_at::text fy FROM journal_entries j JOIN fiscal_years f ON f.id=j.fiscal_year_id WHERE j.company_id=$1 ORDER BY j.id", [co.id]);

  it('shows the effect and the entries first, then applies once with a reason, a full audit record and no change to entries or years', async () => {
    const { co, odd } = await company('fcy1'), before = await ledger(co);
    expect((await co.req('PATCH', `/accounts/${odd[0]}/classification`, { cash_flow_category: 'investing' })).json.code).toBe('ACCOUNT_CLASSIFICATION_CLOSED_YEAR_LOCKED');
    const entries = ok(await classify(co, odd[0]!, { cash_flow_category: null, confirm: false }), 200);
    expect(entries).toMatchObject({ applied: false, fiscal_years: [], evidence: [{ amount: '400.00' }] });
    expect((await classify(co, odd[0]!, { cash_flow_category: null, confirm: true, reason: 'x' })).status).toBe(400);
    const preview = ok(await classify(co, odd[0]!, { cash_flow_category: 'investing', confirm: false }), 200);
    expect(preview).toMatchObject({ applied: false, issues: [], fiscal_years: [{ name: 'FY26', package_status: null, before: { available: false, blockers: [{ code: 'cash_flow_unmapped_accounts', count: 1 }] }, after: { available: true, totals: { investing: '-400.00' } } }] });
    expect(preview.evidence).toMatchObject([{ amount: '400.00', source_type: null, other_accounts: [{ code: 'BANK', amount: '-400.00', cash: true }] }]);
    expect(await category(odd[0]!)).toBe('unmapped');
    expect(await audits(odd[0]!)).toHaveLength(0);
    expect((await classify(co, odd[0]!, { cash_flow_category: 'investing', confirm: true })).status).toBe(400);
    expect((await classify(co, odd[0]!, { ...yes(), statement_category: 'current_asset' })).status).toBe(400);
    ok(await classify(co, odd[0]!, yes()), 200);
    expect(await category(odd[0]!)).toBe('investing');
    expect(ok(await co.cashFlow(), 200).investing_cash_flow).toBe('-400.00');
    expect(await audits(odd[0]!)).toMatchObject([{ reason: 'Paid for equipment not yet in use', before_data: { cash_flow_category: 'unmapped' }, after_data: { cash_flow_category: 'investing', closed_year_impact: [{ name: 'FY26' }] } }]);
    expect(await ledger(co)).toEqual(before);
    // The exit is for the first category only.
    expect((await classify(co, odd[0]!, yes('operating'))).json.code).toBe('ACCOUNT_CLASSIFICATION_CLOSED_YEAR_LOCKED');
    expect(await category(odd[0]!)).toBe('investing');
  });

  it('several unclassified accounts are classified one after the other while the statement is still refused', async () => {
    const { co, odd } = await company('fcy2', { accounts: 2 });
    expect(ok(await classify(co, odd[0]!, yes()), 200).fiscal_years[0].after).toMatchObject({ available: false, blockers: [{ code: 'cash_flow_unmapped_accounts', count: 1 }] });
    expect(ok(await classify(co, odd[1]!, yes('operating')), 200).fiscal_years[0].after.available).toBe(true);
  });

  it('a statement already available for the closed year must stay identical', async () => {
    const { co, odd } = await company('fcy3', { cash: false }), before = ok(await co.cashFlow(), 200);
    ok(await classify(co, odd[0]!, yes()), 200);
    expect(ok(await co.cashFlow(), 200)).toEqual(before);
    // The purchase is paid through the payable: classifying the asset now would move the payment inside an available statement.
    const x = await company('fcy4', { cash: false }), other = await h.fiscalYear(x.co.id, 'FY27', '2027-01-01', '2027-12-31');
    expect(other).toBeTruthy();
    await h.q("UPDATE fiscal_years SET status='open' WHERE id=$1", [x.co.fy]);
    const obligation = (await h.q<{ id: string }>("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'payable',$2,400,'2026-03-05','confirmed','manual',$3) RETURNING id", [x.co.id, x.co.supplier, x.co.owner.id]))[0]!.id;
    ok(await x.co.journal('2026-03-05', [[x.odd[0]!, '400.00', '0'], [x.co.a.ap, '0', '400.00']], { source_type: 'obligation', source_id: obligation }), 200);
    const tx = await x.co.bankTx('2026-04-01', '-400.00');
    const settlement = (await h.q<{ id: string }>('INSERT INTO obligation_settlements(company_id,obligation_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,400,$4) RETURNING id', [x.co.id, obligation, tx, x.co.owner.id]))[0]!.id;
    ok(await x.co.journal('2026-04-01', [[x.co.a.ap, '400.00', '0'], [x.co.a.bank, '0', '400.00']], { source_type: 'obligation_settlement', source_id: settlement }), 200);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [x.co.fy]);
    const available = ok(await x.co.cashFlow(), 200), refused = await classify(x.co, x.odd[0]!, yes());
    expect([refused.status, refused.json.code]).toEqual([409, 'ACCOUNT_FIRST_CLASSIFICATION_CHANGES_STATEMENT']);
    expect(refused.json.fiscal_years).toEqual([{ id: x.co.fy, name: 'FY26' }]);
    expect(await category(x.odd[0]!)).toBe('unmapped');
    expect(ok(await x.co.cashFlow(), 200)).toEqual(available);
    // A category that changes nothing there is accepted.
    ok(await classify(x.co, x.odd[0]!, yes('operating')), 200);
    expect(ok(await x.co.cashFlow(), 200)).toEqual(available);
  });

  it('approved packages are never affected, nor finalized ones whose statement was available', async () => {
    const pack = (co: LedgerCompany, status: string) => h.q(`INSERT INTO annual_closing_packages(company_id,fiscal_year_id,status,reviewed_by_user_id,reviewed_at,approved_by_user_id,approved_at)
      VALUES($1,$2,$3::text,$4,CASE WHEN $4::uuid IS NULL THEN NULL ELSE NOW() END,$4,CASE WHEN $4::uuid IS NULL THEN NULL ELSE NOW() END)`, [co.id, co.fy, status, status === 'approved' ? co.owner.id : null]);
    const approved = await company('fcy5'); await pack(approved.co, 'approved');
    expect((await classify(approved.co, approved.odd[0]!, yes())).json.code).toBe('ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_APPROVED');
    expect(ok(await classify(approved.co, approved.odd[0]!, { cash_flow_category: 'investing', confirm: false }), 200).issues).toMatchObject([{ code: 'ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_APPROVED' }]);
    const finalized = await company('fcy6', { cash: false }); await pack(finalized.co, 'finalized');
    expect((await classify(finalized.co, finalized.odd[0]!, yes())).json.code).toBe('ACCOUNT_FIRST_CLASSIFICATION_PACKAGE_FINALIZED');
    const blocked = await company('fcy7'); await pack(blocked.co, 'finalized');
    ok(await classify(blocked.co, blocked.odd[0]!, yes()), 200);
  });

  it('needs the closing authority, stays inside the company, and two decisions at once give one result', async () => {
    const { co, odd } = await company('fcy8'), other = await company('fcy9');
    const clerk = await h.user('fcy8-clerk');
    await h.member(co.id, clerk.id, ['accounting.view', 'accounting.chart.edit']);
    await clerk.client.login();
    expect((await clerk.client.req('POST', `/accounts/${odd[0]}/first-cash-flow-classification`, yes())).status).toBe(403);
    expect((await classify(co, other.odd[0]!, yes())).status).toBe(404);
    const results = await Promise.all([classify(co, odd[0]!, yes('investing')), classify(co, odd[0]!, yes('operating'))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await audits(odd[0]!)).toHaveLength(1);
    const unused = await h.account(co.id, 'FRESH', 'asset', 'current_asset');
    expect((await classify(co, unused, yes())).json.code).toBe('ACCOUNT_FIRST_CLASSIFICATION_NOT_NEEDED');
  });
});
