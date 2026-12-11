-- Migration 145: group consolidation foundation (Batch 1). Additive only; depends on 142 (group accounting).
-- Rollback (only while the new tables are empty): DROP the new triggers, functions and tables below in reverse order, then
-- ALTER TABLE investment_groups DROP COLUMN ownership_source. Nothing in 142-144 is altered; the legacy ownership trigger is untouched.
-- Principles:
--  * No accounting policy is encoded here. Policies, acquisition data and ownership are accountant-approved DATA; an empty table means "unsupported".
--  * Each group has ONE explicit ownership source of truth ('legacy' = group_investments, 'interests' = group_ownership_interests); the other table is closed to writes.
--  * Economic ownership, voting rights and control are separate facts. Control stays an approved assessment; percentages never create control.
--  * Approved policy versions and approved acquisition records are immutable (only withdrawal, and one-time end-dating of a policy's validity).
--  * Every guard takes the same per-group advisory lock as the 142 ownership guard, so concurrent writers serialize.

ALTER TABLE investment_groups ADD COLUMN ownership_source TEXT NOT NULL DEFAULT 'legacy' CHECK (ownership_source IN ('legacy','interests'));

-- ---------------------------------------------------------------- ownership interests (direct holdings; indirect holdings are derived, never stored)
CREATE TABLE group_ownership_interests (
  id                       UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                 UUID          NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  owner_group_company_id   UUID          NOT NULL,
  investee_group_company_id UUID         NOT NULL,
  economic_percentage      NUMERIC(9,6)  NOT NULL CHECK (economic_percentage > 0 AND economic_percentage <= 100),
  voting_percentage        NUMERIC(9,6)  NOT NULL CHECK (voting_percentage >= 0 AND voting_percentage <= 100),
  effective_from           DATE          NOT NULL,
  effective_to             DATE,
  formation_type           TEXT          NOT NULL CHECK (formation_type IN ('business_acquisition','internally_formed','common_control','investment_entity_exception')),
  classification           TEXT          NOT NULL CHECK (classification IN ('subsidiary','associate','joint_arrangement','excluded')),
  control_assessment_id    UUID,
  evidence_reference       TEXT          NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  created_by               UUID          NOT NULL REFERENCES users(id),
  created_at               TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  version                  INTEGER       NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  FOREIGN KEY (owner_group_company_id, group_id) REFERENCES group_companies (id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (investee_group_company_id, group_id) REFERENCES group_companies (id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (control_assessment_id, group_id) REFERENCES group_control_assessments (id, group_id) ON DELETE RESTRICT,
  CHECK (owner_group_company_id <> investee_group_company_id),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX group_ownership_interests_investee_idx ON group_ownership_interests (group_id, investee_group_company_id);

CREATE FUNCTION group_ownership_interest_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d DATE; eco NUMERIC; vot NUMERIC; src TEXT; a RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || NEW.group_id::text, 0));
  IF TG_OP = 'UPDATE' THEN
    -- A record is corrected by end-dating and adding a new one: only effective_to may change, and only from open (NULL) to a date.
    IF (NEW.group_id, NEW.owner_group_company_id, NEW.investee_group_company_id, NEW.economic_percentage, NEW.voting_percentage, NEW.effective_from, NEW.formation_type, NEW.classification,
        NEW.control_assessment_id, NEW.evidence_reference, NEW.created_by)
       IS DISTINCT FROM
       (OLD.group_id, OLD.owner_group_company_id, OLD.investee_group_company_id, OLD.economic_percentage, OLD.voting_percentage, OLD.effective_from, OLD.formation_type, OLD.classification,
        OLD.control_assessment_id, OLD.evidence_reference, OLD.created_by) THEN
      RAISE EXCEPTION 'GROUP_IMMUTABLE' USING ERRCODE = '55000'; END IF;
    -- An end date is set once: it can be neither moved (earlier or later) nor reopened afterwards.
    IF OLD.effective_to IS NOT NULL AND NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
      RAISE EXCEPTION 'GROUP_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  END IF;
  SELECT ownership_source INTO src FROM investment_groups WHERE id = NEW.group_id;
  IF src IS DISTINCT FROM 'interests' THEN RAISE EXCEPTION 'GROUP_OWNERSHIP_SOURCE_CONFLICT' USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT 1 FROM group_companies WHERE id = NEW.investee_group_company_id AND (is_parent OR NOT is_active)) THEN
    RAISE EXCEPTION 'GROUP_PARENT_NOT_INVESTEE' USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT 1 FROM group_companies WHERE id = NEW.owner_group_company_id AND NOT is_active) THEN
    RAISE EXCEPTION 'GROUP_RULE_VIOLATION' USING ERRCODE = '23514'; END IF;
  -- Control is a documented, approved judgement about the INVESTEE, never inferred from percentages. A holding classified as subsidiary / associate / joint arrangement
  -- needs an approved assessment of the same investee, with the matching conclusion, covering the WHOLE validity of the holding (checked on insert and on every date change).
  IF NEW.classification <> 'excluded' AND NEW.control_assessment_id IS NULL THEN
    RAISE EXCEPTION 'GROUP_ASSESSMENT_REQUIRED' USING ERRCODE = '23514'; END IF;
  IF NEW.control_assessment_id IS NOT NULL THEN
    SELECT * INTO a FROM group_control_assessments WHERE id = NEW.control_assessment_id AND group_id = NEW.group_id;
    IF a.id IS NULL OR a.status <> 'approved' OR a.group_company_id <> NEW.investee_group_company_id THEN
      RAISE EXCEPTION 'GROUP_ASSESSMENT_REQUIRED' USING ERRCODE = '23514'; END IF;
    IF a.conclusion <> (CASE NEW.classification WHEN 'subsidiary' THEN 'control' WHEN 'associate' THEN 'significant_influence' WHEN 'joint_arrangement' THEN 'joint_control' ELSE 'none' END) THEN
      RAISE EXCEPTION 'GROUP_ASSESSMENT_CONCLUSION_MISMATCH' USING ERRCODE = '23514'; END IF;
    IF a.effective_from > NEW.effective_from OR (a.effective_to IS NOT NULL AND (NEW.effective_to IS NULL OR a.effective_to < NEW.effective_to)) THEN
      RAISE EXCEPTION 'GROUP_ASSESSMENT_PERIOD_MISMATCH' USING ERRCODE = '23514'; END IF;
  END IF;
  -- The same owner cannot hold the same investee twice at once (change a holding by end-dating and adding a new record).
  IF EXISTS (SELECT 1 FROM group_ownership_interests o WHERE o.group_id = NEW.group_id AND o.id <> NEW.id
       AND o.owner_group_company_id = NEW.owner_group_company_id AND o.investee_group_company_id = NEW.investee_group_company_id
       AND o.effective_from <= COALESCE(NEW.effective_to, DATE '9999-12-31') AND NEW.effective_from <= COALESCE(o.effective_to, DATE '9999-12-31')) THEN
    RAISE EXCEPTION 'GROUP_OWNERSHIP_OVERLAP' USING ERRCODE = '23P01'; END IF;
  -- Temporal limit: on every date inside this record's validity, economic and voting percentages of all holders of the investee never exceed 100.
  FOR d IN
    SELECT NEW.effective_from
    UNION
    SELECT o.effective_from FROM group_ownership_interests o
     WHERE o.group_id = NEW.group_id AND o.id <> NEW.id AND o.investee_group_company_id = NEW.investee_group_company_id
       AND o.effective_from > NEW.effective_from AND o.effective_from <= COALESCE(NEW.effective_to, DATE '9999-12-31')
  LOOP
    SELECT COALESCE(SUM(o.economic_percentage), 0), COALESCE(SUM(o.voting_percentage), 0) INTO eco, vot
      FROM group_ownership_interests o
     WHERE o.group_id = NEW.group_id AND o.id <> NEW.id AND o.investee_group_company_id = NEW.investee_group_company_id
       AND o.effective_from <= d AND COALESCE(o.effective_to, DATE '9999-12-31') >= d;
    IF eco + NEW.economic_percentage > 100 OR vot + NEW.voting_percentage > 100 THEN
      RAISE EXCEPTION 'GROUP_OWNERSHIP_LIMIT_EXCEEDED' USING ERRCODE = '23514'; END IF;
  END LOOP;
  -- No circular holdings, whatever the dates (stricter than needed, never looser).
  IF EXISTS (WITH RECURSIVE walk(id) AS (SELECT NEW.investee_group_company_id
               UNION SELECT i.investee_group_company_id FROM group_ownership_interests i JOIN walk w ON i.owner_group_company_id = w.id WHERE i.group_id = NEW.group_id AND i.id <> NEW.id)
             SELECT 1 FROM walk WHERE id = NEW.owner_group_company_id) THEN
    RAISE EXCEPTION 'GROUP_CIRCULAR_OWNERSHIP' USING ERRCODE = '23514'; END IF;
  IF TG_OP = 'UPDATE' THEN NEW.updated_at := NOW(); NEW.version := OLD.version + 1; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_ownership_interest_guard BEFORE INSERT OR UPDATE ON group_ownership_interests FOR EACH ROW EXECUTE FUNCTION group_ownership_interest_guard();

