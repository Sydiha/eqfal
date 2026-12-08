-- Migration 141: controlled post-closing accounting corrections (C1 cases/assessment/approval, C2 controlled posting, C3 impact + auditor-package addendum).
-- Owner authorization 2026-12-08. Additive only. Rollback (only while empty): DROP the tables/functions below in reverse order and DELETE the capabilities.
-- Principles: a closed fiscal year and every posted journal stay untouched. A correction is NEW journal(s) in an OPEN period linked to a case.
-- Materiality, treatment and accounts are decided by the accountant (no thresholds and no default accounts live here). Registration only for the
-- capabilities: no default role gains them; Full Access holds them through the wildcard (075).

INSERT INTO capabilities (id) VALUES
  ('correction.view'), ('correction.create'), ('correction.assess'), ('correction.approve'), ('correction.post'), ('correction.addendum')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE accounting_correction_cases (
  id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title                 TEXT        NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  description           TEXT        NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 2000),
  -- The period where the error arose (may be a closed year). Never modified by this workflow.
  affected_fiscal_year_id UUID      NOT NULL,
  origin_kind           TEXT        NOT NULL CHECK (origin_kind IN ('journal','omitted')),
  origin_journal_id     UUID,
  -- Omitted transaction (no original journal): the identity of the missing transaction, normalised, used to block a second case for it.
  omitted_reference     TEXT        CHECK (omitted_reference IS NULL OR char_length(btrim(omitted_reference)) BETWEEN 1 AND 200),
  dedupe_key            TEXT        GENERATED ALWAYS AS (lower(btrim(omitted_reference))) STORED,
  tax_scope             TEXT        NOT NULL DEFAULT 'none' CHECK (tax_scope IN ('none','vat','income_tax','zakat','withholding')),
  classification        TEXT        CHECK (classification IN ('estimate_change','prior_period_error','current_period_error','reclassification')),
  materiality           TEXT        CHECK (materiality IN ('material','not_material')),
  assessment_basis      TEXT        CHECK (assessment_basis IS NULL OR char_length(btrim(assessment_basis)) BETWEEN 1 AND 2000),
  treatment             TEXT        CHECK (treatment IN ('current_period_adjustment','restatement_deferred')),
  planned_posting_date  DATE,
  status                TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','assessed','approved','fully_posted','rejected','cancelled')),
  assessed_by           UUID        REFERENCES users(id),
  assessed_at           TIMESTAMPTZ,
  approved_by           UUID        REFERENCES users(id),
  approved_at           TIMESTAMPTZ,
  approval_note         TEXT        CHECK (approval_note IS NULL OR char_length(approval_note) <= 1000),
  closed_by             UUID        REFERENCES users(id),
  closed_at             TIMESTAMPTZ,
  closed_reason         TEXT        CHECK (closed_reason IS NULL OR char_length(btrim(closed_reason)) BETWEEN 1 AND 1000),
  created_by            UUID        NOT NULL REFERENCES users(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version               INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, company_id),
  FOREIGN KEY (affected_fiscal_year_id, company_id) REFERENCES fiscal_years(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (origin_journal_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT,
  CONSTRAINT acc_origin_check CHECK ((origin_kind = 'journal' AND origin_journal_id IS NOT NULL AND omitted_reference IS NULL)
                                  OR (origin_kind = 'omitted' AND origin_journal_id IS NULL AND omitted_reference IS NOT NULL)),
  CONSTRAINT acc_assessed_check CHECK (status IN ('draft','rejected','cancelled')
    OR (classification IS NOT NULL AND materiality IS NOT NULL AND treatment IS NOT NULL AND assessment_basis IS NOT NULL AND assessed_by IS NOT NULL AND assessed_at IS NOT NULL)),
  CONSTRAINT acc_approved_check CHECK (status NOT IN ('approved','fully_posted') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  -- A material prior-period error can only carry the deferred-restatement treatment: posting through this workflow is not allowed until the restatement policy exists.
  CONSTRAINT acc_material_prior_check CHECK (NOT (classification = 'prior_period_error' AND materiality = 'material') OR treatment = 'restatement_deferred'),
  CONSTRAINT acc_closed_check CHECK (status NOT IN ('rejected','cancelled') OR (closed_by IS NOT NULL AND closed_at IS NOT NULL AND closed_reason IS NOT NULL))
);
-- One live case per original journal and one per omitted transaction (rejected/cancelled cases free the key).
CREATE UNIQUE INDEX acc_origin_journal_uidx ON accounting_correction_cases (company_id, origin_journal_id)
  WHERE origin_journal_id IS NOT NULL AND status NOT IN ('rejected','cancelled');
CREATE UNIQUE INDEX acc_omitted_uidx ON accounting_correction_cases (company_id, affected_fiscal_year_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status NOT IN ('rejected','cancelled');
CREATE INDEX acc_company_status_idx ON accounting_correction_cases (company_id, status, created_at DESC);

-- Proposed correction lines: one side per line (debit XOR credit), accountant-chosen accounts. Editable only while the case is a draft.
CREATE TABLE accounting_correction_lines (
  id         UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID          NOT NULL,
  case_id    UUID          NOT NULL,
  sequence   INTEGER       NOT NULL CHECK (sequence > 0),
  account_id UUID          NOT NULL,
  debit      NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit     NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo       TEXT          CHECK (memo IS NULL OR char_length(memo) <= 500),
  UNIQUE (id, company_id),
  UNIQUE (case_id, sequence),
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
  FOREIGN KEY (case_id, company_id) REFERENCES accounting_correction_cases(id, company_id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT
);

CREATE TABLE accounting_correction_evidence (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID        NOT NULL,
  case_id     UUID        NOT NULL,
  document_id UUID,
  reference   TEXT        CHECK (reference IS NULL OR char_length(btrim(reference)) BETWEEN 1 AND 200),
  note        TEXT        CHECK (note IS NULL OR char_length(note) <= 1000),
  created_by  UUID        NOT NULL REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (document_id IS NOT NULL OR reference IS NOT NULL),
  FOREIGN KEY (case_id, company_id) REFERENCES accounting_correction_cases(id, company_id) ON DELETE CASCADE,
  FOREIGN KEY (document_id, company_id) REFERENCES documents(id, company_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX acc_evidence_doc_uidx ON accounting_correction_evidence (case_id, document_id) WHERE document_id IS NOT NULL;

-- One row per journal created for a case. A case may be posted in several partial postings; idempotency_key makes a retry return the same posting.
CREATE TABLE accounting_correction_postings (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID        NOT NULL,
  case_id          UUID        NOT NULL,
  idempotency_key  TEXT        NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 100),
  request_hash     TEXT        NOT NULL,
  journal_entry_id UUID        NOT NULL,
  posting_date     DATE        NOT NULL,
  posted_by        UUID        NOT NULL REFERENCES users(id),
  posted_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, company_id),
  UNIQUE (case_id, idempotency_key),
  UNIQUE (journal_entry_id),
  FOREIGN KEY (case_id, company_id) REFERENCES accounting_correction_cases(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (journal_entry_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT
);
CREATE TABLE accounting_correction_posting_lines (
  posting_id UUID          NOT NULL,
  company_id UUID          NOT NULL,
  line_id    UUID          NOT NULL,
  amount     NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (posting_id, line_id),
  FOREIGN KEY (posting_id, company_id) REFERENCES accounting_correction_postings(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (line_id, company_id) REFERENCES accounting_correction_lines(id, company_id) ON DELETE RESTRICT
);

-- Complete, append-only history of every transition.
CREATE TABLE accounting_correction_events (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID        NOT NULL,
  case_id     UUID        NOT NULL,
  event       TEXT        NOT NULL CHECK (char_length(event) BETWEEN 1 AND 60),
  from_status TEXT,
  to_status   TEXT,
  actor       UUID        NOT NULL REFERENCES users(id),
  detail      JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (case_id, company_id) REFERENCES accounting_correction_cases(id, company_id) ON DELETE CASCADE
);
CREATE INDEX acc_events_case_idx ON accounting_correction_events (case_id, created_at);

-- Versioned, linked addendum to a finalized annual closing package. The package and its snapshots are never altered.
CREATE TABLE accounting_correction_addenda (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID        NOT NULL,
  package_id      UUID        NOT NULL,
  fiscal_year_id  UUID        NOT NULL,
  addendum_no     INTEGER     NOT NULL CHECK (addendum_no > 0),
  content         JSONB       NOT NULL,
  content_hash    TEXT        NOT NULL,
  package_fingerprint TEXT,
  issued_by       UUID        NOT NULL REFERENCES users(id),
  issued_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (package_id, addendum_no),
  UNIQUE (id, company_id),
  FOREIGN KEY (package_id, company_id) REFERENCES annual_closing_packages(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (fiscal_year_id, company_id) REFERENCES fiscal_years(id, company_id) ON DELETE RESTRICT
);

CREATE FUNCTION accounting_correction_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;
CREATE TRIGGER acc_events_append_only BEFORE UPDATE OR DELETE ON accounting_correction_events FOR EACH ROW EXECUTE FUNCTION accounting_correction_append_only();
CREATE TRIGGER acc_addenda_append_only BEFORE UPDATE OR DELETE ON accounting_correction_addenda FOR EACH ROW EXECUTE FUNCTION accounting_correction_append_only();
CREATE TRIGGER acc_postings_append_only BEFORE UPDATE OR DELETE ON accounting_correction_postings FOR EACH ROW EXECUTE FUNCTION accounting_correction_append_only();
CREATE TRIGGER acc_posting_lines_append_only BEFORE UPDATE OR DELETE ON accounting_correction_posting_lines FOR EACH ROW EXECUTE FUNCTION accounting_correction_append_only();

-- Lines and evidence are editable only while the case is a draft (evidence may also be added after approval, never removed).
CREATE FUNCTION accounting_correction_lines_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s TEXT;
BEGIN
  SELECT status INTO s FROM accounting_correction_cases WHERE id = COALESCE(NEW.case_id, OLD.case_id) AND company_id = COALESCE(NEW.company_id, OLD.company_id);
  IF s IS NOT NULL AND s <> 'draft' THEN RAISE EXCEPTION 'correction lines can only change while the case is a draft' USING ERRCODE = '55000'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER acc_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON accounting_correction_lines FOR EACH ROW EXECUTE FUNCTION accounting_correction_lines_guard();

-- A decided case never regresses; identity fields never change after creation.
CREATE FUNCTION accounting_correction_case_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN RAISE EXCEPTION 'a correction case cannot be deleted' USING ERRCODE = '55000'; END IF;
    RETURN OLD;
  END IF;
  IF (NEW.company_id, NEW.affected_fiscal_year_id, NEW.origin_kind, NEW.origin_journal_id, NEW.omitted_reference, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.company_id, OLD.affected_fiscal_year_id, OLD.origin_kind, OLD.origin_journal_id, OLD.omitted_reference, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'correction case identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('fully_posted','rejected','cancelled') THEN RAISE EXCEPTION 'a % correction case is immutable', OLD.status USING ERRCODE = '55000'; END IF;
  IF OLD.status = 'approved' AND NEW.status NOT IN ('approved','fully_posted','cancelled') THEN RAISE EXCEPTION 'an approved correction case cannot regress' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER acc_case_guard BEFORE UPDATE OR DELETE ON accounting_correction_cases FOR EACH ROW EXECUTE FUNCTION accounting_correction_case_guard();
