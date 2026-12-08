-- Migration 142: group (aggregated) reporting foundation.
-- Additive only. Rollback (only while empty): DROP the group_* tables, investment_groups and the functions below.
-- Principles:
--  * A group is a reporting scope SEPARATE from every company. Company data, roles and journals are never copied, moved or edited here.
--  * Group access is explicit (group_memberships + group capabilities). It never grants access to a company; every operation re-checks each
--    included company in the application layer. linked_company_id / related-party relationships are NOT used for authorization or control.
--  * Control is a documented, approved assessment. Ownership percentage alone never creates a subsidiary.
--  * Runs capture immutable snapshots of closed-year trial balances. Group adjustments live only in group_adjustment_* tables.
--  * Output is preliminary group AGGREGATION, not compliant consolidated financial statements. No accounting policy is encoded here.

CREATE TABLE investment_groups (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  name_ar     TEXT        CHECK (name_ar IS NULL OR char_length(btrim(name_ar)) BETWEEN 1 AND 200),
  description TEXT        CHECK (description IS NULL OR char_length(description) <= 1000),
  status      TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by  UUID        NOT NULL REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version     INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE TABLE group_memberships (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id   UUID        NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_active  BOOLEAN     NOT NULL DEFAULT TRUE,
  created_by UUID        NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (group_id, user_id),
  UNIQUE (id, group_id)
);
CREATE INDEX group_memberships_user_idx ON group_memberships (user_id) WHERE is_active;

CREATE TABLE group_member_capabilities (
  membership_id UUID        NOT NULL REFERENCES group_memberships(id) ON DELETE CASCADE,
  capability    TEXT        NOT NULL CHECK (capability IN (
    'group.view','group.manage','group.ownership.manage','group.assessment.approve','group.chart.manage','group.mapping.manage',
    'group.run.create','group.run.approve','group.adjustment.create','group.adjustment.approve','group.report.export')),
  granted_by    UUID        NOT NULL REFERENCES users(id),
  granted_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (membership_id, capability)
);

CREATE TABLE group_companies (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id   UUID        NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  company_id UUID        NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  is_parent  BOOLEAN     NOT NULL DEFAULT FALSE,
  is_active  BOOLEAN     NOT NULL DEFAULT TRUE,
  added_by   UUID        NOT NULL REFERENCES users(id),
  added_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (group_id, company_id),       -- no duplicate inclusion
  UNIQUE (id, group_id),
  UNIQUE (id, company_id),
  CONSTRAINT group_companies_parent_active CHECK (NOT is_parent OR is_active)
);
CREATE UNIQUE INDEX group_companies_one_parent_uidx ON group_companies (group_id) WHERE is_parent;

CREATE TABLE group_control_assessments (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id             UUID        NOT NULL,
  group_company_id     UUID        NOT NULL,
  conclusion           TEXT        NOT NULL CHECK (conclusion IN ('control','significant_influence','joint_control','none')),
  effective_from       DATE        NOT NULL,
  effective_to         DATE,
  basis                TEXT        NOT NULL CHECK (char_length(btrim(basis)) BETWEEN 10 AND 4000),
  evidence_reference   TEXT        NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  status               TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','revoked')),
  created_by           UUID        NOT NULL REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by          UUID        REFERENCES users(id),
  approved_at          TIMESTAMPTZ,
  revoked_by           UUID        REFERENCES users(id),
  revoked_at           TIMESTAMPTZ,
  revoke_reason        TEXT        CHECK (revoke_reason IS NULL OR char_length(btrim(revoke_reason)) BETWEEN 1 AND 500),
  version              INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  FOREIGN KEY (group_company_id, group_id) REFERENCES group_companies(id, group_id) ON DELETE RESTRICT,
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK ((status = 'draft' AND approved_by IS NULL AND revoked_by IS NULL)
      OR (status = 'approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND revoked_by IS NULL)
      OR (status = 'revoked' AND revoked_by IS NOT NULL AND revoked_at IS NOT NULL AND revoke_reason IS NOT NULL))
);

CREATE TABLE group_investments (
  id                        UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                  UUID         NOT NULL,
  investor_group_company_id UUID         NOT NULL,
  investee_group_company_id UUID         NOT NULL,
  classification            TEXT         NOT NULL CHECK (classification IN ('subsidiary','associate','joint_arrangement','excluded')),
  ownership_percentage      NUMERIC(7,4) NOT NULL CHECK (ownership_percentage >= 0 AND ownership_percentage <= 100),
  effective_from            DATE         NOT NULL,
  effective_to              DATE,
  control_assessment_id     UUID,
  exclusion_reason          TEXT         CHECK (exclusion_reason IS NULL OR char_length(btrim(exclusion_reason)) BETWEEN 1 AND 1000),
  created_by                UUID         NOT NULL REFERENCES users(id),
  created_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  version                   INTEGER      NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  FOREIGN KEY (investor_group_company_id, group_id) REFERENCES group_companies(id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (investee_group_company_id, group_id) REFERENCES group_companies(id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (control_assessment_id, group_id) REFERENCES group_control_assessments(id, group_id) ON DELETE RESTRICT,
  CHECK (investor_group_company_id <> investee_group_company_id),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CONSTRAINT group_investments_basis_check CHECK ((classification = 'excluded' AND exclusion_reason IS NOT NULL) OR (classification <> 'excluded' AND control_assessment_id IS NOT NULL))
);
CREATE INDEX group_investments_investee_idx ON group_investments (group_id, investee_group_company_id, effective_from);

CREATE TABLE group_accounts (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id           UUID        NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  code               TEXT        NOT NULL CHECK (char_length(btrim(code)) BETWEEN 1 AND 50),
  name_en            TEXT        NOT NULL CHECK (char_length(btrim(name_en)) BETWEEN 1 AND 200),
  name_ar            TEXT        NOT NULL CHECK (char_length(btrim(name_ar)) BETWEEN 1 AND 200),
  account_type       TEXT        NOT NULL CHECK (account_type IN ('asset','liability','equity','revenue','expense')),
  statement_category TEXT        NOT NULL,
  is_active          BOOLEAN     NOT NULL DEFAULT TRUE,
  created_by         UUID        NOT NULL REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version            INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  UNIQUE (group_id, code),
  CONSTRAINT group_accounts_category_check CHECK (
    (account_type = 'asset' AND statement_category IN ('current_asset','non_current_asset')) OR
    (account_type = 'liability' AND statement_category IN ('current_liability','non_current_liability')) OR
    (account_type = 'equity' AND statement_category = 'equity') OR
    (account_type = 'revenue' AND statement_category IN ('revenue','finance_income','other_income')) OR
    (account_type = 'expense' AND statement_category IN ('cost_of_sales','operating_expense','finance_expense','other_expense')))
);

CREATE TABLE group_account_mappings (
  group_id          UUID        NOT NULL,
  group_company_id  UUID        NOT NULL,
  company_id        UUID        NOT NULL,
  company_account_id UUID       NOT NULL,
  group_account_id  UUID        NOT NULL,
  mapped_by         UUID        NOT NULL REFERENCES users(id),
  mapped_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_company_id, company_account_id),
  FOREIGN KEY (group_company_id, group_id) REFERENCES group_companies(id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (group_company_id, company_id) REFERENCES group_companies(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (company_account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (group_account_id, group_id) REFERENCES group_accounts(id, group_id) ON DELETE RESTRICT
);
CREATE INDEX group_account_mappings_target_idx ON group_account_mappings (group_account_id);

-- Mapping must agree on account type and statement category (company account must itself be classified).
CREATE FUNCTION group_mapping_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ca RECORD; ga RECORD;
BEGIN
  SELECT account_type, statement_category INTO ca FROM accounts WHERE id = NEW.company_account_id AND company_id = NEW.company_id;
  SELECT account_type, statement_category, is_active INTO ga FROM group_accounts WHERE id = NEW.group_account_id AND group_id = NEW.group_id;
  IF ca.statement_category = 'unmapped' THEN RAISE EXCEPTION 'company account has no statement classification' USING ERRCODE = '23514'; END IF;
  IF ca.account_type <> ga.account_type OR ca.statement_category <> ga.statement_category THEN
    RAISE EXCEPTION 'company and group account type/statement category differ' USING ERRCODE = '23514'; END IF;
  IF NOT ga.is_active THEN RAISE EXCEPTION 'group account is inactive' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_mapping_guard BEFORE INSERT OR UPDATE ON group_account_mappings FOR EACH ROW EXECUTE FUNCTION group_mapping_guard();

-- Group account type/category/code are fixed once mapped or used by any run snapshot.
CREATE FUNCTION group_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.group_id, NEW.code, NEW.account_type, NEW.statement_category) IS DISTINCT FROM (OLD.group_id, OLD.code, OLD.account_type, OLD.statement_category)
     AND (EXISTS (SELECT 1 FROM group_account_mappings WHERE group_account_id = OLD.id)
          OR EXISTS (SELECT 1 FROM group_adjustment_lines_ref WHERE group_account_id = OLD.id)) THEN
    RAISE EXCEPTION 'a mapped or used group account keeps its code, type and statement category' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END $$;

-- Assessments: approved ones are evidence. Only revocation (never while an investment relies on it) and no overlapping approved periods per investee.
CREATE FUNCTION group_assessment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || NEW.group_id::text, 0));
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'revoked' THEN RAISE EXCEPTION 'a revoked assessment is immutable' USING ERRCODE = '55000'; END IF;
    IF OLD.status = 'approved' AND (NEW.status <> 'revoked'
       OR (NEW.group_id, NEW.group_company_id, NEW.conclusion, NEW.effective_from, NEW.effective_to, NEW.basis, NEW.evidence_reference, NEW.created_by, NEW.approved_by, NEW.approved_at)
          IS DISTINCT FROM (OLD.group_id, OLD.group_company_id, OLD.conclusion, OLD.effective_from, OLD.effective_to, OLD.basis, OLD.evidence_reference, OLD.created_by, OLD.approved_by, OLD.approved_at)) THEN
      RAISE EXCEPTION 'an approved assessment can only be revoked' USING ERRCODE = '55000'; END IF;
    IF NEW.status = 'revoked' AND EXISTS (SELECT 1 FROM group_investments WHERE control_assessment_id = OLD.id) THEN
      RAISE EXCEPTION 'an investment record relies on this assessment' USING ERRCODE = '23503'; END IF;
  END IF;
  IF NEW.status = 'approved' AND EXISTS (
       SELECT 1 FROM group_control_assessments o WHERE o.group_id = NEW.group_id AND o.group_company_id = NEW.group_company_id AND o.status = 'approved' AND o.id <> NEW.id
         AND o.effective_from <= COALESCE(NEW.effective_to, DATE '9999-12-31') AND NEW.effective_from <= COALESCE(o.effective_to, DATE '9999-12-31')) THEN
    RAISE EXCEPTION 'overlapping approved control assessment' USING ERRCODE = '23P01'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_assessment_guard BEFORE INSERT OR UPDATE ON group_control_assessments FOR EACH ROW EXECUTE FUNCTION group_assessment_guard();

-- Investments: backed by an approved assessment of the matching conclusion that covers the whole period, one record per investee at a time,
-- the parent is never an investee, and the ownership graph stays acyclic.
CREATE FUNCTION group_investment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || NEW.group_id::text, 0));
  IF EXISTS (SELECT 1 FROM group_companies WHERE id = NEW.investee_group_company_id AND (is_parent OR NOT is_active)) THEN
    RAISE EXCEPTION 'the parent company cannot be an investee and both entities must be active members' USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT 1 FROM group_companies WHERE id = NEW.investor_group_company_id AND NOT is_active) THEN
    RAISE EXCEPTION 'the investor must be an active member' USING ERRCODE = '23514'; END IF;
  IF NEW.control_assessment_id IS NOT NULL THEN
    SELECT * INTO a FROM group_control_assessments WHERE id = NEW.control_assessment_id AND group_id = NEW.group_id;
    IF a.id IS NULL OR a.status <> 'approved' OR a.group_company_id <> NEW.investee_group_company_id
       OR a.conclusion <> (CASE NEW.classification WHEN 'subsidiary' THEN 'control' WHEN 'associate' THEN 'significant_influence' WHEN 'joint_arrangement' THEN 'joint_control' ELSE 'none' END)
       OR a.effective_from > NEW.effective_from
       OR (a.effective_to IS NOT NULL AND (NEW.effective_to IS NULL OR a.effective_to < NEW.effective_to)) THEN
      RAISE EXCEPTION 'classification needs an approved, matching control assessment covering the whole period' USING ERRCODE = '23514'; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM group_investments o WHERE o.group_id = NEW.group_id AND o.investee_group_company_id = NEW.investee_group_company_id AND o.id <> NEW.id
       AND o.effective_from <= COALESCE(NEW.effective_to, DATE '9999-12-31') AND NEW.effective_from <= COALESCE(o.effective_to, DATE '9999-12-31')) THEN
    RAISE EXCEPTION 'overlapping ownership record for this investee' USING ERRCODE = '23P01'; END IF;
  IF EXISTS (WITH RECURSIVE walk(id) AS (SELECT NEW.investee_group_company_id
               UNION SELECT i.investee_group_company_id FROM group_investments i JOIN walk w ON i.investor_group_company_id = w.id WHERE i.group_id = NEW.group_id AND i.id <> NEW.id)
             SELECT 1 FROM walk WHERE id = NEW.investor_group_company_id) THEN
    RAISE EXCEPTION 'circular ownership relationship' USING ERRCODE = '23514'; END IF;
  IF TG_OP = 'UPDATE' THEN NEW.updated_at := NOW(); NEW.version := OLD.version + 1; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_investment_guard BEFORE INSERT OR UPDATE ON group_investments FOR EACH ROW EXECUTE FUNCTION group_investment_guard();

