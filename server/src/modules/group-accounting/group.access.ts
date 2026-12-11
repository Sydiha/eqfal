import { Pool, PoolClient } from 'pg';
import { MembershipRepository } from '../memberships/membership.repository';

type Runner = Pick<Pool | PoolClient, 'query'>;

export class GroupError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); }
}
export const gErr = (status: number, code: string, message: string, details?: unknown) => new GroupError(status, code, message, details);

export const GROUP_CAPABILITIES = [
  'group.view', 'group.manage', 'group.ownership.manage', 'group.assessment.approve', 'group.chart.manage', 'group.mapping.manage',
  'group.run.create', 'group.run.approve', 'group.adjustment.create', 'group.adjustment.approve', 'group.report.export',
  'group.elimination.decide', 'group.restatement.create', 'group.restatement.approve',
] as const;
export type GroupCapability = (typeof GROUP_CAPABILITIES)[number];
/** Company capability a user must hold in EVERY company whose figures a group operation reads. */
export const COMPANY_READ_CAPABILITY = 'accounting.view';

/**
 * Group authorization. Two independent layers, both fail closed:
 *  1. explicit group membership holding the group capability (never derived from company roles, ownership or related-party links);
 *  2. the caller's own, currently active access to each company involved (checked on every call, so revoked access takes effect immediately,
 *     including for historical runs, snapshots and exports).
 */
export class GroupAccess {
  private readonly memberships: MembershipRepository;
  constructor(private readonly db: Pool) { this.memberships = new MembershipRepository(db); }

  async groupCapabilities(userId: string, groupId: string, r: Runner = this.db): Promise<string[] | null> {
    const rows = (await r.query<{ capability: string | null }>(
      `SELECT c.capability FROM group_memberships m JOIN investment_groups g ON g.id = m.group_id
         JOIN users u ON u.id = m.user_id AND u.is_active = TRUE
         LEFT JOIN group_member_capabilities c ON c.membership_id = m.id
        WHERE m.group_id = $1 AND m.user_id = $2 AND m.is_active = TRUE`, [groupId, userId])).rows;
    return rows.length === 0 ? null : rows.flatMap((x) => (x.capability ? [x.capability] : []));
  }

  /** Non-members see "not found" (the group's existence is not disclosed); members lacking the capability see 403. */
  async requireGroup(userId: string, groupId: string, capability: GroupCapability, r: Runner = this.db): Promise<string[]> {
    const caps = await this.groupCapabilities(userId, groupId, r);
    if (!caps) throw gErr(404, 'GROUP_NOT_FOUND', 'Group not found');
    if (!caps.includes(capability)) throw gErr(403, 'GROUP_FORBIDDEN', 'You do not hold the required group permission');
    return caps;
  }

  async accessibleCompanies(userId: string, companyIds: string[], r?: Runner): Promise<Set<string>> {
    const ok = new Set<string>();
    for (const id of new Set(companyIds)) {
      const caps = await this.memberships.resolveCompanyCapabilities(userId, id, r as PoolClient | undefined);
      if (caps && caps.includes(COMPANY_READ_CAPABILITY)) ok.add(id);
    }
    return ok;
  }

  /** Every listed company must be accessible NOW. The error discloses only how many are not (never which). */
  async requireCompanies(userId: string, companyIds: string[], r?: Runner): Promise<void> {
    const ok = await this.accessibleCompanies(userId, companyIds, r);
    const denied = [...new Set(companyIds)].filter((id) => !ok.has(id)).length;
    if (denied > 0) throw gErr(403, 'GROUP_COMPANY_ACCESS_DENIED', 'Your access to one or more companies in this group is missing or revoked', { denied_count: denied });
  }

