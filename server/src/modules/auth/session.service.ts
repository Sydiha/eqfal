import crypto from 'crypto';
import { Pool } from 'pg';
import bcrypt from 'bcrypt';
import { AuthService } from '../users/auth.service';
import { MembershipRepository, ActiveCompanyMembership } from '../memberships/membership.repository';
import { ActiveSessionRow, SessionRepository } from './session.repository';
import { recordAuthEvent } from './auth-events';
import { isMfaEnabled, isPrivilegedAccount, mfaPolicy } from './mfa.service';
import { UserRepository } from '../users/user.repository';
import { PasswordPolicyViolation, validateNewPassword } from '../users/password-policy';
import { AuditLogRepository } from '../audit-log/audit-log.repository';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface AllowedCompany {
  id: string;
  name: string;
  name_ar: string | null;
}

export interface AuthSessionContext {
  user: {
    id: string;
    email: string;
    /** Administrator-entered name (migration 095); null when not set. The UI then shows the email. */
    displayName: string | null;
    /** Global System Admin (users.is_system_admin). Display/UX hint only; every check is re-derived server-side. */
    isSystemAdmin: boolean;
    /** Set by an administrative reset: the API allows only change-password, session read and logout until it is cleared. */
    mustChangePassword: boolean;
    /** The password was accepted but the second factor was not entered yet: nothing but the code, session read and logout is allowed. */
    mfaPending?: boolean;
    /** Policy requires a second factor and the account has none: only enrollment, session read, password change and logout are allowed. */
    mfaEnrollmentRequired?: boolean;
  };
  allowedCompanies: AllowedCompany[];
  activeCompanyId: string | null;
  capabilities: string[];
}

/** Session as returned to the client: adds the active company's role, for display only (never used for authorization). */
export interface SessionView extends AuthSessionContext {
  activeRole: { name: string; isFullAccess: boolean } | null;
}

export interface LoginResult extends AuthSessionContext {
  token: string;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function toAllowedCompanies(rows: ActiveCompanyMembership[]): AllowedCompany[] {
  return rows.map((row) => ({
    id: row.company_id,
    name: row.company_name,
    name_ar: row.company_name_ar,
  }));
}

export class SessionService {
  private readonly auth: AuthService;
  private readonly memberships: MembershipRepository;
  private readonly sessions: SessionRepository;

  constructor(private readonly pool: Pool) {
    this.auth = new AuthService(pool);
    this.memberships = new MembershipRepository(pool);
    this.sessions = new SessionRepository(pool);
  }

  /** The only way a request obtains a session: an idle one is removed (recorded once), a live one restarts its inactivity clock. */
  private async liveSession(token: string): Promise<ActiveSessionRow | null> {
    const session = await this.sessions.findActiveByTokenHash(hashToken(token));
    if (!session) return null;
    if (session.idle) {
      const userId = await this.sessions.deleteByTokenHash(hashToken(token));
      if (userId) await recordAuthEvent(this.pool, 'auth.session.idle_timeout', userId);
      return null;
    }
    if (session.touch_due) await this.sessions.touch(session.id);
    return session;
  }

  /** Reveals nothing about companies or permissions before the second factor. */
  private pendingContext(session: Pick<ActiveSessionRow, 'user_id' | 'user_email' | 'user_display_name'>): AuthSessionContext {
    return {
      user: { id: session.user_id, email: session.user_email, displayName: session.user_display_name ?? null, isSystemAdmin: false, mustChangePassword: false, mfaPending: true },
      allowedCompanies: [], activeCompanyId: null, capabilities: [],
    };
  }

  private async enrollment(userId: string): Promise<{ mfaEnrollmentRequired?: true }> {
    if (mfaPolicy() !== 'privileged') return {};
    return !(await isMfaEnabled(this.pool, userId)) && await isPrivilegedAccount(this.pool, userId) ? { mfaEnrollmentRequired: true } : {};
  }

  /**
   * Companies the user may select: every active company for an active System Admin (global authority), otherwise only
   * companies with an active membership. The System Admin flag comes from the same users row that authenticated the
   * request (session join or login lookup), never from client input.
   */
  private selectableCompanies(userId: string, isSystemAdmin: boolean): Promise<ActiveCompanyMembership[]> {
    return isSystemAdmin
      ? this.memberships.listAllActiveCompaniesForSystemAdmin(userId)
      : this.memberships.listActiveCompaniesForUser(userId);
  }