-- ---------------------------------------------------------------- runs and snapshots
CREATE TABLE group_runs (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id           UUID        NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  period_start       DATE        NOT NULL,
  period_end         DATE        NOT NULL,
  run_no             INTEGER     NOT NULL CHECK (run_no > 0),
  status             TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','superseded','discarded')),
  reporting_currency TEXT        NOT NULL DEFAULT 'SAR' CHECK (reporting_currency = 'SAR'),
  source_fingerprint TEXT        NOT NULL,
  config_fingerprint TEXT        NOT NULL,
  perimeter          JSONB       NOT NULL,
  intercompany       JSONB       NOT NULL,
  captured_by        UUID        NOT NULL REFERENCES users(id),
  captured_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by        UUID        REFERENCES users(id),
  approved_at        TIMESTAMPTZ,
  approval_note      TEXT        CHECK (approval_note IS NULL OR char_length(approval_note) <= 1000),
  discard_reason     TEXT        CHECK (discard_reason IS NULL OR char_length(btrim(discard_reason)) BETWEEN 1 AND 500),
  version            INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  UNIQUE (group_id, period_start, period_end, run_no),
  CHECK (period_end > period_start),
  CHECK ((status IN ('approved','superseded')) = (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);
CREATE UNIQUE INDEX group_runs_one_approved_uidx ON group_runs (group_id, period_start, period_end) WHERE status = 'approved';

CREATE TABLE group_run_companies (
  run_id               UUID         NOT NULL REFERENCES group_runs(id) ON DELETE RESTRICT,
  company_id           UUID         NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  role                 TEXT         NOT NULL CHECK (role IN ('parent','subsidiary')),
  ownership_percentage NUMERIC(7,4),
  control_assessment   JSONB,
  fiscal_year_id       UUID         NOT NULL,
  company_name         TEXT         NOT NULL,
  company_name_ar      TEXT,
  accounting_framework TEXT         NOT NULL,
  functional_currency  TEXT         NOT NULL,
  journal_count        INTEGER      NOT NULL,
  company_fingerprint  TEXT         NOT NULL,
  PRIMARY KEY (run_id, company_id)
);
CREATE TABLE group_run_accounts (
  run_id             UUID NOT NULL REFERENCES group_runs(id) ON DELETE RESTRICT,
  group_account_id   UUID NOT NULL,
  code               TEXT NOT NULL,
  name_en            TEXT NOT NULL,
  name_ar            TEXT NOT NULL,
  account_type       TEXT NOT NULL,
  statement_category TEXT NOT NULL,
  PRIMARY KEY (run_id, group_account_id)
);
CREATE TABLE group_run_balances (
  run_id             UUID          NOT NULL,
  company_id         UUID          NOT NULL,
  company_account_id UUID          NOT NULL,
  code               TEXT          NOT NULL,
  name               TEXT          NOT NULL,
  name_ar            TEXT,
  account_type       TEXT          NOT NULL,
  statement_category TEXT          NOT NULL,
  debit              NUMERIC(18,2) NOT NULL,
  credit             NUMERIC(18,2) NOT NULL,
  group_account_id   UUID          NOT NULL,
  PRIMARY KEY (run_id, company_id, company_account_id),
  FOREIGN KEY (run_id, company_id) REFERENCES group_run_companies(run_id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, group_account_id) REFERENCES group_run_accounts(run_id, group_account_id) ON DELETE RESTRICT
);

CREATE FUNCTION group_snapshot_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'group run snapshots are immutable' USING ERRCODE = '55000'; END $$;
CREATE TRIGGER group_run_companies_immutable BEFORE UPDATE OR DELETE ON group_run_companies FOR EACH ROW EXECUTE FUNCTION group_snapshot_immutable();
CREATE TRIGGER group_run_accounts_immutable BEFORE UPDATE OR DELETE ON group_run_accounts FOR EACH ROW EXECUTE FUNCTION group_snapshot_immutable();
CREATE TRIGGER group_run_balances_immutable BEFORE UPDATE OR DELETE ON group_run_balances FOR EACH ROW EXECUTE FUNCTION group_snapshot_immutable();

CREATE FUNCTION group_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'group runs cannot be deleted' USING ERRCODE = '55000'; END IF;
  IF (NEW.id, NEW.group_id, NEW.period_start, NEW.period_end, NEW.run_no, NEW.source_fingerprint, NEW.config_fingerprint, NEW.perimeter, NEW.intercompany, NEW.captured_by, NEW.captured_at)
     IS DISTINCT FROM (OLD.id, OLD.group_id, OLD.period_start, OLD.period_end, OLD.run_no, OLD.source_fingerprint, OLD.config_fingerprint, OLD.perimeter, OLD.intercompany, OLD.captured_by, OLD.captured_at) THEN
    RAISE EXCEPTION 'a captured run snapshot is immutable' USING ERRCODE = '55000'; END IF;
  IF OLD.status IN ('discarded','superseded') THEN RAISE EXCEPTION 'this run is final' USING ERRCODE = '55000'; END IF;
  IF OLD.status = 'approved' AND (NEW.status <> 'superseded' OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'an approved run is immutable' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_run_guard BEFORE UPDATE OR DELETE ON group_runs FOR EACH ROW EXECUTE FUNCTION group_run_guard();

-- ---------------------------------------------------------------- group adjustment journals (never touch company ledgers)
CREATE TABLE group_adjustment_journals (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id           UUID        NOT NULL,
  run_id             UUID        NOT NULL,
  journal_no         INTEGER     NOT NULL CHECK (journal_no > 0),
  category           TEXT        NOT NULL CHECK (category IN ('intercompany_balance','intercompany_revenue_expense','intercompany_dividend','intercompany_loan','unrealized_profit','reclassification','other')),
  description        TEXT        NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 500),
  reason             TEXT        NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
  evidence_reference TEXT        NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  status             TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','cancelled')),
  created_by         UUID        NOT NULL REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by        UUID        REFERENCES users(id),
  approved_at        TIMESTAMPTZ,
  cancelled_by       UUID        REFERENCES users(id),
  cancel_reason      TEXT        CHECK (cancel_reason IS NULL OR char_length(btrim(cancel_reason)) BETWEEN 1 AND 500),
  version            INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, run_id),
  UNIQUE (run_id, journal_no),
  FOREIGN KEY (run_id, group_id) REFERENCES group_runs(id, group_id) ON DELETE RESTRICT,
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_by IS NOT NULL AND cancel_reason IS NOT NULL))
);
CREATE TABLE group_adjustment_lines (
  id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id       UUID          NOT NULL,
  run_id           UUID          NOT NULL,
  group_account_id UUID          NOT NULL,
  debit            NUMERIC(18,2) NOT NULL DEFAULT 0,
  credit           NUMERIC(18,2) NOT NULL DEFAULT 0,
  memo             TEXT          CHECK (memo IS NULL OR char_length(memo) <= 500),
  sequence         INTEGER       NOT NULL CHECK (sequence > 0),
  UNIQUE (journal_id, sequence),
  FOREIGN KEY (journal_id, run_id) REFERENCES group_adjustment_journals(id, run_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, group_account_id) REFERENCES group_run_accounts(run_id, group_account_id) ON DELETE RESTRICT,
  CHECK (debit >= 0 AND credit >= 0 AND ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)))
);
-- group_account_guard needs a plain reference; a view keeps the guard independent of run internals.
CREATE VIEW group_adjustment_lines_ref AS SELECT group_account_id FROM group_run_accounts;
CREATE TRIGGER group_account_guard BEFORE UPDATE ON group_accounts FOR EACH ROW EXECUTE FUNCTION group_account_guard();

