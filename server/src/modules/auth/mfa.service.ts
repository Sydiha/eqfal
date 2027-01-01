import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { isPubliclyExposed, isUsableSessionSecret } from '../../config/production-config';
import { Pool, PoolClient } from 'pg';
import config from '../../config';
import { recordAuthEvent } from './auth-events';
import { base32Encode, decryptSecret, encryptSecret, matchTotp } from './totp';

export type MfaErrorCode = 'MFA_NOT_CONFIGURED' | 'MFA_ALREADY_ENABLED' | 'MFA_NOT_ENABLED' | 'MFA_ENROLLMENT_NOT_STARTED' | 'MFA_INVALID_CODE' | 'INVALID_CURRENT_PASSWORD' | 'MFA_REQUIRED_BY_POLICY' | 'MFA_SECRET_UNREADABLE';
export class MfaError extends Error { constructor(readonly code: MfaErrorCode) { super(code); } }

interface MfaRow { user_id: string; secret_encrypted: string; enabled_at: Date | null; last_used_step: string; recovery_code_hashes: string[] }

const RECOVERY_CODES = 10;
const hashRecovery = (code: string) => crypto.createHash('sha256').update(code.replace(/[\s-]/g, '').toLowerCase()).digest('hex');

export type MfaPolicy = 'optional' | 'privileged';
/** "privileged": the second factor is mandatory for System Admins and company/finance managers. Always so once the app is publicly exposed; MFA_REQUIRED=privileged asks for it earlier. */
export function mfaPolicy(env: NodeJS.ProcessEnv = process.env): MfaPolicy { return env['MFA_REQUIRED'] === 'privileged' || isPubliclyExposed(env) ? 'privileged' : 'optional'; }

export async function isMfaEnabled(db: Pick<Pool, 'query'> | PoolClient, userId: string): Promise<boolean> {
  const { rows } = await db.query('SELECT 1 FROM user_mfa WHERE user_id=$1 AND enabled_at IS NOT NULL', [userId]);
  return rows.length > 0;
}

