-- Migration 153 (EQFAL-REMEDIATION-001 batch A, G-20): inactivity timeout and optional TOTP second factor.
-- Additive only: two session columns and one new table. No existing row of business data is changed.
-- Existing sessions start their inactivity clock at migration time. Sign-in events use the existing append-only system_audit_log (075).
-- TOTP secrets are stored encrypted (AES-256-GCM, key derived from SESSION_SECRET); recovery codes are stored as SHA-256 hashes only.
-- Rollback (the previous build ignores these objects; a user with MFA enabled then signs in with the password alone):
--   DROP TABLE user_mfa; ALTER TABLE sessions DROP COLUMN mfa_pending, DROP COLUMN last_activity_at;
--   DELETE FROM _schema_migrations WHERE filename = '153_session_idle_and_mfa.sql';

ALTER TABLE sessions
  ADD COLUMN last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN mfa_pending BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE user_mfa (
  user_id               UUID        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_encrypted      TEXT        NOT NULL,
  enabled_at            TIMESTAMPTZ,                       -- NULL while enrollment is not confirmed with a first code
  last_used_step        BIGINT      NOT NULL DEFAULT 0,    -- a code is accepted once: later codes must have a higher time step
  recovery_code_hashes  TEXT[]      NOT NULL DEFAULT '{}', -- unused codes only; a used code is removed
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