CREATE FUNCTION group_ownership_interest_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'GROUP_IMMUTABLE' USING ERRCODE = '55000'; END $$;
CREATE TRIGGER group_ownership_interest_no_delete BEFORE DELETE ON group_ownership_interests FOR EACH ROW EXECUTE FUNCTION group_ownership_interest_no_delete();

-- ---------------------------------------------------------------- one source of truth per group
-- New legacy records (and any change to a legacy record, including moving it to another group) are refused once a group uses interests (the legacy table and its own guard stay exactly as in 142).
CREATE FUNCTION group_investments_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE src TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || NEW.group_id::text, 0));
  SELECT ownership_source INTO src FROM investment_groups WHERE id = NEW.group_id;
  IF src IS DISTINCT FROM 'legacy' THEN RAISE EXCEPTION 'GROUP_OWNERSHIP_SOURCE_CONFLICT' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_investments_source_guard BEFORE INSERT OR UPDATE ON group_investments FOR EACH ROW EXECUTE FUNCTION group_investments_source_guard();

-- An assessment that an ownership interest relies on can never be revoked (the legacy 142 guard keeps covering group_investments; it is not altered).
CREATE FUNCTION group_assessment_interest_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM 'revoked' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('group:' || NEW.group_id::text, 0));
    IF EXISTS (SELECT 1 FROM group_ownership_interests WHERE control_assessment_id = OLD.id) THEN
      RAISE EXCEPTION 'GROUP_ASSESSMENT_IN_USE' USING ERRCODE = '23503'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_assessment_interest_guard BEFORE UPDATE ON group_control_assessments FOR EACH ROW EXECUTE FUNCTION group_assessment_interest_guard();

