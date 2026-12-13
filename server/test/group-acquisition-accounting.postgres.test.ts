import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Batch 2A over real HTTP + PostgreSQL (migration 146): acquisition accounting, NCI, goodwill, deferred tax, continuity, integrity, concurrency, permissions, tenant isolation, historical immutability.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('group acquisition accounting, Batch 2A (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); }, 60_000);
  afterAll(() => h.close());

  const profile = (co: string, by: string, framework: string) => h.q(
    `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
     VALUES($1,1,'approved',$3,'SAR','SAR','2025-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [co, by, framework]);
  // [key, type, statement category, cash role, cash flow category]
  const CHART: Array<[string, string, string, string, string]> = [
    ['cash', 'asset', 'current_asset', 'cash', 'unmapped'], ['inv', 'asset', 'non_current_asset', 'non_cash', 'investing'], ['ppe', 'asset', 'non_current_asset', 'non_cash', 'investing'],
    ['cap', 'equity', 'equity', 'non_cash', 'financing'], ['re', 'equity', 'equity', 'non_cash', 'financing'], ['rev', 'revenue', 'revenue', 'non_cash', 'operating'], ['exp', 'expense', 'operating_expense', 'non_cash', 'operating'],
  ];
  // Group-only accounts used by the consolidation roles and the fair value depreciation.
  const GROUP_ONLY: Array<[string, string, string]> = [
    ['dep', 'expense', 'operating_expense'], ['gw', 'asset', 'non_current_asset'], ['gwa', 'expense', 'operating_expense'], ['gwi', 'expense', 'operating_expense'], ['nci', 'equity', 'equity'], ['ncia', 'equity', 'equity'], ['reo', 'equity', 'equity'],
    ['dtl', 'liability', 'non_current_liability'], ['dta', 'asset', 'non_current_asset'], ['dtx', 'expense', 'operating_expense'], ['gain', 'revenue', 'other_income'], ['acq', 'expense', 'operating_expense'],
  ];
  const ROLE_OF: Record<string, string> = { gw: 'goodwill', gwa: 'goodwill_amortisation_expense', gwi: 'goodwill_impairment_expense', nci: 'nci_equity', ncia: 'nci_attribution', reo: 'retained_earnings_opening', dtl: 'deferred_tax_liability', dta: 'deferred_tax_asset', dtx: 'deferred_tax_expense', gain: 'bargain_purchase_gain', acq: 'acquisition_cost_expense' };
  type Co = { id: string; fy: Record<string, string>; a: Record<string, string> };
  async function company(label: string, owner: { id: string }, framework: string): Promise<Co> {
    const id = await h.company(label, owner.id);
    await profile(id, owner.id, framework);
    const fy = { '25': await h.fiscalYear(id, 'FY25', '2025-01-01', '2025-12-31'), '26': await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31'), '27': await h.fiscalYear(id, 'FY27', '2027-01-01', '2027-12-31') };
    const a: Record<string, string> = {};
    for (const [k, type, cat, role, flow] of CHART) { a[k] = await h.account(id, k.toUpperCase(), type, cat); await h.q('UPDATE accounts SET cash_role=$2, cash_flow_category=$3 WHERE id=$1', [a[k], role, flow]); }
    return { id, fy, a };
  }
  const close = (...fys: string[]) => h.q("UPDATE fiscal_years SET status='closed' WHERE id = ANY($1::uuid[])", [fys]);
  const POLICY = (framework: string, extra: Record<string, string> = {}) => ({ policy_schema: '2', goodwill_subsequent: framework === 'IFRS' ? 'impairment_only' : 'amortise_over_useful_life', unrealized_profit_method: 'manual_evidenced',
    deferred_tax_applicability: 'applies_evidenced', common_control_treatment: 'unsupported', investment_entity_treatment: 'unsupported', ...extra });

  async function structure(label: string, o: { framework?: string; pct?: string; policyExtra?: Record<string, string> } = {}) {
    const framework = o.framework ?? 'IFRS';
    const owner = await h.user(`${label}-own`);
    const P = await company(`${label}P`, owner, framework), S = await company(`${label}S`, owner, framework);
    await owner.client.login();
    const c = owner.client;
    const g = (await c.req('POST', '/groups', { name: `Acq ${label}`, name_ar: 'مجموعة' })).json.id as string;
    const gp = (await c.req('POST', `/groups/${g}/companies`, { company_id: P.id, is_parent: true })).json.id as string;
    const gs = (await c.req('POST', `/groups/${g}/companies`, { company_id: S.id })).json.id as string;
    const acc: Record<string, string> = {};
    for (const [k, type, cat] of CHART) acc[k] = (await c.req('POST', `/groups/${g}/accounts`, { code: `G-${k.toUpperCase()}`, name_en: `G ${k}`, name_ar: `ج ${k}`, account_type: type, statement_category: cat })).json.id;
    for (const [k, type, cat] of GROUP_ONLY) acc[k] = (await c.req('POST', `/groups/${g}/accounts`, { code: `G-${k.toUpperCase()}`, name_en: `G ${k}`, name_ar: `ج ${k}`, account_type: type, statement_category: cat })).json.id;
    for (const [co, gc] of [[P, gp], [S, gs]] as const) for (const [k] of CHART) expect((await c.req('PUT', `/groups/${g}/companies/${gc}/mappings`, { company_account_id: co.a[k], group_account_id: acc[k] })).status).toBe(200);
    const a = (await c.req('POST', `/groups/${g}/assessments`, { group_company_id: gs, conclusion: 'control', effective_from: '2025-01-01', basis: 'Majority board and decisive voting rights (documented).', evidence_reference: 'MIN-2025-01' })).json;
    await c.req('POST', `/groups/${g}/assessments/${a.id}/approve`, { version: a.version });
    const inv = await c.req('POST', `/groups/${g}/investments`, { investor_group_company_id: gp, investee_group_company_id: gs, classification: 'subsidiary', ownership_percentage: o.pct ?? '80', effective_from: '2026-01-01', control_assessment_id: a.id });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const j = (co: Co, fy: string, d: string, lines: Array<[string, string, string]>) => h.postedJournal(co.id, co.fy[fy]!, d, owner.id, lines.map(([k, dr, cr]) => [co.a[k]!, dr, cr] as [string, string, string]));
    // FY26: parent funds itself, buys 80% of S on 2026-01-01 for 900 (S book equity 900), earns 300; S earns 200, spends 100 (profit 100).
    await j(P, '26', '2026-01-01', [['cash', '2000.00', '0'], ['cap', '0', '2000.00']]);
    await j(P, '26', '2026-01-02', [['inv', '900.00', '0'], ['cash', '0', '900.00']]);
    await j(P, '26', '2026-02-01', [['cash', '300.00', '0'], ['rev', '0', '300.00']]);
    await j(S, '26', '2026-01-01', [['cash', '400.00', '0'], ['ppe', '500.00', '0'], ['cap', '0', '400.00'], ['re', '0', '500.00']]);
    await j(S, '26', '2026-02-01', [['cash', '200.00', '0'], ['rev', '0', '200.00']]);
    await j(S, '26', '2026-03-01', [['exp', '100.00', '0'], ['cash', '0', '100.00']]);
    // FY27 (opening balances re-posted as the company ledgers do): S profit 60.
    await j(P, '27', '2027-01-01', [['cash', '1100.00', '0'], ['inv', '900.00', '0'], ['cap', '0', '2000.00']]);
    await j(P, '27', '2027-02-01', [['cash', '100.00', '0'], ['rev', '0', '100.00']]);
    await j(S, '27', '2027-01-01', [['cash', '400.00', '0'], ['ppe', '600.00', '0'], ['cap', '0', '400.00'], ['re', '0', '600.00']]);
    await j(S, '27', '2027-02-01', [['cash', '60.00', '0'], ['rev', '0', '60.00']]);
    await close(P.fy['26']!, S.fy['26']!, P.fy['27']!, S.fy['27']!);
    const ok = async (r: Promise<{ status: number; json: any }>, status = 200) => { const x = await r; expect(x.status, JSON.stringify(x.json)).toBe(status); return x.json; };
    const step = {
      policy: async () => { const p = await ok(c.req('POST', `/groups/${g}/policies`, { framework, effective_from: '2025-01-01', policy: POLICY(framework, o.policyExtra) }), 201); await ok(c.req('POST', `/groups/${g}/policies/${p.id}/approve`, { version: p.version, accountant_reference: 'ACC-1' })); },
      tax: async (applicable = true) => { const t = await ok(c.req('POST', `/groups/${g}/tax-settings`, { group_company_id: gs, effective_from: '2025-01-01', deferred_tax_applicable: applicable, tax_rate: '20', evidence_reference: 'TAX-1' }), 201); await ok(c.req('POST', `/groups/${g}/tax-settings/${t.id}/approve`, { version: t.version })); },
      roles: async () => { for (const [k, role] of Object.entries(ROLE_OF)) await ok(c.req('PUT', `/groups/${g}/consolidation-roles/${role}`, { group_account_id: acc[k] })); },
      record: async () => { const r = await ok(c.req('POST', `/groups/${g}/acquisitions`, { investee_group_company_id: gs, acquisition_date: '2026-01-01', consideration_transferred: '900.00', acquired_equity_book_value: '900.00', evidence_reference: 'SPA-1' }), 201);
        await ok(c.req('POST', `/groups/${g}/acquisitions/${r.id}/approve`, { version: r.version })); return r.id as string; },
      measurement: async (recordId: string, over: Record<string, unknown> = {}) => ok(c.req('POST', `/groups/${g}/acquisition-measurements`, { acquisition_record_id: recordId, parent_percentage: o.pct ?? '80', investment_group_account_id: acc['inv'], investment_carrying_amount: '900.00',
        nci_basis: 'proportionate', goodwill_useful_life_months: 120, evidence_reference: 'MEAS-1', lines: [
          { kind: 'equity', group_account_id: acc['cap'], book_amount: '400.00' }, { kind: 'equity', group_account_id: acc['re'], book_amount: '500.00' },
          { kind: 'fair_value', group_account_id: acc['ppe'], book_amount: '500.00', fair_value_amount: '600.00', life_months: 120, expense_group_account_id: acc['dep'] }], ...over }), 201),
      approveMeasurement: async (m: { id: string; version?: number }) => c.req('POST', `/groups/${g}/acquisition-measurements/${m.id}/approve`, { version: m.version ?? 1 }),
      input: async (mid: string, y: '26' | '27', over: Record<string, unknown> = {}) => { const i = await ok(c.req('POST', `/groups/${g}/acquisition-inputs`, { measurement_id: mid, period_start: `20${y}-01-01`, period_end: `20${y}-12-31`, dividends_declared_total: '0', goodwill_impairment: '0', evidence_reference: 'IMP-TEST', ...over }), 201);
        await ok(c.req('POST', `/groups/${g}/acquisition-inputs/${i.id}/approve`, { version: i.version })); return i.id as string; },
    };
    const readiness = async (y: '26' | '27') => (await c.req('GET', `/groups/${g}/readiness?period_start=20${y}-01-01&period_end=20${y}-12-31`)).json;
    const capture = (y: '26' | '27') => c.req('POST', `/groups/${g}/runs`, { period_start: `20${y}-01-01`, period_end: `20${y}-12-31` });
    return { owner, c, P, S, g, gp, gs, acc, step, readiness, capture, ok, framework };
  }
  type F = Awaited<ReturnType<typeof structure>>;
  const codes = (r: { blockers: Array<{ code: string }> }) => r.blockers.map((b) => b.code);
  const full = async (f: F) => { await f.step.policy(); await f.step.tax(); await f.step.roles(); const rec = await f.step.record(); const m = await f.step.measurement(rec); expect((await f.step.approveMeasurement(m)).status).toBe(200); await f.step.input(m.id, '26'); return { rec, m }; };

  it('fails closed until every input exists, then produces the hand-computed A2 consolidation for 2026 and carries it into 2027 (opening continuity)', async () => {
    const f = await structure('e2e');
    // Partial ownership without an approved measurement stays blocked exactly as in Batch 1.
    expect(codes(await f.readiness('26'))).toContain('SUBSIDIARY_PARTIAL_OWNERSHIP_UNSUPPORTED');
    // A legacy (schema 1) policy cannot approve a measurement; the corrected schema is required for new versions.
    const legacy = await f.c.req('POST', `/groups/${f.g}/policies`, { framework: 'IFRS', effective_from: '2025-01-01', policy: { nci_measurement: 'fair_value', goodwill_subsequent: 'impairment_only', unrealized_profit_method: 'manual_evidenced', deferred_tax_on_eliminations: 'recognise_with_evidence', common_control_treatment: 'unsupported', investment_entity_treatment: 'unsupported' } });
    expect([legacy.status, legacy.json.code]).toEqual([400, 'GROUP_POLICY_SCHEMA_OUTDATED']);
    const rec = await f.step.record();
    const m = await f.step.measurement(rec);
    const noPolicy = await f.step.approveMeasurement(m);
    expect([noPolicy.status, noPolicy.json.code]).toEqual([409, 'GROUP_POLICY_SCHEMA_REQUIRED']);
    await f.step.policy();
    const noTax = await f.step.approveMeasurement(m);
    expect([noTax.status, noTax.json.code]).toEqual([409, 'GROUP_TAX_SETTING_MISSING']);
    await f.step.tax();
    expect((await f.step.approveMeasurement(m)).status).toBe(200);
    let r = await f.readiness('26');
    expect(codes(r)).toEqual(['ACQUISITION_PERIOD_INPUT_MISSING']);
    await f.step.input(m.id, '26');
    expect(codes(await f.readiness('26'))).toEqual(['CONSOLIDATION_ACCOUNT_ROLE_MISSING']);
    await f.step.roles();
    r = await f.readiness('26');
    expect(r.ready, JSON.stringify(r.blockers)).toBe(true);
    // 2027 cannot be captured before the 2026 result is applied and approved.
    expect(codes(await f.readiness('27'))).toContain('OPENING_BALANCE_CONTINUITY_MISSING');

    const ledgerBefore = await h.q("SELECT md5(string_agg(x, '|' ORDER BY x)) h, COUNT(*)::int n FROM (SELECT j.id||':'||j.status||':'||j.accounting_date AS x FROM journal_entries j WHERE j.company_id = ANY($1::uuid[]) UNION ALL SELECT l.id||':'||l.debit||':'||l.credit FROM journal_lines l WHERE l.company_id = ANY($1::uuid[])) t", [[f.P.id, f.S.id]]);
    const cap = await f.capture('26');
    expect(cap.status, JSON.stringify(cap.json)).toBe(201);
    const runId = cap.json.id as string;
    const res = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/acquisition-results`)).json;
    expect(res.ready_for_final_accountant_review).toBe(false);
    expect(res.results).toHaveLength(1);
    const x = res.results[0];
    expect([x.rule_set, x.status, x.goodwill_carrying, x.nci_close]).toEqual(['ifrs', 'proposed', '116.00', '214.40']);
    expect(x.result.period).toMatchObject({ subsidiary_reported_profit: '100.00', fair_value_released: '10.00', deferred_tax_released: '2.00', adjusted_subsidiary_profit: '92.00', nci_profit_share: '18.40', nci_closing: '214.40' });
    expect(x.result.acquisition).toMatchObject({ net_identifiable_assets: '980.00', nci_at_acquisition: '196.00', goodwill: '116.00', bargain_purchase_gain: '0.00' });
    // The run cannot be approved while the result is only proposed.
    const early = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/approve`, { version: 1 });
    expect([early.status, early.json.code]).toEqual([409, 'GROUP_RUN_ACQUISITION_PENDING']);
    const applied = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/acquisition-results/${x.id}/apply`, { version: x.version, reason: 'Reviewed with the accountant' });
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    const appr = await f.c.req('POST', `/groups/${f.g}/runs/${runId}/approve`, { version: 1, note: 'ok' });
    expect(appr.status, JSON.stringify(appr.json)).toBe(200);
    const rep = (await f.c.req('GET', `/groups/${f.g}/runs/${runId}/report`)).json;
    expect(rep.consolidation).toMatchObject({ status: 'partial_consolidation_batch_2a', ready_for_final_accountant_review: false });
    expect(rep.consolidation.outstanding_treatments).toEqual(expect.arrayContaining(['intercompany_revenue_expense', 'unrealized_profit']));
    expect(rep.income_statement.net_profit.adjusted).toBe('392.00');                 // 300 + 100 + 200 - 100 ... parent 300 + subsidiary 100 - 10 depreciation + 2 deferred tax
    expect(rep.balance_sheet.total_assets.adjusted).toBe('2606.00');                   // cash 1400+500, PPE 590, goodwill 116, investment 0
    expect(rep.balance_sheet.total_liabilities.adjusted).toBe('18.00');                // deferred tax liability 20 - 2
    expect(rep.balance_sheet.total_equity_including_period_earnings.adjusted).toBe('2588.00');
    expect(rep.balance_sheet.accounting_equation.balanced).toBe(true);
    const byCode = (code: string) => rep.accounts.find((a: { code: string }) => a.code === code);
    expect([byCode('G-NCI').adjusted, byCode('G-NCIA').adjusted, byCode('G-GW').adjusted, byCode('G-DTL').adjusted, byCode('G-INV').adjusted]).toEqual(['214.40', '-18.40', '116.00', '18.00', '0.00']);
    // Company ledgers are never touched.
    const ledgerAfter = await h.q("SELECT md5(string_agg(x, '|' ORDER BY x)) h, COUNT(*)::int n FROM (SELECT j.id||':'||j.status||':'||j.accounting_date AS x FROM journal_entries j WHERE j.company_id = ANY($1::uuid[]) UNION ALL SELECT l.id||':'||l.debit||':'||l.credit FROM journal_lines l WHERE l.company_id = ANY($1::uuid[])) t", [[f.P.id, f.S.id]]);
    expect(ledgerBefore[0]!.n).toBeGreaterThan(10);
    expect(ledgerAfter).toEqual(ledgerBefore);
    // Cash flow and equity statements stay blocked (acquisition journals are not cash-safe).
    expect((await f.c.req('GET', `/groups/${f.g}/runs/${runId}/statements/cash-flow`)).json.status).toBe('blocked');

    // 2027: opening comes from the approved 2026 run. S profit 60 => adjusted 52, NCI share 10.4, closing 224.8 (= 214.4 + 10.4).
    await f.step.input(res.results[0].measurement_id, '27');
    expect(codes(await f.readiness('27'))).toEqual([]);
    const cap2 = await f.capture('27');
    expect(cap2.status, JSON.stringify(cap2.json)).toBe(201);
    const res2 = (await f.c.req('GET', `/groups/${f.g}/runs/${cap2.json.id}/acquisition-results`)).json.results[0];
    expect([res2.goodwill_carrying, res2.nci_close]).toEqual(['116.00', '224.80']);
    expect(res2.result.period).toMatchObject({ adjusted_subsidiary_profit: '52.00', nci_profit_share: '10.40', nci_opening: '214.40' });
    expect(res2.result.closing.deferred_tax_liability_remaining).toBe('16.00');
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${cap2.json.id}/acquisition-results/${res2.id}/apply`, { version: res2.version, reason: 'Reviewed' })).status).toBe(200);
    const rep2 = (await f.c.req('GET', `/groups/${f.g}/runs/${cap2.json.id}/report`)).json;
    expect(rep2.income_statement.net_profit.adjusted).toBe('152.00');                  // parent 100 + subsidiary 60 - 10 + 2
    expect(rep2.balance_sheet.total_assets.adjusted).toBe('2456.00');
    expect(rep2.balance_sheet.total_liabilities.adjusted).toBe('16.00');
    expect(rep2.balance_sheet.total_equity_including_period_earnings.adjusted).toBe('2440.00');
    expect(rep2.balance_sheet.accounting_equation.balanced).toBe(true);
  }, 120_000);

  it('IFRS for SMEs: the rule set follows the acquisition date and the approved policy (2015 before the third-edition date; amortisation applies)', async () => {
    const f = await structure('smes', { framework: 'IFRS for SMEs', policyExtra: { smes_third_edition_application_date: '2027-01-01' } });
    const { m } = await full(f);
    const cap = await f.capture('26');
    expect(cap.status, JSON.stringify(cap.json)).toBe(201);
    const x = (await f.c.req('GET', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results`)).json.results[0];
    // goodwill 116 over 120 months => 11.60 for 12 months; NCI proportionate 196 + 18.4.
    expect([x.rule_set, x.goodwill_carrying, x.nci_close, x.result.period.goodwill_amortisation]).toEqual(['smes_2015', '104.40', '214.40', '11.60']);
    expect((await h.q<{ rule_set: string; policy_version_id: string }>('SELECT rule_set, policy_version_id FROM group_acquisition_measurements WHERE id=$1', [m.id]))[0]!.rule_set).toBe('smes_2015');
    // SMEs allow the proportionate share only.
    const bad = await structure('smes-fv', { framework: 'IFRS for SMEs', policyExtra: { smes_third_edition_application_date: 'not_applied' } });
    await bad.step.policy(); await bad.step.tax();
    const meas = await bad.step.measurement(await bad.step.record(), { nci_basis: 'fair_value', nci_fair_value: '230.00' });
    const r = await bad.step.approveMeasurement(meas);
    expect([r.status, r.json.code, r.json.details?.blockers]).toEqual([409, 'GROUP_ACQUISITION_MEASUREMENT_INVALID', ['NCI_FAIR_VALUE_NOT_ALLOWED_FOR_FRAMEWORK']]);
  }, 120_000);

  it('database integrity: approved records are immutable, applied results are immutable, mismatching evidence is refused, and concurrent apply/approve produce exactly one winner', async () => {
    const f = await structure('integ');
    const { m } = await full(f);
    await expect(h.db.query("UPDATE group_acquisition_measurements SET parent_percentage=70 WHERE id=$1", [m.id])).rejects.toThrow(/GROUP_ACQUISITION_RECORD_IMMUTABLE/);
    await expect(h.db.query('DELETE FROM group_acquisition_measurements WHERE id=$1', [m.id])).rejects.toThrow(/GROUP_ACQUISITION_RECORD_IMMUTABLE/);
    await expect(h.db.query("INSERT INTO group_acquisition_lines(group_id,measurement_id,kind,group_account_id,book_amount,sequence) VALUES($1,$2,'equity',$3,1,99)", [f.g, m.id, f.acc['cap']])).rejects.toThrow(/GROUP_ACQUISITION_RECORD_IMMUTABLE/);
    await expect(h.db.query("UPDATE group_acquisition_lines SET book_amount=1 WHERE measurement_id=$1", [m.id])).rejects.toThrow(/GROUP_ACQUISITION_RECORD_IMMUTABLE/);
    // One approved acquisition record per investee (Batch 1 constraint) and one non-withdrawn measurement per record.
    const dup = await f.c.req('POST', `/groups/${f.g}/acquisition-measurements`, { acquisition_record_id: (await h.q<{ id: string }>('SELECT acquisition_record_id id FROM group_acquisition_measurements WHERE id=$1', [m.id]))[0]!.id, parent_percentage: '80', investment_group_account_id: f.acc['inv'],
      investment_carrying_amount: '900.00', evidence_reference: 'dup', lines: [{ kind: 'equity', group_account_id: f.acc['cap'], book_amount: '900.00' }] });
    expect(dup.status).toBe(409);
    // Concurrent approval of one draft: exactly one succeeds.
    const f3 = await structure('integ3'); await f3.step.policy(); await f3.step.tax();
    const draft = await f3.step.measurement(await f3.step.record());
    const race = await Promise.all([0, 1].map(() => f3.step.approveMeasurement(draft)));
    expect(race.map((x) => x.status).sort()).toEqual([200, 409]);
    // Equity lines that do not add up to the acquired book equity are refused at approval.
    const f2 = await structure('integ2'); await f2.step.policy(); await f2.step.tax();
    const bad = await f2.step.measurement(await f2.step.record(), { lines: [{ kind: 'equity', group_account_id: f2.acc['cap'], book_amount: '400.00' }] });
    const r = await f2.step.approveMeasurement(bad);
    expect([r.status, r.json.details?.blockers]).toEqual([409, ['EQUITY_LINES_MISMATCH']]);
    // Capture, then apply twice at once.
    const cap = await f.capture('26');
    expect(cap.status, JSON.stringify(cap.json)).toBe(201);
    const x = (await f.c.req('GET', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results`)).json.results[0];
    const both = await Promise.all([0, 1].map(() => f.c.req('POST', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results/${x.id}/apply`, { version: x.version, reason: 'concurrent' })));
    expect(both.map((b) => b.status).sort()).toEqual([200, 409]);
    expect((await h.q('SELECT COUNT(*)::int n FROM group_adjustment_journals WHERE run_id=$1', [cap.json.id]))[0]!.n).toBe(1);
    await expect(h.db.query("UPDATE group_run_acquisition_results SET nci_close=1 WHERE id=$1", [x.id])).rejects.toThrow(/GROUP_ACQUISITION_RESULT_IMMUTABLE/);
    await expect(h.db.query('DELETE FROM group_run_acquisition_results WHERE id=$1', [x.id])).rejects.toThrow(/GROUP_ACQUISITION_RESULT_IMMUTABLE/);
    // A change after capture (tax role mapping) makes the run drift: the next capture sees it, and apply of a stale result is refused.
    const cap2 = await f.capture('26');
    expect(cap2.status).toBe(201);
    const y = (await f.c.req('GET', `/groups/${f.g}/runs/${cap2.json.id}/acquisition-results`)).json.results[0];
    await f.ok(f.c.req('PUT', `/groups/${f.g}/consolidation-roles/goodwill`, { group_account_id: f.acc['dta'] }));
    const stale = await f.c.req('POST', `/groups/${f.g}/runs/${cap2.json.id}/acquisition-results/${y.id}/apply`, { version: y.version, reason: 'stale' });
    expect([stale.status, stale.json.code]).toEqual([409, 'GROUP_ACQUISITION_RESULT_STALE']);
  }, 120_000);

  it('two-period rollforward: balanced journals each year, cumulative (not duplicated) balances, partial results block statements and flag CSV, approved runs stay partial', async () => {
    const f = await structure('roll');
    const { m } = await full(f);
    const cap1 = (await f.capture('26')).json.id as string;
    const x1 = (await f.c.req('GET', `/groups/${f.g}/runs/${cap1}/acquisition-results`)).json.results[0];
    await f.ok(f.c.req('POST', `/groups/${f.g}/runs/${cap1}/acquisition-results/${x1.id}/apply`, { version: x1.version, reason: 'r' }));
    // Statements stay blocked on a draft run with an applied result, and again after approval.
    for (const path of ['statements/cash-flow', 'statements/equity']) expect((await f.c.req('GET', `/groups/${f.g}/runs/${cap1}/${path}`)).json).toMatchObject({ status: 'blocked', blockers: expect.arrayContaining(['GROUP_ACQUISITION_PARTIAL_CONSOLIDATION']) });
    await f.ok(f.c.req('POST', `/groups/${f.g}/runs/${cap1}/approve`, { version: 1, note: 'ok' }));
    const csv1 = await f.c.req('GET', `/groups/${f.g}/runs/${cap1}/export.csv`);
    expect((csv1 as unknown as { text: string }).text).toMatch(/PARTIAL CONSOLIDATION/);
    for (const path of ['statements/cash-flow', 'statements/equity']) expect((await f.c.req('GET', `/groups/${f.g}/runs/${cap1}/${path}`)).json.status).toBe('blocked');
    expect((await f.c.req('GET', `/groups/${f.g}/runs/${cap1}/report`)).json.consolidation).toMatchObject({ ready_for_final_accountant_review: false, status: 'partial_consolidation_batch_2a' });
    const journalsBefore = await h.q("SELECT j.id, md5(string_agg(l.group_account_id||':'||l.debit||':'||l.credit, '|' ORDER BY l.id)) h FROM group_adjustment_journals j JOIN group_adjustment_lines l ON l.journal_id=j.id WHERE j.run_id=$1 GROUP BY j.id", [cap1]);
    // Year 2.
    await f.step.input(m.id, '27');
    const cap2 = (await f.capture('27')).json.id as string;
    const x2 = (await f.c.req('GET', `/groups/${f.g}/runs/${cap2}/acquisition-results`)).json.results[0];
    await f.ok(f.c.req('POST', `/groups/${f.g}/runs/${cap2}/acquisition-results/${x2.id}/apply`, { version: x2.version, reason: 'r2' }));
    for (const run of [cap1, cap2]) {
      const t = (await h.q<{ d: string; c: string; n: number }>("SELECT SUM(l.debit)::text d, SUM(l.credit)::text c, COUNT(*)::int n FROM group_adjustment_journals j JOIN group_adjustment_lines l ON l.journal_id=j.id WHERE j.run_id=$1 AND j.category='acquisition_adjustment'", [run]))[0]!;
      expect(t.n).toBeGreaterThan(0); expect(t.d).toBe(t.c);
    }
    // Prior-year effects are not repeated: goodwill and NCI are cumulative balances, not summed across years.
    const rep2 = (await f.c.req('GET', `/groups/${f.g}/runs/${cap2}/report`)).json;
    const bal = (code: string) => rep2.accounts.find((a: { code: string }) => a.code === code).adjusted;
    expect([bal('G-GW'), bal('G-NCI'), bal('G-DTL')]).toEqual(['116.00', '224.80', '16.00']);
    // The approved year-1 journals did not change.
    expect(await h.q("SELECT j.id, md5(string_agg(l.group_account_id||':'||l.debit||':'||l.credit, '|' ORDER BY l.id)) h FROM group_adjustment_journals j JOIN group_adjustment_lines l ON l.journal_id=j.id WHERE j.run_id=$1 GROUP BY j.id", [cap1])).toEqual(journalsBefore);
    // Comparative against a prior run containing partial results is blocked.
    await f.ok(f.c.req('POST', `/groups/${f.g}/runs/${cap2}/approve`, { version: 1, note: 'ok' }));
    const cmp = await f.c.req('GET', `/groups/${f.g}/runs/${cap2}/statements/comparative?prior_run_id=${cap1}`);
    expect(cmp.json).toMatchObject({ status: 'blocked', blockers: ['GROUP_ACQUISITION_PARTIAL_CONSOLIDATION'] });
  }, 180_000);

  it('direct SQL: approval/withdrawal transitions cannot alter captured results, and a withdrawn measurement cannot be applied (revalidation)', async () => {
    const f = await structure('trans');
    const { m } = await full(f);
    const cap = (await f.capture('26')).json.id as string;
    const x = (await f.c.req('GET', `/groups/${f.g}/runs/${cap}/acquisition-results`)).json.results[0];
    const snap = async () => (await h.q("SELECT result_hash, goodwill_carrying::text g, nci_close::text n, status FROM group_run_acquisition_results WHERE id=$1", [x.id]))[0]!;
    const before = await snap();
    // Illegal transitions straight in SQL.
    for (const q of ["UPDATE group_acquisition_measurements SET status='draft' WHERE id=$1", "UPDATE group_acquisition_measurements SET rule_set='smes_2015' WHERE id=$1", "UPDATE group_acquisition_measurements SET nci_basis='fair_value' WHERE id=$1"])
      await expect(h.db.query(q, [m.id])).rejects.toThrow(/GROUP_ACQUISITION_RECORD_IMMUTABLE/);
    // Withdraw through the API: the stored result is unchanged, but the live recompute no longer includes it, so apply is refused.
    await f.ok(f.c.req('POST', `/groups/${f.g}/acquisition-measurements/${m.id}/withdraw`, { version: (await h.q<{ version: number }>('SELECT version FROM group_acquisition_measurements WHERE id=$1', [m.id]))[0]!.version, reason: 'withdrawn after capture' }));
    expect(await snap()).toEqual(before);
    const ap = await f.c.req('POST', `/groups/${f.g}/runs/${cap}/acquisition-results/${x.id}/apply`, { version: x.version, reason: 'should fail' });
    expect(ap.status).toBe(409);
    expect((await h.q('SELECT COUNT(*)::int n FROM group_adjustment_journals WHERE run_id=$1', [cap]))[0]!.n).toBe(0);
    // Withdrawn is final; applied-result status cannot be rewound.
    await expect(h.db.query("UPDATE group_acquisition_measurements SET status='approved' WHERE id=$1", [m.id])).rejects.toThrow(/GROUP_ACQUISITION_RECORD_IMMUTABLE/);
    const g2 = await structure('trans2'); const { m: m2 } = await full(g2);
    const cap2 = (await g2.capture('26')).json.id as string;
    const y = (await g2.c.req('GET', `/groups/${g2.g}/runs/${cap2}/acquisition-results`)).json.results[0];
    await g2.ok(g2.c.req('POST', `/groups/${g2.g}/runs/${cap2}/acquisition-results/${y.id}/apply`, { version: y.version, reason: 'r' }));
    await expect(h.db.query("UPDATE group_run_acquisition_results SET status='proposed' WHERE id=$1", [y.id])).rejects.toThrow(/GROUP_ACQUISITION_RESULT_IMMUTABLE/);
    await expect(h.db.query("UPDATE group_run_acquisition_results SET result_hash='x' WHERE id=$1", [y.id])).rejects.toThrow(/GROUP_ACQUISITION_RESULT_IMMUTABLE/);
    expect(m2.id).toBeTruthy();
  }, 180_000);

  it('permissions and tenant isolation: capability checks, hidden companies and non-members', async () => {
    const f = await structure('perm');
    await full(f);
    const cap = await f.capture('26');
    const x = (await f.c.req('GET', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results`)).json.results[0];
    const viewer = await h.user('perm-viewer');
    const add = (caps: string[]) => f.c.req('POST', `/groups/${f.g}/members`, { email: viewer.email, capabilities: caps });
    expect((await add(['group.view'])).status).toBe(201);
    await h.member(f.P.id, viewer.id, ['accounting.view']); await h.member(f.S.id, viewer.id, ['accounting.view']);
    await viewer.client.login();
    expect((await viewer.client.req('GET', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results`)).status).toBe(200);
    const denied = await viewer.client.req('POST', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results/${x.id}/apply`, { version: x.version, reason: 'no' });
    expect([denied.status, denied.json.code]).toEqual([403, 'GROUP_FORBIDDEN']);
    for (const [method, url, body] of [['PUT', `/groups/${f.g}/consolidation-roles/goodwill`, { group_account_id: f.acc['gw'] }], ['POST', `/groups/${f.g}/tax-settings`, { group_company_id: f.gs, effective_from: '2030-01-01', deferred_tax_applicable: true, tax_rate: '5', evidence_reference: 'x' }]] as const)
      expect((await viewer.client.req(method, url, body)).status, url).toBe(403);
    // Revoking access to the subsidiary hides its measurements and blocks the run endpoints.
    expect((await viewer.client.req('GET', `/groups/${f.g}/acquisition-accounting`)).json.measurements).toHaveLength(1);
    await h.q('UPDATE memberships SET is_active=FALSE WHERE user_id=$1 AND company_id=$2', [viewer.id, f.S.id]);
    expect((await viewer.client.req('GET', `/groups/${f.g}/acquisition-accounting`)).json.measurements).toHaveLength(0);
    const revoked = await viewer.client.req('GET', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results`);
    expect([revoked.status, revoked.json.code]).toEqual([403, 'GROUP_COMPANY_ACCESS_DENIED']);
    // Elimination decide without adjustment approve is not enough to apply.
    const mgr = await h.user('perm-mgr');
    expect((await f.c.req('POST', `/groups/${f.g}/members`, { email: mgr.email, capabilities: ['group.view', 'group.elimination.decide'] })).status).toBe(201);
    await h.member(f.P.id, mgr.id, ['accounting.view']); await h.member(f.S.id, mgr.id, ['accounting.view']); await mgr.client.login();
    expect((await mgr.client.req('POST', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results/${x.id}/apply`, { version: x.version, reason: 'no' })).json.code).toBe('GROUP_FORBIDDEN');
    // A stranger sees nothing about the group.
    const stranger = await h.user('perm-stranger'); await stranger.client.login();
    for (const url of [`/groups/${f.g}/acquisition-accounting`, `/groups/${f.g}/runs/${cap.json.id}/acquisition-results`]) expect((await stranger.client.req('GET', url)).json.code, url).toBe('GROUP_NOT_FOUND');
  }, 120_000);

  it('historical approved runs and groups without measurements are unchanged: no acquisition rows, no consolidation key, identical stored data', async () => {
    const f = await structure('hist', { pct: '100' });
    // 100% subsidiary without any measurement: Batch 1 behaviour (aggregation).
    expect(codes(await f.readiness('26'))).toEqual([]);
    const cap = await f.capture('26');
    expect(cap.status, JSON.stringify(cap.json)).toBe(201);
    expect((await f.c.req('POST', `/groups/${f.g}/runs/${cap.json.id}/approve`, { version: 1, note: 'legacy' })).status).toBe(200);
    const snap = async () => ({
      rep: (await f.c.req('GET', `/groups/${f.g}/runs/${cap.json.id}/report`)).json,
      rows: await h.q("SELECT md5(string_agg(t, '|' ORDER BY t)) h FROM (SELECT row_to_json(x)::text t FROM group_runs x WHERE id=$1 UNION ALL SELECT row_to_json(x)::text FROM group_run_balances x WHERE run_id=$1 UNION ALL SELECT row_to_json(x)::text FROM group_run_statements x WHERE run_id=$1 UNION ALL SELECT row_to_json(x)::text FROM group_run_companies x WHERE run_id=$1) q", [cap.json.id]),
    });
    const before = await snap();
    expect(before.rep.consolidation).toBeUndefined();
    expect((await f.c.req('GET', `/groups/${f.g}/runs/${cap.json.id}/acquisition-results`)).json.results).toEqual([]);
    expect((await h.q('SELECT COUNT(*)::int n FROM group_run_acquisition_results WHERE run_id=$1', [cap.json.id]))[0]!.n).toBe(0);
    // Configure Batch 2A afterwards: the approved run does not move.
    await f.step.policy(); await f.step.tax(); await f.step.roles();
    expect(await snap()).toEqual(before);
    // An approved legacy-schema policy that existed before stays readable and untouched (no migration of historical rows).
    expect((await h.q('SELECT COUNT(*)::int n FROM group_accounting_policy_versions WHERE group_id=$1', [f.g]))[0]!.n).toBe(1);
  }, 120_000);
});
