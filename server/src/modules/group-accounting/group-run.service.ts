import { Pool, PoolClient } from 'pg';
import { fingerprint } from '../annual-closing/annual-package.service';
import { RelatedPartyService } from '../related-parties/related-party.service';
import { cents, money } from '../accounting/cutover-supplements';
import { GroupAccess, GroupCapability, gErr, tx } from './group.access';
import { buildReport, snapshotBalanced } from './group-report';
import { GroupEliminationService, ELIMINATION_COVERAGE } from './group-elimination.service';
import { EvalResult, GroupAcquisitionService, OUTSTANDING_TREATMENTS } from './group-acquisition.service';
import { CompanyStatements, SourceDriftError, captureCompanyStatements, statementInputFingerprint } from './group-statements';

type Runner = Pick<Pool | PoolClient, 'query'>;
export type Blocker = { code: string; company_id?: string; company_name?: string; account_code?: string; detail?: string; ownership_percentage?: string; missing?: string[] };
/** A subsidiary held at exactly 100% needs no non-controlling interest; anything else cannot be consolidated yet (Batch 2). */
const FULL_OWNERSHIP = /^100(?:\.0+)?$/;
const ADJ_CATEGORIES = ['intercompany_balance', 'intercompany_revenue_expense', 'intercompany_dividend', 'intercompany_loan', 'unrealized_profit', 'reclassification', 'other'];
export const ADJUSTMENT_CATEGORIES = ADJ_CATEGORIES;

type Inputs = {
  blockers: Blocker[];
  perimeter: Record<string, unknown>;
  companies: Array<{ company_id: string; group_company_id: string; role: 'parent' | 'subsidiary'; ownership_percentage: string | null; control_assessment: unknown; fiscal_year_id: string; company_name: string; company_name_ar: string | null; accounting_framework: string; functional_currency: string; journal_count: number; company_fingerprint: string }>;
  accounts: Array<{ group_account_id: string; code: string; name_en: string; name_ar: string; account_type: string; statement_category: string }>;
  balances: Array<{ company_id: string; company_account_id: string; code: string; name: string; name_ar: string | null; account_type: string; statement_category: string; debit: string; credit: string; group_account_id: string }>;
  source_fingerprint: string;
  config_fingerprint: string;
  acquisition_results?: EvalResult[];
};

class StaleApprovalSnapshot extends Error {}
export class GroupRunService {
  readonly access: GroupAccess;
  constructor(private readonly db: Pool) { this.access = new GroupAccess(db); }