-- Switching the source needs the other table to be empty for the group, checked under the same lock the writers take.
CREATE FUNCTION group_ownership_source_switch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || NEW.id::text, 0));
  IF NEW.ownership_source = 'interests' AND EXISTS (SELECT 1 FROM group_investments WHERE group_id = NEW.id) THEN
    RAISE EXCEPTION 'GROUP_LEGACY_OWNERSHIP_EXISTS' USING ERRCODE = '23514'; END IF;
  IF NEW.ownership_source = 'legacy' AND EXISTS (SELECT 1 FROM group_ownership_interests WHERE group_id = NEW.id) THEN
    RAISE EXCEPTION 'GROUP_INTEREST_OWNERSHIP_EXISTS' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_ownership_source_switch_guard BEFORE UPDATE OF ownership_source ON investment_groups
  FOR EACH ROW WHEN (OLD.ownership_source IS DISTINCT FROM NEW.ownership_source) EXECUTE FUNCTION group_ownership_source_switch_guard();

-- ---------------------------------------------------------------- accounting policy versions (data, never defaults)
CREATE TABLE group_accounting_policy_versions (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id          UUID        NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  framework         TEXT        NOT NULL CHECK (framework IN ('IFRS','IFRS for SMEs')),
  version_no        INTEGER     NOT NULL CHECK (version_no > 0),
  effective_from    DATE        NOT NULL,
  effective_to      DATE,
  policy            JSONB       NOT NULL CHECK (jsonb_typeof(policy) = 'object'),
  content_hash      TEXT        NOT NULL,
  status            TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','withdrawn')),
  accountant_reference TEXT     CHECK (accountant_reference IS NULL OR char_length(btrim(accountant_reference)) BETWEEN 1 AND 500),
  approved_by       UUID        REFERENCES users(id),
  approved_at       TIMESTAMPTZ,
  withdrawn_by      UUID        REFERENCES users(id),
  withdrawn_at      TIMESTAMPTZ,
  withdraw_reason   TEXT        CHECK (withdraw_reason IS NULL OR char_length(btrim(withdraw_reason)) BETWEEN 1 AND 1000),
  created_by        UUID        NOT NULL REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version           INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  UNIQUE (group_id, framework, version_no),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL AND accountant_reference IS NOT NULL) OR status = 'withdrawn'),
  CHECK ((status = 'withdrawn') = (withdrawn_by IS NOT NULL AND withdrawn_at IS NOT NULL AND withdraw_reason IS NOT NULL))
);