CREATE FUNCTION group_adjustment_journal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run_status TEXT; dr NUMERIC; cr NUMERIC; n INTEGER;
BEGIN
  SELECT status INTO run_status FROM group_runs WHERE id = COALESCE(NEW.run_id, OLD.run_id);
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'adjustment journals are never deleted; cancel them' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF run_status <> 'draft' THEN RAISE EXCEPTION 'adjustments can only be added to a draft run' USING ERRCODE = '55000'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'approved or cancelled adjustments are immutable' USING ERRCODE = '55000'; END IF;
  IF run_status <> 'draft' THEN RAISE EXCEPTION 'the run is no longer a draft' USING ERRCODE = '55000'; END IF;
  IF NEW.status = 'approved' THEN
    SELECT COALESCE(SUM(debit),0), COALESCE(SUM(credit),0), COUNT(*) INTO dr, cr, n FROM group_adjustment_lines WHERE journal_id = NEW.id;
    IF n < 2 OR dr <> cr OR dr = 0 THEN RAISE EXCEPTION 'adjustment journal must be balanced with at least two lines' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_adjustment_journal_guard BEFORE INSERT OR UPDATE OR DELETE ON group_adjustment_journals FOR EACH ROW EXECUTE FUNCTION group_adjustment_journal_guard();