  async login(email: string, password: string, ip?: string): Promise<LoginResult | null> {
    const user = await this.auth.authenticate(email, password);
    if (!user) {
      const known = (await this.pool.query<{ id: string }>('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email])).rows[0];
      await recordAuthEvent(this.pool, 'auth.login.failed', known?.id ?? null, { ip });
      return null;
    }
    const mfaPending = await isMfaEnabled(this.pool, user.id);

    const isSystemAdmin = user.is_system_admin === true;
    const memberships = await this.selectableCompanies(user.id, isSystemAdmin);
    const activeCompanyId = memberships[0]?.company_id ?? null;
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    await this.sessions.create({
      userId: user.id,
      tokenHash,
      activeCompanyId,
      expiresAt,
      mfaPending,
    });
    await recordAuthEvent(this.pool, 'auth.login', user.id, { ip, ...(mfaPending ? { reason: 'second_factor_pending' } : {}) });
    // Best effort: housekeeping must never fail a valid login.
    await this.sessions.deleteExpiredForUser(user.id).catch(() => undefined);

    if (mfaPending) {
      return { token, ...this.pendingContext({ user_id: user.id, user_email: user.email, user_display_name: user.display_name ?? null }) };
    }

    const capabilities = activeCompanyId
      ? await this.memberships.getActiveCapabilities(user.id, activeCompanyId)
      : [];

    return {
      token,
      user: { id: user.id, email: user.email, displayName: user.display_name ?? null, isSystemAdmin, mustChangePassword: user.must_change_password === true, ...(await this.enrollment(user.id)) },
      allowedCompanies: toAllowedCompanies(memberships),
      activeCompanyId,
      capabilities,
    };
  }

  async getContext(token: string): Promise<AuthSessionContext | null> {
    const session = await this.liveSession(token);
    if (!session) return null;
    if (session.mfa_pending) return this.pendingContext(session);

    const memberships = await this.selectableCompanies(session.user_id, session.user_is_system_admin === true);
    const allowedIds = new Set(memberships.map((m) => m.company_id));
    const reconciledCompanyId =
      session.active_company_id && allowedIds.has(session.active_company_id)
        ? session.active_company_id
        : memberships[0]?.company_id ?? null;

    if (reconciledCompanyId !== session.active_company_id) {
      await this.sessions.updateActiveCompany(session.id, reconciledCompanyId);
    }

    const capabilities = reconciledCompanyId
      ? await this.memberships.getActiveCapabilities(session.user_id, reconciledCompanyId)
      : [];

    return {
      user: { id: session.user_id, email: session.user_email, displayName: session.user_display_name ?? null, isSystemAdmin: session.user_is_system_admin === true, mustChangePassword: session.user_must_change_password === true, ...(await this.enrollment(session.user_id)) },
      allowedCompanies: toAllowedCompanies(memberships),
      activeCompanyId: reconciledCompanyId,
      capabilities,
    };
  }

  async switchCompany(token: string, requestedCompanyId: string): Promise<AuthSessionContext | 'forbidden' | null> {
    const session = await this.liveSession(token);
    if (!session) return null;
    if (session.user_must_change_password === true || session.mfa_pending) return 'forbidden';

    const memberships = await this.selectableCompanies(session.user_id, session.user_is_system_admin === true);
    const target = memberships.find((m) => m.company_id === requestedCompanyId);
    if (!target) return 'forbidden';

    await this.sessions.updateActiveCompany(session.id, requestedCompanyId);
    const capabilities = await this.memberships.getActiveCapabilities(
      session.user_id,
      requestedCompanyId,
    );

    return {
      user: { id: session.user_id, email: session.user_email, displayName: session.user_display_name ?? null, isSystemAdmin: session.user_is_system_admin === true, mustChangePassword: false },
      allowedCompanies: toAllowedCompanies(memberships),
      activeCompanyId: requestedCompanyId,
      capabilities,
    };
  }

  /** Adds the role of the active company's membership (null for a System Admin without membership, or no role). */
  async view(context: AuthSessionContext): Promise<SessionView> {
    const role = context.activeCompanyId ? await this.memberships.getActiveRole(context.user.id, context.activeCompanyId) : null;
    return { ...context, activeRole: role ? { name: role.name, isFullAccess: role.is_full_access } : null };
  }

  async logout(token: string, ip?: string): Promise<void> {
    const userId = await this.sessions.deleteByTokenHash(hashToken(token));
    if (userId) await recordAuthEvent(this.pool, 'auth.logout', userId, { ip });
  }

  /**
   * Own password change. Verifies the current password, applies the password policy, then in ONE transaction stores the new
   * hash, clears must_change_password, ends EVERY session of the user (including other devices) and opens a fresh session
   * for this browser, so the current user stays signed in while any stolen or stale session dies.
   */
  async changePassword(token: string, currentPassword: string, newPassword: string):
    Promise<{ token: string; context: AuthSessionContext } | 'invalid_current' | PasswordPolicyViolation | null> {
    const session = await this.liveSession(token);
    if (!session || session.mfa_pending) return null;
    const users = new UserRepository(this.pool);
    const user = await users.findById(session.user_id);
    if (!user || !user.is_active) return null;
    if (!(await bcrypt.compare(currentPassword, user.password_hash))) return 'invalid_current';
    const violation = validateNewPassword(newPassword, { email: user.email, currentPassword });
    if (violation) return violation;

    const hash = await bcrypt.hash(newPassword, 12);
    const newToken = crypto.randomBytes(32).toString('base64url');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await users.setPassword(user.id, hash, false, client);
      await this.sessions.deleteAllForUser(user.id, client);
      await this.sessions.create({ userId: user.id, tokenHash: hashToken(newToken), activeCompanyId: session.active_company_id, expiresAt: new Date(Date.now() + SESSION_TTL_MS) }, client);
      if (session.active_company_id) {
        await new AuditLogRepository().logEvent({ company_id: session.active_company_id, actor_user_id: user.id, action: 'auth.password.change', entity_type: 'user', entity_id: user.id, before_data: null, after_data: { sessions_revoked: true } }, client);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const context = await this.getContext(newToken);
    if (!context) return null;
    return { token: newToken, context };
  }
}