CREATE FUNCTION group_policy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || COALESCE(NEW.group_id, OLD.group_id)::text, 0));
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  NEW.content_hash := encode(sha256(convert_to(NEW.policy::text, 'UTF8')), 'hex');
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF OLD.status = 'withdrawn' THEN RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF (NEW.group_id, NEW.framework, NEW.version_no, NEW.effective_from, NEW.policy, NEW.created_by) IS DISTINCT FROM (OLD.group_id, OLD.framework, OLD.version_no, OLD.effective_from, OLD.policy, OLD.created_by) THEN
    RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF OLD.status = 'approved' THEN
    IF NEW.status = 'withdrawn' THEN
      IF (NEW.effective_to, NEW.accountant_reference, NEW.approved_by, NEW.approved_at) IS DISTINCT FROM (OLD.effective_to, OLD.accountant_reference, OLD.approved_by, OLD.approved_at) THEN
        RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
    ELSIF NEW.status = 'approved' THEN
      -- The only change an approved version accepts: its validity is end-dated once.
      IF OLD.effective_to IS NOT NULL OR NEW.effective_to IS NULL OR (NEW.accountant_reference, NEW.approved_by, NEW.approved_at) IS DISTINCT FROM (OLD.accountant_reference, OLD.approved_by, OLD.approved_at) THEN
        RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
    ELSE RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  ELSIF OLD.status = 'draft' THEN
    IF NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
    IF NEW.status = 'approved' THEN
      IF EXISTS (SELECT 1 FROM group_accounting_policy_versions o WHERE o.group_id = NEW.group_id AND o.framework = NEW.framework AND o.id <> NEW.id AND o.status = 'approved'
           AND o.effective_from <= COALESCE(NEW.effective_to, DATE '9999-12-31') AND NEW.effective_from <= COALESCE(o.effective_to, DATE '9999-12-31')) THEN
        RAISE EXCEPTION 'GROUP_POLICY_OVERLAP' USING ERRCODE = '23P01'; END IF;
    ELSIF NEW.status <> 'withdrawn' THEN RAISE EXCEPTION 'GROUP_POLICY_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER group_policy_guard BEFORE INSERT OR UPDATE OR DELETE ON group_accounting_policy_versions FOR EACH ROW EXECUTE FUNCTION group_policy_guard();

