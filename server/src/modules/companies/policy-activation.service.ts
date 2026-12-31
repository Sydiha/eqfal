import { Pool, PoolClient } from 'pg';
import { operationalDate } from '../../operational-date';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { TARGET_AUTHORIZATION_POLICY_VERSION } from '../memberships/authorization-policy';
import { SystemAdminService } from '../memberships/system-admin.service';
import { AccessPolicyError } from '../memberships/access-policy-error';
import { loadReconciliationSettings, ReconciliationMode } from '../banking/bank-reconciliation-core';

/**
 * Activates the two settings the Owner approved for every company (EQFAL-REMEDIATION-001, G-10): the approved manager roles and
 * the mandatory bank statement reconciliation. Nothing is switched on silently: a System Admin runs it, every change is audited, and
 * reconciliation becomes mandatory only where the bank accounts are set up for it. A company that is not ready moves to "warn" and
 * keeps closing its months while the listed items are fixed.
 */
export type ReadinessCode = 'bank_account_unlinked' | 'accounting_currency_missing' | 'bank_currency_unsupported';
export interface ReadinessIssue { code: ReadinessCode; bank_account_id: string | null; label: string | null }
export interface PolicyStatus {
  company_id: string; name: string; name_ar: string | null;
  roles_pending: Array<{ id: string; name: string; members: number }>;
  reconciliation_mode: ReconciliationMode; enforce_from: string | null;
  issues: ReadinessIssue[]; active: boolean;
}
type Db = Pick<Pool, 'query'> | PoolClient;

/** First day of the current operational month: earlier months are never blocked retroactively. */
export const enforcementStart = (today = operationalDate()): string => `${today.slice(0, 8)}01`;

/** Mandatory from a later month on is a warning until then, so it does not count as active. */
const enforcedNow = (settings: { mode: string; enforce_from: string | null }) => settings.mode === 'enforce' && settings.enforce_from !== null && settings.enforce_from <= operationalDate();

export async function reconciliationReadiness(db: Db, companyId: string, today = operationalDate()): Promise<ReadinessIssue[]> {
  const currency = (await db.query<{ functional_currency: string }>(
    `SELECT functional_currency FROM company_accounting_profiles WHERE company_id=$1 AND workflow_status='approved' AND effective_from<=$2::date AND (effective_to IS NULL OR effective_to>=$2::date)
      ORDER BY effective_from DESC, version_no DESC LIMIT 1`, [companyId, today])).rows[0]?.functional_currency ?? null;
  const { rows } = await db.query<{ id: string; display_name: string; currency_code: string; linked: boolean }>(
    `SELECT a.id,a.display_name,a.currency_code,
            EXISTS(SELECT 1 FROM bank_account_ledger_links k WHERE k.company_id=a.company_id AND k.bank_account_id=a.id AND k.valid_from<=$2::date AND (k.valid_to IS NULL OR k.valid_to>=$2::date)) AS linked
       FROM bank_accounts a WHERE a.company_id=$1 AND a.is_active ORDER BY a.display_name,a.id`, [companyId, today]);
  const issues: ReadinessIssue[] = [];
  if (rows.length > 0 && currency === null) issues.push({ code: 'accounting_currency_missing', bank_account_id: null, label: null });
  for (const row of rows) {
    if (!row.linked) issues.push({ code: 'bank_account_unlinked', bank_account_id: row.id, label: row.display_name });
    if (currency !== null && row.currency_code.trim() !== currency) issues.push({ code: 'bank_currency_unsupported', bank_account_id: row.id, label: row.display_name });
  }
  return issues;
}

const PENDING_ROLES = `SELECT r.id,r.name,(SELECT COUNT(*)::int FROM memberships m WHERE m.role_id=r.id AND m.company_id=r.company_id AND m.is_active) AS members
  FROM roles r WHERE r.company_id=$1 AND NOT r.is_full_access AND r.authorization_policy_key IN ('company_manager','finance_manager') AND r.authorization_policy_version<${TARGET_AUTHORIZATION_POLICY_VERSION}
  ORDER BY r.name,r.id`;

