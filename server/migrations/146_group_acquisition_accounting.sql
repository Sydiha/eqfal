-- Migration 146: group consolidation Batch 2A, acquisition accounting (investment elimination, NCI, goodwill / bargain purchase, acquisition-related deferred tax, opening continuity).
-- Owner authorization 2026-12-13. ADDITIVE ONLY: new tables, functions and triggers. No existing table, row, run, snapshot, journal or constraint is altered
-- (143 already allows the journal categories used here). Depends on 142, 143, 145.
-- Rollback (only while empty): DROP the tables below in reverse order, then the functions.
-- Principles: no accounting decision is encoded. Rule sets, rates, accounts, NCI basis, fair values and useful lives are inputs approved by an accountant and stored with evidence;
-- an approved record is immutable (withdraw only); a result applied to a run is immutable; historical approved runs are never recomputed.

-- ---------------------------------------------------------------- account roles (which group account carries goodwill, NCI, deferred tax ... for this group)
CREATE TABLE group_consolidation_account_roles (
  group_id         UUID        NOT NULL REFERENCES investment_groups(id) ON DELETE RESTRICT,
  role             TEXT        NOT NULL CHECK (role IN ('goodwill','goodwill_amortisation_expense','goodwill_impairment_expense','nci_equity','nci_attribution','retained_earnings_opening',
                                                          'deferred_tax_liability','deferred_tax_asset','deferred_tax_expense','bargain_purchase_gain','acquisition_cost_expense')),
  group_account_id UUID        NOT NULL,
  updated_by       UUID        NOT NULL REFERENCES users(id),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, role),
  FOREIGN KEY (group_account_id, group_id) REFERENCES group_accounts (id, group_id) ON DELETE RESTRICT
);

-- ---------------------------------------------------------------- per-company deferred-tax applicability and rate (accountant decision, versioned)
CREATE TABLE group_company_tax_settings (
  id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id               UUID          NOT NULL,
  group_company_id       UUID          NOT NULL,
  effective_from         DATE          NOT NULL,
  effective_to           DATE,
  deferred_tax_applicable BOOLEAN      NOT NULL,
  tax_rate               NUMERIC(7,4)  NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 100),
  evidence_reference     TEXT          NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  accountant_reference   TEXT          CHECK (accountant_reference IS NULL OR char_length(btrim(accountant_reference)) BETWEEN 1 AND 300),
  status                 TEXT          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','withdrawn')),
  approved_by            UUID          REFERENCES users(id),
  approved_at            TIMESTAMPTZ,
  withdrawn_by           UUID          REFERENCES users(id),
  withdrawn_at           TIMESTAMPTZ,
  withdraw_reason        TEXT          CHECK (withdraw_reason IS NULL OR char_length(btrim(withdraw_reason)) BETWEEN 1 AND 1000),
  created_by             UUID          NOT NULL REFERENCES users(id),
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  version                INTEGER       NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  FOREIGN KEY (group_company_id, group_id) REFERENCES group_companies (id, group_id) ON DELETE RESTRICT,
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL) OR status = 'withdrawn'),
  CHECK ((status = 'withdrawn') = (withdrawn_by IS NOT NULL AND withdrawn_at IS NOT NULL AND withdraw_reason IS NOT NULL))
);
CREATE UNIQUE INDEX group_tax_setting_uidx ON group_company_tax_settings (group_company_id, effective_from) WHERE status <> 'withdrawn';

