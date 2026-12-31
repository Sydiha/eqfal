import { Pool, PoolClient } from 'pg';

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  active_company_id: string | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
  last_activity_at: Date;
  mfa_pending: boolean;
}

/** A session without any request for this long is ended (Owner decision, 2026-12-31). */
export const IDLE_TIMEOUT_MINUTES = 30;

export interface ActiveSessionRow extends SessionRow {
  user_email: string;
  user_is_system_admin: boolean;
  user_must_change_password: boolean;
  user_display_name: string | null;
  /** No request for IDLE_TIMEOUT_MINUTES: the session has ended and must not be used. */
  idle?: boolean;
  /** The inactivity clock is written at most once a minute per session. */
  touch_due?: boolean;
}

export class SessionRepository {
  constructor(private readonly pool: Pool) {}

  async create(input: {
    userId: string;
    tokenHash: string;
    activeCompanyId: string | null;
    expiresAt: Date;
    /** A session that replaces one which already passed the second factor (password change). */
    secondFactorPassed?: boolean;
  }, client?: PoolClient): Promise<SessionRow> {
    const { rows } = await (client ?? this.pool).query<SessionRow>(
      // The lock makes a sign-in and turning the second factor on wait for each other: either the session is pending, or it is ended with the others.
      `WITH factor AS (SELECT enabled_at FROM user_mfa WHERE user_id = $1 FOR SHARE)
       INSERT INTO sessions (user_id, token_hash, active_company_id, expires_at, mfa_pending)
       VALUES ($1, $2, $3, $4, NOT $5 AND EXISTS (SELECT 1 FROM factor WHERE enabled_at IS NOT NULL))
       RETURNING *`,
      [input.userId, input.tokenHash, input.activeCompanyId, input.expiresAt, input.secondFactorPassed === true],
    );
    return rows[0] as SessionRow;
  }

  /** Unexpired session of an active user. The caller must refuse a row marked `idle` (SessionService.liveSession). */
  async findActiveByTokenHash(tokenHash: string): Promise<ActiveSessionRow | null> {
    const { rows } = await this.pool.query<ActiveSessionRow>(
      `SELECT s.*, u.email AS user_email, u.is_system_admin AS user_is_system_admin,
              u.must_change_password AS user_must_change_password, u.display_name AS user_display_name,
              s.last_activity_at <= NOW() - make_interval(mins => $2) AS idle,
              s.last_activity_at < NOW() - INTERVAL '1 minute' AS touch_due
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1
         AND s.expires_at > NOW()
         AND u.is_active = TRUE`,
      [tokenHash, IDLE_TIMEOUT_MINUTES],
    );
    return rows[0] ?? null;
  }

  /** Restarts the inactivity clock. */
  async touch(sessionId: string): Promise<void> {
    await this.pool.query("UPDATE sessions SET last_activity_at = NOW() WHERE id = $1", [sessionId]);
  }

  async updateActiveCompany(sessionId: string, companyId: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE sessions
       SET active_company_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [companyId, sessionId],
    );
  }

  async deleteByTokenHash(tokenHash: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ user_id: string }>('DELETE FROM sessions WHERE token_hash = $1 RETURNING user_id', [tokenHash]);
    return rows[0]?.user_id ?? null;
  }

  /** Housekeeping: removes this user's expired sessions so the table cannot grow without bound. Never touches live sessions. */
  async deleteExpiredForUser(userId: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE user_id = $1 AND expires_at <= NOW()', [userId]);
  }

  /** Ends every session of a user (password change or reset). */
  async deleteAllForUser(userId: string, client?: PoolClient): Promise<void> {
    await (client ?? this.pool).query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  }
}
