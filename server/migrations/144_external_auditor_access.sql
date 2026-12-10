-- Migration 144: external auditor access (additive, backward compatible).
-- * roles.is_external_auditor marks the restricted "External Auditor" role (created on demand per company by the grant service).
-- * external_audit_grants scopes an auditor membership to one explicit fiscal year of the same company; revocable, optionally expiring.
-- * Two capabilities: external_audit.access (read-only auditor portal) and external_audit.grant.manage (grant/revoke).
-- No existing role, capability grant, posted or historical record is changed. Rollback: DROP TABLE external_audit_grants;
-- ALTER TABLE roles DROP COLUMN is_external_auditor; DELETE FROM capabilities WHERE id LIKE 'external_audit.%'.

ALTER TABLE roles ADD COLUMN IF NOT EXISTS is_external_auditor BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE roles ADD CONSTRAINT roles_external_auditor_not_full_access CHECK (NOT (is_external_auditor AND is_full_access));

INSERT INTO capabilities (id) VALUES ('external_audit.access'), ('external_audit.grant.manage') ON CONFLICT (id) DO NOTHING;

-- The company administrator (Company Manager role) may manage auditor grants. Standard-policy roles (v1) already resolve every capability;
-- Full Access holds it through the wildcard; no other default role receives it. Idempotent.
INSERT INTO role_capabilities (role_id, capability_id)
SELECT id, 'external_audit.grant.manage' FROM roles WHERE authorization_policy_key = 'company_manager' AND NOT is_external_auditor
ON CONFLICT DO NOTHING;

CREATE TABLE external_audit_grants (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  membership_id      UUID        NOT NULL REFERENCES memberships(id) ON DELETE CASCADE,
  fiscal_year_id     UUID        NOT NULL,
  granted_by_user_id UUID        NOT NULL REFERENCES users(id),
  granted_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at         TIMESTAMPTZ,
  note               TEXT        CHECK (note IS NULL OR char_length(note) <= 500),
  revoked_at         TIMESTAMPTZ,
  revoked_by_user_id UUID        REFERENCES users(id),
  FOREIGN KEY (fiscal_year_id, company_id) REFERENCES fiscal_years(id, company_id) ON DELETE CASCADE,
  CHECK ((revoked_at IS NULL) = (revoked_by_user_id IS NULL)),
  CHECK (expires_at IS NULL OR expires_at > granted_at)
);
CREATE UNIQUE INDEX external_audit_grants_one_active_idx ON external_audit_grants (membership_id, fiscal_year_id) WHERE revoked_at IS NULL;
CREATE INDEX external_audit_grants_company_idx ON external_audit_grants (company_id, fiscal_year_id);