-- ---------------------------------------------------------------- acquisition measurements (acquisition-specific judgments and inputs, one per acquisition record)
CREATE TABLE group_acquisition_measurements (
  id                            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                      UUID          NOT NULL,
  acquisition_record_id         UUID          NOT NULL,
  parent_percentage             NUMERIC(7,4)  NOT NULL CHECK (parent_percentage > 0 AND parent_percentage <= 100),
  contingent_amount             NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (contingent_amount >= 0),
  contingent_classification     TEXT          NOT NULL DEFAULT 'none' CHECK (contingent_classification IN ('none','liability','equity')),
  contingent_probable_measurable BOOLEAN      NOT NULL DEFAULT FALSE,
  acquisition_costs             NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (acquisition_costs >= 0),
  costs_location                TEXT          NOT NULL DEFAULT 'expensed_in_parent_pl' CHECK (costs_location IN ('capitalised_in_parent_investment','expensed_in_parent_pl')),
  investment_group_account_id   UUID          NOT NULL,
  investment_carrying_amount    NUMERIC(18,2) NOT NULL CHECK (investment_carrying_amount >= 0),
  nci_basis                     TEXT          NOT NULL DEFAULT 'proportionate' CHECK (nci_basis IN ('proportionate','fair_value')),
  nci_fair_value                NUMERIC(18,2) CHECK (nci_fair_value IS NULL OR nci_fair_value >= 0),
  goodwill_useful_life_months   INTEGER       CHECK (goodwill_useful_life_months IS NULL OR goodwill_useful_life_months BETWEEN 1 AND 1200),
  bargain_reassessment_evidence TEXT          CHECK (bargain_reassessment_evidence IS NULL OR char_length(btrim(bargain_reassessment_evidence)) BETWEEN 1 AND 1000),
  evidence_reference            TEXT          NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  notes                         TEXT          CHECK (notes IS NULL OR char_length(notes) <= 2000),
  rule_set                      TEXT          CHECK (rule_set IS NULL OR rule_set IN ('ifrs','smes_2015','smes_2025')),
  rule_set_version              TEXT,
  policy_version_id             UUID,
  status                        TEXT          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','withdrawn')),
  approved_by                   UUID          REFERENCES users(id),
  approved_at                   TIMESTAMPTZ,
  withdrawn_by                  UUID          REFERENCES users(id),
  withdrawn_at                  TIMESTAMPTZ,
  withdraw_reason               TEXT          CHECK (withdraw_reason IS NULL OR char_length(btrim(withdraw_reason)) BETWEEN 1 AND 1000),
  created_by                    UUID          NOT NULL REFERENCES users(id),
  created_at                    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  version                       INTEGER       NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, group_id),
  FOREIGN KEY (acquisition_record_id, group_id) REFERENCES group_acquisition_records (id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (investment_group_account_id, group_id) REFERENCES group_accounts (id, group_id) ON DELETE RESTRICT,
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL AND rule_set IS NOT NULL) OR status = 'withdrawn'),
  CHECK ((status = 'withdrawn') = (withdrawn_by IS NOT NULL AND withdrawn_at IS NOT NULL AND withdraw_reason IS NOT NULL)),
  CHECK (nci_basis = 'proportionate' OR nci_fair_value IS NOT NULL)
);
CREATE UNIQUE INDEX group_measurement_one_uidx ON group_acquisition_measurements (acquisition_record_id) WHERE status <> 'withdrawn';

CREATE TABLE group_acquisition_lines (
  id                       UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                 UUID          NOT NULL,
  measurement_id           UUID          NOT NULL,
  kind                     TEXT          NOT NULL CHECK (kind IN ('equity','fair_value')),
  group_account_id         UUID          NOT NULL,
  book_amount              NUMERIC(18,2) NOT NULL CHECK (book_amount >= 0),
  fair_value_amount        NUMERIC(18,2) CHECK (fair_value_amount IS NULL OR fair_value_amount >= 0),
  life_months              INTEGER       CHECK (life_months IS NULL OR life_months BETWEEN 1 AND 1200),
  expense_group_account_id UUID,
  dta_recoverability_evidence TEXT       CHECK (dta_recoverability_evidence IS NULL OR char_length(btrim(dta_recoverability_evidence)) BETWEEN 1 AND 1000),
  sequence                 INTEGER       NOT NULL CHECK (sequence > 0),
  UNIQUE (measurement_id, sequence),
  FOREIGN KEY (measurement_id, group_id) REFERENCES group_acquisition_measurements (id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (group_account_id, group_id) REFERENCES group_accounts (id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (expense_group_account_id, group_id) REFERENCES group_accounts (id, group_id) ON DELETE RESTRICT,
  CHECK ((kind = 'fair_value') = (fair_value_amount IS NOT NULL)),
  CHECK (kind = 'fair_value' OR (life_months IS NULL AND expense_group_account_id IS NULL AND dta_recoverability_evidence IS NULL))
);

-- ---------------------------------------------------------------- per-period accountant inputs (dividends declared by the subsidiary, goodwill impairment test result, contingent consideration change)
CREATE TABLE group_acquisition_period_inputs (
  id                        UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                  UUID          NOT NULL,
  measurement_id            UUID          NOT NULL,
  period_start              DATE          NOT NULL,
  period_end                DATE          NOT NULL,
  dividends_declared_total  NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (dividends_declared_total >= 0),
  goodwill_impairment       NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (goodwill_impairment >= 0),
  contingent_change         NUMERIC(18,2) NOT NULL DEFAULT 0,
  evidence_reference        TEXT          NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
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
  FOREIGN KEY (measurement_id, group_id) REFERENCES group_acquisition_measurements (id, group_id) ON DELETE RESTRICT,
  CHECK (period_end >= period_start),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL) OR status = 'withdrawn'),
  CHECK ((status = 'withdrawn') = (withdrawn_by IS NOT NULL AND withdrawn_at IS NOT NULL AND withdraw_reason IS NOT NULL))
);
CREATE UNIQUE INDEX group_period_input_uidx ON group_acquisition_period_inputs (measurement_id, period_end) WHERE status <> 'withdrawn';