/** What is still missing in one company, for the activation screen and the home alert. */
export async function companyPolicyStatus(db: Db, companyId: string): Promise<Omit<PolicyStatus, 'name' | 'name_ar'>> {
  const roles = (await db.query<{ id: string; name: string; members: number }>(PENDING_ROLES, [companyId])).rows;
  const settings = await loadReconciliationSettings(db as Pool, companyId);
  const issues = await reconciliationReadiness(db, companyId);
  return { company_id: companyId, roles_pending: roles, reconciliation_mode: settings.mode, enforce_from: settings.enforce_from, issues, active: roles.length === 0 && enforcedNow(settings) };
}

export class PolicyActivationService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly pool: Pool) {}

  async list(): Promise<PolicyStatus[]> {
    const companies = (await this.pool.query<{ id: string; name: string; name_ar: string | null }>('SELECT id,name,name_ar FROM companies WHERE is_active ORDER BY created_at,id')).rows;
    const result: PolicyStatus[] = [];
    for (const company of companies) result.push({ ...(await companyPolicyStatus(this.pool, company.id)), name: company.name, name_ar: company.name_ar });
    return result;
  }

  async activate(companyId: string, actor: string): Promise<Omit<PolicyStatus, 'name' | 'name_ar'>> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await SystemAdminService.isActiveSystemAdmin(client, actor))) throw new AccessPolicyError('Only an active System Admin can activate company policies', 'ACCESS_SYSTEM_ADMIN_REQUIRED');
      if (!(await client.query('SELECT 1 FROM companies WHERE id=$1 AND is_active FOR SHARE', [companyId])).rowCount) throw new AccessPolicyError('Company is not active', 'ACCESS_COMPANY_INACTIVE');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`bank-reconciliation-settings:${companyId}`]);
      for (const role of (await client.query<{ id: string }>(PENDING_ROLES, [companyId])).rows) {
        await client.query(`UPDATE roles SET authorization_policy_version=${TARGET_AUTHORIZATION_POLICY_VERSION} WHERE id=$1 AND company_id=$2`, [role.id, companyId]);
        await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'authorization.policy.activate', entity_type: 'role', entity_id: role.id, before_data: { version: 0 }, after_data: { version: TARGET_AUTHORIZATION_POLICY_VERSION } }, client);
      }
      const before = await loadReconciliationSettings(client, companyId);
      const issues = await reconciliationReadiness(client, companyId);
      const target: ReconciliationMode = issues.length === 0 ? 'enforce' : 'warn';
      if (!enforcedNow(before) && (before.mode === 'enforce' ? target === 'enforce' : before.mode !== target)) {
        await writeReconciliationSettings(client, companyId, actor, target);
        await this.audit.logEvent({
          company_id: companyId, actor_user_id: actor, action: 'bank_reconciliation.settings', entity_type: 'bank_reconciliation_settings', entity_id: companyId,
          before_data: { mode: before.mode, enforce_from: before.enforce_from }, after_data: { mode: target, enforce_from: target === 'enforce' ? enforcementStart() : null, readiness_issues: issues },
        }, client);
      }
      const after = await companyPolicyStatus(client, companyId);
      await client.query('COMMIT');
      return after;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }
}

export async function writeReconciliationSettings(client: PoolClient, companyId: string, actor: string, mode: 'warn' | 'enforce'): Promise<void> {
  await client.query(
    `INSERT INTO company_bank_reconciliation_settings(company_id,mode,enforce_from,version,updated_by,updated_at) VALUES($1,$2,$3,1,$4,NOW())
     ON CONFLICT (company_id) DO UPDATE SET mode=EXCLUDED.mode,enforce_from=EXCLUDED.enforce_from,version=company_bank_reconciliation_settings.version+1,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,
    [companyId, mode, mode === 'enforce' ? enforcementStart() : null, actor]);
}