  /** Every listed company must grant the caller this company capability now (count-only error, like requireCompanies). */
  async requireCompanyCapability(userId: string, companyIds: string[], capability: string, r?: Runner): Promise<void> {
    let denied = 0;
    for (const id of new Set(companyIds)) {
      const caps = await this.memberships.resolveCompanyCapabilities(userId, id, r as PoolClient | undefined);
      if (!caps || !caps.includes(capability)) denied++;
    }
    if (denied > 0) throw gErr(403, 'GROUP_COMPANY_CAPABILITY_REQUIRED', `This operation needs ${capability} in every company of the group`, { denied_count: denied });
  }

  async activeGroupCompanyIds(groupId: string, r: Runner = this.db): Promise<string[]> {
    return (await r.query<{ company_id: string }>('SELECT company_id FROM group_companies WHERE group_id = $1 AND is_active ORDER BY company_id', [groupId])).rows.map((x) => x.company_id);
  }

  /** Full check used by every run, report, adjustment and export operation. */
  async requireGroupAndAllCompanies(userId: string, groupId: string, capability: GroupCapability, r: Runner = this.db): Promise<string[]> {
    const caps = await this.requireGroup(userId, groupId, capability, r);
    await this.requireCompanies(userId, await this.activeGroupCompanyIds(groupId, r), r);
    return caps;
  }

  async audit(r: Runner, groupId: string, actor: string, action: string, entityType: string, entityId: string, before: unknown, after: unknown, reason?: string | null) {
    await r.query('INSERT INTO group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,before_data,after_data,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [groupId, actor, action, entityType, entityId, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), reason ?? null]);
  }
}

export async function tx<T>(db: Pool, fn: (c: PoolClient) => Promise<T>, isolation = ''): Promise<T> {
  const c = await db.connect();
  try {
    await c.query(`BEGIN${isolation ? ` ISOLATION LEVEL ${isolation}` : ''}`);
    const v = await fn(c);
    await c.query('COMMIT');
    return v;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw translateDbError(e);
  } finally { c.release(); }
}

const DB_MESSAGES: Record<string, [number, string, string]> = {
  '23P01': [409, 'GROUP_OVERLAP', 'This record overlaps an existing one for the same period'],
  '23505': [409, 'GROUP_DUPLICATE', 'This record already exists'],
  '23503': [409, 'GROUP_REFERENCE_CONFLICT', 'This record is still referenced elsewhere'],
  '23514': [409, 'GROUP_RULE_VIOLATION', 'The change violates a group accounting rule'],
  '55000': [409, 'GROUP_IMMUTABLE', 'This record can no longer be changed'],
};
export function translateDbError(e: unknown): unknown {
  if (e instanceof GroupError) return e;
  const err = e as { code?: string; message?: string; constraint?: string };
  if (err.code && ['22007', '22008', '22003', '22P02', '22001'].includes(err.code)) return new GroupError(400, 'GROUP_INVALID', 'Invalid value');
  const hit = err.code ? DB_MESSAGES[err.code] : undefined;
  if (!hit) return e;
  const m = err.message ?? '';
  // Consolidation-foundation triggers (migration 145) raise their stable code as the message.
  if (/^GROUP_[A-Z_]+$/.test(m)) return new GroupError(hit[0], m, hit[2]);
  const code = err.constraint === 'group_investments_basis_check' ? 'GROUP_ASSESSMENT_REQUIRED' : /circular/.test(m) ? 'GROUP_CIRCULAR_OWNERSHIP' : /overlapping ownership/.test(m) ? 'GROUP_OWNERSHIP_OVERLAP' : /overlapping approved/.test(m) ? 'GROUP_ASSESSMENT_OVERLAP'
    : /assessment/.test(m) ? 'GROUP_ASSESSMENT_REQUIRED' : /parent company cannot be an investee/.test(m) ? 'GROUP_PARENT_NOT_INVESTEE' : /statement category differ|no statement classification/.test(m) ? 'GROUP_MAPPING_TYPE_MISMATCH'
    : /balanced/.test(m) ? 'GROUP_ADJUSTMENT_UNBALANCED' : hit[1];
  return new GroupError(hit[0], code, hit[2]);
}
