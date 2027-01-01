import { Pool, PoolClient } from 'pg';

export type AuthEvent =
  | 'auth.login' | 'auth.login.failed' | 'auth.logout' | 'auth.session.idle_timeout'
  | 'auth.mfa.verified' | 'auth.mfa.failed' | 'auth.mfa.enabled' | 'auth.mfa.disabled' | 'auth.mfa.recovery_code_used';

/**
 * Sign-in events go to the append-only system_audit_log: they belong to an account, not to a company.
 * The text typed as an email for an unknown account is never stored (people type passwords there by mistake).
 */
export async function recordAuthEvent(
  db: Pick<Pool, 'query'> | PoolClient, event: AuthEvent, userId: string | null, details: { ip?: string; reason?: string } = {},
): Promise<void> {
  await db.query(
    `INSERT INTO system_audit_log (actor_user_id, actor_label, action, target_user_id, before_data, after_data)
     VALUES ($1, $2, $3, $1, NULL, $4)`,
    [userId, userId ? null : 'unknown-account', event, JSON.stringify(details)],
  );
}