/** Accounts that hold company-wide or global financial authority. */
export async function isPrivilegedAccount(db: Pick<Pool, 'query'>, userId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM users u WHERE u.id=$1 AND (u.is_system_admin OR EXISTS (
       SELECT 1 FROM memberships m JOIN roles r ON r.id=m.role_id AND r.company_id=m.company_id
        WHERE m.user_id=u.id AND m.is_active AND (r.is_full_access OR r.authorization_policy_key IN ('company_manager','finance_manager'))))`, [userId]);
  return rows.length > 0;
}

export class MfaService {
  constructor(private readonly pool: Pool, private readonly sessionSecret: string = config.sessionSecret) {}

  /** Unreadable only when SESSION_SECRET changed after enrollment: recovery codes still work, or an administrator resets the factor. */
  private secretOf(row: MfaRow): Buffer {
    try { return decryptSecret(row.secret_encrypted, this.sessionSecret); } catch { throw new MfaError('MFA_SECRET_UNREADABLE'); }
  }

  private async tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  private async lock(client: PoolClient, userId: string): Promise<MfaRow | null> {
    return (await client.query<MfaRow>('SELECT * FROM user_mfa WHERE user_id=$1 FOR UPDATE', [userId])).rows[0] ?? null;
  }
  private async assertPassword(userId: string, password: string): Promise<void> {
    const row = (await this.pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id=$1 AND is_active', [userId])).rows[0];
    if (!row || !(await bcrypt.compare(password, row.password_hash))) throw new MfaError('INVALID_CURRENT_PASSWORD');
  }

  async status(userId: string): Promise<{ enabled: boolean; available: boolean; recovery_codes_left: number; required: boolean }> {
    const row = (await this.pool.query<{ enabled: boolean; left: number }>(
      'SELECT enabled_at IS NOT NULL AS enabled, cardinality(recovery_code_hashes) AS left FROM user_mfa WHERE user_id=$1', [userId])).rows[0];
    return {
      enabled: row?.enabled === true, available: isUsableSessionSecret(this.sessionSecret), recovery_codes_left: row?.enabled ? Number(row.left) : 0,
      required: mfaPolicy() === 'privileged' && await isPrivilegedAccount(this.pool, userId),
    };
  }

  /** Issues a new secret. It has no effect until confirmed with a code, and can be restarted until then. */
  async start(userId: string, email: string, password: string): Promise<{ secret: string; otpauth_url: string }> {
    if (!isUsableSessionSecret(this.sessionSecret)) throw new MfaError('MFA_NOT_CONFIGURED');
    await this.assertPassword(userId, password);
    const secret = crypto.randomBytes(20);
    const { rowCount } = await this.pool.query(
      `INSERT INTO user_mfa(user_id,secret_encrypted) VALUES($1,$2)
       ON CONFLICT(user_id) DO UPDATE SET secret_encrypted=EXCLUDED.secret_encrypted,last_used_step=0,updated_at=NOW() WHERE user_mfa.enabled_at IS NULL`,
      [userId, encryptSecret(secret, this.sessionSecret)]);
    if (!rowCount) throw new MfaError('MFA_ALREADY_ENABLED');
    const text = base32Encode(secret);
    return { secret: text, otpauth_url: `otpauth://totp/EQFAL:${encodeURIComponent(email)}?secret=${text}&issuer=EQFAL&algorithm=SHA1&digits=6&period=30` };
  }

  /** Turns the second factor on, returns the one-time recovery codes (shown once) and ends the user's other sessions. */
  async confirm(userId: string, code: string, keepTokenHash: string): Promise<{ recovery_codes: string[] }> {
    return this.tx(async (client) => {
      const row = await this.lock(client, userId);
      if (!row) throw new MfaError('MFA_ENROLLMENT_NOT_STARTED');
      if (row.enabled_at) throw new MfaError('MFA_ALREADY_ENABLED');
      const step = matchTotp(this.secretOf(row), code, Number(row.last_used_step));
      if (step === null) throw new MfaError('MFA_INVALID_CODE');
      const codes = Array.from({ length: RECOVERY_CODES }, () => { const raw = crypto.randomBytes(8).toString('hex'); return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12)}`; });
      await client.query('UPDATE user_mfa SET enabled_at=NOW(),last_used_step=$2,recovery_code_hashes=$3,updated_at=NOW() WHERE user_id=$1', [userId, step, codes.map(hashRecovery)]);
      await client.query('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [userId, keepTokenHash]);
      await recordAuthEvent(client, 'auth.mfa.enabled', userId);
      return { recovery_codes: codes };
    });
  }

  /** Accepts a current code or an unused recovery code, once each. Returns null when neither matches. */
  private async consume(client: PoolClient, userId: string, code: string): Promise<'totp' | 'recovery' | null> {
    const row = await this.lock(client, userId);
    if (!row?.enabled_at) throw new MfaError('MFA_NOT_ENABLED');
    if (/^\d{6}$/.test(code)) {
      const step = matchTotp(this.secretOf(row), code, Number(row.last_used_step));
      if (step === null) return null;
      await client.query('UPDATE user_mfa SET last_used_step=$2,updated_at=NOW() WHERE user_id=$1', [userId, step]);
      return 'totp';
    }
    const hash = hashRecovery(code);
    if (!row.recovery_code_hashes.includes(hash)) return null;
    await client.query('UPDATE user_mfa SET recovery_code_hashes=array_remove(recovery_code_hashes,$2),updated_at=NOW() WHERE user_id=$1', [userId, hash]);
    return 'recovery';
  }

  /** Completes a sign-in whose password was already accepted. */
  async verifySession(userId: string, tokenHash: string, code: string, ip?: string): Promise<boolean> {
    const ok = await this.tx(async (client) => {
      const used = await this.consume(client, userId, code);
      if (!used) return false;
      await client.query('UPDATE sessions SET mfa_pending=FALSE,last_activity_at=NOW(),updated_at=NOW() WHERE token_hash=$1 AND user_id=$2', [tokenHash, userId]);
      await recordAuthEvent(client, used === 'recovery' ? 'auth.mfa.recovery_code_used' : 'auth.mfa.verified', userId, { ip });
      return true;
    });
    if (!ok) await recordAuthEvent(this.pool, 'auth.mfa.failed', userId, { ip });
    return ok;
  }

  async disable(userId: string, password: string, code: string): Promise<void> {
    if (mfaPolicy() === 'privileged' && await isPrivilegedAccount(this.pool, userId)) throw new MfaError('MFA_REQUIRED_BY_POLICY');
    await this.assertPassword(userId, password);
    await this.tx(async (client) => {
      if (!(await this.consume(client, userId, code))) throw new MfaError('MFA_INVALID_CODE');
      await client.query('DELETE FROM user_mfa WHERE user_id=$1', [userId]);
      await recordAuthEvent(client, 'auth.mfa.disabled', userId);
    });
  }
}
