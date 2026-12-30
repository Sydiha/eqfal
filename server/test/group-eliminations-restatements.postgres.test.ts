import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Group eliminations, group statements, comparatives and controlled restatements over real HTTP + PostgreSQL (migration 143). SAR only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('group eliminations, statements and restatements (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  const profile = (co: string, by: string) => h.q(
    `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
     VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [co, by]);

  // [key, type, statement category, cash role, cash flow category]
  const CHART: Array<[string, string, string, string, string]> = [
    ['cash', 'asset', 'current_asset', 'cash', 'unmapped'], ['inv', 'asset', 'non_current_asset', 'non_cash', 'investing'], ['cap', 'equity', 'equity', 'non_cash', 'financing'],
    ['rev', 'revenue', 'revenue', 'non_cash', 'operating'], ['exp', 'expense', 'operating_expense', 'non_cash', 'operating'], ['lr', 'asset', 'current_asset', 'non_cash', 'investing'],
    ['cr', 'asset', 'current_asset', 'non_cash', 'operating'], ['di', 'revenue', 'other_income', 'non_cash', 'operating'], ['lp', 'liability', 'current_liability', 'non_cash', 'financing'],
    ['cp', 'liability', 'current_liability', 'non_cash', 'operating'], ['ds', 'equity', 'equity', 'non_cash', 'financing'],
  ];
  type Co = { id: string; fy25: string; fy26: string; a: Record<string, string> };
  async function company(label: string, owner: { id: string }): Promise<Co> {
    const id = await h.company(label, owner.id);
    await profile(id, owner.id);
    const fy25 = await h.fiscalYear(id, 'FY25', '2025-01-01', '2025-12-31');
    const fy26 = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    const a: Record<string, string> = {};
    for (const [k, type, cat, role, flow] of CHART) {
      a[k] = await h.account(id, k.toUpperCase(), type, cat);
      await h.q('UPDATE accounts SET cash_role=$2, cash_flow_category=$3 WHERE id=$1', [a[k], role, flow]);
    }
    return { id, fy25, fy26, a };
  }
  const close = (...fys: string[]) => h.q("UPDATE fiscal_years SET status='closed' WHERE id = ANY($1::uuid[])", [fys]);

  async function structure(label: string) {
    const owner = await h.user(`${label}-own`);
    const P = await company(`${label}P`, owner), S = await company(`${label}S`, owner);
    await owner.client.login();
    const c = owner.client;
    const g = (await c.req('POST', '/groups', { name: `Grp ${label}`, name_ar: 'مجموعة' })).json.id as string;
    const gp = (await c.req('POST', `/groups/${g}/companies`, { company_id: P.id, is_parent: true })).json.id as string;
    const gs = (await c.req('POST', `/groups/${g}/companies`, { company_id: S.id })).json.id as string;
    const acc: Record<string, string> = {};
    for (const [k, type, cat] of CHART) acc[k] = (await c.req('POST', `/groups/${g}/accounts`, { code: `G-${k.toUpperCase()}`, name_en: `G ${k}`, name_ar: `ج ${k}`, account_type: type, statement_category: cat })).json.id;
    for (const [co, gc] of [[P, gp], [S, gs]] as const) for (const [k] of CHART) {
      const r = await c.req('PUT', `/groups/${g}/companies/${gc}/mappings`, { company_account_id: co.a[k], group_account_id: acc[k] });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
    }
    const a = (await c.req('POST', `/groups/${g}/assessments`, { group_company_id: gs, conclusion: 'control', effective_from: '2025-01-01', basis: 'Majority board and decisive voting rights (documented).', evidence_reference: 'MIN-2025-01' })).json;
    await c.req('POST', `/groups/${g}/assessments/${a.id}/approve`, { version: a.version });
    const inv = await c.req('POST', `/groups/${g}/investments`, { investor_group_company_id: gp, investee_group_company_id: gs, classification: 'subsidiary', ownership_percentage: '100', effective_from: '2025-01-01', control_assessment_id: a.id });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const j = (co: Co, fy: string, d: string, lines: Array<[string, string, string]>) => h.postedJournal(co.id, fy, d, owner.id, lines.map(([k, dr, cr]) => [co.a[k]!, dr, cr] as [string, string, string]));
    return { owner, c, P, S, g, gp, gs, acc, j };
  }
  type St = Awaited<ReturnType<typeof structure>>;
  const ledgerHash = async (ids: string[]) => (await h.q<{ h: string }>(
    `SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (SELECT company_id||':'||id||':'||status||':'||accounting_date AS x FROM journal_entries WHERE company_id = ANY($1::uuid[])
      UNION ALL SELECT l.company_id||':'||l.id||':'||l.debit||':'||l.credit FROM journal_lines l WHERE l.company_id = ANY($1::uuid[])) t`, [ids]))[0]!.h;

  /** Related-party record + mappings + posted transaction (journal already posted) for one side. */
  async function party(co: Co, linked: Co, owner: { id: string }, name: string, maps: Record<string, string>) {
    const id = (await h.q<{ id: string }>('INSERT INTO related_parties(company_id,name,relationship_type,linked_company_id,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id', [co.id, name, 'other', linked.id, owner.id]))[0]!.id;
    for (const [key, k] of Object.entries(maps)) await h.q('INSERT INTO related_party_account_mappings(company_id,related_party_id,mapping_key,account_id,updated_by_user_id) VALUES($1,$2,$3,$4,$5)', [co.id, id, key, co.a[k], owner.id]);
    return id;
  }
  async function rpTx(co: Co, partyId: string, owner: { id: string }, type: string, date: string, amount: string, journal: string) {
    await h.q(`INSERT INTO related_party_transactions(company_id,related_party_id,transaction_type,transaction_date,amount,channel,reference,status,journal_entry_id,posted_by,posted_at,created_by)
               VALUES($1,$2,$3,$4,$5,'cash',$6,'posted',$7,$8,NOW(),$8)`, [co.id, partyId, type, date, amount, `REF-${type}-${amount}`, journal, owner.id]);
  }

  async function intercompanyFixture(label: string) {
    const f = await structure(label);
    const { P, S, j, owner } = f;
    await j(P, P.fy26, '2026-01-02', [['cash', '500000.00', '0'], ['cap', '0', '500000.00']]);
    await j(S, S.fy26, '2026-01-02', [['cash', '200000.00', '0'], ['cap', '0', '200000.00']]);
    const pl = await j(P, P.fy26, '2026-02-01', [['lr', '100000.00', '0'], ['cash', '0', '100000.00']]);
    const sl = await j(S, S.fy26, '2026-02-01', [['cash', '100000.00', '0'], ['lp', '0', '100000.00']]);
    await j(P, P.fy26, '2026-02-15', [['cash', '120000.00', '0'], ['rev', '0', '120000.00']]);
    await j(S, S.fy26, '2026-02-15', [['cash', '80000.00', '0'], ['rev', '0', '80000.00']]);
    const sd = await j(S, S.fy26, '2026-03-01', [['ds', '20000.00', '0'], ['cash', '0', '20000.00']]);
    const pd = await j(P, P.fy26, '2026-03-01', [['cash', '20000.00', '0'], ['di', '0', '20000.00']]);
    const pc = await j(P, P.fy26, '2026-03-10', [['cr', '5000.00', '0'], ['cash', '0', '5000.00']]);
    const sc = await j(S, S.fy26, '2026-03-10', [['cash', '4000.00', '0'], ['cp', '0', '4000.00']]);
    await j(P, P.fy26, '2026-04-01', [['exp', '70000.00', '0'], ['cash', '0', '70000.00']]);
    await j(S, S.fy26, '2026-04-01', [['exp', '30000.00', '0'], ['cash', '0', '30000.00']]);
    const pp = await party(P, S, owner, 'S Co', { loan_receivable: 'lr', current_receivable: 'cr', dividend_income: 'di' });
    const sp = await party(S, P, owner, 'P Co', { loan_payable: 'lp', current_payable: 'cp', distribution: 'ds' });
    await rpTx(P, pp, owner, 'loan_given', '2026-02-01', '100000.00', pl); await rpTx(S, sp, owner, 'loan_received', '2026-02-01', '100000.00', sl);
    await rpTx(P, pp, owner, 'dividend_received', '2026-03-01', '20000.00', pd); await rpTx(S, sp, owner, 'dividend_paid', '2026-03-01', '20000.00', sd);
    await rpTx(P, pp, owner, 'current_paid', '2026-03-10', '5000.00', pc); await rpTx(S, sp, owner, 'current_received', '2026-03-10', '4000.00', sc);
    await close(P.fy26, S.fy26);
    return f;
  }

  it('proposes evidence-backed eliminations from ledger journals, applies matched ones, exposes the difference and never touches company ledgers', async () => {
    const f = await intercompanyFixture('ic');
    const before = await ledgerHash([f.P.id, f.S.id]);
    const cap = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect(cap.status, JSON.stringify(cap.json)).toBe(201);
    expect(cap.json.elimination_proposals).toBe(3);
    const runId = cap.json.id as string;
    const list = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/eliminations`)).json;
    const by = (t: string) => list.proposals.find((p: any) => p.elimination_type === t);
    expect([by('intercompany_loan').amount_a, by('intercompany_loan').amount_b, by('intercompany_loan').status]).toEqual(['100000.00', '100000.00', 'proposed']);
    expect([by('intercompany_dividend').amount_a, by('intercompany_dividend').amount_b, by('intercompany_dividend').status]).toEqual(['20000.00', '20000.00', 'proposed']);
    expect([by('intercompany_balance').amount_a, by('intercompany_balance').amount_b, by('intercompany_balance').difference, by('intercompany_balance').status]).toEqual(['5000.00', '4000.00', '1000.00', 'unresolved']);
    expect(list.summary.unresolved_difference_total).toBe('1000.00');
    expect(by('intercompany_loan').evidence.source).toBe('related_party_module_ledger_journals');
    expect(list.coverage.not_covered).toContain('intercompany_revenue_expense');

    // run cannot be approved while proposals are open; an unmatched proposal cannot be applied
    const ap0 = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/approve`, { version: 1 });
    expect(ap0.json.code).toBe('GROUP_RUN_ELIMINATIONS_PENDING');
    const bad = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/eliminations/${by('intercompany_balance').id}/apply`, { version: 1, reason: 'try', evidence_reference: 'E' });
    expect(bad.json.code).toBe('GROUP_ELIMINATION_NOT_MATCHED');
    // reasons/evidence are mandatory
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${runId}/eliminations/${by('intercompany_loan').id}/apply`, { version: 1 })).status).toBe(400);

    for (const t of ['intercompany_loan', 'intercompany_dividend']) {
      const r = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/eliminations/${by(t).id}/apply`, { version: 1, reason: 'Matched reciprocal balance', evidence_reference: `EV-${t}` });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
    }
    // no duplicate elimination: the same proposal cannot be applied twice, nor a second proposal for the same item exist
    const again = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/eliminations/${by('intercompany_loan').id}/apply`, { version: 2, reason: 'again', evidence_reference: 'E' });
    expect(again.status).toBe(409);
    await expect(h.q(`INSERT INTO group_elimination_proposals(group_id,run_id,elimination_type,company_a_id,company_b_id,source_key,amount_a,amount_b,evidence)
      SELECT group_id,run_id,elimination_type,company_a_id,company_b_id,source_key,amount_a,amount_b,evidence FROM group_elimination_proposals WHERE id=$1`, [by('intercompany_loan').id])).rejects.toThrow();
    await expect(h.q("UPDATE group_elimination_proposals SET status='proposed' WHERE id=$1", [by('intercompany_loan').id])).rejects.toThrow();

    // the unresolved 1,000.00 difference stays visible; dismissing needs a reasoned, evidenced decision
    const dis = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/eliminations/${by('intercompany_balance').id}/dismiss`, { version: 1, reason: 'Timing: S books the remaining 1,000.00 next month', evidence_reference: 'EMAIL-77' });
    expect(dis.status, JSON.stringify(dis.json)).toBe(200);
    const after = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/eliminations`)).json;
    expect(after.proposals.find((p: any) => p.elimination_type === 'intercompany_balance')).toMatchObject({ status: 'dismissed', difference: '1000.00' });

    // exact adjusted figures: aggregated assets 904,000 -> 804,000, liabilities 104,000 -> 4,000, profit 120,000 -> 100,000, equity 800,000 both
    const rep = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/report`)).json;
    expect(rep.balance_sheet.total_assets).toMatchObject({ aggregated: '904000.00', adjustments: '-100000.00', adjusted: '804000.00' });
    expect(rep.balance_sheet.total_liabilities).toMatchObject({ aggregated: '104000.00', adjusted: '4000.00' });
    expect(rep.income_statement.net_profit).toMatchObject({ aggregated: '120000.00', adjustments: '-20000.00', adjusted: '100000.00' });
    expect(rep.balance_sheet.total_equity_including_period_earnings.adjusted).toBe('800000.00');
    expect(rep.balance_sheet.accounting_equation.balanced).toBe(true);
    expect(rep.disclaimer.not_consolidated_statements).toBe(true);

    // group changes in equity reconciles exactly to the adjusted balance sheet
    const eq = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/statements/equity`)).json;
    expect(eq).toMatchObject({ status: 'supported', opening_equity: '0.00', direct_equity_movements: '680000.00', aggregated_period_earnings: '120000.00',
      group_adjustments_to_equity: '20000.00', group_adjustments_to_earnings: '-20000.00', closing_equity: '800000.00' });
    expect(eq.reconciliation).toMatchObject({ balanced: true, difference: '0.00' });
    // intercompany cash activity in the period blocks the group cash flow (never a misleading total)
    const cf = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/statements/cash-flow`)).json;
    expect(cf.status).toBe('blocked');
    expect(cf.blockers).toContain('GROUP_CASH_FLOW_INTERCOMPANY_ACTIVITY');

    const ap = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/approve`, { version: 1 });
    expect(ap.status, JSON.stringify(ap.json)).toBe(200);
    expect(await ledgerHash([f.P.id, f.S.id])).toBe(before);
    // CSV and report always label the output as preliminary aggregation
    expect((await f.c.req('GET', `/groups/${f.g}/runs/${runId}/report`)).json.run.status).toBe('approved');
  }, 30000); // CI measured 4.1s on main (5s default) and >5s on a slower runner: the test builds a 2-company group, 6 journals pairs and a run, so it needs headroom

  it('enforces group and company authorization on eliminations, statements and restatements', async () => {
    const f = await intercompanyFixture('au');
    const runId = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).json.id as string;
    const loan = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/eliminations`)).json.proposals.find((p: any) => p.elimination_type === 'intercompany_loan');
    const viewer = await h.user('au-view'), decider = await h.user('au-dec'), outsider = await h.user('au-out');
    const add = async (u: { email: string }, caps: string[]) => expect((await f.c.req('POST', `/groups/${f.g}/members`, { email: u.email, capabilities: caps })).status).toBe(201);
    await add(viewer, ['group.view']); await add(decider, ['group.view', 'group.elimination.decide', 'group.adjustment.approve']);
    for (const u of [viewer, decider, outsider]) await u.client.login();
    // group member without company access sees nothing of the group data
    expect((await viewer.client.req('GET', `/groups/${f.g}/runs/${runId}/eliminations`)).json.code).toBe('GROUP_COMPANY_ACCESS_DENIED');
    await h.member(f.P.id, viewer.id, ['accounting.view']); await h.member(f.S.id, viewer.id, ['accounting.view']);
    await h.member(f.P.id, decider.id, ['accounting.view']); await h.member(f.S.id, decider.id, ['accounting.view']);
    expect((await viewer.client.req('GET', `/groups/${f.g}/runs/${runId}/eliminations`)).status).toBe(200);
    // viewing is not deciding
    expect((await viewer.client.req('POST', `/groups/${f.g}/runs/${runId}/eliminations/${loan.id}/apply`, { version: 1, reason: 'r', evidence_reference: 'e' })).json.code).toBe('GROUP_FORBIDDEN');
    expect((await viewer.client.req('POST', `/groups/${f.g}/runs/${runId}/restatements`, { title: 't', treatment_description: 'ten chars long', basis_reference: 'b', evidence_reference: 'e', materiality_note: 'm', lines: [{ group_account_id: f.acc.exp, debit: '1.00' }, { group_account_id: f.acc.cash, credit: '1.00' }] })).json.code).toBe('GROUP_FORBIDDEN');
    // non-member: group existence not disclosed
    expect((await outsider.client.req('GET', `/groups/${f.g}/runs/${runId}/eliminations`)).status).toBe(404);
    expect((await outsider.client.req('GET', `/groups/${f.g}/runs/${runId}/statements/equity`)).status).toBe(404);
    // a decider holding accounting.view in both companies can apply; the effect is an approved group adjustment only
    const ok = await decider.client.req('POST', `/groups/${f.g}/runs/${runId}/eliminations/${loan.id}/apply`, { version: 1, reason: 'Matched', evidence_reference: 'EV-1' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(await h.count("SELECT COUNT(*)::text n FROM group_adjustment_journals WHERE run_id=$1 AND status='approved' AND category='intercompany_loan'", [runId])).toBe(1);
    // revoking company access removes access immediately
    await h.q('DELETE FROM memberships WHERE user_id=$1 AND company_id=$2', [decider.id, f.S.id]);
    expect((await decider.client.req('GET', `/groups/${f.g}/runs/${runId}/statements/equity`)).json.code).toBe('GROUP_COMPANY_ACCESS_DENIED');
  });

  it('supports group cash flow, changes in equity, comparatives and approved restatements with exact amounts', async () => {
    const f = await structure('cl');
    const { P, S, j } = f;
    // FY25 (comparative): P 300k capital, 90k revenue, 40k expense; S 100k capital, 60k revenue, 20k expense
    await j(P, P.fy25, '2025-01-02', [['cash', '300000.00', '0'], ['cap', '0', '300000.00']]); await j(P, P.fy25, '2025-02-01', [['cash', '90000.00', '0'], ['rev', '0', '90000.00']]); await j(P, P.fy25, '2025-03-01', [['exp', '40000.00', '0'], ['cash', '0', '40000.00']]);
    await j(S, S.fy25, '2025-01-02', [['cash', '100000.00', '0'], ['cap', '0', '100000.00']]); await j(S, S.fy25, '2025-02-01', [['cash', '60000.00', '0'], ['rev', '0', '60000.00']]); await j(S, S.fy25, '2025-03-01', [['exp', '20000.00', '0'], ['cash', '0', '20000.00']]);
    // FY26: P 500k capital, 120k revenue, 70k expense, 200k investment; S 200k capital, 80k revenue, 30k expense
    await j(P, P.fy26, '2026-01-02', [['cash', '500000.00', '0'], ['cap', '0', '500000.00']]); await j(P, P.fy26, '2026-02-01', [['cash', '120000.00', '0'], ['rev', '0', '120000.00']]);
    await j(P, P.fy26, '2026-03-01', [['exp', '70000.00', '0'], ['cash', '0', '70000.00']]); await j(P, P.fy26, '2026-04-01', [['inv', '200000.00', '0'], ['cash', '0', '200000.00']]);
    await j(S, S.fy26, '2026-01-02', [['cash', '200000.00', '0'], ['cap', '0', '200000.00']]); await j(S, S.fy26, '2026-02-01', [['cash', '80000.00', '0'], ['rev', '0', '80000.00']]); await j(S, S.fy26, '2026-03-01', [['exp', '30000.00', '0'], ['cash', '0', '30000.00']]);
    await close(P.fy25, S.fy25, P.fy26, S.fy26);
    const r25 = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2025-01-01', period_end: '2025-12-31' })).json;
    expect(r25.elimination_proposals).toBe(0);
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${r25.id}/approve`, { version: 1 })).status).toBe(200);
    const r26 = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).json;

    const cf = (await f.c.req('GET', `/groups/${f.g}/runs/${r26.id}/statements/cash-flow`)).json;
    expect(cf).toMatchObject({ status: 'supported', operating_cash_flow: '100000.00', investing_cash_flow: '-200000.00', financing_cash_flow: '700000.00', net_change_in_cash: '600000.00', opening_cash: '0.00', closing_cash: '600000.00' });
    expect(cf.reconciliation.balanced).toBe(true);
    const eq = (await f.c.req('GET', `/groups/${f.g}/runs/${r26.id}/statements/equity`)).json;
    expect(eq).toMatchObject({ status: 'supported', opening_equity: '0.00', direct_equity_movements: '700000.00', aggregated_period_earnings: '100000.00', closing_equity: '800000.00' });

    const cmp0 = (await f.c.req('GET', `/groups/${f.g}/runs/${r26.id}/statements/comparative?prior_run_id=${r25.id}`)).json;
    expect(cmp0.status).toBe('supported');
    expect(cmp0.has_restatement).toBe(false);
    expect(cmp0.totals.total_assets).toMatchObject({ current: '800000.00', prior_original: '490000.00', prior_restatement: '0.00', prior_restated: '490000.00', variance_vs_restated: '310000.00' });
    expect(cmp0.totals.net_profit).toMatchObject({ current: '100000.00', prior_original: '90000.00' });

    // a draft run cannot be restated; the approved prior run can, with documented basis; lines must balance
    const body = (lines: unknown[]) => ({ title: 'Unrecorded FY25 expense', treatment_description: 'Expense of 5,000.00 omitted in FY25; presented as restated comparative (accountant treatment).', basis_reference: 'Accountant memo M-12',
      evidence_reference: 'INV-2025-991', materiality_note: 'Accountant concluded the item is material to FY25 comparatives.', lines });
    const rl = [{ group_account_id: f.acc.exp, debit: '5000.00' }, { group_account_id: f.acc.cash, credit: '5000.00' }];
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${r26.id}/restatements`, body(rl))).json.code).toBe('RESTATEMENT_RUN_NOT_APPROVED');
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${r25.id}/restatements`, body([{ group_account_id: f.acc.exp, debit: '5000.00' }, { group_account_id: f.acc.cash, credit: '4000.00' }]))).json.code).toBe('RESTATEMENT_UNBALANCED');
    const rs = await f.c.req('POST', `/groups/${f.g}/runs/${r25.id}/restatements`, body(rl));
    expect(rs.status, JSON.stringify(rs.json)).toBe(201);
    // a draft restatement does not change comparatives; approval does
    expect((await f.c.req('GET', `/groups/${f.g}/runs/${r26.id}/statements/comparative?prior_run_id=${r25.id}`)).json.has_restatement).toBe(false);
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${r25.id}/restatements/${rs.json.id}/approve`, { version: 1 })).status).toBe(200);
    const cmp = (await f.c.req('GET', `/groups/${f.g}/runs/${r26.id}/statements/comparative?prior_run_id=${r25.id}`)).json;
    expect(cmp.has_restatement).toBe(true);
    expect(cmp.totals.total_assets).toMatchObject({ prior_original: '490000.00', prior_restatement: '-5000.00', prior_restated: '485000.00', variance_vs_restated: '315000.00' });
    expect(cmp.totals.net_profit).toMatchObject({ prior_original: '90000.00', prior_restatement: '-5000.00', prior_restated: '85000.00', variance_vs_restated: '15000.00' });
    expect(cmp.totals.total_equity).toMatchObject({ prior_original: '490000.00', prior_restated: '485000.00' });
    // the approved prior run and its report are untouched; the restatement is immutable
    const rep25 = (await f.c.req('GET', `/groups/${f.g}/runs/${r25.id}/report`)).json;
    expect(rep25.balance_sheet.total_assets.adjusted).toBe('490000.00');
    await expect(h.q("UPDATE restatements SET title='x' WHERE id=$1", [rs.json.id])).rejects.toThrow();
    await expect(h.q('DELETE FROM restatement_lines WHERE restatement_id=$1', [rs.json.id])).rejects.toThrow();
  }, 30000);

  it('keeps pre-existing runs honest: statements of a run captured without snapshots are blocked, not estimated', async () => {
    const f = await structure('old');
    await f.j(f.P, f.P.fy26, '2026-01-02', [['cash', '10.00', '0'], ['cap', '0', '10.00']]);
    await f.j(f.S, f.S.fy26, '2026-01-02', [['cash', '10.00', '0'], ['cap', '0', '10.00']]);
    await close(f.P.fy26, f.S.fy26);
    const run = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).json;
    await h.q('ALTER TABLE group_run_statements DISABLE TRIGGER group_run_statements_immutable');
    await h.q('DELETE FROM group_run_statements WHERE run_id=$1', [run.id]);
    await h.q('ALTER TABLE group_run_statements ENABLE TRIGGER group_run_statements_immutable');
    const eq = (await f.c.req('GET', `/groups/${f.g}/runs/${run.id}/statements/equity`)).json;
    expect(eq).toMatchObject({ status: 'blocked' });
    expect(eq.blockers).toContain('GROUP_STATEMENTS_NOT_CAPTURED');
    expect((await f.c.req('GET', `/groups/${f.g}/runs/${run.id}/statements/cash-flow`)).json.status).toBe('blocked');
  });

  describe('company comparatives and controlled restatement', () => {
    async function setup(label: string) {
      const owner = await h.user(`${label}-o`), preparer = await h.user(`${label}-p`), assessor = await h.user(`${label}-a`), approver = await h.user(`${label}-v`), viewer = await h.user(`${label}-w`);
      const P = await company(label, owner);
      await h.member(P.id, preparer.id, ['correction.view', 'correction.create', 'accounting.view', 'restatement.view', 'restatement.create']);
      await h.member(P.id, assessor.id, ['correction.view', 'correction.assess', 'accounting.view']);
      await h.member(P.id, approver.id, ['correction.view', 'correction.approve', 'accounting.view', 'restatement.view', 'restatement.approve']);
      await h.member(P.id, viewer.id, ['accounting.view', 'restatement.view']);
      for (const u of [owner, preparer, assessor, approver, viewer]) await u.client.login();
      const j = (fy: string, d: string, lines: Array<[string, string, string]>) => h.postedJournal(P.id, fy, d, owner.id, lines.map(([k, dr, cr]) => [P.a[k]!, dr, cr] as [string, string, string]));
      await j(P.fy25, '2025-01-02', [['cash', '300000.00', '0'], ['cap', '0', '300000.00']]); await j(P.fy25, '2025-02-01', [['cash', '90000.00', '0'], ['rev', '0', '90000.00']]); await j(P.fy25, '2025-03-01', [['exp', '40000.00', '0'], ['cash', '0', '40000.00']]);
      await j(P.fy26, '2026-01-02', [['cash', '500000.00', '0'], ['cap', '0', '500000.00']]); await j(P.fy26, '2026-02-01', [['cash', '120000.00', '0'], ['rev', '0', '120000.00']]); await j(P.fy26, '2026-03-01', [['exp', '70000.00', '0'], ['cash', '0', '70000.00']]);
      await close(P.fy25);
      return { owner, preparer, assessor, approver, viewer, P };
    }
    async function approvedCase(s: Awaited<ReturnType<typeof setup>>, treatment: string, materiality: string) {
      const c = await s.preparer.client.req('POST', '/accounting-corrections', { title: 'Omitted expense', description: 'Expense missing from FY25', fiscal_year_id: s.P.fy25, omitted_reference: `OM-${treatment}-${materiality}`,
        lines: [{ account_id: s.P.a.exp, debit: '5000.00' }, { account_id: s.P.a.cash, credit: '5000.00' }] });
      expect(c.status, JSON.stringify(c.json)).toBe(201);
      const ev = await s.preparer.client.req('POST', `/accounting-corrections/${c.json.case.id}/evidence`, { reference: 'INV-9', note: 'supplier invoice' });
      const as = await s.assessor.client.req('POST', `/accounting-corrections/${c.json.case.id}/assess`, { classification: 'prior_period_error', materiality, assessment_basis: 'accountant judgement', treatment, version: ev.json.case.version });
      expect(as.status, JSON.stringify(as.json)).toBe(200);
      const ap = await s.approver.client.req('POST', `/accounting-corrections/${c.json.case.id}/approve`, { note: 'ok', version: as.json.case.version });
      expect(ap.status, JSON.stringify(ap.json)).toBe(200);
      return c.json.case.id as string;
    }
    const body = (caseId: string, s: Awaited<ReturnType<typeof setup>>, lines?: unknown[]) => ({ correction_case_id: caseId, title: 'Restate FY25 expense', treatment_description: 'Unrecorded expense presented as restated FY25 comparative (accountant treatment).',
      basis_reference: 'Accountant memo R-3', evidence_reference: 'INV-9', materiality_note: 'Material to FY25 comparatives per accountant.',
      lines: lines ?? [{ account_id: s.P.a.exp, debit: '5000.00' }, { account_id: s.P.a.cash, credit: '5000.00' }] });

    it('shows comparatives (original / restatement / restated) with exact amounts and enforces the restatement controls', async () => {
      const s = await setup('rc');
      const q = (statement: string) => `/financial-statements/comparative?statement=${statement}&fiscal_year_id=${s.P.fy26}&comparative_fiscal_year_id=${s.P.fy25}`;
      const pl0 = (await s.viewer.client.req('GET', q('profit_or_loss'))).json;
      expect(pl0.totals.profit_or_loss).toMatchObject({ current: '50000.00', prior_original: '50000.00', prior_restatement: '0.00', prior_restated: '50000.00', variance_vs_restated: '0.00' });
      const fp0 = (await s.viewer.client.req('GET', q('financial_position'))).json;
      expect(fp0.totals.total_assets).toMatchObject({ current: '550000.00', prior_original: '350000.00' });
      expect(fp0.totals.total_equity_including_period_earnings).toMatchObject({ current: '550000.00', prior_original: '350000.00' });
      // wrong order / same year / missing capability
      expect((await s.viewer.client.req('GET', `/financial-statements/comparative?statement=profit_or_loss&fiscal_year_id=${s.P.fy25}&comparative_fiscal_year_id=${s.P.fy26}`)).json.code).toBe('COMPARATIVE_PRIOR_NOT_BEFORE');

      // eligibility: only an approved case whose assessed treatment is restatement
      const notEligible = await approvedCase(s, 'current_period_adjustment', 'not_material');
      expect((await s.preparer.client.req('POST', '/restatements', body(notEligible, s))).json.code).toBe('RESTATEMENT_CASE_NOT_ELIGIBLE');
      const caseId = await approvedCase(s, 'restatement_deferred', 'material');
      // capability separation and validation
      expect((await s.viewer.client.req('POST', '/restatements', body(caseId, s))).status).toBe(403);
      expect((await s.preparer.client.req('POST', '/restatements', body(caseId, s, [{ account_id: s.P.a.exp, debit: '5000.00' }, { account_id: s.P.a.cash, credit: '4999.00' }]))).json.code).toBe('RESTATEMENT_UNBALANCED');
      expect((await s.preparer.client.req('POST', '/restatements', { ...body(caseId, s), materiality_note: '' })).status).toBe(400);
      const created = await s.preparer.client.req('POST', '/restatements', body(caseId, s));
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      expect((await s.preparer.client.req('POST', '/restatements', body(caseId, s))).json.code).toBe('RESTATEMENT_DUPLICATE');
      expect((await s.preparer.client.req('POST', `/restatements/${created.json.id}/approve`, { version: 1 })).status).toBe(403);
      // draft restatements do not change comparatives
      expect((await s.viewer.client.req('GET', q('profit_or_loss'))).json.has_restatement).toBe(false);
      const ap = await s.approver.client.req('POST', `/restatements/${created.json.id}/approve`, { version: 1, note: 'Approved' });
      expect(ap.status, JSON.stringify(ap.json)).toBe(200);

      const pl = (await s.viewer.client.req('GET', q('profit_or_loss'))).json;
      expect(pl.has_restatement).toBe(true);
      expect(pl.totals.profit_or_loss).toMatchObject({ current: '50000.00', prior_original: '50000.00', prior_restatement: '-5000.00', prior_restated: '45000.00', variance_vs_restated: '5000.00' });
      const fp = (await s.viewer.client.req('GET', q('financial_position'))).json;
      expect(fp.totals.total_assets).toMatchObject({ prior_original: '350000.00', prior_restatement: '-5000.00', prior_restated: '345000.00', variance_vs_restated: '205000.00' });
      expect(fp.totals.total_equity_including_period_earnings).toMatchObject({ prior_original: '350000.00', prior_restated: '345000.00' });
      // closed ledger untouched: no posted journal was created and the case stays unposted
      expect(await h.count("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1 AND fiscal_year_id=$2 AND status='posted'", [s.P.id, s.P.fy25])).toBe(3);
      expect((await h.q<{ status: string }>('SELECT status FROM accounting_correction_cases WHERE id=$1', [caseId]))[0]!.status).toBe('approved');
      // an approved restatement cannot be edited, re-decided or deleted
      expect((await s.approver.client.req('POST', `/restatements/${created.json.id}/cancel`, { version: 2, reason: 'x' })).status).toBe(403);
      expect((await s.approver.client.req('POST', `/restatements/${created.json.id}/reject`, { version: 2, reason: 'x' })).json.code).toBe('RESTATEMENT_STALE');
      await expect(h.q('UPDATE restatement_lines SET debit=1 WHERE restatement_id=$1', [created.json.id])).rejects.toThrow();
      // another company's user cannot read it
      const other = await h.user('rc-other'); const oc = await h.company('rcX', other.id); await other.client.login(); void oc;
      expect((await other.client.req('GET', `/restatements/${created.json.id}`)).status).toBe(404);
    });
  });

  it('rejects statements whose source data changed after capture (snapshot consistency) and enforces access to the previous run used by equity', async () => {
    const f = await structure('sn');
    const { P, S, j } = f;
    for (const co of [P, S]) { await j(co, co.fy25, '2025-01-02', [['cash', '100000.00', '0'], ['cap', '0', '100000.00']]); await j(co, co.fy26, '2026-01-02', [['cash', '50000.00', '0'], ['cap', '0', '50000.00']]); }
    await close(P.fy25, S.fy25, P.fy26, S.fy26);
    const r25 = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2025-01-01', period_end: '2025-12-31' })).json;
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${r25.id}/approve`, { version: 1 })).status).toBe(200);
    const r26 = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).json;
    // the persisted company statements carry the fingerprint of the exact inputs they were computed from, equal to the ledger inputs at capture
    const stored = (await h.q<{ per_company: Array<{ company_id: string; inputs_fingerprint: string }> }>('SELECT per_company FROM group_run_statements WHERE run_id=$1', [r26.id]))[0]!.per_company;
    expect(stored).toHaveLength(2);
    for (const st of stored) expect(st.inputs_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // Historical run authorization: a member who lost company access cannot read equity that depends on the previous approved run.
    const viewer = await h.user('sn-view');
    expect((await f.c.req('POST', `/groups/${f.g}/members`, { email: viewer.email, capabilities: ['group.view'] })).status).toBe(201);
    await viewer.client.login();
    await h.member(P.id, viewer.id, ['accounting.view']); await h.member(S.id, viewer.id, ['accounting.view']);
    expect((await viewer.client.req('GET', `/groups/${f.g}/runs/${r26.id}/statements/equity`)).status).toBe(200);
    await h.q('DELETE FROM memberships WHERE user_id=$1 AND company_id=$2', [viewer.id, S.id]);
    const denied = await viewer.client.req('GET', `/groups/${f.g}/runs/${r26.id}/statements/equity`);
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe('GROUP_COMPANY_ACCESS_DENIED');
    expect(JSON.stringify(denied.json)).not.toContain('100000');
    // Source drift: reclassifying a cash-flow input after capture (not visible in trial-balance totals) blocks approval.
    await h.q("UPDATE accounts SET cash_flow_category='investing' WHERE id=$1", [P.a.cap]);
    const appr = await f.c.req('POST', `/groups/${f.g}/runs/${r26.id}/approve`, { version: 1 });
    expect(appr.status).toBe(409);
    expect(appr.json.code).toMatch(/GROUP_RUN_(SOURCE|CONFIG)_DRIFT/);
  }, 60000); // timed out at the 5s default on a CI runner (passed on rerun): builds two fiscal years for a 2-company group

  it('proves as-of intercompany loan amounts against captured trial balances across fiscal years and blocks unprovable proposals', async () => {
    async function scenario(label: string, withOpening: boolean) {
      const f = await structure(label);
      const { P, S, j, owner } = f;
      // FY25: loan of 100,000.00 granted (prior-year activity)
      const pl = await j(P, P.fy25, '2025-06-01', [['lr', '100000.00', '0'], ['cash', '0', '100000.00']]);
      const sl = await j(S, S.fy25, '2025-06-01', [['cash', '100000.00', '0'], ['lp', '0', '100000.00']]);
      await j(P, P.fy25, '2025-01-02', [['cash', '200000.00', '0'], ['cap', '0', '200000.00']]);
      if (withOpening) { // FY26 opening balances carry the receivable/payable forward
        await j(P, P.fy26, '2026-01-01', [['lr', '100000.00', '0'], ['cap', '0', '100000.00']]);
        await j(S, S.fy26, '2026-01-01', [['cash', '100000.00', '0'], ['lp', '0', '100000.00']]);
      } else {
        await j(P, P.fy26, '2026-01-01', [['cash', '10.00', '0'], ['cap', '0', '10.00']]);
        await j(S, S.fy26, '2026-01-01', [['cash', '10.00', '0'], ['cap', '0', '10.00']]);
      }
      // FY26: repayment of 30,000.00
      const pr = await j(P, P.fy26, '2026-03-01', [['cash', '30000.00', '0'], ['lr', '0', '30000.00']]);
      const sr = await j(S, S.fy26, '2026-03-01', [['lp', '30000.00', '0'], ['cash', '0', '30000.00']]);
      const pp = await party(P, S, owner, 'S Co', { loan_receivable: 'lr' }), sp = await party(S, P, owner, 'P Co', { loan_payable: 'lp' });
      await rpTx(P, pp, owner, 'loan_given', '2025-06-01', '100000.00', pl); await rpTx(S, sp, owner, 'loan_received', '2025-06-01', '100000.00', sl);
      await rpTx(P, pp, owner, 'loan_repayment_received', '2026-03-01', '30000.00', pr); await rpTx(S, sp, owner, 'loan_repayment_paid', '2026-03-01', '30000.00', sr);
      await close(P.fy25, S.fy25, P.fy26, S.fy26);
      const run = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).json.id as string;
      const loan = (await f.c.req('GET', `/groups/${f.g}/runs/${run}/eliminations`)).json.proposals.find((p: any) => p.elimination_type === 'intercompany_loan');
      return { f, run, loan };
    }
    // proven: ledger 100,000 - 30,000 = 70,000.00 equals the captured FY26 balances (opening + repayment) on both sides
    const ok = await scenario('mp', true);
    expect(ok.loan).toMatchObject({ status: 'proposed', amount_a: '70000.00', amount_b: '70000.00' });
    expect(ok.loan.evidence.captured_balance_a).toBe('70000.00');
    const applied = await ok.f.c.req('POST', `/groups/${ok.f.g}/runs/${ok.run}/eliminations/${ok.loan.id}/apply`, { version: ok.loan.version, reason: 'Proven against trial balances', evidence_reference: 'EV-MY' });
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    // unprovable: the captured FY26 trial balance holds -30,000.00 (no opening carry-forward), so the 70,000.00 ledger figure is not proven
    const bad = await scenario('mq', false);
    expect(bad.loan.status).toBe('unresolved');
    expect(bad.loan.blockers).toContain('NOT_PROVEN_AGAINST_CAPTURED_BALANCE');
    expect(bad.loan.evidence.captured_balance_a).toBe('-30000.00');
    const refused = await bad.f.c.req('POST', `/groups/${bad.f.g}/runs/${bad.run}/eliminations/${bad.loan.id}/apply`, { version: bad.loan.version, reason: 'Try', evidence_reference: 'EV' });
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe('GROUP_ELIMINATION_NOT_MATCHED');
    expect(await h.count("SELECT COUNT(*)::text n FROM group_adjustment_journals WHERE run_id=$1", [bad.run])).toBe(0);
  }, 60000);
});
