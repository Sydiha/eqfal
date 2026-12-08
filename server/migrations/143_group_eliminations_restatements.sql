-- Migration 143: evidence-backed group eliminations, group statement snapshots and controlled retrospective restatements.
-- Owner authorization 2026-12-08. Additive only (depends on 141 accounting corrections and 142 group accounting; apply after 139-142).
-- Rollback (only while empty): DROP the tables/functions below in reverse order, restore the two CHECK constraints from 142 and DELETE the capabilities.
-- Principles:
--  * No accounting treatment, materiality or regulatory conclusion is encoded here. Proposals are evidence; every effect needs an accountant decision.
--  * Company ledgers, closed years, posted journals, captured group snapshots, approved runs and auditor packages are never edited.
--  * A restatement is a presentation OVERLAY on comparative figures (its own tables); it never posts, edits or re-opens anything.

INSERT INTO capabilities (id) VALUES ('restatement.view'), ('restatement.create'), ('restatement.approve') ON CONFLICT (id) DO NOTHING;

ALTER TABLE group_member_capabilities DROP CONSTRAINT group_member_capabilities_capability_check;
ALTER TABLE group_member_capabilities ADD CONSTRAINT group_member_capabilities_capability_check CHECK (capability IN (
  'group.view','group.manage','group.ownership.manage','group.assessment.approve','group.chart.manage','group.mapping.manage',
  'group.run.create','group.run.approve','group.adjustment.create','group.adjustment.approve','group.report.export',
  'group.elimination.decide','group.restatement.create','group.restatement.approve'));

-- Controlled accountant inputs for investment elimination, acquisition adjustments, goodwill and NCI are ordinary evidence-backed adjustment journals.
ALTER TABLE group_adjustment_journals DROP CONSTRAINT group_adjustment_journals_category_check;
ALTER TABLE group_adjustment_journals ADD CONSTRAINT group_adjustment_journals_category_check CHECK (category IN (
  'intercompany_balance','intercompany_revenue_expense','intercompany_dividend','intercompany_loan','unrealized_profit','reclassification','other',
  'investment_elimination','acquisition_adjustment','goodwill','non_controlling_interest'));