  // ------------------------------------------------------------------ perimeter + readiness (pure read, one consistent snapshot)
  async compute(r: Runner, groupId: string, start: string, end: string): Promise<Inputs> {
    const blockers: Blocker[] = [];
    const gcs = (await r.query<{ id: string; company_id: string; is_parent: boolean; name: string; name_ar: string | null }>(
      'SELECT gc.id, gc.company_id, gc.is_parent, c.name, c.name_ar FROM group_companies gc JOIN companies c ON c.id=gc.company_id WHERE gc.group_id=$1 AND gc.is_active ORDER BY gc.company_id', [groupId])).rows;
    const byId = new Map(gcs.map((g) => [g.id, g]));
    const parent = gcs.find((g) => g.is_parent);
    if (!parent) blockers.push({ code: 'NO_PARENT_COMPANY' });
    // One ownership source of truth per group. The interests model (partial / indirect / multi-holder ownership) has no run engine yet: fail closed, on every path that calls compute().
    const source = (await r.query<{ ownership_source: string }>('SELECT ownership_source FROM investment_groups WHERE id=$1', [groupId])).rows[0]?.ownership_source ?? 'legacy';
    if (source !== 'legacy') {
      return { blockers: [{ code: 'OWNERSHIP_INTERESTS_RUN_NOT_SUPPORTED', detail: 'consolidation_engine_pending' }], perimeter: {}, companies: [], accounts: [], balances: [], source_fingerprint: '', config_fingerprint: '' };
    }
    const hasPolicy = (await r.query("SELECT 1 FROM group_accounting_policy_versions WHERE group_id=$1 AND status='approved' AND effective_from <= $2::date AND (effective_to IS NULL OR effective_to >= $2::date) LIMIT 1", [groupId, end])).rows.length > 0;
    const acquired = new Set((await r.query<{ id: string }>("SELECT investee_group_company_id id FROM group_acquisition_records WHERE group_id=$1 AND status='approved'", [groupId])).rows.map((x) => x.id));
    // Batch 2A: a part-owned subsidiary is admitted only when an approved acquisition MEASUREMENT exists; the engine then re-proves every input (ownership, policy, opening continuity, tax, roles).
    const measured = new Set((await r.query<{ id: string }>(
      "SELECT a.investee_group_company_id id FROM group_acquisition_measurements m JOIN group_acquisition_records a ON a.id=m.acquisition_record_id WHERE m.group_id=$1 AND m.status='approved' AND a.status='approved'", [groupId])).rows.map((x) => x.id));
    const invs = (await r.query<{ id: string; investor: string; investee: string; classification: string; pct: string; from: string; to: string | null; a_id: string | null; reason: string | null }>(
      `SELECT id, investor_group_company_id investor, investee_group_company_id investee, classification, ownership_percentage::text pct, effective_from::text "from", effective_to::text "to", control_assessment_id a_id, exclusion_reason reason
         FROM group_investments WHERE group_id=$1 ORDER BY effective_from, id`, [groupId])).rows;
    const assessments = new Map((await r.query<{ id: string; conclusion: string; effective_from: string; effective_to: string | null; basis: string; evidence_reference: string; approved_at: string }>(
      "SELECT id, conclusion, effective_from::text, effective_to::text, basis, evidence_reference, approved_at::text FROM group_control_assessments WHERE group_id=$1 AND status='approved'", [groupId])).rows.map((a) => [a.id, a]));
    const covers = (i: { from: string; to: string | null }, d: string) => i.from <= d && (i.to === null || i.to >= d);

    const roleOf = new Map<string, 'parent' | 'subsidiary'>();
    if (parent) roleOf.set(parent.id, 'parent');
    // Subsidiaries are admitted only through an approved control assessment AND an investor already inside the perimeter (parent first).
    for (let grew = true; grew;) {
      grew = false;
      for (const i of invs) if (i.classification === 'subsidiary' && covers(i, end) && roleOf.has(i.investor) && !roleOf.has(i.investee) && byId.has(i.investee)) { roleOf.set(i.investee, 'subsidiary'); grew = true; }
    }
    const notAggregated: unknown[] = [];
    for (const g of gcs) {
      if (g.is_parent) continue;
      const overlapping = invs.filter((i) => i.investee === g.id && i.from <= end && (i.to === null || i.to >= start));
      const cur = overlapping.find((i) => covers(i, end));
      const co = { company_id: g.company_id, company_name: g.name };
      if (!cur) { blockers.push({ code: 'UNCLASSIFIED_ENTITY', ...co }); continue; }
      if (overlapping.length > 1 || cur.from > start || (cur.to !== null && cur.to < end)) blockers.push({ code: 'MID_PERIOD_STRUCTURE_CHANGE', ...co, detail: 'acquisition_or_disposal_accounting_not_supported' });
      if (cur.classification === 'subsidiary' && !roleOf.has(g.id)) blockers.push({ code: 'SUBSIDIARY_CHAIN_BROKEN', ...co });
      if (cur.classification === 'subsidiary' && !FULL_OWNERSHIP.test(cur.pct) && !measured.has(g.id)) {
        // Aggregating a part-owned subsidiary at 100% would overstate the group's share. Not a standalone fix: it stays blocked until the consolidation engine (NCI, acquisition accounting) exists.
        blockers.push({ code: 'SUBSIDIARY_PARTIAL_OWNERSHIP_UNSUPPORTED', ...co, ownership_percentage: cur.pct,
          missing: [...(hasPolicy ? [] : ['approved_accounting_policy']), ...(acquired.has(g.id) ? [] : ['approved_acquisition_record']), 'approved_acquisition_measurement'] });
      }
      if (cur.classification !== 'subsidiary') notAggregated.push({ ...co, classification: cur.classification, ownership_percentage: cur.pct, exclusion_reason: cur.reason, control_assessment: cur.a_id ? assessments.get(cur.a_id) ?? null : null });
      if (cur.classification !== 'excluded' && cur.a_id && !assessments.has(cur.a_id)) blockers.push({ code: 'ASSESSMENT_NOT_APPROVED', ...co });
    }

    const included = gcs.filter((g) => roleOf.has(g.id));
    const companies: Inputs['companies'] = [];
    const balances: Inputs['balances'] = [];
    const accounts = (await r.query<Inputs['accounts'][number]>(
      'SELECT id group_account_id, code, name_en, name_ar, account_type, statement_category FROM group_accounts WHERE group_id=$1 ORDER BY code', [groupId])).rows;
    const activeGroupAccount = new Set((await r.query<{ id: string }>('SELECT id FROM group_accounts WHERE group_id=$1 AND is_active', [groupId])).rows.map((x) => x.id));
    const mappingsUsed: unknown[] = [];

    for (const g of included) {
      const co = { company_id: g.company_id, company_name: g.name };
      const fy = (await r.query<{ id: string; status: string }>('SELECT id,status FROM fiscal_years WHERE company_id=$1 AND start_date=$2 AND end_date=$3', [g.company_id, start, end])).rows[0];
      if (!fy) { blockers.push({ code: 'NO_ALIGNED_FISCAL_YEAR', ...co }); continue; }
      if (fy.status !== 'closed') { blockers.push({ code: 'FISCAL_YEAR_NOT_CLOSED', ...co }); continue; }
      const prof = (await r.query<{ accounting_framework: string; functional_currency: string; reporting_currency: string }>(
        `SELECT accounting_framework, functional_currency, reporting_currency FROM company_accounting_profiles WHERE company_id=$1 AND workflow_status='approved' AND effective_from<=$2::date AND (effective_to IS NULL OR effective_to>=$2::date) ORDER BY version_no DESC LIMIT 1`, [g.company_id, end])).rows[0];
      if (!prof) { blockers.push({ code: 'ACCOUNTING_PROFILE_MISSING', ...co }); continue; }
      if (prof.functional_currency !== 'SAR' || prof.reporting_currency !== 'SAR') blockers.push({ code: 'CURRENCY_NOT_SAR', ...co });
      const tb = (await r.query<{ id: string; code: string; name: string; name_ar: string | null; account_type: string; statement_category: string; debit: string; credit: string; gid: string | null }>(
        `SELECT a.id, a.code, a.name, a.name_ar, a.account_type, a.statement_category, SUM(l.debit)::text debit, SUM(l.credit)::text credit, m.group_account_id gid
           FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id AND j.status='posted' AND j.fiscal_year_id=$2
           JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
           LEFT JOIN group_account_mappings m ON m.company_account_id=a.id AND m.group_company_id=$3
          WHERE l.company_id=$1 GROUP BY a.id, m.group_account_id ORDER BY a.code, a.id`, [g.company_id, fy.id, g.id])).rows;
      const journals = Number((await r.query<{ n: string }>("SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1 AND fiscal_year_id=$2 AND status='posted'", [g.company_id, fy.id])).rows[0]!.n);
      let dr = 0n, cr = 0n;
      for (const row of tb) {
        dr += cents(row.debit); cr += cents(row.credit);
        if (row.statement_category === 'unmapped') { blockers.push({ code: 'UNCLASSIFIED_ACCOUNT', ...co, account_code: row.code }); continue; }
        if (!row.gid) { blockers.push({ code: 'UNMAPPED_ACCOUNT', ...co, account_code: row.code }); continue; }
        if (!activeGroupAccount.has(row.gid)) { blockers.push({ code: 'GROUP_ACCOUNT_INACTIVE', ...co, account_code: row.code }); continue; }
        mappingsUsed.push([g.company_id, row.id, row.gid]);
        balances.push({ company_id: g.company_id, company_account_id: row.id, code: row.code, name: row.name, name_ar: row.name_ar, account_type: row.account_type, statement_category: row.statement_category, debit: row.debit, credit: row.credit, group_account_id: row.gid });
      }
      if (dr !== cr) blockers.push({ code: 'COMPANY_TRIAL_BALANCE_UNBALANCED', ...co });
      const inv = invs.find((i) => i.investee === g.id && covers(i, end));
      companies.push({
        company_id: g.company_id, group_company_id: g.id, role: roleOf.get(g.id)!, ownership_percentage: inv?.pct ?? null,
        control_assessment: inv?.a_id ? assessments.get(inv.a_id) ?? null : null, fiscal_year_id: fy.id, company_name: g.name, company_name_ar: g.name_ar,
        accounting_framework: prof.accounting_framework, functional_currency: prof.functional_currency, journal_count: journals,
        company_fingerprint: fingerprint({ fy: fy.id, journals, tb: tb.map((x) => [x.id, x.code, x.account_type, x.statement_category, x.debit, x.credit]) }),
      });
    }
    if (new Set(companies.map((c) => c.accounting_framework)).size > 1) blockers.push({ code: 'ACCOUNTING_POLICY_MISMATCH', detail: 'accounting_frameworks_differ' });

    const perimeter = {
      parent_company_id: parent?.company_id ?? null,
      included: companies.map((c) => ({ company_id: c.company_id, role: c.role, ownership_percentage: c.ownership_percentage, control_assessment: c.control_assessment })),
      not_aggregated: notAggregated,
    };
    const source_fingerprint = fingerprint(companies.map((c) => [c.company_id, c.company_fingerprint]));
    // Acquisition accounting (Batch 2A). Without any approved measurement nothing is added anywhere, so fingerprints of runs without it are byte-identical to before.
    const acq = await new GroupAcquisitionService(this.db).evaluate(r, { groupId, start, end, parentGroupCompanyId: parent?.id ?? null,
      companies: companies.map((c) => ({ company_id: c.company_id, group_company_id: c.group_company_id, company_name: c.company_name })), accounts, balances, activeAccounts: activeGroupAccount,
      investments: invs.map((i) => ({ investor: i.investor, investee: i.investee, classification: i.classification, pct: i.pct, from: i.from, to: i.to })) });
    blockers.push(...acq.blockers);
    const config_fingerprint = fingerprint({ perimeter, accounts, mappingsUsed, policies: companies.map((c) => [c.company_id, c.accounting_framework, c.functional_currency]), ...(acq.fingerprintPart ? { acquisition: acq.fingerprintPart } : {}) });
    return { blockers, perimeter, companies, accounts, balances, source_fingerprint, config_fingerprint, acquisition_results: acq.results };
  }

