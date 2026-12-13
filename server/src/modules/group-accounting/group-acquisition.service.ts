import { Pool, PoolClient } from 'pg';
import { fingerprint } from '../annual-closing/annual-package.service';
import { cents, money } from '../accounting/cutover-supplements';
import { GroupAccess, GroupCapability, gErr, tx } from './group.access';
import { isPolicyV2 } from './group-policy-rules';
import { Entry, Measurement, Opening, ROLES, ROLE_SPECS, RULE_SET_VERSION, Role, RuleSet, acquire, computePeriod, parseMicro, selectRuleSet } from './group-acquisition-rules';

type Runner = Pick<Pool | PoolClient, 'query'>;
export type Blocker = { code: string; company_id?: string; company_name?: string; detail?: string; missing?: string[] };

/** Treatments Batch 2A deliberately does not compute. Listed on every run that carries acquisition results so it can never be read as complete consolidation. */
export const OUTSTANDING_TREATMENTS = ['intercompany_revenue_expense', 'unrealized_profit', 'deferred_tax_on_unrealized_profit', 'step_acquisitions_and_loss_of_control', 'associates_and_joint_arrangements', 'foreign_currency_translation', 'automated_goodwill_impairment_testing'];
const INCOME = ['revenue', 'finance_income', 'other_income'], EXPENSE = ['cost_of_sales', 'operating_expense', 'finance_expense', 'other_expense'];

const MEAS_COLS = `m.id, m.acquisition_record_id, m.parent_percentage::text, m.contingent_amount::text, m.contingent_classification, m.contingent_probable_measurable, m.acquisition_costs::text, m.costs_location,
  m.investment_group_account_id, m.investment_carrying_amount::text, m.nci_basis, m.nci_fair_value::text, m.goodwill_useful_life_months, m.bargain_reassessment_evidence, m.evidence_reference, m.notes,
  m.rule_set, m.rule_set_version, m.policy_version_id, m.status, m.approved_at, m.withdraw_reason, m.version`;
const TAX_COLS = 'id, group_company_id, effective_from::text, effective_to::text, deferred_tax_applicable, tax_rate::text, evidence_reference, accountant_reference, status, approved_at, withdraw_reason, version';
const INPUT_COLS = 'id, measurement_id, period_start::text, period_end::text, dividends_declared_total::text, goodwill_impairment::text, contingent_change::text, evidence_reference, status, approved_at, withdraw_reason, version';

export type EvalResult = { measurement_id: string; investee_group_company_id: string; rule_set: RuleSet; months: number; cum_months: number; goodwill_cum_amort: string; goodwill_cum_impair: string; goodwill_carrying: string; nci_close: string;
  result: Record<string, unknown>; result_hash: string; entries: Array<{ account: string; debit: string; credit: string; memo: string }> };
export type EvalContext = {
  groupId: string; start: string; end: string; parentGroupCompanyId: string | null;
  companies: Array<{ company_id: string; group_company_id: string; company_name: string }>;
  accounts: Array<{ group_account_id: string; account_type: string; statement_category: string }>;
  balances: Array<{ company_id: string; debit: string; credit: string; group_account_id: string }>;
  investments: Array<{ investor: string; investee: string; classification: string; pct: string; from: string; to: string | null }>;
  activeAccounts: Set<string>;
};

const monthsIn = (start: string, end: string): number | null => {
  const s = new Date(`${start}T00:00:00Z`), e = new Date(`${end}T00:00:00Z`);
  if (s.getUTCDate() !== 1) return null;
  const next = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth(), e.getUTCDate() + 1));
  if (next.getUTCDate() !== 1) return null;
  const n = (next.getUTCFullYear() - s.getUTCFullYear()) * 12 + (next.getUTCMonth() - s.getUTCMonth());
  return n > 0 ? n : null;
};

/** Batch 2A: acquisition measurements, role mapping, tax settings, period inputs, and the evaluation of the period's consolidation entries. */
export class GroupAcquisitionService {
  readonly access: GroupAccess;
  constructor(private readonly db: Pool) { this.access = new GroupAccess(db); }

