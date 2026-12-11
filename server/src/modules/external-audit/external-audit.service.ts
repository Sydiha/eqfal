import { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';

export const EXTERNAL_AUDIT_ACCESS = 'external_audit.access';
export const EXTERNAL_AUDIT_GRANT_MANAGE = 'external_audit.grant.manage';
export const EXTERNAL_AUDITOR_ROLE_NAME = 'External Auditor';

export class ExternalAuditNotFoundError extends Error {}
export class ExternalAuditForbiddenError extends Error { constructor(public code = 'EXTERNAL_AUDIT_NOT_GRANTED') { super('Forbidden'); } }
export class ExternalAuditConflictError extends Error { constructor(message: string, public code: string) { super(message); } }

export interface GrantInput { membershipId: string; fiscalYearId: string; expiresAt: string | null; note: string | null }
export interface GrantView {
  id: string; membership_id: string; fiscal_year_id: string; fiscal_year_name: string; user_email: string; user_display_name: string | null;
  granted_at: string; expires_at: string | null; revoked_at: string | null; note: string | null; status: 'active' | 'expired' | 'revoked'; membership_active: boolean;
}

/**
 * External auditor access (migration 144). An auditor is an ordinary membership whose role is the restricted External Auditor role (one capability:
 * external_audit.access) plus an explicit, revocable, optionally expiring grant for one fiscal year of the same company. The grant is checked on every
 * request against the live database; nothing is cached in the session. It confers read access to the audit package only, never posting, approval or closing.
 */
export class ExternalAuditService {
  private audit = new AuditLogRepository();
  constructor(private db: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try { await c.query('BEGIN'); const v = await fn(c); await c.query('COMMIT'); return v; }
    catch (e) { await c.query('ROLLBACK'); throw e; }
    finally { c.release(); }
  }

  /** Finds or creates the company's restricted auditor role. It holds exactly one capability. */
  private async ensureAuditorRole(company: string, c: PoolClient): Promise<string> {
    let role = (await c.query<{ id: string }>('SELECT id FROM roles WHERE company_id=$1 AND is_external_auditor=TRUE ORDER BY created_at LIMIT 1', [company])).rows[0];
    if (!role) {
      const taken = (await c.query('SELECT 1 FROM roles WHERE company_id=$1 AND name=$2', [company, EXTERNAL_AUDITOR_ROLE_NAME])).rowCount;
      const name = taken ? `${EXTERNAL_AUDITOR_ROLE_NAME} (restricted)` : EXTERNAL_AUDITOR_ROLE_NAME;
      role = (await c.query<{ id: string }>('INSERT INTO roles(company_id,name,is_full_access,is_external_auditor) VALUES($1,$2,FALSE,TRUE) RETURNING id', [company, name])).rows[0]!;
    }
    await c.query('INSERT INTO role_capabilities(role_id,capability_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [role.id, EXTERNAL_AUDIT_ACCESS]);
    return role.id;
  }

  grant(company: string, actor: string, input: GrantInput): Promise<GrantView> {
    return this.tx(async (c) => {
      const m = (await c.query<{ id: string; user_id: string; role_id: string | null; is_active: boolean; role_is_auditor: boolean | null; is_system_admin: boolean; user_active: boolean }>(
        `SELECT m.id,m.user_id,m.role_id,m.is_active,r.is_external_auditor role_is_auditor,u.is_system_admin,u.is_active user_active
         FROM memberships m JOIN users u ON u.id=m.user_id LEFT JOIN roles r ON r.id=m.role_id AND r.company_id=m.company_id
         WHERE m.id=$1 AND m.company_id=$2 FOR UPDATE OF m`, [input.membershipId, company])).rows[0];
      if (!m) throw new ExternalAuditNotFoundError();
      if (!(await c.query('SELECT 1 FROM fiscal_years WHERE id=$1 AND company_id=$2', [input.fiscalYearId, company])).rowCount) throw new ExternalAuditNotFoundError();
      if (!m.is_active || !m.user_active) throw new ExternalAuditConflictError('The membership is not active', 'EXTERNAL_AUDIT_MEMBERSHIP_INACTIVE');
      if (m.user_id === actor) throw new ExternalAuditConflictError('You cannot grant external audit access to yourself', 'EXTERNAL_AUDIT_SELF_GRANT');
      if (m.is_system_admin) throw new ExternalAuditConflictError('A System Admin cannot be an external auditor', 'EXTERNAL_AUDIT_SYSTEM_ADMIN');
      if (m.role_id && !m.role_is_auditor) throw new ExternalAuditConflictError('This member already holds an internal role; use a separate account for the auditor', 'EXTERNAL_AUDIT_MEMBERSHIP_HAS_INTERNAL_ROLE');
      if (input.expiresAt && !(new Date(input.expiresAt).getTime() > Date.now())) throw new ExternalAuditConflictError('Expiry must be in the future', 'EXTERNAL_AUDIT_INVALID_EXPIRY');
      const roleId = await this.ensureAuditorRole(company, c);
      if (!m.role_id) await c.query('UPDATE memberships SET role_id=$3,updated_at=NOW() WHERE id=$1 AND company_id=$2', [m.id, company, roleId]);
      let id: string;
      try {
        id = (await c.query<{ id: string }>('INSERT INTO external_audit_grants(company_id,membership_id,fiscal_year_id,granted_by_user_id,expires_at,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
          [company, m.id, input.fiscalYearId, actor, input.expiresAt, input.note])).rows[0]!.id;
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new ExternalAuditConflictError('An active grant already exists for this member and fiscal year', 'EXTERNAL_AUDIT_GRANT_EXISTS');
        throw e;
      }
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'external_audit.access_granted', entity_type: 'external_audit_grant', entity_id: id, before_data: null,
        after_data: { membership_id: m.id, fiscal_year_id: input.fiscalYearId, expires_at: input.expiresAt, role_assigned: !m.role_id } }, c);
      return (await this.listWith(company, c, id))[0]!;
    });
  }

  revoke(company: string, actor: string, grantId: string): Promise<GrantView> {
    return this.tx(async (c) => {
      const row = (await c.query<{ id: string; membership_id: string; fiscal_year_id: string }>(
        'UPDATE external_audit_grants SET revoked_at=NOW(),revoked_by_user_id=$3 WHERE id=$1 AND company_id=$2 AND revoked_at IS NULL RETURNING id,membership_id,fiscal_year_id', [grantId, company, actor])).rows[0];
      if (!row) throw new ExternalAuditNotFoundError();
      await this.audit.logEvent({ company_id: company, actor_user_id: actor, action: 'external_audit.access_revoked', entity_type: 'external_audit_grant', entity_id: row.id,
        before_data: { membership_id: row.membership_id, fiscal_year_id: row.fiscal_year_id }, after_data: { revoked: true } }, c);
      return (await this.listWith(company, c, row.id))[0]!;
    });
  }

  /** Choices for the grant form: members who may become auditors (no internal role) and the company's fiscal years. */
  async options(company: string, actor: string) {
    const members = (await this.db.query(
      `SELECT m.id membership_id,u.email,u.display_name FROM memberships m JOIN users u ON u.id=m.user_id AND u.is_active=TRUE AND u.is_system_admin=FALSE
       LEFT JOIN roles r ON r.id=m.role_id AND r.company_id=m.company_id WHERE m.company_id=$1 AND m.is_active=TRUE AND m.user_id<>$2 AND (m.role_id IS NULL OR r.is_external_auditor=TRUE) ORDER BY u.email`, [company, actor])).rows;
    const fiscal_years = (await this.db.query('SELECT id,name,start_date::text,end_date::text,status FROM fiscal_years WHERE company_id=$1 ORDER BY start_date DESC', [company])).rows;
    return { members, fiscal_years };
  }

  list(company: string): Promise<GrantView[]> { return this.listWith(company, this.db); }
  private async listWith(company: string, r: Pool | PoolClient, grantId?: string): Promise<GrantView[]> {
    return (await r.query<GrantView>(
      `SELECT g.id,g.membership_id,g.fiscal_year_id,f.name fiscal_year_name,u.email user_email,u.display_name user_display_name,g.granted_at::text,g.expires_at::text,g.revoked_at::text,g.note,m.is_active membership_active,
         CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked' WHEN g.expires_at IS NOT NULL AND g.expires_at<=NOW() THEN 'expired' ELSE 'active' END status
       FROM external_audit_grants g JOIN memberships m ON m.id=g.membership_id AND m.company_id=g.company_id JOIN users u ON u.id=m.user_id JOIN fiscal_years f ON f.id=g.fiscal_year_id AND f.company_id=g.company_id
       WHERE g.company_id=$1 AND ($2::uuid IS NULL OR g.id=$2) ORDER BY g.granted_at DESC,g.id`, [company, grantId ?? null])).rows;
  }

  /** Fiscal years the caller may currently audit in this company. Never lists anything else about the company. */
  async yearsFor(company: string, userId: string) {
    return (await this.db.query(
      `SELECT f.id,f.name,f.start_date::text,f.end_date::text,f.status,g.expires_at::text FROM external_audit_grants g
       JOIN memberships m ON m.id=g.membership_id AND m.company_id=g.company_id AND m.is_active=TRUE
       JOIN roles r ON r.id=m.role_id AND r.company_id=m.company_id AND r.is_external_auditor=TRUE
       JOIN users u ON u.id=m.user_id AND u.is_active=TRUE AND u.is_system_admin=FALSE
       JOIN fiscal_years f ON f.id=g.fiscal_year_id AND f.company_id=g.company_id
       WHERE g.company_id=$1 AND m.user_id=$2 AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>NOW()) ORDER BY f.start_date DESC`, [company, userId])).rows;
  }

  /** Per-request authorization: active membership + auditor role + unrevoked, unexpired grant for exactly this company and fiscal year. */
  async authorize(company: string, userId: string, fiscalYearId: string): Promise<{ grantId: string }> {
    const r = (await this.db.query<{ id: string }>(
      `SELECT g.id FROM external_audit_grants g
       JOIN memberships m ON m.id=g.membership_id AND m.company_id=g.company_id AND m.is_active=TRUE
       JOIN roles r ON r.id=m.role_id AND r.company_id=m.company_id AND r.is_external_auditor=TRUE
       JOIN users u ON u.id=m.user_id AND u.is_active=TRUE AND u.is_system_admin=FALSE
       WHERE g.company_id=$1 AND g.fiscal_year_id=$2 AND m.user_id=$3 AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>NOW())`, [company, fiscalYearId, userId])).rows[0];
    if (!r) throw new ExternalAuditForbiddenError();
    return { grantId: r.id };
  }

  async logAccess(company: string, actor: string, action: 'external_audit.package_viewed' | 'external_audit.document_downloaded', entityId: string, data: Record<string, unknown>) {
    await this.tx((c) => this.audit.logEvent({ company_id: company, actor_user_id: actor, action, entity_type: action === 'external_audit.package_viewed' ? 'fiscal_year' : 'document', entity_id: entityId, before_data: null, after_data: data }, c));
  }
}