-- ---------------------------------------------------------------- results (one per run and measurement; the closing state is the next period's opening)
CREATE TABLE group_run_acquisition_results (
  id                    UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id              UUID          NOT NULL,
  run_id                UUID          NOT NULL,
  measurement_id        UUID          NOT NULL,
  rule_set              TEXT          NOT NULL,
  rule_set_version      TEXT          NOT NULL,
  months                INTEGER       NOT NULL CHECK (months > 0),
  cum_months            INTEGER       NOT NULL CHECK (cum_months > 0),
  goodwill_cum_amort    NUMERIC(18,2) NOT NULL,
  goodwill_cum_impair   NUMERIC(18,2) NOT NULL,
  goodwill_carrying     NUMERIC(18,2) NOT NULL,
  nci_close             NUMERIC(18,2) NOT NULL,
  result                JSONB         NOT NULL,
  result_hash           TEXT          NOT NULL,
  status                TEXT          NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','applied')),
  adjustment_journal_id UUID,
  decided_by            UUID          REFERENCES users(id),
  decided_at            TIMESTAMPTZ,
  decision_reason       TEXT          CHECK (decision_reason IS NULL OR char_length(btrim(decision_reason)) BETWEEN 1 AND 1000),
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  version               INTEGER       NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (run_id, measurement_id),
  UNIQUE (adjustment_journal_id),
  FOREIGN KEY (run_id, group_id) REFERENCES group_runs (id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (measurement_id, group_id) REFERENCES group_acquisition_measurements (id, group_id) ON DELETE RESTRICT,
  CHECK ((status = 'applied') = (adjustment_journal_id IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL))
);

-- ---------------------------------------------------------------- guards
-- Approved / withdrawn records never change content; the only moves are draft -> approved|withdrawn and approved -> withdrawn. Deletes are refused.
CREATE FUNCTION group_acq_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE content_new TEXT; content_old TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || COALESCE(NEW.group_id, OLD.group_id)::text, 0));
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_RECORD_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_RECORD_IMMUTABLE' USING ERRCODE = '55000'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'withdrawn' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_RECORD_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  content_new := to_jsonb(NEW) - ARRAY['status','approved_by','approved_at','withdrawn_by','withdrawn_at','withdraw_reason','version','rule_set','rule_set_version','policy_version_id']::text[];
  content_old := to_jsonb(OLD) - ARRAY['status','approved_by','approved_at','withdrawn_by','withdrawn_at','withdraw_reason','version','rule_set','rule_set_version','policy_version_id']::text[];
  IF OLD.status = 'approved' AND (NEW.status <> 'withdrawn' OR content_new <> content_old OR (NEW.approved_by, NEW.approved_at) IS DISTINCT FROM (OLD.approved_by, OLD.approved_at)) THEN
    RAISE EXCEPTION 'GROUP_ACQUISITION_RECORD_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER group_tax_setting_guard BEFORE INSERT OR UPDATE OR DELETE ON group_company_tax_settings FOR EACH ROW EXECUTE FUNCTION group_acq_status_guard();
CREATE TRIGGER group_measurement_guard BEFORE INSERT OR UPDATE OR DELETE ON group_acquisition_measurements FOR EACH ROW EXECUTE FUNCTION group_acq_status_guard();
CREATE TRIGGER group_period_input_guard BEFORE INSERT OR UPDATE OR DELETE ON group_acquisition_period_inputs FOR EACH ROW EXECUTE FUNCTION group_acq_status_guard();

-- Lines belong to a draft measurement only; they are never updated or deleted.
CREATE FUNCTION group_acq_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_RECORD_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('group:' || NEW.group_id::text, 0));
  IF (SELECT status FROM group_acquisition_measurements WHERE id = NEW.measurement_id) <> 'draft' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_RECORD_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF NEW.kind = 'equity' AND (SELECT account_type FROM group_accounts WHERE id = NEW.group_account_id) <> 'equity' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_LINE_ACCOUNT_INVALID' USING ERRCODE = '23514'; END IF;
  IF NEW.kind = 'fair_value' AND (SELECT account_type FROM group_accounts WHERE id = NEW.group_account_id) NOT IN ('asset','liability') THEN RAISE EXCEPTION 'GROUP_ACQUISITION_LINE_ACCOUNT_INVALID' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_acq_line_guard BEFORE INSERT OR UPDATE OR DELETE ON group_acquisition_lines FOR EACH ROW EXECUTE FUNCTION group_acq_line_guard();

-- A result is evidence: content never changes; proposed -> applied once (with its journal); never deleted.
CREATE FUNCTION group_run_result_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_RESULT_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF OLD.status = 'applied' THEN RAISE EXCEPTION 'GROUP_ACQUISITION_RESULT_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF (NEW.id, NEW.group_id, NEW.run_id, NEW.measurement_id, NEW.rule_set, NEW.rule_set_version, NEW.months, NEW.cum_months, NEW.goodwill_cum_amort, NEW.goodwill_cum_impair, NEW.goodwill_carrying, NEW.nci_close, NEW.result, NEW.result_hash)
     IS DISTINCT FROM (OLD.id, OLD.group_id, OLD.run_id, OLD.measurement_id, OLD.rule_set, OLD.rule_set_version, OLD.months, OLD.cum_months, OLD.goodwill_cum_amort, OLD.goodwill_cum_impair, OLD.goodwill_carrying, OLD.nci_close, OLD.result, OLD.result_hash) THEN
    RAISE EXCEPTION 'GROUP_ACQUISITION_RESULT_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER group_run_result_guard BEFORE UPDATE OR DELETE ON group_run_acquisition_results FOR EACH ROW EXECUTE FUNCTION group_run_result_guard();
