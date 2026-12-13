import { Pool, PoolClient } from 'pg';
import { GroupAccess, GroupCapability, gErr, tx } from './group.access';
import { Holding, OwnershipMathError, effectiveInterests, fracToPercentString, parsePercentage } from './group-ownership-math';
import { isPolicyV2, validatePolicy } from './group-policy-rules';

export const FORMATION_TYPES = ['business_acquisition', 'internally_formed', 'common_control', 'investment_entity_exception'] as const;
export const EQUITY_COMPONENTS = ['share_capital', 'share_premium', 'statutory_reserve', 'other_reserves', 'retained_earnings', 'other_equity'] as const;
type Runner = Pick<Pool | PoolClient, 'query'>;

const INTEREST_COLS = 'id, owner_group_company_id, investee_group_company_id, economic_percentage::text, voting_percentage::text, effective_from::text, effective_to::text, formation_type, classification, control_assessment_id, evidence_reference, version';
const POLICY_COLS = 'id, framework, version_no, effective_from::text, effective_to::text, policy, content_hash, status, accountant_reference, approved_at, withdraw_reason, version';
const ACQ_COLS = 'id, investee_group_company_id, acquisition_date::text, consideration_transferred::text, acquired_equity_book_value::text, evidence_reference, notes, status, approved_at, withdraw_reason, version';

/**
 * Consolidation foundation (Batch 1): the ownership source of truth, direct ownership interests with exact derived indirect ownership,
 * versioned accounting policies, acquisition evidence and equity-component classification. It computes and records no consolidation figure:
 * runs stay preliminary aggregation (see GroupRunService.compute, which refuses anything these records cannot yet support).
 */
export class GroupConsolidationService {
  readonly access: GroupAccess;
  constructor(private readonly db: Pool) { this.access = new GroupAccess(db); }

