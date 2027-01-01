import { Pool, PoolClient } from 'pg';
import { operationalDate } from '../../operational-date';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { TARGET_AUTHORIZATION_POLICY_VERSION } from '../memberships/authorization-policy';
import { SystemAdminService } from '../memberships/system-admin.service';
import { AccessPolicyError } from '../memberships/access-policy-error';
import { loadReconciliationSettings, loadReconciliationSettingsOf, ReconciliationMode } from '../banking/bank-reconciliation-core';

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

/** The bank accounts that are not set up for a mandatory reconciliation, per company, in two queries whatever the number of companies. */
async function readinessOf(db: Db, companyIds: string[], today = operationalDate()): Promise<Map<string, ReadinessIssue[]>> {
  const currencies = new Map((await db.query<{ company_id: string; functional_currency: string }>(
    `SELECT DISTINCT ON (company_id) company_id,functional_currency FROM company_accounting_profiles WHERE company_id=ANY($1::uuid[]) AND workflow_status='approved' AND effective_from<=$2::date AND (effective_to IS NULL OR effective_to>=$2::date)
      ORDER BY company_id,effective_from DESC,version_no DESC`, [companyIds, today])).rows.map((row) => [row.company_id, row.functional_currency]));
  const { rows } = await db.query<{ company_id: string; id: string; display_name: string; currency_code: string; linked: boolean }>(
    `SELECT a.company_id,a.id,a.display_name,a.currency_code,
            EXISTS(SELECT 1 FROM bank_account_ledger_links k WHERE k.company_id=a.company_id AND k.bank_account_id=a.id AND k.valid_from<=$2::date AND (k.valid_to IS NULL OR k.valid_to>=$2::date)) AS linked
       FROM bank_accounts a WHERE a.company_id=ANY($1::uuid[]) AND a.is_active ORDER BY a.display_name,a.id`, [companyIds, today]);
  const result = new Map<string, ReadinessIssue[]>(companyIds.map((id) => [id, []]));
  for (const row of rows) {
    const issues = result.get(row.company_id)!, currency = currencies.get(row.company_id);
    if (currency === undefined && !issues.some((issue) => issue.code === 'accounting_currency_missing')) issues.unshift({ code: 'accounting_currency_missing', bank_account_id: null, label: null });
    if (!row.linked) issues.push({ code: 'bank_account_unlinked', bank_account_id: row.id, label: row.display_name });
    if (currency !== undefined && row.currency_code.trim() !== currency) issues.push({ code: 'bank_currency_unsupported', bank_account_id: row.id, label: row.display_name });
  }
  return result;
}

const PENDING_ROLES = `SELECT r.company_id,r.id,r.name,(SELECT COUNT(*)::int FROM memberships m WHERE m.role_id=r.id AND m.company_id=r.company_id AND m.is_active) AS members
  FROM roles r WHERE r.company_id=ANY($1::uuid[]) AND NOT r.is_full_access AND r.authorization_policy_key IN ('company_manager','finance_manager') AND r.authorization_policy_version<${TARGET_AUTHORIZATION_POLICY_VERSION}
  ORDER BY r.name,r.id`;

/** What is still missing in each company, for the activation screen and the home alert. */
async function policyStatuses(db: Db, companyIds: string[]): Promise<Array<Omit<PolicyStatus, 'name' | 'name_ar'>>> {
  const pending = (await db.query<{ company_id: string; id: string; name: string; members: number }>(PENDING_ROLES, [companyIds])).rows;
  const roles = new Map<string, PolicyStatus['roles_pending']>(companyIds.map((id) => [id, []]));
  for (const { company_id, ...role } of pending) roles.get(company_id)!.push(role);
  const settings = await loadReconciliationSettingsOf(db as Pool, companyIds);
  const issues = await readinessOf(db, companyIds);
  return companyIds.map((id) => {
    const own = settings.get(id)!, waiting = roles.get(id)!;
    return { company_id: id, roles_pending: waiting, reconciliation_mode: own.mode, enforce_from: own.enforce_from, issues: issues.get(id)!, active: waiting.length === 0 && enforcedNow(own) };
  });
}

export const companyPolicyStatus = async (db: Db, companyId: string) => (await policyStatuses(db, [companyId]))[0]!;

export class PolicyActivationService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly pool: Pool) {}

  async list(): Promise<PolicyStatus[]> {
    const companies = (await this.pool.query<{ id: string; name: string; name_ar: string | null }>('SELECT id,name,name_ar FROM companies WHERE is_active ORDER BY created_at,id')).rows;
    const statuses = await policyStatuses(this.pool, companies.map((company) => company.id));
    return statuses.map((status, index) => ({ ...status, name: companies[index]!.name, name_ar: companies[index]!.name_ar }));
  }

  async activate(companyId: string, actor: string): Promise<Omit<PolicyStatus, 'name' | 'name_ar'>> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await SystemAdminService.isActiveSystemAdmin(client, actor))) throw new AccessPolicyError('Only an active System Admin can activate company policies', 'ACCESS_SYSTEM_ADMIN_REQUIRED');
      if (!(await client.query('SELECT 1 FROM companies WHERE id=$1 AND is_active FOR SHARE', [companyId])).rowCount) throw new AccessPolicyError('Company is not active', 'ACCESS_COMPANY_INACTIVE');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`bank-reconciliation-settings:${companyId}`]);
      for (const role of (await client.query<{ id: string }>(PENDING_ROLES, [[companyId]])).rows) {
        await client.query(`UPDATE roles SET authorization_policy_version=${TARGET_AUTHORIZATION_POLICY_VERSION} WHERE id=$1 AND company_id=$2`, [role.id, companyId]);
        await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'authorization.policy.activate', entity_type: 'role', entity_id: role.id, before_data: { version: 0 }, after_data: { version: TARGET_AUTHORIZATION_POLICY_VERSION } }, client);
      }
      const before = await loadReconciliationSettings(client, companyId);
      const issues = (await readinessOf(client, [companyId])).get(companyId)!;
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