  private async lock(c: PoolClient, groupId: string) { await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`group:${groupId}`]); }
  private async companyAccess(user: string, groupId: string, groupCompanyIds: string[], c: PoolClient) {
    const rows = (await c.query<{ company_id: string }>('SELECT company_id FROM group_companies WHERE group_id=$1 AND id = ANY($2::uuid[])', [groupId, groupCompanyIds])).rows;
    if (rows.length !== new Set(groupCompanyIds).size) throw gErr(404, 'GROUP_COMPANY_NOT_FOUND', 'Company not found in this group');
    await this.access.requireCompanies(user, rows.map((r) => r.company_id), c);
  }

  // ------------------------------------------------------------------ overview (hides everything that touches a company the caller cannot access)
  async overview(user: string, groupId: string) {
    const caps = await this.access.requireGroup(user, groupId, 'group.view');
    const companies = (await this.db.query<{ id: string; company_id: string }>('SELECT id, company_id FROM group_companies WHERE group_id=$1', [groupId])).rows;
    const ok = await this.access.accessibleCompanies(user, companies.map((x) => x.company_id));
    const visible = new Set(companies.filter((x) => ok.has(x.company_id)).map((x) => x.id));
    const roles = (await this.db.query('SELECT role, group_account_id FROM group_consolidation_account_roles WHERE group_id=$1 ORDER BY role', [groupId])).rows;
    const tax = (await this.db.query<{ group_company_id: string }>(`SELECT ${TAX_COLS} FROM group_company_tax_settings WHERE group_id=$1 ORDER BY effective_from, id`, [groupId])).rows.filter((t) => visible.has(t.group_company_id));
    const ms = (await this.db.query<{ id: string; investee_group_company_id: string }>(
      `SELECT ${MEAS_COLS}, a.investee_group_company_id, a.acquisition_date::text FROM group_acquisition_measurements m JOIN group_acquisition_records a ON a.id=m.acquisition_record_id WHERE m.group_id=$1 ORDER BY a.acquisition_date, m.id`, [groupId])).rows
      .filter((m) => visible.has(m.investee_group_company_id));
    const ids = ms.map((m) => m.id);
    const lines = ids.length ? (await this.db.query('SELECT measurement_id, kind, group_account_id, book_amount::text, fair_value_amount::text, life_months, expense_group_account_id, dta_recoverability_evidence, sequence FROM group_acquisition_lines WHERE measurement_id = ANY($1::uuid[]) ORDER BY measurement_id, sequence', [ids])).rows : [];
    const inputs = ids.length ? (await this.db.query(`SELECT ${INPUT_COLS} FROM group_acquisition_period_inputs WHERE measurement_id = ANY($1::uuid[]) ORDER BY period_end, id`, [ids])).rows : [];
    return { my_capabilities: caps, supported_roles: ROLES, roles, tax_settings: tax, outstanding_treatments: OUTSTANDING_TREATMENTS,
      measurements: ms.map((m) => ({ ...m, lines: lines.filter((l: { measurement_id: string }) => l.measurement_id === m.id) })), period_inputs: inputs };
  }

  // ------------------------------------------------------------------ account roles
  async setRole(user: string, groupId: string, role: string, accountId: string | null) {
    if (!(ROLES as string[]).includes(role)) throw gErr(400, 'GROUP_INVALID', 'Unknown consolidation account role');
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.chart.manage' as GroupCapability, c);
      await this.lock(c, groupId);
      if (accountId === null) await c.query('DELETE FROM group_consolidation_account_roles WHERE group_id=$1 AND role=$2', [groupId, role]);
      else {
        const acc = (await c.query<{ account_type: string; is_active: boolean }>('SELECT account_type, is_active FROM group_accounts WHERE id=$1 AND group_id=$2', [accountId, groupId])).rows[0];
        if (!acc) throw gErr(404, 'GROUP_ACCOUNT_NOT_FOUND', 'Group account not found');
        if (!acc.is_active) throw gErr(409, 'GROUP_ACCOUNT_INACTIVE', 'The group account is inactive');
        if (!(ROLE_SPECS[role as Role] as readonly string[]).includes(acc.account_type)) throw gErr(400, 'GROUP_ROLE_ACCOUNT_TYPE_INVALID', 'The account type does not fit this role', { allowed: ROLE_SPECS[role as Role] });
        await c.query('INSERT INTO group_consolidation_account_roles(group_id,role,group_account_id,updated_by) VALUES($1,$2,$3,$4) ON CONFLICT (group_id, role) DO UPDATE SET group_account_id=EXCLUDED.group_account_id, updated_by=EXCLUDED.updated_by, updated_at=NOW()', [groupId, role, accountId, user]);
      }
      await this.access.audit(c, groupId, user, 'group.consolidation_role.set', 'group_consolidation_role', groupId, null, { role, group_account_id: accountId });
      return { role, group_account_id: accountId };
    });
  }

  // ------------------------------------------------------------------ tax settings (versioned, immutable once approved)
  async createTaxSetting(user: string, groupId: string, i: { groupCompanyId: string; from: string; to: string | null; applicable: boolean; rate: string; evidence: string; accountantReference: string | null }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      await this.companyAccess(user, groupId, [i.groupCompanyId], c);
      const row = (await c.query(`INSERT INTO group_company_tax_settings(group_id,group_company_id,effective_from,effective_to,deferred_tax_applicable,tax_rate,evidence_reference,accountant_reference,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${TAX_COLS}`, [groupId, i.groupCompanyId, i.from, i.to, i.applicable, i.rate, i.evidence, i.accountantReference, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.tax_setting.created', 'group_company_tax_setting', row.id, null, row);
      return row;
    });
  }

  private async decide(table: 'group_company_tax_settings' | 'group_acquisition_measurements' | 'group_acquisition_period_inputs', user: string, groupId: string, id: string, version: number,
    action: 'approve' | 'withdraw', reason: string | null, extra?: (c: PoolClient, row: Record<string, unknown>) => Promise<Record<string, unknown>>) {
    return tx(this.db, async (c) => {
      await this.lock(c, groupId);
      const row = (await c.query<Record<string, unknown> & { status: string; version: number }>(`SELECT * FROM ${table} WHERE id=$1 AND group_id=$2 FOR UPDATE`, [id, groupId])).rows[0];
      if (!row) throw gErr(404, 'GROUP_ACQUISITION_RECORD_NOT_FOUND', 'Record not found');
      const subject = table === 'group_acquisition_measurements' ? (await c.query<{ investee_group_company_id: string }>('SELECT investee_group_company_id FROM group_acquisition_records WHERE id=$1', [row['acquisition_record_id']])).rows[0]!.investee_group_company_id
        : table === 'group_company_tax_settings' ? (row['group_company_id'] as string)
        : (await c.query<{ investee_group_company_id: string }>('SELECT r.investee_group_company_id FROM group_acquisition_measurements m JOIN group_acquisition_records r ON r.id=m.acquisition_record_id WHERE m.id=$1', [row['measurement_id']])).rows[0]!.investee_group_company_id;
      await this.companyAccess(user, groupId, [subject], c);
      await this.access.requireGroup(user, groupId, action === 'approve' || row.status === 'approved' ? 'group.assessment.approve' : 'group.ownership.manage', c);
      if (row.version !== version || (action === 'approve' ? row.status !== 'draft' : !['draft', 'approved'].includes(row.status))) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current record can be changed');
      const set = action === 'approve' ? { status: 'approved', approved_by: user, approved_at: new Date(), ...(extra ? await extra(c, row) : {}) } : { status: 'withdrawn', withdrawn_by: user, withdrawn_at: new Date(), withdraw_reason: reason };
      const cols = Object.keys(set);
      const out = (await c.query(`UPDATE ${table} SET ${cols.map((k, n) => `${k}=$${n + 3}`).join(',')} WHERE id=$1 AND group_id=$2 RETURNING id, status, version`, [id, groupId, ...cols.map((k) => (set as Record<string, unknown>)[k])])).rows[0];
      await this.access.audit(c, groupId, user, `group.${table.replace('group_', '').replace(/s$/, '')}.${action === 'approve' ? 'approved' : 'withdrawn'}`, table, id, { status: row.status }, { status: out.status }, reason);
      return out;
    });
  }
  approveTaxSetting(user: string, groupId: string, id: string, version: number) { return this.decide('group_company_tax_settings', user, groupId, id, version, 'approve', null); }
  withdrawTaxSetting(user: string, groupId: string, id: string, version: number, reason: string) { return this.decide('group_company_tax_settings', user, groupId, id, version, 'withdraw', reason); }
  approveInput(user: string, groupId: string, id: string, version: number) { return this.decide('group_acquisition_period_inputs', user, groupId, id, version, 'approve', null); }
  withdrawInput(user: string, groupId: string, id: string, version: number, reason: string) { return this.decide('group_acquisition_period_inputs', user, groupId, id, version, 'withdraw', reason); }
  withdrawMeasurement(user: string, groupId: string, id: string, version: number, reason: string) { return this.decide('group_acquisition_measurements', user, groupId, id, version, 'withdraw', reason); }

  async createInput(user: string, groupId: string, i: { measurementId: string; start: string; end: string; dividends: string; impairment: string; contingentChange: string; evidence: string }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      const m = (await c.query<{ investee: string }>('SELECT r.investee_group_company_id investee FROM group_acquisition_measurements m JOIN group_acquisition_records r ON r.id=m.acquisition_record_id WHERE m.id=$1 AND m.group_id=$2', [i.measurementId, groupId])).rows[0];
      if (!m) throw gErr(404, 'GROUP_ACQUISITION_RECORD_NOT_FOUND', 'Acquisition measurement not found');
      await this.companyAccess(user, groupId, [m.investee], c);
      const row = (await c.query(`INSERT INTO group_acquisition_period_inputs(group_id,measurement_id,period_start,period_end,dividends_declared_total,goodwill_impairment,contingent_change,evidence_reference,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${INPUT_COLS}`, [groupId, i.measurementId, i.start, i.end, i.dividends, i.impairment, i.contingentChange, i.evidence, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.acquisition_input.created', 'group_acquisition_period_input', row.id, null, row);
      return row;
    });
  }

  // ------------------------------------------------------------------ measurements
  async createMeasurement(user: string, groupId: string, i: {
    acquisitionRecordId: string; parentPercentage: string; contingentAmount: string; contingentClassification: string; contingentProbableMeasurable: boolean; acquisitionCosts: string; costsLocation: string;
    investmentAccountId: string; investmentCarrying: string; nciBasis: string; nciFairValue: string | null; goodwillLifeMonths: number | null; bargainEvidence: string | null; evidence: string; notes: string | null;
    lines: Array<{ kind: 'equity' | 'fair_value'; accountId: string; book: string; fair: string | null; lifeMonths: number | null; expenseAccountId: string | null; dtaEvidence: string | null }> }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      await this.lock(c, groupId);
      const rec = (await c.query<{ investee_group_company_id: string; status: string }>('SELECT investee_group_company_id, status FROM group_acquisition_records WHERE id=$1 AND group_id=$2', [i.acquisitionRecordId, groupId])).rows[0];
      if (!rec) throw gErr(404, 'GROUP_ACQUISITION_NOT_FOUND', 'Acquisition record not found');
      if (rec.status !== 'approved') throw gErr(409, 'GROUP_ACQUISITION_NOT_APPROVED', 'The acquisition record must be approved first');
      await this.companyAccess(user, groupId, [rec.investee_group_company_id], c);
      const row = (await c.query<{ id: string }>(
        `INSERT INTO group_acquisition_measurements(group_id,acquisition_record_id,parent_percentage,contingent_amount,contingent_classification,contingent_probable_measurable,acquisition_costs,costs_location,investment_group_account_id,
           investment_carrying_amount,nci_basis,nci_fair_value,goodwill_useful_life_months,bargain_reassessment_evidence,evidence_reference,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
        [groupId, i.acquisitionRecordId, i.parentPercentage, i.contingentAmount, i.contingentClassification, i.contingentProbableMeasurable, i.acquisitionCosts, i.costsLocation, i.investmentAccountId, i.investmentCarrying, i.nciBasis, i.nciFairValue,
          i.goodwillLifeMonths, i.bargainEvidence, i.evidence, i.notes, user])).rows[0]!;
      let seq = 1;
      for (const l of i.lines) await c.query('INSERT INTO group_acquisition_lines(group_id,measurement_id,kind,group_account_id,book_amount,fair_value_amount,life_months,expense_group_account_id,dta_recoverability_evidence,sequence) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [groupId, row.id, l.kind, l.accountId, l.book, l.fair, l.lifeMonths, l.expenseAccountId, l.dtaEvidence, seq++]);
      await this.access.audit(c, groupId, user, 'group.acquisition_measurement.created', 'group_acquisition_measurement', row.id, null, { acquisition_record_id: i.acquisitionRecordId, lines: i.lines.length, nci_basis: i.nciBasis });
      return { id: row.id, status: 'draft' };
    });
  }

  /** Loads a measurement as the pure engine's input. Rule set and tax setting are resolved here (never defaulted). */
  private async load(r: Runner, groupId: string, measurementId: string, ruleSetOverride?: RuleSet | null) {
    const m = (await r.query<{ id: string; acquisition_date: string; investee: string; consideration: string; equity_book: string; rule_set: string | null; parent_percentage: string; contingent_amount: string; contingent_probable_measurable: boolean; acquisition_costs: string;
      costs_location: string; investment_group_account_id: string; investment_carrying_amount: string; nci_basis: string; nci_fair_value: string | null; goodwill_useful_life_months: number | null; bargain_reassessment_evidence: string | null }>(
      `SELECT m.id, a.acquisition_date::text, a.investee_group_company_id investee, a.consideration_transferred::text consideration, a.acquired_equity_book_value::text equity_book, m.rule_set, m.parent_percentage::text, m.contingent_amount::text, m.contingent_probable_measurable,
              m.acquisition_costs::text, m.costs_location, m.investment_group_account_id, m.investment_carrying_amount::text, m.nci_basis, m.nci_fair_value::text, m.goodwill_useful_life_months, m.bargain_reassessment_evidence
         FROM group_acquisition_measurements m JOIN group_acquisition_records a ON a.id=m.acquisition_record_id WHERE m.id=$1 AND m.group_id=$2`, [measurementId, groupId])).rows[0];
    if (!m) return null;
    const lines = (await r.query<{ kind: string; group_account_id: string; book_amount: string; fair_value_amount: string | null; life_months: number | null; expense_group_account_id: string | null; dta_recoverability_evidence: string | null; account_type: string }>(
      `SELECT l.kind, l.group_account_id, l.book_amount::text, l.fair_value_amount::text, l.life_months, l.expense_group_account_id, l.dta_recoverability_evidence, g.account_type FROM group_acquisition_lines l JOIN group_accounts g ON g.id=l.group_account_id WHERE l.measurement_id=$1 ORDER BY l.sequence`, [measurementId])).rows;
    const tax = (await r.query<{ deferred_tax_applicable: boolean; tax_rate: string }>(
      `SELECT deferred_tax_applicable, tax_rate::text FROM group_company_tax_settings WHERE group_id=$1 AND group_company_id=$2 AND status='approved' AND effective_from <= $3::date AND (effective_to IS NULL OR effective_to >= $3::date) ORDER BY effective_from DESC LIMIT 1`, [groupId, m.investee, m.acquisition_date])).rows[0];
    const rule = (ruleSetOverride ?? m.rule_set) as RuleSet | null;
    const meas: Measurement | null = rule && tax ? {
      rule, parentMicro: parseMicro(m.parent_percentage), consideration: cents(m.consideration), contingent: cents(m.contingent_amount), contingentProbable: m.contingent_probable_measurable, costs: cents(m.acquisition_costs),
      costsLocation: m.costs_location as Measurement['costsLocation'], investmentCarrying: cents(m.investment_carrying_amount), investmentAccount: m.investment_group_account_id, nciBasis: m.nci_basis as Measurement['nciBasis'],
      nciFairValue: m.nci_fair_value === null ? null : cents(m.nci_fair_value), goodwillLifeMonths: m.goodwill_useful_life_months, bargainEvidence: !!m.bargain_reassessment_evidence, acquiredEquityBook: cents(m.equity_book),
      equity: lines.filter((l) => l.kind === 'equity').map((l) => ({ account: l.group_account_id, amount: cents(l.book_amount) })),
      fv: lines.filter((l) => l.kind === 'fair_value').map((l) => ({ account: l.group_account_id, accountType: l.account_type as 'asset' | 'liability', book: cents(l.book_amount), fair: cents(l.fair_value_amount!), lifeMonths: l.life_months, expenseAccount: l.expense_group_account_id, dtaEvidence: !!l.dta_recoverability_evidence })),
      taxApplicable: tax.deferred_tax_applicable, taxRateMicro: parseMicro(tax.tax_rate),
    } : null;
    return { row: m, meas, tax };
  }

  async approveMeasurement(user: string, groupId: string, id: string, version: number) {
    return this.decide('group_acquisition_measurements', user, groupId, id, version, 'approve', null, async (c, row) => {
      const m = await this.load(c, groupId, id, null);
      if (!m) throw gErr(404, 'GROUP_ACQUISITION_RECORD_NOT_FOUND', 'Record not found');
      const parent = (await c.query<{ company_id: string }>('SELECT company_id FROM group_companies WHERE group_id=$1 AND is_parent AND is_active', [groupId])).rows[0];
      if (!parent) throw gErr(409, 'GROUP_NO_PARENT', 'The group has no active parent company');
      const prof = (await c.query<{ accounting_framework: string }>(
        `SELECT accounting_framework FROM company_accounting_profiles WHERE company_id=$1 AND workflow_status='approved' AND effective_from<=$2::date AND (effective_to IS NULL OR effective_to>=$2::date) ORDER BY version_no DESC LIMIT 1`, [parent.company_id, m.row.acquisition_date])).rows[0];
      if (!prof) throw gErr(409, 'GROUP_ACQUISITION_FRAMEWORK_MISSING', 'The parent has no approved accounting profile at the acquisition date');
      const pol = (await c.query<{ id: string; policy: Record<string, unknown> }>(
        `SELECT id, policy FROM group_accounting_policy_versions WHERE group_id=$1 AND framework=$2 AND status='approved' AND effective_from<=$3::date AND (effective_to IS NULL OR effective_to>=$3::date) ORDER BY version_no DESC LIMIT 1`, [groupId, prof.accounting_framework, m.row.acquisition_date])).rows[0];
      if (!pol || !isPolicyV2(pol.policy)) throw gErr(409, 'GROUP_POLICY_SCHEMA_REQUIRED', 'An approved schema-2 accounting policy covering the acquisition date is required');
      const rule = selectRuleSet(prof.accounting_framework, pol.policy, m.row.acquisition_date);
      if (!rule) throw gErr(409, 'GROUP_RULE_SET_UNSUPPORTED', 'The framework or edition cannot be mapped to a supported rule set');
      if (!m.tax) throw gErr(409, 'GROUP_TAX_SETTING_MISSING', 'An approved tax setting for the investee covering the acquisition date is required (it may state that deferred tax does not apply)');
      const full = await this.load(c, groupId, id, rule);
      const blockers = acquire(full!.meas!).blockers;
      if (blockers.length) throw gErr(409, 'GROUP_ACQUISITION_MEASUREMENT_INVALID', 'The measurement does not reconcile', { blockers });
      void row; return { rule_set: rule, rule_set_version: RULE_SET_VERSION, policy_version_id: pol.id };
    });
  }

  // ------------------------------------------------------------------ evaluation (inside the run snapshot; read only)
  async evaluate(r: Runner, ctx: EvalContext): Promise<{ blockers: Blocker[]; results: EvalResult[]; fingerprintPart: unknown }> {
    const blockers: Blocker[] = [];
    const ms = (await r.query<{ id: string; investee: string; acquisition_date: string; parent_percentage: string; investment_group_account_id: string; carrying: string }>(
      `SELECT m.id, a.investee_group_company_id investee, a.acquisition_date::text, m.parent_percentage::text, m.investment_group_account_id, m.investment_carrying_amount::text carrying
         FROM group_acquisition_measurements m JOIN group_acquisition_records a ON a.id=m.acquisition_record_id WHERE m.group_id=$1 AND m.status='approved' AND a.acquisition_date <= $2::date ORDER BY a.acquisition_date, m.id`, [ctx.groupId, ctx.end])).rows;
    if (ms.length === 0) return { blockers, results: [], fingerprintPart: null };
    const rolesRows = (await r.query<{ role: Role; group_account_id: string }>('SELECT role, group_account_id FROM group_consolidation_account_roles WHERE group_id=$1', [ctx.groupId])).rows;
    const roles: Partial<Record<Role, string>> = Object.fromEntries(rolesRows.map((x) => [x.role, x.group_account_id]));
    const type = new Map(ctx.accounts.map((a) => [a.group_account_id, a]));
    const results: EvalResult[] = [];
    const used = new Map<string, bigint>();
    const months = monthsIn(ctx.start, ctx.end);
    const prior = (await r.query<{ id: string }>("SELECT id FROM group_runs WHERE group_id=$1 AND status='approved' AND period_end = ($2::date - 1) ORDER BY run_no DESC LIMIT 1", [ctx.groupId, ctx.start])).rows[0];
    for (const m of ms) {
      const co = ctx.companies.find((x) => x.group_company_id === m.investee);
      const tag = { company_id: co?.company_id, company_name: co?.company_name };
      if (!co) { blockers.push({ code: 'MEASUREMENT_INVESTEE_NOT_IN_PERIMETER', detail: m.id }); continue; }
      if (m.acquisition_date > ctx.start) continue; // reported by the perimeter check as MID_PERIOD_STRUCTURE_CHANGE
      const inv = ctx.investments.find((i) => i.investee === m.investee && i.classification === 'subsidiary' && i.from <= ctx.end && (i.to === null || i.to >= ctx.end));
      if (!inv) { blockers.push({ code: 'MEASUREMENT_INVESTMENT_MISSING', ...tag }); continue; }
      if (inv.investor !== ctx.parentGroupCompanyId) { blockers.push({ code: 'INDIRECT_HOLDING_UNSUPPORTED', ...tag }); continue; }
      if (parseMicro(inv.pct) !== parseMicro(m.parent_percentage)) { blockers.push({ code: 'OWNERSHIP_CHANGED_UNSUPPORTED', ...tag, detail: 'ownership_differs_from_acquisition_measurement' }); continue; }
      if (months === null) { blockers.push({ code: 'PERIOD_NOT_WHOLE_MONTHS', ...tag }); continue; }
      const loaded = await this.load(r, ctx.groupId, m.id);
      if (!loaded?.meas) { blockers.push({ code: 'MEASUREMENT_TAX_SETTING_MISSING', ...tag }); continue; }
      const meas = loaded.meas;
      // The approved policy must still cover the period and be a schema-2 policy.
      const prof = ctx.companies.length ? (await r.query<{ accounting_framework: string }>(
        `SELECT accounting_framework FROM company_accounting_profiles WHERE company_id=$1 AND workflow_status='approved' AND effective_from<=$2::date AND (effective_to IS NULL OR effective_to>=$2::date) ORDER BY version_no DESC LIMIT 1`, [co.company_id, ctx.end])).rows[0] : undefined;
      const pol = prof ? (await r.query<{ policy: Record<string, unknown> }>(
        `SELECT policy FROM group_accounting_policy_versions WHERE group_id=$1 AND framework=$2 AND status='approved' AND effective_from<=$3::date AND (effective_to IS NULL OR effective_to>=$3::date) ORDER BY version_no DESC LIMIT 1`, [ctx.groupId, prof.accounting_framework, ctx.end])).rows[0] : undefined;
      if (!pol || !isPolicyV2(pol.policy)) { blockers.push({ code: 'POLICY_VERSION_OUTDATED', ...tag, missing: ['approved_policy_schema_2'] }); continue; }
      if (pol.policy['deferred_tax_applicability'] === 'not_applicable_evidenced' && meas.taxApplicable) { blockers.push({ code: 'POLICY_TAX_SETTING_CONFLICT', ...tag }); continue; }
      let opening: Opening = null;
      if (m.acquisition_date < ctx.start) {
        const o = prior ? (await r.query<{ cum_months: number; goodwill_cum_amort: string; goodwill_cum_impair: string; nci_close: string; status: string }>(
          'SELECT cum_months, goodwill_cum_amort::text, goodwill_cum_impair::text, nci_close::text, status FROM group_run_acquisition_results WHERE run_id=$1 AND measurement_id=$2', [prior.id, m.id])).rows[0] : undefined;
        if (!o || o.status !== 'applied') { blockers.push({ code: 'OPENING_BALANCE_CONTINUITY_MISSING', ...tag, detail: 'no approved prior run carries the applied acquisition result' }); continue; }
        opening = { cumMonths: o.cum_months, goodwillCumAmort: cents(o.goodwill_cum_amort), goodwillCumImpair: cents(o.goodwill_cum_impair), nciClose: cents(o.nci_close) };
      }
      const input = (await r.query<{ dividends_declared_total: string; goodwill_impairment: string; contingent_change: string }>(
        "SELECT dividends_declared_total::text, goodwill_impairment::text, contingent_change::text FROM group_acquisition_period_inputs WHERE measurement_id=$1 AND status='approved' AND period_start=$2 AND period_end=$3", [m.id, ctx.start, ctx.end])).rows[0];
      if (!input) { blockers.push({ code: 'ACQUISITION_PERIOD_INPUT_MISSING', ...tag, missing: ['dividends_declared', 'goodwill_impairment_test_result'] }); continue; }
      // Subsidiary profit from its captured balances, by group statement category (the same classification the report uses).
      let profit = 0n;
      for (const b of ctx.balances) if (b.company_id === co.company_id) {
        const cat = type.get(b.group_account_id)?.statement_category ?? '';
        if (INCOME.includes(cat)) profit += cents(b.credit) - cents(b.debit); else if (EXPENSE.includes(cat)) profit -= cents(b.debit) - cents(b.credit);
      }
      const res = computePeriod(meas, opening, { months, subsidiaryProfit: profit, dividends: cents(input.dividends_declared_total), impairment: cents(input.goodwill_impairment), contingentChange: cents(input.contingent_change) }, roles);
      if (res.missingRoles.length) blockers.push({ code: 'CONSOLIDATION_ACCOUNT_ROLE_MISSING', ...tag, missing: res.missingRoles });
      for (const b of res.blockers) blockers.push({ code: b, ...tag });
      const inactive = res.entries.filter((e) => e.account && !ctx.activeAccounts.has(e.account));
      if (inactive.length) blockers.push({ code: 'GROUP_ACCOUNT_INACTIVE', ...tag, detail: 'consolidation_entry_account' });
      if (res.missingRoles.length || res.blockers.length || inactive.length) continue;
      used.set(m.investment_group_account_id, (used.get(m.investment_group_account_id) ?? 0n) + cents(m.carrying));
      const entries = res.entries.map((e: Entry) => ({ account: e.account, debit: money(e.debit), credit: money(e.credit), memo: e.memo }));
      const a = res.acquisition, c = res.closing;
      const result = { rule_set: meas.rule, rule_set_version: RULE_SET_VERSION, acquisition_date: m.acquisition_date, period_start: ctx.start, period_end: ctx.end, opening: !!opening,
        acquisition: { cost_of_combination: money(a.cost), net_identifiable_assets: money(a.netIdentifiable), nci_at_acquisition: money(a.nciAcq), goodwill: money(a.goodwill), bargain_purchase_gain: money(a.gain), acquisition_costs_expensed: money(a.costExpense) },
        period: { subsidiary_reported_profit: money(profit), fair_value_released: money(c.fvReleased), deferred_tax_released: money(c.deferredTaxReleased), adjusted_subsidiary_profit: money(c.adjustedProfit), goodwill_amortisation: money(c.goodwillAmortisation), goodwill_impairment: money(c.goodwillImpairment),
          dividends_declared: input.dividends_declared_total, nci_opening: money(c.nciOpen), nci_profit_share: money(c.nciProfitShare), nci_dividend_share: money(c.nciDividendShare), nci_closing: money(c.nciClose) },
        closing: { goodwill_carrying: money(c.goodwillCarrying), deferred_tax_liability_remaining: money(c.deferredTaxLiability) },
        contingent_consideration: { included_in_cost: money(a.includedContingent), classification_subsequent: meas.rule === 'smes_2015' ? 'adjusts_cost_of_combination_unsupported_after_acquisition' : 'profit_or_loss_in_parent_books_or_none_if_equity' },
        entries };
      results.push({ measurement_id: m.id, investee_group_company_id: m.investee, rule_set: meas.rule, months, cum_months: c.cumMonths, goodwill_cum_amort: money(c.goodwillCumAmort), goodwill_cum_impair: money(c.goodwillCumImpair),
        goodwill_carrying: money(c.goodwillCarrying), nci_close: money(c.nciClose), result, result_hash: fingerprint(result), entries });
    }
    // The parent must actually carry the investment that is being eliminated.
    for (const [acc, total] of used) {
      const bal = ctx.balances.filter((b) => b.company_id === ctx.companies.find((x) => x.group_company_id === ctx.parentGroupCompanyId)?.company_id && b.group_account_id === acc).reduce((t, b) => t + cents(b.debit) - cents(b.credit), 0n);
      if (bal < total) blockers.push({ code: 'INVESTMENT_BALANCE_INSUFFICIENT', detail: acc });
    }
    return { blockers, results, fingerprintPart: { roles: rolesRows.map((x) => [x.role, x.group_account_id]).sort(), measurements: ms.map((m) => m.id), results: results.map((x) => [x.measurement_id, x.result_hash]) } };
  }

  async persist(c: PoolClient, groupId: string, runId: string, results: EvalResult[]) {
    for (const x of results) await c.query(
      `INSERT INTO group_run_acquisition_results(group_id,run_id,measurement_id,rule_set,rule_set_version,months,cum_months,goodwill_cum_amort,goodwill_cum_impair,goodwill_carrying,nci_close,result,result_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [groupId, runId, x.measurement_id, x.rule_set, RULE_SET_VERSION, x.months, x.cum_months, x.goodwill_cum_amort, x.goodwill_cum_impair, x.goodwill_carrying, x.nci_close, JSON.stringify(x.result), x.result_hash]);
    return results.length;
  }

  async list(r: Runner, groupId: string, runId: string) {
    return (await r.query(
      `SELECT x.id, x.measurement_id, x.rule_set, x.rule_set_version, x.months, x.cum_months, x.goodwill_carrying::text, x.nci_close::text, x.result, x.result_hash, x.status, x.adjustment_journal_id, x.decided_at, x.decision_reason, x.version, a.investee_group_company_id
         FROM group_run_acquisition_results x JOIN group_acquisition_measurements m ON m.id=x.measurement_id JOIN group_acquisition_records a ON a.id=m.acquisition_record_id WHERE x.run_id=$1 AND x.group_id=$2 ORDER BY a.acquisition_date, x.id`, [runId, groupId])).rows;
  }

  /** Apply = create the approved adjustment journal from the stored result, after proving the live computation still gives the same result. */
  async apply(user: string, groupId: string, runId: string, resultId: string, version: number, reason: string,
    assertAccess: (c: PoolClient) => Promise<{ status: string }>, recompute: (c: PoolClient) => Promise<{ blockers: Blocker[]; acquisition_results: EvalResult[] }>) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.elimination.decide', c);
      await this.access.requireGroup(user, groupId, 'group.adjustment.approve', c);
      const run = await assertAccess(c);
      if (run.status !== 'draft') throw gErr(409, 'GROUP_RUN_NOT_DRAFT', 'Acquisition results can only be applied on a draft run');
      const row = (await c.query<{ id: string; status: string; version: number; measurement_id: string; result_hash: string; result: { entries: Array<{ account: string; debit: string; credit: string; memo: string }> } }>(
        'SELECT id,status,version,measurement_id,result_hash,result FROM group_run_acquisition_results WHERE id=$1 AND run_id=$2 AND group_id=$3 FOR UPDATE', [resultId, runId, groupId])).rows[0];
      if (!row) throw gErr(404, 'GROUP_ACQUISITION_RESULT_NOT_FOUND', 'Acquisition result not found');
      if (row.status !== 'proposed' || row.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current proposed result can be applied');
      const live = await recompute(c);
      const same = live.acquisition_results.find((x) => x.measurement_id === row.measurement_id);
      if (live.blockers.length || !same || same.result_hash !== row.result_hash) throw gErr(409, 'GROUP_ACQUISITION_RESULT_STALE', 'Inputs changed since the result was captured; capture a new run', { blockers: live.blockers });
      const dr = row.result.entries.reduce((t, e) => t + cents(e.debit), 0n), cr = row.result.entries.reduce((t, e) => t + cents(e.credit), 0n);
      if (dr !== cr || dr === 0n) throw gErr(409, 'GROUP_ADJUSTMENT_UNBALANCED', 'The consolidation entry is not balanced');
      const no = Number((await c.query<{ n: string }>('SELECT (COALESCE(MAX(journal_no),0)+1)::text n FROM group_adjustment_journals WHERE run_id=$1', [runId])).rows[0]!.n);
      const j = (await c.query<{ id: string }>('INSERT INTO group_adjustment_journals(group_id,run_id,journal_no,category,description,reason,evidence_reference,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [groupId, runId, no, 'acquisition_adjustment', `Acquisition accounting ${row.result_hash.slice(0, 12)}`, reason, `acquisition-result:${row.id}`, user])).rows[0]!;
      let seq = 1;
      for (const e of row.result.entries) await c.query('INSERT INTO group_adjustment_lines(journal_id,run_id,group_account_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,$5,$6,$7)', [j.id, runId, e.account, e.debit, e.credit, e.memo, seq++]);
      await c.query("UPDATE group_adjustment_journals SET status='approved',approved_by=$2,approved_at=NOW(),version=version+1 WHERE id=$1", [j.id, user]);
      await c.query("UPDATE group_run_acquisition_results SET status='applied',adjustment_journal_id=$2,decided_by=$3,decided_at=NOW(),decision_reason=$4 WHERE id=$1", [row.id, j.id, user, reason]);
      await this.access.audit(c, groupId, user, 'group.acquisition_result.applied', 'group_run_acquisition_result', row.id, { status: 'proposed' }, { status: 'applied', adjustment_journal_id: j.id, result_hash: row.result_hash, total: money(dr) }, reason);
      return { id: row.id, status: 'applied', adjustment_journal_id: j.id, journal_no: no };
    });
  }
}