  async readiness(user: string, groupId: string, start: string, end: string) {
    await this.access.requireGroupAndAllCompanies(user, groupId, 'group.view');
    const c = await this.db.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const i = await this.compute(c, groupId, start, end);
      return { period_start: start, period_end: end, ready: i.blockers.length === 0, blockers: i.blockers, perimeter: i.perimeter, source_fingerprint: i.source_fingerprint };
    } finally { await c.query('ROLLBACK').catch(() => undefined); c.release(); }
  }

  /** Informational intercompany comparison taken from the related-party module; NOT a ledger reconciliation. */
  private async intercompany(user: string, companyIds: string[], asOf: string) {
    const pairs: unknown[] = [];
    const svc = new RelatedPartyService(this.db);
    const parties = (await this.db.query<{ id: string; company_id: string; linked_company_id: string }>(
      'SELECT id, company_id, linked_company_id FROM related_parties WHERE is_active AND company_id = ANY($1::uuid[]) AND linked_company_id = ANY($1::uuid[]) ORDER BY company_id, linked_company_id', [companyIds])).rows;
    for (const p of parties) {
      try { pairs.push({ company_id: p.company_id, counterpart_company_id: p.linked_company_id, status: 'captured', result: await svc.reconciliation(p.company_id, user, p.id, asOf) }); }
      catch (e) { pairs.push({ company_id: p.company_id, counterpart_company_id: p.linked_company_id, status: 'unavailable', code: (e as { code?: string }).code ?? 'ERROR' }); }
    }
    return { as_of: asOf, informational_only: true, ledger_reconciliation_claimed: false, source: 'related_party_records', pairs };
  }

  // ------------------------------------------------------------------ capture
  async capture(user: string, groupId: string, start: string, end: string) {
    await this.access.requireGroupAndAllCompanies(user, groupId, 'group.run.create');
    const pre = await this.readiness(user, groupId, start, end);
    if (!pre.ready) throw gErr(409, 'GROUP_RUN_BLOCKED', 'The group run is blocked', { blockers: pre.blockers });
    const ids = (pre.perimeter as { included: Array<{ company_id: string }> }).included.map((x) => x.company_id);
    const elim = new GroupEliminationService(this.db);
    if (await elim.hasIntercompanyParties(this.db, ids)) await this.access.requireCompanyCapability(user, ids, 'related_party.view');
    const intercompany = await this.intercompany(user, ids, end);
    const snap = await this.compute(this.db, groupId, start, end);
    let statements: CompanyStatements[];
    try { statements = await captureCompanyStatements(this.db, snap.companies.map((k) => ({ company_id: k.company_id, fiscal_year_id: k.fiscal_year_id }))); }
    catch (e) { if (e instanceof SourceDriftError) throw gErr(409, 'GROUP_RUN_SOURCE_DRIFT', 'Company ledgers changed while the run was captured; try again'); throw e; }
    return tx(this.db, async (c) => {
      await this.access.requireGroupAndAllCompanies(user, groupId, 'group.run.create', c);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`group:${groupId}`]);
      if ((await c.query<{ status: string }>('SELECT status FROM investment_groups WHERE id=$1', [groupId])).rows[0]?.status !== 'active') throw gErr(409, 'GROUP_ARCHIVED', 'The group is archived');
      const i = await this.compute(c, groupId, start, end);
      if (i.blockers.length) throw gErr(409, 'GROUP_RUN_BLOCKED', 'The group run is blocked', { blockers: i.blockers });
      // Every persisted input must come from the same state: the snapshot transaction must see exactly what the statements were built from.
      if (i.source_fingerprint !== snap.source_fingerprint || i.config_fingerprint !== snap.config_fingerprint) throw gErr(409, 'GROUP_RUN_SOURCE_DRIFT', 'Company ledgers or settings changed while the run was captured; try again');
      for (const st of statements) {
        const co = i.companies.find((k) => k.company_id === st.company_id);
        if (!co || st.inputs_fingerprint !== await statementInputFingerprint(c, co.company_id, co.fiscal_year_id)) throw gErr(409, 'GROUP_RUN_SOURCE_DRIFT', 'Company ledgers changed while the run was captured; try again');
      }
      const no = Number((await c.query<{ n: string }>('SELECT (COALESCE(MAX(run_no),0)+1)::text n FROM group_runs WHERE group_id=$1 AND period_start=$2 AND period_end=$3', [groupId, start, end])).rows[0]!.n);
      const run = (await c.query<{ id: string }>(
        `INSERT INTO group_runs(group_id,period_start,period_end,run_no,source_fingerprint,config_fingerprint,perimeter,intercompany,captured_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [groupId, start, end, no, i.source_fingerprint, i.config_fingerprint, JSON.stringify(i.perimeter), JSON.stringify(intercompany), user])).rows[0]!;
      for (const a of i.accounts) await c.query('INSERT INTO group_run_accounts(run_id,group_account_id,code,name_en,name_ar,account_type,statement_category) VALUES($1,$2,$3,$4,$5,$6,$7)', [run.id, a.group_account_id, a.code, a.name_en, a.name_ar, a.account_type, a.statement_category]);
      for (const k of i.companies) await c.query(
        'INSERT INTO group_run_companies(run_id,company_id,role,ownership_percentage,control_assessment,fiscal_year_id,company_name,company_name_ar,accounting_framework,functional_currency,journal_count,company_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [run.id, k.company_id, k.role, k.ownership_percentage, k.control_assessment ? JSON.stringify(k.control_assessment) : null, k.fiscal_year_id, k.company_name, k.company_name_ar, k.accounting_framework, k.functional_currency, k.journal_count, k.company_fingerprint]);
      for (const b of i.balances) await c.query('INSERT INTO group_run_balances(run_id,company_id,company_account_id,code,name,name_ar,account_type,statement_category,debit,credit,group_account_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [run.id, b.company_id, b.company_account_id, b.code, b.name, b.name_ar, b.account_type, b.statement_category, b.debit, b.credit, b.group_account_id]);
      await c.query('INSERT INTO group_run_statements(run_id,per_company,intercompany_period_transactions) VALUES($1,$2,$3)',
        [run.id, JSON.stringify(statements), await elim.periodTransactionCount(c, ids, start, end)]);
      if (i.acquisition_results?.length) await new GroupAcquisitionService(this.db).persist(c, groupId, run.id, i.acquisition_results);
      const proposals = await elim.generate(c, groupId, run.id, i.companies.map((k) => ({ company_id: k.company_id, group_company_id: k.group_company_id })), start, end, i.balances);
      await this.access.audit(c, groupId, user, 'group.run.captured', 'group_run', run.id, null, { acquisition_results: i.acquisition_results?.length ?? 0, run_no: no, period_start: start, period_end: end, source_fingerprint: i.source_fingerprint, config_fingerprint: i.config_fingerprint, companies: ids, elimination_proposals: proposals });
      return { id: run.id, run_no: no, status: 'draft', source_fingerprint: i.source_fingerprint, elimination_proposals: proposals };
    }, 'REPEATABLE READ');
  }

  // ------------------------------------------------------------------ run access: group capability + every company in the snapshot AND the current perimeter
  /** `lock` takes the run row FOR UPDATE: every writer of a draft run's adjustments/eliminations serializes with run approval and with each other (journal numbers, no draft added after approval). */
  async runAccess(user: string, groupId: string, runId: string, cap: GroupCapability, r: Runner = this.db, lock = false) {
    await this.access.requireGroup(user, groupId, cap, r);
    const run = (await r.query<{ id: string; status: string; version: number }>(`SELECT id,status,version FROM group_runs WHERE id=$1 AND group_id=$2${lock ? ' FOR UPDATE' : ''}`, [runId, groupId])).rows[0];
    if (!run) throw gErr(404, 'GROUP_RUN_NOT_FOUND', 'Run not found');
    const snap = (await r.query<{ company_id: string }>('SELECT company_id FROM group_run_companies WHERE run_id=$1', [runId])).rows.map((x) => x.company_id);
    await this.access.requireCompanies(user, [...snap, ...(await this.access.activeGroupCompanyIds(groupId, r))], r);
    return run;
  }

  async listRuns(user: string, groupId: string) {
    await this.access.requireGroupAndAllCompanies(user, groupId, 'group.view');
    return (await this.db.query(
      `SELECT id, period_start::text, period_end::text, run_no, status, captured_at, approved_at, version, source_fingerprint,
              (SELECT COUNT(*)::int FROM group_adjustment_journals j WHERE j.run_id=group_runs.id AND j.status='draft') draft_adjustments
         FROM group_runs WHERE group_id=$1 ORDER BY period_end DESC, run_no DESC`, [groupId])).rows;
  }

  async load(r: Runner, runId: string) {
    const run = (await r.query('SELECT id,group_id,period_start::text,period_end::text,run_no,status,source_fingerprint,config_fingerprint,perimeter,intercompany,captured_by,captured_at,approved_by,approved_at,approval_note,discard_reason,version FROM group_runs WHERE id=$1', [runId])).rows[0];
    const companies = (await r.query('SELECT company_id,role,ownership_percentage::text,control_assessment,fiscal_year_id,company_name,company_name_ar,accounting_framework,functional_currency,journal_count FROM group_run_companies WHERE run_id=$1 ORDER BY role DESC, company_name, company_id', [runId])).rows;
    const accounts = (await r.query('SELECT group_account_id,code,name_en,name_ar,account_type,statement_category FROM group_run_accounts WHERE run_id=$1 ORDER BY code', [runId])).rows;
    const balances = (await r.query('SELECT company_id,group_account_id,debit::text,credit::text FROM group_run_balances WHERE run_id=$1', [runId])).rows;
    const journals = (await r.query('SELECT id,journal_no,category,description,reason,evidence_reference,status,created_by,approved_by,approved_at,cancel_reason,version FROM group_adjustment_journals WHERE run_id=$1 ORDER BY journal_no', [runId])).rows;
    const lines = (await r.query('SELECT journal_id,group_account_id,debit::text,credit::text,memo,sequence FROM group_adjustment_lines WHERE run_id=$1 ORDER BY journal_id, sequence', [runId])).rows;
    return { run, companies, accounts, balances, journals, lines };
  }

  async getRun(user: string, groupId: string, runId: string) {
    await this.runAccess(user, groupId, runId, 'group.view');
    const d = await this.load(this.db, runId);
    return { ...d, journals: d.journals.map((j) => ({ ...j, lines: d.lines.filter((l) => l.journal_id === j.id) })) };
  }

  async report(user: string, groupId: string, runId: string, cap: GroupCapability = 'group.view') {
    await this.runAccess(user, groupId, runId, cap);
    const d = await this.load(this.db, runId);
    const approved = new Set(d.journals.filter((j) => j.status === 'approved').map((j) => j.id));
    const report = buildReport(d.accounts, d.companies, d.balances, d.lines.filter((l) => approved.has(l.journal_id)));
    const acq = await new GroupAcquisitionService(this.db).list(this.db, groupId, runId);
    const consolidation = acq.length === 0 ? {} : { consolidation: { status: 'partial_consolidation_batch_2a', ready_for_final_accountant_review: false, label: 'not_complete_consolidation',
      outstanding_treatments: OUTSTANDING_TREATMENTS, acquisition_results: acq.map((x) => ({ id: x.id, investee_group_company_id: x.investee_group_company_id, rule_set: x.rule_set, rule_set_version: x.rule_set_version, status: x.status, goodwill_carrying: x.goodwill_carrying, nci_closing: x.nci_close,
        summary: { acquisition: x.result.acquisition, period: x.result.period, closing: x.result.closing, contingent_consideration: x.result.contingent_consideration }, version: x.version })) } };
    return {
      ...consolidation,
      run: { id: d.run.id, period_start: d.run.period_start, period_end: d.run.period_end, run_no: d.run.run_no, status: d.run.status, source_fingerprint: d.run.source_fingerprint, approved_at: d.run.approved_at },
      pending_adjustments: d.journals.filter((j) => j.status === 'draft').length,
      perimeter: d.run.perimeter, intercompany: d.run.intercompany, intercompany_coverage: ELIMINATION_COVERAGE,
      eliminations: (await new GroupEliminationService(this.db).list(user, groupId, runId)).summary, ...report,
    };
  }

  /** CSV export of the adjusted statements. Re-verifies access to every company exactly like the on-screen report. */
  async exportCsv(user: string, groupId: string, runId: string): Promise<string> {
    const rep = await this.report(user, groupId, runId, 'group.report.export');
    const esc = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""');
    const rows: string[][] = [['PRELIMINARY GROUP AGGREGATION — NOT CONSOLIDATED FINANCIAL STATEMENTS — INTERNAL REVIEW ONLY'], ...('consolidation' in rep ? [['PARTIAL CONSOLIDATION (BATCH 2A) — NOT COMPLETE CONSOLIDATED FINANCIAL STATEMENTS — OUTSTANDING: ' + OUTSTANDING_TREATMENTS.join(', ')]] : []), [`Run ${rep.run.run_no}`, rep.run.period_start, rep.run.period_end, rep.run.status, rep.run.source_fingerprint],
      ['code', 'name_en', 'name_ar', 'category', ...rep.companies.map((c) => c.company_name), 'aggregated', 'adjustments', 'adjusted']];
    for (const a of rep.accounts) rows.push([a.code, a.name_en, a.name_ar, a.statement_category, ...rep.companies.map((c) => a.by_company[c.company_id] ?? '0.00'), a.aggregated, a.adjustments, a.adjusted]);
    await tx(this.db, async (c) => { await this.access.audit(c, groupId, user, 'group.run.exported', 'group_run', runId, null, { format: 'csv' }); });
    return `﻿${rows.map((r) => r.map((v) => `"${esc(String(v))}"`).join(',')).join('\r\n')}\r\n`;
  }

  // ------------------------------------------------------------------ adjustments
  async createAdjustment(user: string, groupId: string, runId: string, i: { category: string; description: string; reason: string; evidence: string; lines: Array<{ groupAccountId: string; debit: string; credit: string; memo: string | null }> }) {
    return tx(this.db, async (c) => {
      const run = await this.runAccess(user, groupId, runId, 'group.adjustment.create', c, true);
      if (run.status !== 'draft') throw gErr(409, 'GROUP_RUN_NOT_DRAFT', 'Adjustments can only be added to a draft run');
      if (!ADJ_CATEGORIES.includes(i.category)) throw gErr(400, 'GROUP_INVALID', 'Unknown adjustment category');
      const dr = i.lines.reduce((t, l) => t + cents(l.debit), 0n), cr = i.lines.reduce((t, l) => t + cents(l.credit), 0n);
      if (i.lines.length < 2 || dr !== cr || dr === 0n) throw gErr(400, 'GROUP_ADJUSTMENT_UNBALANCED', 'Adjustment must have at least two lines with equal debits and credits');
      const no = Number((await c.query<{ n: string }>('SELECT (COALESCE(MAX(journal_no),0)+1)::text n FROM group_adjustment_journals WHERE run_id=$1', [runId])).rows[0]!.n);
      const j = (await c.query<{ id: string }>('INSERT INTO group_adjustment_journals(group_id,run_id,journal_no,category,description,reason,evidence_reference,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [groupId, runId, no, i.category, i.description, i.reason, i.evidence, user])).rows[0]!;
      let seq = 1;
      for (const l of i.lines) {
        try { await c.query('INSERT INTO group_adjustment_lines(journal_id,run_id,group_account_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,$5,$6,$7)', [j.id, runId, l.groupAccountId, l.debit, l.credit, l.memo, seq++]); }
        catch (e) { if ((e as { code?: string }).code === '23503') throw gErr(400, 'GROUP_ADJUSTMENT_ACCOUNT_NOT_IN_RUN', 'Every line must use a group account captured in this run'); throw e; }
      }
      await this.access.audit(c, groupId, user, 'group.adjustment.created', 'group_adjustment_journal', j.id, null, { run_id: runId, journal_no: no, category: i.category, reason: i.reason, evidence_reference: i.evidence, total: money(dr) });
      return { id: j.id, journal_no: no, status: 'draft' };
    });
  }

  async decideAdjustment(user: string, groupId: string, runId: string, journalId: string, version: number, action: 'approve' | 'cancel', reason: string | null) {
    return tx(this.db, async (c) => {
      const run = await this.runAccess(user, groupId, runId, action === 'approve' ? 'group.adjustment.approve' : 'group.adjustment.create', c, true);
      if (run.status !== 'draft') throw gErr(409, 'GROUP_RUN_NOT_DRAFT', 'The run is no longer a draft');
      const j = (await c.query<{ status: string; version: number }>('SELECT status,version FROM group_adjustment_journals WHERE id=$1 AND run_id=$2 FOR UPDATE', [journalId, runId])).rows[0];
      if (!j) throw gErr(404, 'GROUP_ADJUSTMENT_NOT_FOUND', 'Adjustment not found');
      if (j.status !== 'draft' || j.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current draft adjustment can be changed');
      const sql = action === 'approve' ? "UPDATE group_adjustment_journals SET status='approved',approved_by=$2,approved_at=NOW(),version=version+1 WHERE id=$1 RETURNING id,status,version"
        : "UPDATE group_adjustment_journals SET status='cancelled',cancelled_by=$2,cancel_reason=$3,version=version+1 WHERE id=$1 RETURNING id,status,version";
      const row = (await c.query(sql, action === 'approve' ? [journalId, user] : [journalId, user, reason])).rows[0];
      await this.access.audit(c, groupId, user, `group.adjustment.${action === 'approve' ? 'approved' : 'cancelled'}`, 'group_adjustment_journal', journalId, { status: 'draft' }, { status: row.status }, reason);
      return row;
    });
  }

  // ------------------------------------------------------------------ acquisition accounting results (Batch 2A)
  async acquisitionResults(user: string, groupId: string, runId: string) {
    await this.runAccess(user, groupId, runId, 'group.view');
    return { outstanding_treatments: OUTSTANDING_TREATMENTS, ready_for_final_accountant_review: false, results: await new GroupAcquisitionService(this.db).list(this.db, groupId, runId) };
  }
  async applyAcquisition(user: string, groupId: string, runId: string, resultId: string, version: number, reason: string) {
    return new GroupAcquisitionService(this.db).apply(user, groupId, runId, resultId, version, reason, (c) => this.runAccess(user, groupId, runId, 'group.elimination.decide', c, true), async (c) => {
      const run = (await c.query<{ period_start: string; period_end: string }>('SELECT period_start::text, period_end::text FROM group_runs WHERE id=$1', [runId])).rows[0]!;
      // Recomputed on a fresh read-committed connection: the apply transaction holds the run lock, so every committed change is visible there.
      const live = await this.compute(this.db, groupId, run.period_start, run.period_end);
      return { blockers: live.blockers, acquisition_results: live.acquisition_results ?? [] };
    });
  }

  // ------------------------------------------------------------------ approval (internal review only)
  async approve(user: string, groupId: string, runId: string, version: number, note: string | null) {
    // The REPEATABLE READ snapshot is taken before the lock wait; when a writer committed in between, retry with a fresh snapshot (the lock is released on rollback, writers hold it only briefly).
    for (let attempt = 0; ; attempt++) {
      try { return await this.approveOnce(user, groupId, runId, version, note); } catch (e) {
        if (e instanceof StaleApprovalSnapshot && attempt < 4) continue;
        throw e instanceof StaleApprovalSnapshot ? gErr(409, 'GROUP_VERSION_CONFLICT', 'The run changed while it was being approved; retry') : e;
      }
    }
  }

  private async approveOnce(user: string, groupId: string, runId: string, version: number, note: string | null) {
    return tx(this.db, async (c) => {
      const pre = await this.runAccess(user, groupId, runId, 'group.run.approve', c);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`group:${groupId}`]);
      const run = (await c.query<{ status: string; version: number; period_start: string; period_end: string; source_fingerprint: string; config_fingerprint: string }>(
        'SELECT status,version,period_start::text,period_end::text,source_fingerprint,config_fingerprint FROM group_runs WHERE id=$1 FOR UPDATE', [runId])).rows[0]!;
      if (pre.status !== 'draft' || run.status !== 'draft' || run.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current draft run can be approved');
      // This transaction is REPEATABLE READ: its snapshot predates the wait for the run lock, so drafts committed by writers that held the lock just before us are invisible to `c`.
      // We now hold the lock (no writer can add or approve anything), so a separate read-committed connection sees every committed adjustment and proposal.
      const sig = (r: Runner) => r.query<{ s: string }>(
        `SELECT COALESCE((SELECT string_agg(id||':'||status||':'||version, ',' ORDER BY id) FROM group_adjustment_journals WHERE run_id=$1),'')||'|'||
                COALESCE((SELECT string_agg(id||':'||status||':'||version, ',' ORDER BY id) FROM group_elimination_proposals WHERE run_id=$1),'')||'|'||
                COALESCE((SELECT string_agg(id||':'||status||':'||version, ',' ORDER BY id) FROM group_run_acquisition_results WHERE run_id=$1),'') s`, [runId]).then((x) => x.rows[0]!.s);
      if (await sig(c) !== await sig(this.db)) throw new StaleApprovalSnapshot();
      const pending = Number((await this.db.query<{ n: string }>("SELECT COUNT(*)::text n FROM group_adjustment_journals WHERE run_id=$1 AND status='draft'", [runId])).rows[0]!.n);
      if (pending > 0) throw gErr(409, 'GROUP_RUN_PENDING_ADJUSTMENTS', 'Approve or cancel every draft adjustment first', { pending });
      const openElim = Number((await this.db.query<{ n: string }>("SELECT COUNT(*)::text n FROM group_elimination_proposals WHERE run_id=$1 AND status IN ('proposed','unresolved')", [runId])).rows[0]!.n);
      if (openElim > 0) throw gErr(409, 'GROUP_RUN_ELIMINATIONS_PENDING', 'Apply or dismiss (with a documented reason) every intercompany elimination proposal first', { open: openElim });
      const openAcq = Number((await this.db.query<{ n: string }>("SELECT COUNT(*)::text n FROM group_run_acquisition_results WHERE run_id=$1 AND status='proposed'", [runId])).rows[0]!.n);
      if (openAcq > 0) throw gErr(409, 'GROUP_RUN_ACQUISITION_PENDING', 'Apply every acquisition accounting result first', { open: openAcq });
      const live = await this.compute(c, groupId, run.period_start, run.period_end);
      if (live.blockers.length) throw gErr(409, 'GROUP_RUN_INPUTS_INCOMPLETE', 'Required inputs are no longer complete', { blockers: live.blockers });
      if (live.source_fingerprint !== run.source_fingerprint) throw gErr(409, 'GROUP_RUN_SOURCE_DRIFT', 'Company ledgers changed after the run was captured; capture a new run');
      if (live.config_fingerprint !== run.config_fingerprint) throw gErr(409, 'GROUP_RUN_CONFIG_DRIFT', 'Ownership, control, mapping or chart settings changed after capture; capture a new run');
      const stored = (await c.query<{ per_company: CompanyStatements[] }>('SELECT per_company FROM group_run_statements WHERE run_id=$1', [runId])).rows[0];
      for (const st of stored?.per_company ?? []) {
        const fy = (await c.query<{ fiscal_year_id: string }>('SELECT fiscal_year_id FROM group_run_companies WHERE run_id=$1 AND company_id=$2', [runId, st.company_id])).rows[0];
        if (!fy || st.inputs_fingerprint !== await statementInputFingerprint(c, st.company_id, fy.fiscal_year_id)) throw gErr(409, 'GROUP_RUN_SOURCE_DRIFT', 'Data behind the captured company statements changed after capture; capture a new run');
      }
      const d = await this.load(c, runId);
      if (!snapshotBalanced(d.balances, d.companies.map((x) => x.company_id))) throw gErr(409, 'GROUP_RUN_SNAPSHOT_UNBALANCED', 'The captured trial balances are not balanced');
      const rep = buildReport(d.accounts, d.companies, d.balances, d.lines.filter((l) => d.journals.find((j) => j.id === l.journal_id)?.status === 'approved'));
      if (!rep.balance_sheet.accounting_equation.balanced) throw gErr(409, 'GROUP_RUN_EQUATION_FAILED', 'The accounting equation does not hold for this run');
      await c.query("UPDATE group_runs SET status='superseded' WHERE group_id=$1 AND period_start=$2 AND period_end=$3 AND status='approved'", [groupId, run.period_start, run.period_end]);
      const row = (await c.query("UPDATE group_runs SET status='approved',approved_by=$2,approved_at=NOW(),approval_note=$3,version=version+1 WHERE id=$1 RETURNING id,status,version,approved_at", [runId, user, note])).rows[0];
      await this.access.audit(c, groupId, user, 'group.run.approved', 'group_run', runId, { status: 'draft' }, { status: 'approved', scope: 'internal_review_only', source_fingerprint: run.source_fingerprint }, note);
      return row;
    }, 'REPEATABLE READ');
  }

  async discard(user: string, groupId: string, runId: string, version: number, reason: string) {
    return tx(this.db, async (c) => {
      const pre = await this.runAccess(user, groupId, runId, 'group.run.create', c);
      const run = (await c.query<{ status: string; version: number }>('SELECT status,version FROM group_runs WHERE id=$1 FOR UPDATE', [runId])).rows[0]!;
      if (pre.status !== 'draft' || run.status !== 'draft' || run.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current draft run can be discarded');
      const row = (await c.query("UPDATE group_runs SET status='discarded',discard_reason=$2,version=version+1 WHERE id=$1 RETURNING id,status,version", [runId, reason])).rows[0];
      await this.access.audit(c, groupId, user, 'group.run.discarded', 'group_run', runId, { status: 'draft' }, { status: 'discarded' }, reason);
      return row;
    });
  }
}
