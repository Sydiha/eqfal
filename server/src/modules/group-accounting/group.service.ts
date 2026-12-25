import { Pool, PoolClient } from 'pg';
import { GROUP_CAPABILITIES, GroupAccess, GroupCapability, gErr, tx } from './group.access';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';

const CLASSIFICATIONS = ['subsidiary', 'associate', 'joint_arrangement', 'excluded'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

/** Structure, membership, ownership, control assessments, group chart and account mappings. Reports and runs live in group-run.service.ts. */
export class GroupService {
  readonly access: GroupAccess;
  constructor(private readonly db: Pool) { this.access = new GroupAccess(db); }

  // ------------------------------------------------------------------ groups and members
  async listMine(user: string) {
    return (await this.db.query(
      `SELECT g.id, g.name, g.name_ar, g.description, g.status, g.version,
              COALESCE(array_agg(c.capability ORDER BY c.capability) FILTER (WHERE c.capability IS NOT NULL), '{}') AS capabilities
         FROM group_memberships m JOIN investment_groups g ON g.id = m.group_id LEFT JOIN group_member_capabilities c ON c.membership_id = m.id
        WHERE m.user_id = $1 AND m.is_active GROUP BY g.id ORDER BY g.name, g.id`, [user])).rows;
  }

  async create(user: string, input: { name: string; nameAr: string | null; description: string | null }) {
    return tx(this.db, async (c) => {
      const g = (await c.query('INSERT INTO investment_groups(name,name_ar,description,created_by) VALUES($1,$2,$3,$4) RETURNING id,name,name_ar,description,status,version', [input.name, input.nameAr, input.description, user])).rows[0];
      const m = (await c.query<{ id: string }>('INSERT INTO group_memberships(group_id,user_id,created_by) VALUES($1,$2,$2) RETURNING id', [g.id, user])).rows[0]!;
      for (const cap of GROUP_CAPABILITIES) await c.query('INSERT INTO group_member_capabilities(membership_id,capability,granted_by) VALUES($1,$2,$3)', [m.id, cap, user]);
      await this.access.audit(c, g.id, user, 'group.created', 'investment_group', g.id, null, g);
      return g;
    });
  }

  async update(user: string, groupId: string, version: number, patch: { name?: string; nameAr?: string | null; description?: string | null; status?: 'active' | 'archived' }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.manage', c);
      const before = (await c.query('SELECT * FROM investment_groups WHERE id=$1 FOR UPDATE', [groupId])).rows[0];
      if (before.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'The group was modified; reload and retry');
      const after = (await c.query('UPDATE investment_groups SET name=$2,name_ar=$3,description=$4,status=$5,version=version+1,updated_at=NOW() WHERE id=$1 RETURNING id,name,name_ar,description,status,version',
        [groupId, patch.name ?? before.name, patch.nameAr === undefined ? before.name_ar : patch.nameAr, patch.description === undefined ? before.description : patch.description, patch.status ?? before.status])).rows[0];
      await this.access.audit(c, groupId, user, 'group.updated', 'investment_group', groupId, { name: before.name, status: before.status }, { name: after.name, status: after.status });
      return after;
    });
  }

  async detail(user: string, groupId: string) {
    const caps = await this.access.requireGroup(user, groupId, 'group.view');
    const group = (await this.db.query('SELECT id,name,name_ar,description,status,version,ownership_source FROM investment_groups WHERE id=$1', [groupId])).rows[0];
    const companies = (await this.db.query<{ id: string; company_id: string; is_parent: boolean; is_active: boolean; name: string; name_ar: string | null }>(
      'SELECT gc.id, gc.company_id, gc.is_parent, gc.is_active, c.name, c.name_ar FROM group_companies gc JOIN companies c ON c.id = gc.company_id WHERE gc.group_id=$1 ORDER BY gc.is_parent DESC, c.name, gc.id', [groupId])).rows;
    const ok = await this.access.accessibleCompanies(user, companies.map((x) => x.company_id));
    // A company the caller cannot currently access is not disclosed at all: no row, and no ownership, investment or control-assessment
    // record that references it (those carry the basis, evidence and percentages). Only a count of hidden companies is returned.
    const visible = companies.filter((x) => ok.has(x.company_id)).map((x) => ({ ...x, accessible: true }));
    const visibleIds = new Set(visible.map((x) => x.id));
    const investments = (await this.db.query<{ investor_group_company_id: string; investee_group_company_id: string }>(
      `SELECT id, investor_group_company_id, investee_group_company_id, classification, ownership_percentage::text, effective_from::text, effective_to::text, control_assessment_id, exclusion_reason, version
         FROM group_investments WHERE group_id=$1 ORDER BY effective_from, id`, [groupId])).rows.filter((i) => visibleIds.has(i.investor_group_company_id) && visibleIds.has(i.investee_group_company_id));
    const assessments = (await this.db.query<{ group_company_id: string }>(
      `SELECT id, group_company_id, conclusion, effective_from::text, effective_to::text, basis, evidence_reference, status, approved_at, revoked_at, revoke_reason, version
         FROM group_control_assessments WHERE group_id=$1 ORDER BY effective_from, id`, [groupId])).rows.filter((a) => visibleIds.has(a.group_company_id));
    const shown = visible;
    const hidden_company_count = companies.length - visible.length;
    const members = caps.includes('group.manage') ? (await this.db.query(
      `SELECT m.id, m.user_id, u.email, m.is_active, COALESCE(array_agg(c.capability ORDER BY c.capability) FILTER (WHERE c.capability IS NOT NULL), '{}') AS capabilities
         FROM group_memberships m JOIN users u ON u.id = m.user_id LEFT JOIN group_member_capabilities c ON c.membership_id = m.id WHERE m.group_id=$1 GROUP BY m.id, u.email ORDER BY u.email`, [groupId])).rows : [];
    return { group, my_capabilities: caps, companies: shown, hidden_company_count, investments, assessments, members };
  }

  private async assertManagerRemains(c: PoolClient, groupId: string) {
    const n = Number((await c.query<{ n: string }>(
      `SELECT COUNT(*)::text n FROM group_memberships m JOIN group_member_capabilities cp ON cp.membership_id=m.id AND cp.capability='group.manage' WHERE m.group_id=$1 AND m.is_active`, [groupId])).rows[0]!.n);
    if (n < 1) throw gErr(409, 'GROUP_LAST_MANAGER', 'A group must keep at least one active manager');
  }

  async addMember(user: string, groupId: string, email: string, capabilities: string[]) {
    return tx(this.db, async (c) => {
      const mine = await this.access.requireGroup(user, groupId, 'group.manage', c);
      for (const cap of capabilities) if (!mine.includes(cap)) throw gErr(403, 'GROUP_CEILING', 'You cannot grant a group permission you do not hold');
      const target = (await c.query<{ id: string }>('SELECT id FROM users WHERE lower(email)=lower($1) AND is_active', [email])).rows[0];
      if (!target) throw gErr(404, 'GROUP_USER_NOT_FOUND', 'No active user has this email');
      const m = (await c.query<{ id: string }>(
        'INSERT INTO group_memberships(group_id,user_id,created_by) VALUES($1,$2,$3) ON CONFLICT (group_id,user_id) DO UPDATE SET is_active=TRUE RETURNING id', [groupId, target.id, user])).rows[0]!;
      await c.query('DELETE FROM group_member_capabilities WHERE membership_id=$1', [m.id]);
      for (const cap of capabilities) await c.query('INSERT INTO group_member_capabilities(membership_id,capability,granted_by) VALUES($1,$2,$3)', [m.id, cap, user]);
      await this.access.audit(c, groupId, user, 'group.member.set', 'group_membership', m.id, null, { user_id: target.id, capabilities });
      return { id: m.id, user_id: target.id, capabilities };
    });
  }

  async updateMember(user: string, groupId: string, membershipId: string, capabilities: string[] | undefined, isActive: boolean | undefined) {
    return tx(this.db, async (c) => {
      const mine = await this.access.requireGroup(user, groupId, 'group.manage', c);
      const before = (await c.query<{ id: string; is_active: boolean }>('SELECT id,is_active FROM group_memberships WHERE id=$1 AND group_id=$2 FOR UPDATE', [membershipId, groupId])).rows[0];
      if (!before) throw gErr(404, 'GROUP_MEMBER_NOT_FOUND', 'Member not found');
      const prev = (await c.query<{ capability: string }>('SELECT capability FROM group_member_capabilities WHERE membership_id=$1', [membershipId])).rows.map((x) => x.capability);
      if (capabilities) {
        for (const cap of capabilities) if (!mine.includes(cap) && !prev.includes(cap)) throw gErr(403, 'GROUP_CEILING', 'You cannot grant a group permission you do not hold');
        for (const cap of prev) if (!capabilities.includes(cap) && !mine.includes(cap)) throw gErr(403, 'GROUP_CEILING', 'You cannot remove a group permission you do not hold');
        await c.query('DELETE FROM group_member_capabilities WHERE membership_id=$1', [membershipId]);
        for (const cap of capabilities) await c.query('INSERT INTO group_member_capabilities(membership_id,capability,granted_by) VALUES($1,$2,$3)', [membershipId, cap, user]);
      }
      if (isActive !== undefined) await c.query('UPDATE group_memberships SET is_active=$2 WHERE id=$1', [membershipId, isActive]);
      await this.assertManagerRemains(c, groupId);
      await this.access.audit(c, groupId, user, 'group.member.updated', 'group_membership', membershipId, { is_active: before.is_active, capabilities: prev }, { is_active: isActive ?? before.is_active, capabilities: capabilities ?? prev });
      return { id: membershipId };
    });
  }

  // ------------------------------------------------------------------ companies
  async addCompany(user: string, groupId: string, companyId: string, isParent: boolean) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.manage', c);
      await this.access.requireCompanies(user, [companyId], c);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`group:${groupId}`]);
      if (isParent && Number((await c.query<{ n: string }>('SELECT COUNT(*)::text n FROM group_companies WHERE group_id=$1 AND is_parent', [groupId])).rows[0]!.n) > 0) throw gErr(409, 'GROUP_PARENT_EXISTS', 'This group already has a parent company');
      const row = (await c.query(
        `INSERT INTO group_companies(group_id,company_id,is_parent,added_by) VALUES($1,$2,$3,$4)
           ON CONFLICT (group_id,company_id) DO UPDATE SET is_active=TRUE WHERE group_companies.is_active=FALSE AND NOT $3::boolean
           RETURNING id,company_id,is_parent,is_active`, [groupId, companyId, isParent, user])).rows[0];
      if (!row) throw gErr(409, 'GROUP_DUPLICATE_COMPANY', 'This company is already included in the group');
      await this.access.audit(c, groupId, user, 'group.company.added', 'group_company', row.id, null, row);
      return row;
    });
  }

  async deactivateCompany(user: string, groupId: string, groupCompanyId: string) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.manage', c);
      const row = (await c.query<{ company_id: string; is_parent: boolean }>('SELECT company_id,is_parent FROM group_companies WHERE id=$1 AND group_id=$2 FOR UPDATE', [groupCompanyId, groupId])).rows[0];
      if (!row) throw gErr(404, 'GROUP_COMPANY_NOT_FOUND', 'Company not found in this group');
      await this.access.requireCompanies(user, [row.company_id], c);
      if (row.is_parent) throw gErr(409, 'GROUP_PARENT_REQUIRED', 'The parent company cannot be removed');
      const live = await c.query(`SELECT 1 FROM group_investments WHERE group_id=$1 AND (investor_group_company_id=$2 OR investee_group_company_id=$2) AND (effective_to IS NULL OR effective_to >= ${OPERATIONAL_TODAY_SQL}) LIMIT 1`, [groupId, groupCompanyId]);
      if (live.rowCount) throw gErr(409, 'GROUP_COMPANY_HAS_OWNERSHIP', 'End its ownership records first');
      await c.query('UPDATE group_companies SET is_active=FALSE WHERE id=$1', [groupCompanyId]);
      await this.access.audit(c, groupId, user, 'group.company.removed', 'group_company', groupCompanyId, { is_active: true }, { is_active: false });
      return { id: groupCompanyId, is_active: false };
    });
  }

  // ------------------------------------------------------------------ control assessments and ownership
  async createAssessment(user: string, groupId: string, i: { groupCompanyId: string; conclusion: string; from: string; to: string | null; basis: string; evidence: string }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      await this.requireGroupCompanyAccess(user, groupId, [i.groupCompanyId], c);
      const row = (await c.query(
        `INSERT INTO group_control_assessments(group_id,group_company_id,conclusion,effective_from,effective_to,basis,evidence_reference,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id,group_company_id,conclusion,effective_from::text,effective_to::text,basis,evidence_reference,status,version`, [groupId, i.groupCompanyId, i.conclusion, i.from, i.to, i.basis, i.evidence, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.assessment.created', 'group_control_assessment', row.id, null, row);
      return row;
    });
  }

  async approveAssessment(user: string, groupId: string, id: string, version: number) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.assessment.approve', c);
      const a = (await c.query<{ version: number; status: string; group_company_id: string }>('SELECT version,status,group_company_id FROM group_control_assessments WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
      if (!a) throw gErr(404, 'GROUP_ASSESSMENT_NOT_FOUND', 'Assessment not found');
      await this.requireGroupCompanyAccess(user, groupId, [a.group_company_id], c);
      if (a.status !== 'draft' || a.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current draft assessment can be approved');
      const row = (await c.query("UPDATE group_control_assessments SET status='approved',approved_by=$2,approved_at=NOW(),version=version+1 WHERE id=$1 RETURNING id,status,version", [id, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.assessment.approved', 'group_control_assessment', id, { status: 'draft' }, { status: 'approved' });
      return row;
    });
  }

  async revokeAssessment(user: string, groupId: string, id: string, version: number, reason: string) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.assessment.approve', c);
      const a = (await c.query<{ version: number; status: string; group_company_id: string }>('SELECT version,status,group_company_id FROM group_control_assessments WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
      if (!a) throw gErr(404, 'GROUP_ASSESSMENT_NOT_FOUND', 'Assessment not found');
      await this.requireGroupCompanyAccess(user, groupId, [a.group_company_id], c);
      if (a.status === 'revoked' || a.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'The assessment changed; reload and retry');
      const row = (await c.query("UPDATE group_control_assessments SET status='revoked',revoked_by=$2,revoked_at=NOW(),revoke_reason=$3,version=version+1 WHERE id=$1 RETURNING id,status,version", [id, user, reason])).rows[0];
      await this.access.audit(c, groupId, user, 'group.assessment.revoked', 'group_control_assessment', id, { status: a.status }, { status: 'revoked' }, reason);
      return row;
    });
  }

  private async requireGroupCompanyAccess(user: string, groupId: string, groupCompanyIds: string[], c: PoolClient) {
    const rows = (await c.query<{ company_id: string }>('SELECT company_id FROM group_companies WHERE group_id=$1 AND id = ANY($2::uuid[])', [groupId, groupCompanyIds])).rows;
    if (rows.length !== new Set(groupCompanyIds).size) throw gErr(404, 'GROUP_COMPANY_NOT_FOUND', 'Company not found in this group');
    await this.access.requireCompanies(user, rows.map((r) => r.company_id), c);
  }

  async createInvestment(user: string, groupId: string, i: { investor: string; investee: string; classification: Classification; percentage: string; from: string; to: string | null; assessmentId: string | null; exclusionReason: string | null }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      await this.requireGroupCompanyAccess(user, groupId, [i.investor, i.investee], c);
      const row = (await c.query(
        `INSERT INTO group_investments(group_id,investor_group_company_id,investee_group_company_id,classification,ownership_percentage,effective_from,effective_to,control_assessment_id,exclusion_reason,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,investor_group_company_id,investee_group_company_id,classification,ownership_percentage::text,effective_from::text,effective_to::text,control_assessment_id,exclusion_reason,version`,
        [groupId, i.investor, i.investee, i.classification, i.percentage, i.from, i.to, i.assessmentId, i.exclusionReason, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.investment.created', 'group_investment', row.id, null, row);
      return row;
    });
  }

  /** Records are corrected by end-dating and adding a new one; only the end date may change. */
  async endInvestment(user: string, groupId: string, id: string, version: number, to: string) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      const before = (await c.query('SELECT * FROM group_investments WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
      if (!before) throw gErr(404, 'GROUP_INVESTMENT_NOT_FOUND', 'Ownership record not found');
      await this.requireGroupCompanyAccess(user, groupId, [before.investor_group_company_id, before.investee_group_company_id], c);
      if (before.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'The record changed; reload and retry');
      if (!(await c.query('SELECT $1::date >= effective_from AS ok FROM group_investments WHERE id=$2', [to, id])).rows[0]?.ok) throw gErr(400, 'GROUP_DATE_RANGE_INVALID', 'Invalid date range: the end date is before the start date');
      const row = (await c.query('UPDATE group_investments SET effective_to=$2 WHERE id=$1 RETURNING id,effective_to::text,version', [id, to])).rows[0];
      await this.access.audit(c, groupId, user, 'group.investment.ended', 'group_investment', id, { effective_to: before.effective_to }, { effective_to: row.effective_to });
      return row;
    });
  }

  async deleteInvestment(user: string, groupId: string, id: string) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.ownership.manage', c);
      const found = (await c.query('SELECT investor_group_company_id, investee_group_company_id FROM group_investments WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
      if (!found) throw gErr(404, 'GROUP_INVESTMENT_NOT_FOUND', 'Ownership record not found');
      await this.requireGroupCompanyAccess(user, groupId, [found.investor_group_company_id, found.investee_group_company_id], c);
      const before = (await c.query('DELETE FROM group_investments WHERE id=$1 AND group_id=$2 RETURNING *', [id, groupId])).rows[0];
      await this.access.audit(c, groupId, user, 'group.investment.deleted', 'group_investment', id, before, null);
      return { id };
    });
  }

  // ------------------------------------------------------------------ group chart of accounts
  async listAccounts(user: string, groupId: string) {
    await this.access.requireGroup(user, groupId, 'group.view');
    return (await this.db.query('SELECT id,code,name_en,name_ar,account_type,statement_category,is_active,version FROM group_accounts WHERE group_id=$1 ORDER BY code', [groupId])).rows;
  }
  async createAccount(user: string, groupId: string, i: { code: string; nameEn: string; nameAr: string; type: string; category: string }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.chart.manage', c);
      const row = (await c.query('INSERT INTO group_accounts(group_id,code,name_en,name_ar,account_type,statement_category,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,code,name_en,name_ar,account_type,statement_category,is_active,version',
        [groupId, i.code, i.nameEn, i.nameAr, i.type, i.category, user])).rows[0];
      await this.access.audit(c, groupId, user, 'group.account.created', 'group_account', row.id, null, row);
      return row;
    });
  }
  async updateAccount(user: string, groupId: string, id: string, version: number, p: { nameEn?: string; nameAr?: string; isActive?: boolean; code?: string; type?: string; category?: string }) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.chart.manage', c);
      const b = (await c.query('SELECT * FROM group_accounts WHERE id=$1 AND group_id=$2 FOR UPDATE', [id, groupId])).rows[0];
      if (!b) throw gErr(404, 'GROUP_ACCOUNT_NOT_FOUND', 'Group account not found');
      if (b.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'The account changed; reload and retry');
      const row = (await c.query('UPDATE group_accounts SET name_en=$2,name_ar=$3,is_active=$4,code=$5,account_type=$6,statement_category=$7,version=version+1,updated_at=NOW() WHERE id=$1 RETURNING id,code,name_en,name_ar,account_type,statement_category,is_active,version',
        [id, p.nameEn ?? b.name_en, p.nameAr ?? b.name_ar, p.isActive ?? b.is_active, p.code ?? b.code, p.type ?? b.account_type, p.category ?? b.statement_category])).rows[0];
      await this.access.audit(c, groupId, user, 'group.account.updated', 'group_account', id, { code: b.code, name_en: b.name_en, is_active: b.is_active }, { code: row.code, name_en: row.name_en, is_active: row.is_active });
      return row;
    });
  }

  // ------------------------------------------------------------------ mappings
  /** One company's accounts with their mapping and period activity (activity makes an unmapped account a run blocker). */
  async companyMappings(user: string, groupId: string, groupCompanyId: string) {
    await this.access.requireGroup(user, groupId, 'group.mapping.manage');
    const gc = (await this.db.query<{ company_id: string }>('SELECT company_id FROM group_companies WHERE id=$1 AND group_id=$2 AND is_active', [groupCompanyId, groupId])).rows[0];
    if (!gc) throw gErr(404, 'GROUP_COMPANY_NOT_FOUND', 'Company not found in this group');
    await this.access.requireCompanies(user, [gc.company_id]);
    const rows = (await this.db.query(
      `SELECT a.id, a.code, a.name, a.name_ar, a.account_type, a.statement_category, a.is_active, m.group_account_id,
              EXISTS (SELECT 1 FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id AND j.status='posted' WHERE l.company_id=a.company_id AND l.account_id=a.id) AS has_activity
         FROM accounts a LEFT JOIN group_account_mappings m ON m.company_account_id=a.id AND m.group_company_id=$2 WHERE a.company_id=$1 ORDER BY a.code`, [gc.company_id, groupCompanyId])).rows;
    return { group_company_id: groupCompanyId, accounts: rows };
  }

  async setMapping(user: string, groupId: string, groupCompanyId: string, companyAccountId: string, groupAccountId: string | null) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.mapping.manage', c);
      const gc = (await c.query<{ company_id: string }>('SELECT company_id FROM group_companies WHERE id=$1 AND group_id=$2 AND is_active', [groupCompanyId, groupId])).rows[0];
      if (!gc) throw gErr(404, 'GROUP_COMPANY_NOT_FOUND', 'Company not found in this group');
      await this.access.requireCompanies(user, [gc.company_id], c);
      const before = (await c.query('SELECT group_account_id FROM group_account_mappings WHERE group_company_id=$1 AND company_account_id=$2 FOR UPDATE', [groupCompanyId, companyAccountId])).rows[0];
      if (groupAccountId === null) {
        await c.query('DELETE FROM group_account_mappings WHERE group_company_id=$1 AND company_account_id=$2', [groupCompanyId, companyAccountId]);
      } else {
        if (!(await c.query('SELECT 1 FROM accounts WHERE id=$1 AND company_id=$2', [companyAccountId, gc.company_id])).rowCount) throw gErr(404, 'GROUP_COMPANY_ACCOUNT_NOT_FOUND', 'Company account not found');
        await c.query(
          `INSERT INTO group_account_mappings(group_id,group_company_id,company_id,company_account_id,group_account_id,mapped_by) VALUES($1,$2,$3,$4,$5,$6)
             ON CONFLICT (group_company_id,company_account_id) DO UPDATE SET group_account_id=EXCLUDED.group_account_id, mapped_by=EXCLUDED.mapped_by, mapped_at=NOW()`,
          [groupId, groupCompanyId, gc.company_id, companyAccountId, groupAccountId, user]);
      }
      await this.access.audit(c, groupId, user, 'group.mapping.set', 'group_account_mapping', companyAccountId, before ?? null, { group_account_id: groupAccountId });
      return { company_account_id: companyAccountId, group_account_id: groupAccountId };
    });
  }
}