  private async lock(c: PoolClient, groupId: string) { await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`group:${groupId}`]); }

  private async requireCompanyAccess(user: string, groupId: string, groupCompanyIds: string[], c: PoolClient) {
    const rows = (await c.query<{ company_id: string }>('SELECT company_id FROM group_companies WHERE group_id=$1 AND id = ANY($2::uuid[])', [groupId, groupCompanyIds])).rows;
    if (rows.length !== new Set(groupCompanyIds).size) throw gErr(404, 'GROUP_COMPANY_NOT_FOUND', 'Company not found in this group');
    await this.access.requireCompanies(user, rows.map((r) => r.company_id), c);
  }

  // ------------------------------------------------------------------ overview (hides everything that touches a company the caller cannot access)
  async overview(user: string, groupId: string) {
    const caps = await this.access.requireGroup(user, groupId, 'group.view');
    const group = (await this.db.query<{ ownership_source: string }>('SELECT ownership_source FROM investment_groups WHERE id=$1', [groupId])).rows[0]!;
    const companies = (await this.db.query<{ id: string; company_id: string }>('SELECT id, company_id FROM group_companies WHERE group_id=$1', [groupId])).rows;
    const ok = await this.access.accessibleCompanies(user, companies.map((x) => x.company_id));
    const visible = new Set(companies.filter((x) => ok.has(x.company_id)).map((x) => x.id));
    const interests = (await this.db.query<{ owner_group_company_id: string; investee_group_company_id: string }>(
      `SELECT ${INTEREST_COLS} FROM group_ownership_interests WHERE group_id=$1 ORDER BY effective_from, id`, [groupId])).rows
      .filter((i) => visible.has(i.owner_group_company_id) && visible.has(i.investee_group_company_id));
    const policies = (await this.db.query(`SELECT ${POLICY_COLS} FROM group_accounting_policy_versions WHERE group_id=$1 ORDER BY framework, version_no`, [groupId])).rows;
    const acquisitions = (await this.db.query<{ investee_group_company_id: string }>(`SELECT ${ACQ_COLS} FROM group_acquisition_records WHERE group_id=$1 ORDER BY acquisition_date, id`, [groupId])).rows
      .filter((a) => visible.has(a.investee_group_company_id));
    const equity = (await this.db.query('SELECT group_account_id, component FROM group_account_equity_components WHERE group_id=$1', [groupId])).rows;
    return { my_capabilities: caps, ownership_source: group.ownership_source, interests, policies, acquisitions, equity_components: equity,
      consolidation: { status: 'preliminary_aggregation', batch: 1, supported: false, note: 'Consolidation accounting is not available yet; runs remain preliminary aggregation.' } };
  }

  // ------------------------------------------------------------------ ownership source of truth
  async setOwnershipSource(user: string, groupId: string, source: 'legacy' | 'interests') {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      await this.lock(c, groupId);
      const cur = (await c.query<{ ownership_source: string; status: string }>('SELECT ownership_source, status FROM investment_groups WHERE id=$1 FOR UPDATE', [groupId])).rows[0]!;
      if (cur.status !== 'active') throw gErr(409, 'GROUP_ARCHIVED', 'The group is archived');
      if (cur.ownership_source === source) return { ownership_source: source };
      await c.query('UPDATE investment_groups SET ownership_source=$2 WHERE id=$1', [groupId, source]);
      await this.access.audit(c, groupId, user, 'group.ownership_source.changed', 'investment_group', groupId, { ownership_source: cur.ownership_source }, { ownership_source: source });
      return { ownership_source: source };
    });
  }

  // ------------------------------------------------------------------ ownership interests
  async createInterest(user: string, groupId: string, i: { owner: string; investee: string; economic: string; voting: string; from: string; to: string | null; formation: string; classification: string; assessmentId: string | null; evidence: string }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      await this.requireCompanyAccess(user, groupId, [i.owner, i.investee], c);
      const row = (await c.query(
        `INSERT INTO group_ownership_interests(group_id,owner_group_company_id,investee_group_company_id,economic_percentage,voting_percentage,effective_from,effective_to,formation_type,classification,control_assessment_id,evidence_reference,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${INTEREST_COLS}`,
        [groupId, i.owner, i.investee, i.economic, i.voting, i.from, i.to, i.formation, i.classification, i.assessmentId, i.evidence, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.ownership_interest.created', 'group_ownership_interest', row.id, null, row);
      return row;
    });
  }

  async endInterest(user: string, groupId: string, id: string, version: number, to: string) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      const before = (await c.query('SELECT * FROM group_ownership_interests WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
      if (!before) throw gErr(404, 'GROUP_OWNERSHIP_INTEREST_NOT_FOUND', 'Ownership record not found');
      await this.requireCompanyAccess(user, groupId, [before.owner_group_company_id, before.investee_group_company_id], c);
      if (before.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'The record changed; reload and retry');
      if (before.effective_to) throw gErr(409, 'GROUP_IMMUTABLE', 'This record can no longer be changed');
      if ((await c.query<{ ok: boolean }>('SELECT $1::date >= effective_from AS ok FROM group_ownership_interests WHERE id=$2', [to, id])).rows[0]?.ok !== true) throw gErr(400, 'GROUP_DATE_RANGE_INVALID', 'Invalid date range: the end date is before the start date');
      const row = (await c.query('UPDATE group_ownership_interests SET effective_to=$2 WHERE id=$1 RETURNING id, effective_to::text, version', [id, to])).rows[0];
      await this.access.audit(c, groupId, user, 'group.ownership_interest.ended', 'group_ownership_interest', id, { effective_to: null }, { effective_to: row.effective_to });
      return row;
    });
  }

  /** Exact derived ownership on one date. Needs access to every company of the group (a path through a hidden company would disclose it). */
  async effective(user: string, groupId: string, asOf: string) {
    await this.access.requireGroupAndAllCompanies(user, groupId, 'group.view');
    const parent = (await this.db.query<{ id: string }>('SELECT id FROM group_companies WHERE group_id=$1 AND is_parent AND is_active', [groupId])).rows[0];
    if (!parent) throw gErr(409, 'GROUP_NO_PARENT', 'The group has no active parent company');
    const rows = (await this.db.query<{ owner_group_company_id: string; investee_group_company_id: string; economic_percentage: string; voting_percentage: string }>(
      `SELECT owner_group_company_id, investee_group_company_id, economic_percentage::text, voting_percentage::text FROM group_ownership_interests
        WHERE group_id=$1 AND effective_from <= $2::date AND (effective_to IS NULL OR effective_to >= $2::date)`, [groupId, asOf])).rows;
    let result;
    try {
      const holdings: Holding[] = rows.map((r) => ({ owner: r.owner_group_company_id, investee: r.investee_group_company_id, economic: parsePercentage(r.economic_percentage), voting: parsePercentage(r.voting_percentage) }));
      result = effectiveInterests(holdings, parent.id);
    } catch (e) { if (e instanceof OwnershipMathError) throw gErr(409, e.code, 'Ownership cannot be computed exactly'); throw e; }
    return { as_of: asOf, parent_group_company_id: parent.id, supported_for_consolidation: false,
      voting_note: 'Voting rights are reported as direct holdings only; control is a documented assessment, never derived from percentages.',
      holdings: [...result.values()].map((e) => ({ group_company_id: e.company, paths: e.paths,
        economic_percentage: fracToPercentString(e.economic), direct_economic_percentage: fracToPercentString(e.direct_economic), indirect_economic_percentage: fracToPercentString(e.indirect_economic),
        economic_exact: { numerator: e.economic.num.toString(), denominator: e.economic.den.toString() }, direct_voting_percentage: fracToPercentString({ num: e.direct_voting_micro, den: 100_000_000n }) })) };
  }

  // ------------------------------------------------------------------ accounting policy versions
  async createPolicy(user: string, groupId: string, i: { framework: string; from: string; to: string | null; policy: unknown }) {
    // Batch 1 (legacy) policies remain stored and untouched; new versions must use the corrected schema 2.
    if (!isPolicyV2(i.policy)) throw gErr(400, 'GROUP_POLICY_SCHEMA_OUTDATED', 'New policy versions must use policy_schema 2');
    const issues = validatePolicy(i.framework, i.policy);
    if (issues.length) throw gErr(400, 'GROUP_POLICY_INVALID', 'The policy is not valid for the framework', { issues });
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.manage', c);
      await this.lock(c, groupId);
      const no = Number((await c.query<{ n: string }>('SELECT (COALESCE(MAX(version_no),0)+1)::text n FROM group_accounting_policy_versions WHERE group_id=$1 AND framework=$2', [groupId, i.framework])).rows[0]!.n);
      const row = (await c.query(
        `INSERT INTO group_accounting_policy_versions(group_id,framework,version_no,effective_from,effective_to,policy,content_hash,created_by) VALUES($1,$2,$3,$4,$5,$6,'',$7) RETURNING ${POLICY_COLS}`,
        [groupId, i.framework, no, i.from, i.to, JSON.stringify(i.policy), user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.policy.created', 'group_accounting_policy', row.id, null, row);
      return row;
    });
  }

  private async lockedPolicy(c: PoolClient, groupId: string, id: string) {
    await this.lock(c, groupId);
    const p = (await c.query<{ id: string; status: string; version: number; framework: string; policy: unknown; effective_from: string }>(
      'SELECT id,status,version,framework,policy,effective_from::text FROM group_accounting_policy_versions WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
    if (!p) throw gErr(404, 'GROUP_POLICY_NOT_FOUND', 'Policy version not found');
    return p;
  }

  async approvePolicy(user: string, groupId: string, id: string, version: number, accountantReference: string) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.assessment.approve', c);
      const p = await this.lockedPolicy(c, groupId, id);
      if (p.status !== 'draft' || p.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current draft can be approved');
      // Re-validated at approval: a matrix change after drafting can never let an invalid version through.
      const issues = validatePolicy(p.framework, p.policy);
      if (issues.length) throw gErr(400, 'GROUP_POLICY_INVALID', 'The policy is not valid for the framework', { issues });
      const row = (await c.query(`UPDATE group_accounting_policy_versions SET status='approved', approved_by=$2, approved_at=NOW(), accountant_reference=$3 WHERE id=$1 RETURNING ${POLICY_COLS}`, [id, user, accountantReference])).rows[0];
      await this.access.audit(c, groupId, user, 'group.policy.approved', 'group_accounting_policy', id, { status: 'draft' }, { status: 'approved', content_hash: row.content_hash }, accountantReference);
      return row;
    });
  }

  async endPolicy(user: string, groupId: string, id: string, version: number, to: string) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.assessment.approve', c);
      const p = await this.lockedPolicy(c, groupId, id);
      if (p.status !== 'approved' || p.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current approved version can be end-dated');
      if (to < p.effective_from) throw gErr(400, 'GROUP_DATE_RANGE_INVALID', 'Invalid date range: the end date is before the start date');
      const row = (await c.query(`UPDATE group_accounting_policy_versions SET effective_to=$2 WHERE id=$1 RETURNING ${POLICY_COLS}`, [id, to])).rows[0];
      await this.access.audit(c, groupId, user, 'group.policy.ended', 'group_accounting_policy', id, { effective_to: null }, { effective_to: to });
      return row;
    });
  }

  async withdrawPolicy(user: string, groupId: string, id: string, version: number, reason: string) {
    return tx(this.db, async (c) => {
      const p = await this.lockedPolicy(c, groupId, id);
      await this.access.requireGroup(user, groupId, p.status === 'approved' ? 'group.assessment.approve' : 'group.manage', c);
      if (!['draft', 'approved'].includes(p.status) || p.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current version can be withdrawn');
      const row = (await c.query(`UPDATE group_accounting_policy_versions SET status='withdrawn', withdrawn_by=$2, withdrawn_at=NOW(), withdraw_reason=$3 WHERE id=$1 RETURNING ${POLICY_COLS}`, [id, user, reason])).rows[0];
      await this.access.audit(c, groupId, user, 'group.policy.withdrawn', 'group_accounting_policy', id, { status: p.status }, { status: 'withdrawn' }, reason);
      return row;
    });
  }

  // ------------------------------------------------------------------ acquisition records
  async createAcquisition(user: string, groupId: string, i: { investee: string; date: string; consideration: string; equity: string; evidence: string; notes: string | null }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      await this.requireCompanyAccess(user, groupId, [i.investee], c);
      const row = (await c.query(
        `INSERT INTO group_acquisition_records(group_id,investee_group_company_id,acquisition_date,consideration_transferred,acquired_equity_book_value,evidence_reference,notes,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${ACQ_COLS}`, [groupId, i.investee, i.date, i.consideration, i.equity, i.evidence, i.notes, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.acquisition.created', 'group_acquisition_record', row.id, null, row);
      return row;
    });
  }

  private async lockedAcquisition(user: string, c: PoolClient, groupId: string, id: string) {
    await this.lock(c, groupId);
    const a = (await c.query<{ id: string; status: string; version: number; investee_group_company_id: string }>('SELECT id,status,version,investee_group_company_id FROM group_acquisition_records WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
    if (!a) throw gErr(404, 'GROUP_ACQUISITION_NOT_FOUND', 'Acquisition record not found');
    await this.requireCompanyAccess(user, groupId, [a.investee_group_company_id], c);
    return a;
  }

  async approveAcquisition(user: string, groupId: string, id: string, version: number) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.assessment.approve', c);
      const a = await this.lockedAcquisition(user, c, groupId, id);
      if (a.status !== 'draft' || a.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current draft can be approved');
      const row = (await c.query(`UPDATE group_acquisition_records SET status='approved', approved_by=$2, approved_at=NOW() WHERE id=$1 RETURNING ${ACQ_COLS}`, [id, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.acquisition.approved', 'group_acquisition_record', id, { status: 'draft' }, { status: 'approved' });
      return row;
    });
  }

  async withdrawAcquisition(user: string, groupId: string, id: string, version: number, reason: string) {
    return tx(this.db, async (c) => {
      const a = await this.lockedAcquisition(user, c, groupId, id);
      await this.access.requireGroup(user, groupId, a.status === 'approved' ? 'group.assessment.approve' : 'group.ownership.manage', c);
      if (!['draft', 'approved'].includes(a.status) || a.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current record can be withdrawn');
      const row = (await c.query(`UPDATE group_acquisition_records SET status='withdrawn', withdrawn_by=$2, withdrawn_at=NOW(), withdraw_reason=$3 WHERE id=$1 RETURNING ${ACQ_COLS}`, [id, user, reason])).rows[0];
      await this.access.audit(c, groupId, user, 'group.acquisition.withdrawn', 'group_acquisition_record', id, { status: a.status }, { status: 'withdrawn' }, reason);
      return row;
    });
  }

  // ------------------------------------------------------------------ equity components
  async setEquityComponent(user: string, groupId: string, accountId: string, component: string | null) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.chart.manage' as GroupCapability, c);
      const acc = (await c.query('SELECT id FROM group_accounts WHERE id=$1 AND group_id=$2', [accountId, groupId])).rows[0];
      if (!acc) throw gErr(404, 'GROUP_ACCOUNT_NOT_FOUND', 'Group account not found');
      if (component === null) await c.query('DELETE FROM group_account_equity_components WHERE group_account_id=$1 AND group_id=$2', [accountId, groupId]);
      else await c.query('INSERT INTO group_account_equity_components(group_account_id,group_id,component,updated_by) VALUES($1,$2,$3,$4) ON CONFLICT (group_account_id) DO UPDATE SET component=EXCLUDED.component, updated_by=EXCLUDED.updated_by', [accountId, groupId, component, user]);
      await this.access.audit(c, groupId, user, 'group.equity_component.set', 'group_account', accountId, null, { component });
      return { group_account_id: accountId, component };
    });
  }
}

export type { Runner };