CREATE FUNCTION group_adjustment_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j TEXT; r TEXT; jid UUID := COALESCE(NEW.journal_id, OLD.journal_id);
BEGIN
  SELECT status INTO j FROM group_adjustment_journals WHERE id = jid;
  SELECT status INTO r FROM group_runs WHERE id = COALESCE(NEW.run_id, OLD.run_id);
  IF j IS DISTINCT FROM 'draft' OR r IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'adjustment lines are editable only on a draft journal of a draft run' USING ERRCODE = '55000'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER group_adjustment_line_guard BEFORE INSERT OR UPDATE OR DELETE ON group_adjustment_lines FOR EACH ROW EXECUTE FUNCTION group_adjustment_line_guard();

-- ---------------------------------------------------------------- audit (group events have no single company, so they get their own immutable log)
CREATE TABLE group_audit_events (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id      UUID        NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  actor_user_id UUID        NOT NULL REFERENCES users(id),
  action        TEXT        NOT NULL,
  entity_type   TEXT        NOT NULL,
  entity_id     UUID        NOT NULL,
  before_data   JSONB,
  after_data    JSONB,
  reason        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX group_audit_events_group_idx ON group_audit_events (group_id, created_at DESC);
CREATE TRIGGER group_audit_events_immutable BEFORE UPDATE OR DELETE ON group_audit_events FOR EACH ROW EXECUTE FUNCTION group_snapshot_immutable();