-- ---------------------------------------------------------------- acquisition records (evidence for a business acquisition; fair values arrive with Batch 2)
CREATE TABLE group_acquisition_records (
  id                        UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                  UUID          NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  investee_group_company_id UUID          NOT NULL,
  acquisition_date          DATE          NOT NULL,
  consideration_transferred NUMERIC(18,2) NOT NULL CHECK (consideration_transferred >= 0),
  acquired_equity_book_value NUMERIC(18,2) NOT NULL,
  evidence_reference        TEXT          NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  notes                     TEXT          CHECK (notes IS NULL OR char_length(notes) <= 2000),
  status                    TEXT          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','withdrawn')),
  approved_by               UUID          REFERENCES users(id),
  approved_at               TIMESTAMPTZ,
  withdrawn_by              UUID          REFERENCES users(id),
  withdrawn_at              TIMESTAMPTZ,
  withdraw_reason           TEXT          CHECK (withdraw_reason IS NULL OR char_length(btrim(withdraw_reason)) BETWEEN 1 AND 1000),
  created_by                UUID          NOT NULL REFERENCES users(id),
  created_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  version                   INTEGER       NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  FOREIGN KEY (investee_group_company_id, group_id) REFERENCES group_companies (id, group_id) ON DELETE RESTRICT,
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL) OR status = 'withdrawn'),
  CHECK ((status = 'withdrawn') = (withdrawn_by IS NOT NULL AND withdrawn_at IS NOT NULL AND withdraw_reason IS NOT NULL))
);
CREATE UNIQUE INDEX group_acquisition_one_approved_uidx ON group_acquisition_records (group_id, investee_group_company_id) WHERE status = 'approved';

CREATE FUNCTION group_acquisition_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || COALESCE(NEW.group_id, OLD.group_id)::text, 0));
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_IMMUTABLE' USING ERRCODE = '55000'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'withdrawn' OR (NEW.group_id, NEW.investee_group_company_id, NEW.acquisition_date, NEW.consideration_transferred, NEW.acquired_equity_book_value, NEW.evidence_reference, NEW.notes, NEW.created_by)
     IS DISTINCT FROM (OLD.group_id, OLD.investee_group_company_id, OLD.acquisition_date, OLD.consideration_transferred, OLD.acquired_equity_book_value, OLD.evidence_reference, OLD.notes, OLD.created_by) THEN
    RAISE EXCEPTION 'GROUP_ACQUISITION_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF OLD.status = 'approved' AND NEW.status <> 'withdrawn' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF OLD.status = 'approved' AND (NEW.approved_by, NEW.approved_at) IS DISTINCT FROM (OLD.approved_by, OLD.approved_at) THEN RAISE EXCEPTION 'GROUP_ACQUISITION_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER group_acquisition_guard BEFORE INSERT OR UPDATE OR DELETE ON group_acquisition_records FOR EACH ROW EXECUTE FUNCTION group_acquisition_guard();

-- ---------------------------------------------------------------- equity component classification of group chart accounts
CREATE TABLE group_account_equity_components (
  group_account_id UUID        PRIMARY KEY,
  group_id         UUID        NOT NULL,
  component        TEXT        NOT NULL CHECK (component IN ('share_capital','share_premium','statutory_reserve','other_reserves','retained_earnings','other_equity')),
  updated_by       UUID        NOT NULL REFERENCES users(id),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (group_account_id, group_id) REFERENCES group_accounts (id, group_id) ON DELETE CASCADE
);
CREATE FUNCTION group_equity_component_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM group_accounts WHERE id = NEW.group_account_id AND account_type = 'equity') THEN
    RAISE EXCEPTION 'GROUP_EQUITY_COMPONENT_NOT_EQUITY' USING ERRCODE = '23514'; END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;
CREATE TRIGGER group_equity_component_guard BEFORE INSERT OR UPDATE ON group_account_equity_components FOR EACH ROW EXECUTE FUNCTION group_equity_component_guard();
