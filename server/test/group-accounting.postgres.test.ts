import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Group (aggregated) reporting over real HTTP + PostgreSQL (migration 142). Parent P + subsidiary S + an unrelated company X.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('group accounting foundation (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  const profile = (co: string, by: string, currency = 'SAR', framework = 'IFRS') => h.q(
    `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
     VALUES($1,1,'approved',$4,$3,$3,'2025-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [co, by, currency, framework]);

  async function company(label: string, owner: { id: string }, cur = 'SAR', fw = 'IFRS') {
    const id = await h.company(label, owner.id);
    await profile(id, owner.id, cur, fw);
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    const a = { cash: await h.account(id, 'C1', 'asset', 'current_asset'), inv: await h.account(id, 'I1', 'asset', 'non_current_asset'), cap: await h.account(id, 'E1', 'equity', 'equity'),
      rev: await h.account(id, 'R1', 'revenue', 'revenue'), exp: await h.account(id, 'X1', 'expense', 'operating_expense') };
    return { id, fy, a };
  }
  const closeFy = (fy: string) => h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [fy]);
  async function fixture(label: string, sProfile: [string, string] = ['SAR', 'IFRS']) {
    const owner = await h.user(`${label}-own`);
    const P = await company(`${label}P`, owner); const S = await company(`${label}S`, owner, sProfile[0], sProfile[1]); const X = await company(`${label}X`, owner);
    const j = (co: typeof P, d: string, lines: Array<[string, string, string]>) => h.postedJournal(co.id, co.fy, d, owner.id, lines);
    await j(P, '2026-01-02', [[P.a.cash, '500000.00', '0'], [P.a.cap, '0', '500000.00']]);
    await j(P, '2026-02-01', [[P.a.cash, '120000.00', '0'], [P.a.rev, '0', '120000.00']]);
    await j(P, '2026-03-01', [[P.a.exp, '70000.00', '0'], [P.a.cash, '0', '70000.00']]);
    await j(P, '2026-04-01', [[P.a.inv, '200000.00', '0'], [P.a.cash, '0', '200000.00']]);
    await j(S, '2026-01-02', [[S.a.cash, '200000.00', '0'], [S.a.cap, '0', '200000.00']]);
    await j(S, '2026-02-01', [[S.a.cash, '80000.00', '0'], [S.a.rev, '0', '80000.00']]);
    await j(S, '2026-03-01', [[S.a.exp, '30000.00', '0'], [S.a.cash, '0', '30000.00']]);
    await closeFy(P.fy); await closeFy(S.fy);
    await owner.client.login();
    const c = owner.client;
    const g = (await c.req('POST', '/groups', { name: `Grp ${label}`, name_ar: 'مجموعة' })).json.id as string;
    const gp = (await c.req('POST', `/groups/${g}/companies`, { company_id: P.id, is_parent: true })).json.id as string;
    const gs = (await c.req('POST', `/groups/${g}/companies`, { company_id: S.id })).json.id as string;
    const acc: Record<string, string> = {};
    for (const [k, code, type, cat] of [['cash', 'G-CASH', 'asset', 'current_asset'], ['inv', 'G-INV', 'asset', 'non_current_asset'], ['cap', 'G-CAP', 'equity', 'equity'], ['rev', 'G-REV', 'revenue', 'revenue'], ['exp', 'G-EXP', 'expense', 'operating_expense']] as const)
      acc[k] = (await c.req('POST', `/groups/${g}/accounts`, { code, name_en: code, name_ar: `${code} ع`, account_type: type, statement_category: cat })).json.id;
    const mapAll = async (co: typeof P, gc: string, skip?: string) => { for (const k of Object.keys(co.a) as Array<keyof typeof co.a>) if (k !== skip) await c.req('PUT', `/groups/${g}/companies/${gc}/mappings`, { company_account_id: co.a[k], group_account_id: acc[k] }); };
    return { owner, c, P, S, X, g, gp, gs, acc, mapAll };
  }
  type F = Awaited<ReturnType<typeof fixture>>;
  async function structure(f: F) {
    const a = (await f.c.req('POST', `/groups/${f.g}/assessments`, { group_company_id: f.gs, conclusion: 'control', effective_from: '2025-01-01', basis: 'Majority board and decisive voting rights (documented).', evidence_reference: 'MIN-2025-01' })).json;
    await f.c.req('POST', `/groups/${f.g}/assessments/${a.id}/approve`, { version: a.version });
    const inv = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'subsidiary', ownership_percentage: '100', effective_from: '2025-01-01', control_assessment_id: a.id });
    expect(inv.status).toBe(201);
    return a.id as string;
  }
  const ledgerHash = async (ids: string[]) => (await h.q<{ h: string }>(
    `SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (SELECT company_id||':'||id||':'||status||':'||accounting_date AS x FROM journal_entries WHERE company_id = ANY($1::uuid[])
      UNION ALL SELECT l.company_id||':'||l.id||':'||l.debit||':'||l.credit FROM journal_lines l WHERE l.company_id = ANY($1::uuid[])) t`, [ids]))[0]!.h;

  it('builds the structure, never infers control from percentage, blocks overlap and cycles', async () => {
    const f = await fixture('st');
    // 100 % ownership but no approved assessment: refused.
    const noAssess = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'subsidiary', ownership_percentage: '100', effective_from: '2025-01-01' });
    expect(noAssess.json.code).toBe('GROUP_ASSESSMENT_REQUIRED');
    const draft = (await f.c.req('POST', `/groups/${f.g}/assessments`, { group_company_id: f.gs, conclusion: 'control', effective_from: '2025-01-01', basis: 'Documented basis for control.', evidence_reference: 'E1' })).json;
    const unapproved = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'subsidiary', ownership_percentage: '100', effective_from: '2025-01-01', control_assessment_id: draft.id });
    expect(unapproved.json.code).toBe('GROUP_ASSESSMENT_REQUIRED');
    await f.c.req('POST', `/groups/${f.g}/assessments/${draft.id}/approve`, { version: draft.version });
    // associate classification needs a significant_influence assessment, not control
    const wrong = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'associate', ownership_percentage: '30', effective_from: '2025-01-01', control_assessment_id: draft.id });
    expect(wrong.json.code).toBe('GROUP_ASSESSMENT_REQUIRED');
    const ok = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'subsidiary', ownership_percentage: '60', effective_from: '2025-01-01', effective_to: '2025-12-31', control_assessment_id: draft.id });
    expect(ok.status).toBe(201); // an open-ended assessment may back a record that ends
  });

  it('rejects overlapping ownership, circular and parent-as-investee records, and duplicate inclusion', async () => {
    const f = await fixture('ov');
    await structure(f);
    const dup = await f.c.req('POST', `/groups/${f.g}/companies`, { company_id: f.S.id });
    expect(dup.json.code).toBe('GROUP_DUPLICATE_COMPANY');
    const second = await f.c.req('POST', `/groups/${f.g}/companies`, { company_id: f.X.id, is_parent: true });
    expect(second.json.code).toBe('GROUP_PARENT_EXISTS');
    const gx = (await f.c.req('POST', `/groups/${f.g}/companies`, { company_id: f.X.id })).json.id as string;
    const aX = (await f.c.req('POST', `/groups/${f.g}/assessments`, { group_company_id: gx, conclusion: 'significant_influence', effective_from: '2025-01-01', basis: 'Board seat and 25% voting rights.', evidence_reference: 'E-X' })).json;
    await f.c.req('POST', `/groups/${f.g}/assessments/${aX.id}/approve`, { version: aX.version });
    const assoc = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gs, investee_group_company_id: gx, classification: 'associate', ownership_percentage: '25', effective_from: '2025-01-01', control_assessment_id: aX.id });
    expect(assoc.status).toBe(201);
    const overlap = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: gx, classification: 'associate', ownership_percentage: '10', effective_from: '2026-01-01', control_assessment_id: aX.id });
    expect(overlap.json.code).toBe('GROUP_OWNERSHIP_OVERLAP');
    const parentInvestee = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gs, investee_group_company_id: f.gp, classification: 'excluded', ownership_percentage: '5', effective_from: '2025-01-01', exclusion_reason: 'x' });
    expect(parentInvestee.json.code).toBe('GROUP_PARENT_NOT_INVESTEE');
    // cycle: X -> S while S -> X exists
    const cyc = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: gx, investee_group_company_id: f.gs, classification: 'excluded', ownership_percentage: '1', effective_from: '2025-01-01', exclusion_reason: 'x' });
    expect(['GROUP_CIRCULAR_OWNERSHIP', 'GROUP_OWNERSHIP_OVERLAP']).toContain(cyc.json.code);
    const cyc2 = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: gx, investee_group_company_id: f.gs, classification: 'excluded', ownership_percentage: '1', effective_from: '2024-01-01', effective_to: '2024-12-31', exclusion_reason: 'x' });
    expect(cyc2.json.code).toBe('GROUP_CIRCULAR_OWNERSHIP');
  });

  it('blocks runs until mapping is complete, validates mapping types, and aggregates a parent-and-subsidiary fixture exactly', async () => {
    const f = await fixture('rn');
    await structure(f);
    const early = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect(early.status).toBe(409); expect(early.json.code).toBe('GROUP_RUN_BLOCKED');
    expect(early.json.details.blockers.filter((b: { code: string }) => b.code === 'UNMAPPED_ACCOUNT').length).toBe(9);
    // type mismatch: map a company asset to a group revenue account
    const bad = await f.c.req('PUT', `/groups/${f.g}/companies/${f.gp}/mappings`, { company_account_id: f.P.a.cash, group_account_id: f.acc['rev'] });
    expect(bad.json.code).toBe('GROUP_MAPPING_TYPE_MISMATCH');
    await f.mapAll(f.P, f.gp, 'exp'); await f.mapAll(f.S, f.gs);
    const partial = await f.c.req('GET', `/groups/${f.g}/readiness?period_start=2026-01-01&period_end=2026-12-31`);
    expect(partial.json.ready).toBe(false);
    expect(partial.json.blockers).toEqual([expect.objectContaining({ code: 'UNMAPPED_ACCOUNT', account_code: 'X1' })]);
    await f.c.req('PUT', `/groups/${f.g}/companies/${f.gp}/mappings`, { company_account_id: f.P.a.exp, group_account_id: f.acc['exp'] });
    const before = await ledgerHash([f.P.id, f.S.id]);
    const run = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect(run.status).toBe(201);
    const rep = (await f.c.req('GET', `/groups/${f.g}/runs/${run.json.id}/report`)).json;
    expect(rep.disclaimer.label).toBe('preliminary_group_aggregation');
    expect(rep.balance_sheet.total_assets.aggregated).toBe('800000.00');
    expect(rep.balance_sheet.total_assets.by_company[f.P.id]).toBe('550000.00');
    expect(rep.balance_sheet.total_assets.by_company[f.S.id]).toBe('250000.00');
    expect(rep.income_statement.net_profit.aggregated).toBe('100000.00');
    expect(rep.balance_sheet.total_equity_including_period_earnings.aggregated).toBe('800000.00');
    expect(rep.balance_sheet.accounting_equation.balanced).toBe(true);
    // Manual elimination of the investment against subsidiary capital, kept apart from the originals.
    const adj = await f.c.req('POST', `/groups/${f.g}/runs/${run.json.id}/adjustments`, { category: 'reclassification', description: 'Investment vs capital', reason: 'Manual group entry (policy by accountant)', evidence_reference: 'WP-1',
      lines: [{ group_account_id: f.acc['cap'], debit: '200000.00' }, { group_account_id: f.acc['inv'], credit: '200000.00' }] });
    expect(adj.status).toBe(201);
    const unbalanced = await f.c.req('POST', `/groups/${f.g}/runs/${run.json.id}/adjustments`, { category: 'other', description: 'x', reason: 'x', evidence_reference: 'x', lines: [{ group_account_id: f.acc['cap'], debit: '10.00' }, { group_account_id: f.acc['inv'], credit: '9.00' }] });
    expect(unbalanced.json.code).toBe('GROUP_ADJUSTMENT_UNBALANCED');
    const early2 = await f.c.req('POST', `/groups/${f.g}/runs/${run.json.id}/approve`, { version: run.json.version ?? 1 });
    expect(early2.json.code).toBe('GROUP_RUN_PENDING_ADJUSTMENTS');
    await f.c.req('POST', `/groups/${f.g}/runs/${run.json.id}/adjustments/${adj.json.id}/approve`, { version: 1 });
    const rep2 = (await f.c.req('GET', `/groups/${f.g}/runs/${run.json.id}/report`)).json;
    expect(rep2.balance_sheet.total_assets.aggregated).toBe('800000.00');
    expect(rep2.balance_sheet.total_assets.adjustments).toBe('-200000.00');
    expect(rep2.balance_sheet.total_assets.adjusted).toBe('600000.00');
    expect(rep2.balance_sheet.total_equity_including_period_earnings.adjusted).toBe('600000.00');
    expect(rep2.balance_sheet.accounting_equation.balanced).toBe(true);
    const approved = await f.c.req('POST', `/groups/${f.g}/runs/${run.json.id}/approve`, { version: 1, note: 'internal review' });
    expect(approved.status).toBe(200);
    // Reproducible: the approved report is identical after the group chart / mapping change, and immutable.
    await f.c.req('PUT', `/groups/${f.g}/companies/${f.gp}/mappings`, { company_account_id: f.P.a.exp, group_account_id: null });
    const rep3 = (await f.c.req('GET', `/groups/${f.g}/runs/${run.json.id}/report`)).json;
    expect(rep3.balance_sheet).toEqual(rep2.balance_sheet);
    await expect(h.q("UPDATE group_run_balances SET debit=1 WHERE run_id=$1", [run.json.id])).rejects.toThrow();
    await expect(h.q("UPDATE group_runs SET source_fingerprint='x' WHERE id=$1", [run.json.id])).rejects.toThrow();
    await expect(h.q("UPDATE group_adjustment_lines SET debit=debit+1 WHERE run_id=$1", [run.json.id])).rejects.toThrow();
    expect(await ledgerHash([f.P.id, f.S.id])).toBe(before);
    const csv = await f.owner.client.req('GET', `/groups/${f.g}/runs/${run.json.id}/export.csv`);
    expect(csv.status).toBe(200);
  });

  it('detects source drift and mid-state changes before approval', async () => {
    const f = await fixture('dr');
    await structure(f); await f.mapAll(f.P, f.gp); await f.mapAll(f.S, f.gs);
    const run = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).json;
    // Ledger drift in the closed year (fixture-level tamper).
    await h.postedJournal(f.S.id, f.S.fy, '2026-06-01', f.owner.id, [[f.S.a.cash, '5.00', '0'], [f.S.a.rev, '0', '5.00']]);
    const drift = await f.c.req('POST', `/groups/${f.g}/runs/${run.id}/approve`, { version: 1 });
    expect(drift.json.code).toBe('GROUP_RUN_SOURCE_DRIFT');
    // A second run captures the new ledger; mapping change after capture is configuration drift.
    const run2 = (await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).json;
    expect(run2.run_no).toBe(2);
    await f.c.req('PUT', `/groups/${f.g}/companies/${f.gs}/mappings`, { company_account_id: f.S.a.exp, group_account_id: null });
    const cfg = await f.c.req('POST', `/groups/${f.g}/runs/${run2.id}/approve`, { version: 1 });
    expect(cfg.json.code).toBe('GROUP_RUN_INPUTS_INCOMPLETE');
  });

  it('requires access to every included company on every operation and fails closed when access is revoked', async () => {
    const f = await fixture('ac');
    await structure(f); await f.mapAll(f.P, f.gp); await f.mapAll(f.S, f.gs);
    const analyst = await h.user('ac-an'); await analyst.client.login();
    // Another user gets group capabilities but only company P access.
    await h.member(f.P.id, analyst.id, ['accounting.view']);
    const add = await f.c.req('POST', `/groups/${f.g}/members`, { email: analyst.email, capabilities: ['group.view', 'group.run.create', 'group.run.approve', 'group.report.export', 'group.adjustment.create'] });
    expect(add.status).toBe(201);
    // Company-only roles without group membership see nothing.
    const stranger = await h.user('ac-st'); await stranger.client.login(); await h.member(f.P.id, stranger.id, ['accounting.view']); await h.member(f.S.id, stranger.id, ['accounting.view']);
    expect((await stranger.client.req('GET', `/groups/${f.g}`)).status).toBe(404);
    expect((await stranger.client.req('GET', '/groups')).json).toEqual([]);
    // Member with group rights but no access to S: every group operation is refused, nothing leaks.
    const ready = await analyst.client.req('GET', `/groups/${f.g}/readiness?period_start=2026-01-01&period_end=2026-12-31`);
    expect(ready.status).toBe(403); expect(ready.json.code).toBe('GROUP_COMPANY_ACCESS_DENIED');
    expect((await analyst.client.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' })).status).toBe(403);
    const detail = (await analyst.client.req('GET', `/groups/${f.g}`)).json;
    // The inaccessible company is not disclosed at all (no row, ownership or assessment data); only a count remains.
    expect(detail.companies.find((c: { id: string }) => c.id === f.gs)).toBeUndefined();
    expect(detail.hidden_company_count).toBe(1);
    // Access to S granted: works; then revoked: the historical run, report and export are refused again.
    await h.member(f.S.id, analyst.id, ['accounting.view']);
    const run = await analyst.client.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect(run.status).toBe(201);
    expect((await analyst.client.req('GET', `/groups/${f.g}/runs/${run.json.id}/report`)).status).toBe(200);
    await h.q('UPDATE memberships SET is_active=FALSE WHERE user_id=$1 AND company_id=$2', [analyst.id, f.S.id]);
    for (const url of [`/runs/${run.json.id}`, `/runs/${run.json.id}/report`, `/runs/${run.json.id}/export.csv`, '/runs']) {
      const r = await analyst.client.req('GET', `/groups/${f.g}${url}`);
      expect([url, r.status, r.json?.code]).toEqual([url, 403, 'GROUP_COMPANY_ACCESS_DENIED']);
    }
    expect((await analyst.client.req('POST', `/groups/${f.g}/runs/${run.json.id}/approve`, { version: 1 })).status).toBe(403);
    // Group capability ceiling: the analyst lacks group.manage and cannot grant anything.
    expect((await analyst.client.req('POST', `/groups/${f.g}/members`, { email: stranger.email, capabilities: ['group.view'] })).status).toBe(403);
    // linked_company_id / related-party links grant nothing: S alone cannot open the group.
    const sOnly = await h.user('ac-s'); await sOnly.client.login(); await h.member(f.S.id, sOnly.id, ['accounting.view', 'related_party.view']);
    expect((await sOnly.client.req('GET', `/groups/${f.g}/runs`)).status).toBe(404);
  });

  it('refuses non-SAR currency and mixed accounting frameworks', async () => {
    for (const [label, prof, code] of [['cu', ['USD', 'IFRS'], 'CURRENCY_NOT_SAR'], ['fw', ['SAR', 'IFRS for SMEs'], 'ACCOUNTING_POLICY_MISMATCH']] as const) {
      const f = await fixture(label, [...prof] as [string, string]);
      await structure(f); await f.mapAll(f.P, f.gp); await f.mapAll(f.S, f.gs);
      expect((await f.c.req('GET', `/groups/${f.g}/readiness?period_start=2026-01-01&period_end=2026-12-31`)).json.blockers.map((b: { code: string }) => b.code)).toContain(code);
    }
  });

  it('refuses runs with unaligned years, open years, non-SAR currency or mixed frameworks, and mid-period structure changes', async () => {
    const f = await fixture('bl');
    await structure(f); await f.mapAll(f.P, f.gp); await f.mapAll(f.S, f.gs);
    await h.q("UPDATE fiscal_years SET status='open' WHERE id=$1", [f.S.fy]);
    expect((await f.c.req('GET', `/groups/${f.g}/readiness?period_start=2026-01-01&period_end=2026-12-31`)).json.blockers.map((b: { code: string }) => b.code)).toContain('FISCAL_YEAR_NOT_CLOSED');
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [f.S.fy]);
    expect((await f.c.req('GET', `/groups/${f.g}/readiness?period_start=2026-01-01&period_end=2026-06-30`)).json.blockers.map((b: { code: string }) => b.code)).toContain('NO_ALIGNED_FISCAL_YEAR');
    // The subsidiary relationship ending mid-period is refused (acquisition/disposal accounting is deferred).
    const inv = (await f.c.req('GET', `/groups/${f.g}`)).json.investments[0];
    await f.c.req('PATCH', `/groups/${f.g}/investments/${inv.id}`, { version: inv.version, effective_to: '2026-08-31' });
    expect((await f.c.req('GET', `/groups/${f.g}/readiness?period_start=2026-01-01&period_end=2026-12-31`)).json.blockers.map((b: { code: string }) => b.code)).toContain('UNCLASSIFIED_ENTITY');
  });
  it('does not disclose ownership, investment or control-assessment details of a company the member cannot currently access', async () => {
    const f = await fixture('dl');
    const assessmentId = await structure(f);
    const mgr = await h.user('dl-mgr'); await mgr.client.login();
    await h.member(f.P.id, mgr.id, ['accounting.view']); await h.member(f.S.id, mgr.id, ['accounting.view']);
    const caps = ['group.view', 'group.manage', 'group.ownership.manage', 'group.assessment.approve'];
    expect((await f.c.req('POST', `/groups/${f.g}/members`, { email: mgr.email, capabilities: caps })).status).toBe(201);
    const full = JSON.stringify((await mgr.client.req('GET', `/groups/${f.g}`)).json);
    // With access to both companies the authorised manager sees the whole structure (workflow preserved).
    expect(full).toContain('MIN-2025-01'); expect(full).toContain('Majority board and decisive voting rights'); expect(full).toContain(f.gs);
    const invId = (await mgr.client.req('GET', `/groups/${f.g}`)).json.investments[0].id as string;
    await h.q('UPDATE memberships SET is_active=FALSE WHERE user_id=$1 AND company_id=$2', [mgr.id, f.S.id]);
    const res = await mgr.client.req('GET', `/groups/${f.g}`);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.json);
    for (const secret of ['MIN-2025-01', 'Majority board and decisive voting rights', f.gs, f.S.id, assessmentId, invId, "dlS"]) expect(text).not.toContain(secret);
    expect(res.json.investments).toEqual([]); expect(res.json.assessments).toEqual([]);
    expect(res.json.companies.map((c: { id: string }) => c.id)).toEqual([f.gp]);
    expect(res.json.hidden_company_count).toBe(1);
    // Management of records tied to the inaccessible company is refused, so nothing can be probed or changed.
    for (const r of [
      await mgr.client.req('POST', `/groups/${f.g}/assessments/${assessmentId}/revoke`, { version: 2, reason: 'x' }),
      await mgr.client.req('DELETE', `/groups/${f.g}/investments/${invId}`),
      await mgr.client.req('PATCH', `/groups/${f.g}/investments/${invId}`, { version: 1, effective_to: '2026-06-30' }),
      await mgr.client.req('DELETE', `/groups/${f.g}/companies/${f.gs}`),
    ]) expect([r.status, r.json?.code]).toEqual([403, 'GROUP_COMPANY_ACCESS_DENIED']);
    expect((await h.q('SELECT 1 FROM group_investments WHERE id=$1', [invId])).length).toBe(1);
  });

  it('parses money exactly (no floating point) and rejects invalid precision and numeric JSON amounts', async () => {
    const f = await fixture('mn');
    await structure(f); await f.mapAll(f.P, f.gp); await f.mapAll(f.S, f.gs);
    const run = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect(run.status).toBe(201);
    const url = `/groups/${f.g}/runs/${run.json.id}/adjustments`;
    const adj = (debit: unknown, credit: unknown) => f.c.req('POST', url, { category: 'other', description: 'm', reason: 'm', evidence_reference: 'm',
      lines: [{ group_account_id: f.acc['cap'], debit }, { group_account_id: f.acc['inv'], credit }] });
    // Largest accepted value (16 integer digits) and a value above 2^53 are stored exactly.
    for (const v of ['9999999999999999.99', '9007199254740993.01', '0.30', '1', '12.5']) {
      const r = await adj(v, v); expect([v, r.status]).toEqual([v, 201]);
    }
    const stored = await h.q<{ debit: string }>("SELECT l.debit::text AS debit FROM group_adjustment_lines l WHERE l.run_id=$1 AND l.debit > 0 ORDER BY l.debit", [run.json.id]);
    expect(stored.map((x) => x.debit)).toEqual(['0.30', '1.00', '12.50', '9007199254740993.01', '9999999999999999.99']);
    // A one-halala difference at a magnitude where doubles cannot tell the values apart must still be unbalanced.
    expect((await adj('9007199254740993.01', '9007199254740993.02')).json.code).toBe('GROUP_ADJUSTMENT_UNBALANCED');
    expect((await adj('0.10', '0.30')).json.code).toBe('GROUP_ADJUSTMENT_UNBALANCED');
    // Invalid precision / format / type: a controlled 400, never rounded.
    for (const bad of ['1.005', '1.234', '0.001', '1e3', '-5.00', '1,000.00', '', ' 1', '10000000000000000.00', 10.5, 1, null, true, {}]) {
      const r = await adj(bad, '1.00'); expect([JSON.stringify(bad), r.status, r.json?.code]).toEqual([JSON.stringify(bad), 400, 'GROUP_INVALID']);
    }
    expect((await adj('0', '0')).status).toBe(400);
    // Ownership percentages are exact strings as well.
    for (const pct of ['25.12345', 25, '101', '1e1']) {
      const r = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'excluded', ownership_percentage: pct, effective_from: '2024-01-01', exclusion_reason: 'x' });
      expect([JSON.stringify(pct), r.status]).toEqual([JSON.stringify(pct), 400]);
    }
  });

  it('answers malformed or impossible dates with a controlled 400, never 500', async () => {
    const f = await fixture('dt');
    const a = await structure(f);
    for (const d of ['2026-13-45', '2026-02-30', '2026-00-10', '0000-01-01', '9999-99-99', '2026-1-1', 'not-a-date', '+002026-01-01', '', 20260101, null, {}]) {
      const calls = [
        f.c.req('POST', `/groups/${f.g}/runs`, { period_start: d, period_end: '2026-12-31' }),
        f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: d }),
        f.c.req('POST', `/groups/${f.g}/assessments`, { group_company_id: f.gs, conclusion: 'control', effective_from: d, basis: 'b', evidence_reference: 'e' }),
        f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'subsidiary', ownership_percentage: '100', effective_from: d, control_assessment_id: a }),
        f.c.req('GET', `/groups/${f.g}/readiness?period_start=${encodeURIComponent(String(d))}&period_end=2026-12-31`),
      ];
      for (const r of await Promise.all(calls)) expect([JSON.stringify(d), r.status]).toEqual([JSON.stringify(d), 400]);
    }
    // Dates that pass the shape check but are outside the supported range are also refused, not passed to the database.
    expect((await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '1000-01-01', period_end: '2026-12-31' })).status).toBe(400);
    expect((await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31', extra: 1 })).status).toBe(400);
  });

  it('answers a reversed or empty date range with the specific GROUP_DATE_RANGE_INVALID code (not a generic error)', async () => {
    const f = await fixture('rg');
    const a = await structure(f);
    for (const [from, to] of [['2026-12-31', '2026-01-01'], ['2026-06-30', '2026-06-30']] as const) {
      const run = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: from, period_end: to });
      expect([run.status, run.json?.code]).toEqual([400, 'GROUP_DATE_RANGE_INVALID']);
      const ready = await f.c.req('GET', `/groups/${f.g}/readiness?period_start=${from}&period_end=${to}`);
      expect([ready.status, ready.json?.code]).toEqual([400, 'GROUP_DATE_RANGE_INVALID']);
    }
    const as = await f.c.req('POST', `/groups/${f.g}/assessments`, { group_company_id: f.gs, conclusion: 'control', effective_from: '2026-05-01', effective_to: '2026-01-01', basis: 'Documented basis of control', evidence_reference: 'E-1' });
    expect([as.status, as.json?.code]).toEqual([400, 'GROUP_DATE_RANGE_INVALID']);
    const inv = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gp, investee_group_company_id: f.gs, classification: 'subsidiary', ownership_percentage: '100', effective_from: '2026-05-01', effective_to: '2026-01-01', control_assessment_id: a });
    expect([inv.status, inv.json?.code]).toEqual([400, 'GROUP_DATE_RANGE_INVALID']);
  });

  // G7 / AUD-10: journal numbers of a run are allocated under the run lock, and no draft can slip in after approval.
  it('creates concurrent adjustments with distinct journal numbers and never leaves a draft on an approved run', async () => {
    const f = await fixture('cc');
    await structure(f); await f.mapAll(f.P, f.gp); await f.mapAll(f.S, f.gs);
    const run = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect(run.status).toBe(201);
    const url = `/groups/${f.g}/runs/${run.json.id}/adjustments`;
    const create = (n: number) => f.c.req('POST', url, { category: 'other', description: `c${n}`, reason: 'concurrent', evidence_reference: 'WP-C',
      lines: [{ group_account_id: f.acc['cap'], debit: '1.00' }, { group_account_id: f.acc['inv'], credit: '1.00' }] });
    const results = await Promise.all(Array.from({ length: 8 }, (_, n) => create(n)));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    expect(new Set(results.map((r) => r.json.journal_no)).size).toBe(8);
    // Approve every draft, then race the run approval against late adjustment creation.
    for (const r of results) expect((await f.c.req('POST', `${url}/${r.json.id}/approve`, { version: 1 })).status).toBe(200);
    const [approve, ...late] = await Promise.all([
      f.c.req('POST', `/groups/${f.g}/runs/${run.json.id}/approve`, { version: 1 }),
      ...Array.from({ length: 4 }, (_, n) => create(100 + n)),
    ]);
    for (const r of [approve, ...late]) expect(r.status).toBeLessThan(500);
    const state = (await h.q<{ status: string }>('SELECT status FROM group_runs WHERE id=$1', [run.json.id]))[0]!.status;
    const drafts = Number((await h.q<{ n: string }>("SELECT COUNT(*)::text n FROM group_adjustment_journals WHERE run_id=$1 AND status='draft'", [run.json.id]))[0]!.n);
    if (state === 'approved') expect(drafts).toBe(0);
    else expect(approve.status).toBe(409);
  });
  it('races run approval against adjustment decisions: no 5xx, no draft or cancelled-then-counted state on an approved run', async () => {
    const f = await fixture('cd');
    await structure(f); await f.mapAll(f.P, f.gp); await f.mapAll(f.S, f.gs);
    const run = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    const url = `/groups/${f.g}/runs/${run.json.id}/adjustments`;
    const mk = (n: number) => f.c.req('POST', url, { category: 'other', description: `d${n}`, reason: 'race', evidence_reference: 'WP-D',
      lines: [{ group_account_id: f.acc['cap'], debit: '1.00' }, { group_account_id: f.acc['inv'], credit: '1.00' }] });
    const drafts = await Promise.all([0, 1, 2, 3].map(mk));
    const res = await Promise.all([
      f.c.req('POST', `/groups/${f.g}/runs/${run.json.id}/approve`, { version: 1 }),
      ...drafts.map((d, n) => f.c.req('POST', `${url}/${d.json.id}/${n % 2 ? 'cancel' : 'approve'}`, { version: 1, reason: 'race' })),
    ]);
    for (const r of res) expect(r.status).toBeLessThan(500);
    const state = (await h.q<{ status: string }>('SELECT status FROM group_runs WHERE id=$1', [run.json.id]))[0]!.status;
    const open = Number((await h.q<{ n: string }>("SELECT COUNT(*)::text n FROM group_adjustment_journals WHERE run_id=$1 AND status='draft'", [run.json.id]))[0]!.n);
    if (state === 'approved') expect(open).toBe(0);
    else expect(res[0]!.status).toBe(409);
  });
});