-- ---------------------------------------------------------------- elimination proposals (one set per captured run)
CREATE TABLE group_elimination_proposals (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id            UUID          NOT NULL,
  run_id              UUID          NOT NULL,
  elimination_type    TEXT          NOT NULL CHECK (elimination_type IN ('intercompany_loan','intercompany_balance','intercompany_dividend')),
  -- A holds the receivable / dividend income; B holds the payable / distribution.
  company_a_id        UUID          NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  company_b_id        UUID          NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  source_key          TEXT          NOT NULL,
  amount_a            NUMERIC(18,2) NOT NULL CHECK (amount_a >= 0),
  amount_b            NUMERIC(18,2) NOT NULL CHECK (amount_b >= 0),
  difference          NUMERIC(18,2) GENERATED ALWAYS AS (amount_a - amount_b) STORED,
  group_account_a_id  UUID,
  group_account_b_id  UUID,
  evidence            JSONB         NOT NULL,
  blockers            JSONB         NOT NULL DEFAULT '[]'::jsonb,
  status              TEXT          NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','unresolved','applied','dismissed')),
  adjustment_journal_id UUID,
  decided_by          UUID          REFERENCES users(id),
  decided_at          TIMESTAMPTZ,
  decision_reason     TEXT          CHECK (decision_reason IS NULL OR char_length(btrim(decision_reason)) BETWEEN 1 AND 1000),
  evidence_reference  TEXT          CHECK (evidence_reference IS NULL OR char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  version             INTEGER       NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (id, run_id),
  UNIQUE (run_id, source_key),                      -- the same intercompany item can never be proposed twice in a run
  UNIQUE (adjustment_journal_id),                   -- and one adjustment journal can only discharge one proposal
  FOREIGN KEY (run_id, group_id) REFERENCES group_runs(id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (adjustment_journal_id, run_id) REFERENCES group_adjustment_journals(id, run_id) ON DELETE RESTRICT,
  CHECK (company_a_id <> company_b_id),
  CHECK ((status IN ('applied','dismissed')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL AND evidence_reference IS NOT NULL)),
  CHECK ((status = 'applied') = (adjustment_journal_id IS NOT NULL))
);
CREATE INDEX group_elimination_run_idx ON group_elimination_proposals (run_id, status);

CREATE FUNCTION group_elimination_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'elimination proposals are never deleted' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('applied','dismissed') THEN RAISE EXCEPTION 'a decided elimination proposal is immutable' USING ERRCODE = '55000'; END IF;
    IF (NEW.id, NEW.group_id, NEW.run_id, NEW.elimination_type, NEW.company_a_id, NEW.company_b_id, NEW.source_key, NEW.amount_a, NEW.amount_b, NEW.group_account_a_id, NEW.group_account_b_id, NEW.evidence, NEW.blockers)
       IS DISTINCT FROM (OLD.id, OLD.group_id, OLD.run_id, OLD.elimination_type, OLD.company_a_id, OLD.company_b_id, OLD.source_key, OLD.amount_a, OLD.amount_b, OLD.group_account_a_id, OLD.group_account_b_id, OLD.evidence, OLD.blockers) THEN
      RAISE EXCEPTION 'proposal evidence is immutable' USING ERRCODE = '55000'; END IF;
    SELECT status INTO run_status FROM group_runs WHERE id = OLD.run_id;
    IF run_status <> 'draft' THEN RAISE EXCEPTION 'eliminations can only be decided on a draft run' USING ERRCODE = '55000'; END IF;
    IF NEW.status = 'applied' AND (OLD.status <> 'proposed' OR OLD.difference <> 0) THEN
      RAISE EXCEPTION 'only a matched proposal can be applied' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_elimination_guard BEFORE UPDATE OR DELETE ON group_elimination_proposals FOR EACH ROW EXECUTE FUNCTION group_elimination_guard();

-- ---------------------------------------------------------------- per-run statement snapshot (equity / cash flow inputs captured with the run, immutable)
CREATE TABLE group_run_statements (
  run_id                      UUID    PRIMARY KEY REFERENCES group_runs(id) ON DELETE RESTRICT,
  per_company                 JSONB   NOT NULL,
  intercompany_period_transactions INTEGER NOT NULL CHECK (intercompany_period_transactions >= 0),
  captured_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TRIGGER group_run_statements_immutable BEFORE UPDATE OR DELETE ON group_run_statements FOR EACH ROW EXECUTE FUNCTION group_snapshot_immutable();

-- ---------------------------------------------------------------- restatements (company or group scope)
CREATE TABLE restatements (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  scope                TEXT        NOT NULL CHECK (scope IN ('company','group')),
  company_id           UUID        REFERENCES companies(id) ON DELETE CASCADE,
  correction_case_id   UUID,
  fiscal_year_id       UUID,
  group_id             UUID,
  run_id               UUID,
  title                TEXT        NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  -- Written by the accountant: the documented accounting treatment, the policy/standard relied on, the evidence and the materiality conclusion.
  treatment_description TEXT       NOT NULL CHECK (char_length(btrim(treatment_description)) BETWEEN 10 AND 4000),
  basis_reference      TEXT        NOT NULL CHECK (char_length(btrim(basis_reference)) BETWEEN 1 AND 500),
  evidence_reference   TEXT        NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  materiality_note     TEXT        NOT NULL CHECK (char_length(btrim(materiality_note)) BETWEEN 1 AND 2000),
  status               TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','rejected','cancelled')),
  created_by           UUID        NOT NULL REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by          UUID        REFERENCES users(id),
  approved_at          TIMESTAMPTZ,
  approval_note        TEXT        CHECK (approval_note IS NULL OR char_length(approval_note) <= 1000),
  closed_by            UUID        REFERENCES users(id),
  closed_reason        TEXT        CHECK (closed_reason IS NULL OR char_length(btrim(closed_reason)) BETWEEN 1 AND 1000),
  version              INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, scope),
  FOREIGN KEY (correction_case_id, company_id) REFERENCES accounting_correction_cases(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (fiscal_year_id, company_id) REFERENCES fiscal_years(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, group_id) REFERENCES group_runs(id, group_id) ON DELETE RESTRICT,
  CHECK ((scope = 'company' AND company_id IS NOT NULL AND correction_case_id IS NOT NULL AND fiscal_year_id IS NOT NULL AND group_id IS NULL AND run_id IS NULL)
      OR (scope = 'group' AND group_id IS NOT NULL AND run_id IS NOT NULL AND company_id IS NULL AND correction_case_id IS NULL AND fiscal_year_id IS NULL)),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK (status NOT IN ('rejected','cancelled') OR (closed_by IS NOT NULL AND closed_reason IS NOT NULL))
);
-- One live restatement per correction case (no double restatement of the same error).
CREATE UNIQUE INDEX restatements_case_uidx ON restatements (correction_case_id) WHERE correction_case_id IS NOT NULL AND status IN ('draft','approved');
CREATE INDEX restatements_company_idx ON restatements (company_id, fiscal_year_id) WHERE scope = 'company';
CREATE INDEX restatements_run_idx ON restatements (run_id) WHERE scope = 'group';

CREATE TABLE restatement_lines (
  id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  restatement_id   UUID          NOT NULL,
  scope            TEXT          NOT NULL,
  company_id       UUID,
  account_id       UUID,
  run_id           UUID,
  group_account_id UUID,
  sequence         INTEGER       NOT NULL CHECK (sequence > 0),
  debit            NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit           NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo             TEXT          CHECK (memo IS NULL OR char_length(memo) <= 500),
  UNIQUE (restatement_id, sequence),
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
  CHECK ((scope = 'company' AND account_id IS NOT NULL AND company_id IS NOT NULL AND group_account_id IS NULL AND run_id IS NULL)
      OR (scope = 'group' AND group_account_id IS NOT NULL AND run_id IS NOT NULL AND account_id IS NULL AND company_id IS NULL)),
  FOREIGN KEY (restatement_id, scope) REFERENCES restatements(id, scope) ON DELETE CASCADE,
  FOREIGN KEY (account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, group_account_id) REFERENCES group_run_accounts(run_id, group_account_id) ON DELETE RESTRICT
);

CREATE TABLE restatement_events (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  restatement_id UUID        NOT NULL REFERENCES restatements(id) ON DELETE RESTRICT,
  actor          UUID        NOT NULL REFERENCES users(id),
  event          TEXT        NOT NULL,
  detail         JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TRIGGER restatement_events_immutable BEFORE UPDATE OR DELETE ON restatement_events FOR EACH ROW EXECUTE FUNCTION group_snapshot_immutable();

CREATE FUNCTION restatement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dr NUMERIC; cr NUMERIC; n INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'restatements are never deleted' USING ERRCODE = '55000'; END IF;
  IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'a decided restatement is immutable' USING ERRCODE = '55000'; END IF;
  IF (NEW.id, NEW.scope, NEW.company_id, NEW.correction_case_id, NEW.fiscal_year_id, NEW.group_id, NEW.run_id, NEW.created_by) IS DISTINCT FROM
     (OLD.id, OLD.scope, OLD.company_id, OLD.correction_case_id, OLD.fiscal_year_id, OLD.group_id, OLD.run_id, OLD.created_by) THEN
    RAISE EXCEPTION 'restatement identity is fixed' USING ERRCODE = '55000'; END IF;
  IF NEW.status = 'approved' THEN
    SELECT COALESCE(SUM(debit),0), COALESCE(SUM(credit),0), COUNT(*) INTO dr, cr, n FROM restatement_lines WHERE restatement_id = NEW.id;
    IF n < 2 OR dr <> cr OR dr = 0 THEN RAISE EXCEPTION 'a restatement must be balanced with at least two lines' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER restatement_guard BEFORE UPDATE OR DELETE ON restatements FOR EACH ROW EXECUTE FUNCTION restatement_guard();

CREATE FUNCTION restatement_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s TEXT;
BEGIN
  SELECT status INTO s FROM restatements WHERE id = COALESCE(NEW.restatement_id, OLD.restatement_id);
  IF s IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'restatement lines are editable only while the restatement is a draft' USING ERRCODE = '55000'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER restatement_line_guard BEFORE INSERT OR UPDATE OR DELETE ON restatement_lines FOR EACH ROW EXECUTE FUNCTION restatement_line_guard();
