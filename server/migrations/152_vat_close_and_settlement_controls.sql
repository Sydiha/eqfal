-- Migration 152: EQFAL-REMEDIATION-001 PR-3 - VAT accounts and correction journals, revalidation of months closed before carry-forward, and privileged self-review.
--
-- Additive. No journal, review, return or period is changed: the new columns are NULL on existing rows, and the only rows written are the current VAT account mappings
-- copied into vat_accounts.
--  * invoice_account_mappings: new key `vat_settlement` (the liability account used to net, pay or receive VAT).
--  * vat_accounts: every account that is, or was, mapped as a VAT account. A document posted to a former VAT account is still recognised after the mapping changes.
--    Kept by a trigger on the mappings; the mapping service removes a former account only when the user states that it was mapped by mistake (audited).
--  * vat_corrections: one posted journal each, append-only. The journal, review or return that was wrong is never edited.
--  * asset_restatement_links: may also link a VAT correction, so that one approved restatement still discharges one correction only.
--  * monthly_close_periods.revalidated_at/by: a month closed before the opening entry of its year was posted must be checked again after it.
--  * Two guards (migrations 111 and 121) accept the privileged financial authority of migration 127, exactly as the application does (Owner authorization policy).
-- Rollback (before the rollback of migration 151; refused while a VAT correction exists, because the VAT accounts would no longer equal the reviewed VAT; the dates of
-- revalidated months are lost, so a later upgrade asks for their revalidation again in years that are still open):
--   DO $$ BEGIN IF EXISTS (SELECT 1 FROM vat_corrections) THEN RAISE EXCEPTION 'VAT corrections are posted: migration 152 cannot be rolled back'; END IF; END $$;
--   ALTER TABLE asset_restatement_links DROP CONSTRAINT asset_restatement_links_one_owner_check, DROP COLUMN vat_correction_id,
--     ADD CONSTRAINT asset_restatement_links_check CHECK (num_nonnulls(disposal_id, cost_correction_id) = 1);
--   DROP TABLE vat_corrections;
--   DROP TRIGGER invoice_account_mappings_vat_accounts ON invoice_account_mappings; DROP FUNCTION record_vat_account(); DROP TABLE vat_accounts;
--   DELETE FROM invoice_account_mappings WHERE mapping_key = 'vat_settlement';
--   ALTER TABLE invoice_account_mappings DROP CONSTRAINT invoice_account_mappings_mapping_key_check,
--     ADD CONSTRAINT invoice_account_mappings_mapping_key_check CHECK (mapping_key IN ('receivable','payable','sales_revenue','purchase_expense','vat_output','vat_input'));
--   ALTER TABLE monthly_close_periods DROP CONSTRAINT monthly_close_periods_revalidation_check, DROP COLUMN revalidated_at, DROP COLUMN revalidated_by;
--   Run again the CREATE FUNCTION statement of opening_balance_cash_verification_guard() in migration 111 and of validate_manual_bank_journal_uncertainty_review() in
--     migration 121, as CREATE OR REPLACE.
--   DELETE FROM _schema_migrations WHERE filename = '152_vat_close_and_settlement_controls.sql';
-- The previous application version runs on this schema (checked): it does not show the settlement mapping, does not count VAT corrections, and does not ask for revalidation.

ALTER TABLE invoice_account_mappings DROP CONSTRAINT invoice_account_mappings_mapping_key_check;
ALTER TABLE invoice_account_mappings ADD CONSTRAINT invoice_account_mappings_mapping_key_check
  CHECK (mapping_key IN ('receivable','payable','sales_revenue','purchase_expense','vat_output','vat_input','vat_settlement'));

CREATE TABLE vat_accounts (
  company_id      UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  account_id      UUID        NOT NULL,
  kind            TEXT        NOT NULL CHECK (kind IN ('output','input','settlement')),
  first_mapped_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, account_id),
  FOREIGN KEY (account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT
);

CREATE FUNCTION record_vat_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mapping_key IN ('vat_output','vat_input','vat_settlement') THEN
    INSERT INTO vat_accounts (company_id, account_id, kind) VALUES (NEW.company_id, NEW.account_id, substring(NEW.mapping_key FROM 5))
    ON CONFLICT (company_id, account_id) DO UPDATE SET kind = EXCLUDED.kind;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER invoice_account_mappings_vat_accounts AFTER INSERT OR UPDATE ON invoice_account_mappings FOR EACH ROW EXECUTE FUNCTION record_vat_account();
INSERT INTO vat_accounts (company_id, account_id, kind)
  SELECT company_id, account_id, substring(mapping_key FROM 5) FROM invoice_account_mappings WHERE mapping_key IN ('vat_output','vat_input') ON CONFLICT DO NOTHING;

CREATE TABLE vat_corrections (
  id                           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                   UUID          NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  -- What is corrected: a document, an invoice, a credit/debit note, or a journal whose VAT lines belong to none of them.
  document_id                  UUID,
  invoice_id                   UUID,
  invoice_adjustment_id        UUID,
  subject_journal_id           UUID,
  -- Signed change of the VAT recognised in the ledger (output VAT is a credit balance, input VAT a debit balance).
  output_vat_amount            NUMERIC(18,2) NOT NULL DEFAULT 0,
  input_vat_amount             NUMERIC(18,2) NOT NULL DEFAULT 0,
  offset_account_id            UUID,
  reason                       TEXT          NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
  accounting_date              DATE          NOT NULL,
  -- Set only when the error belongs to a fiscal year that is already closed.
  prior_period_materiality     TEXT          CHECK (prior_period_materiality IN ('not_material','material')),
  prior_period_basis           TEXT          CHECK (prior_period_basis IS NULL OR char_length(btrim(prior_period_basis)) BETWEEN 1 AND 2000),
  retained_earnings_account_id UUID,
  evidence                     JSONB         NOT NULL,
  journal_entry_id             UUID          NOT NULL,
  created_by                   UUID          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at                   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (id, company_id), UNIQUE (journal_entry_id),
  CHECK (num_nonnulls(document_id, invoice_id, invoice_adjustment_id, subject_journal_id) = 1),
  CHECK (output_vat_amount <> 0 OR input_vat_amount <> 0),
  CHECK ((offset_account_id IS NULL) = (output_vat_amount = input_vat_amount)),
  CHECK ((prior_period_materiality IS NULL) = (prior_period_basis IS NULL)),
  CHECK (retained_earnings_account_id IS NULL OR prior_period_materiality = 'material'),
  FOREIGN KEY (document_id, company_id) REFERENCES documents(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (invoice_id, company_id) REFERENCES invoices(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (invoice_adjustment_id, company_id) REFERENCES invoice_adjustments(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (subject_journal_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (offset_account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (retained_earnings_account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (journal_entry_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT
);
CREATE INDEX vat_corrections_company_idx ON vat_corrections (company_id, created_at);
CREATE INDEX vat_corrections_document_idx ON vat_corrections (company_id, document_id) WHERE document_id IS NOT NULL;
CREATE TRIGGER vat_corrections_append_only BEFORE UPDATE OR DELETE ON vat_corrections FOR EACH ROW EXECUTE FUNCTION asset_correction_append_only();

ALTER TABLE asset_restatement_links DROP CONSTRAINT asset_restatement_links_check,
  ADD COLUMN vat_correction_id UUID,
  ADD CONSTRAINT asset_restatement_links_vat_correction_fk FOREIGN KEY (vat_correction_id, company_id) REFERENCES vat_corrections(id, company_id) ON DELETE RESTRICT,
  ADD CONSTRAINT asset_restatement_links_vat_correction_year_key UNIQUE (vat_correction_id, fiscal_year_id),
  ADD CONSTRAINT asset_restatement_links_one_owner_check CHECK (num_nonnulls(disposal_id, cost_correction_id, vat_correction_id) = 1);

ALTER TABLE monthly_close_periods
  ADD COLUMN revalidated_at TIMESTAMPTZ,
  ADD COLUMN revalidated_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT monthly_close_periods_revalidation_check CHECK ((revalidated_at IS NULL) = (revalidated_by IS NULL) AND (revalidated_at IS NULL OR status = 'closed'));

-- G-17: same body as migration 111, except that the preparer may verify with the privileged financial authority (not only a system administrator). The written reason stays.
CREATE OR REPLACE FUNCTION opening_balance_cash_verification_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE preparer uuid; review_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM opening_balance_reviews WHERE id=OLD.review_id AND company_id=OLD.company_id) THEN
      RAISE EXCEPTION 'cash verification decisions cannot be deleted' USING ERRCODE='55000';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'cash verification decisions are immutable' USING ERRCODE='55000';
  END IF;
  SELECT prepared_by,status INTO preparer,review_status FROM opening_balance_reviews
    WHERE id=NEW.review_id AND company_id=NEW.company_id;
  IF review_status IS DISTINCT FROM 'in_review' THEN
    RAISE EXCEPTION 'invalid cash evidence review state' USING ERRCODE='55000';
  END IF;
  IF preparer=NEW.reviewed_by THEN
    IF NEW.verification_type IS DISTINCT FROM 'administrative_self_review'
      OR NEW.override_actor IS DISTINCT FROM NEW.reviewed_by
      OR NEW.override_preparer IS DISTINCT FROM preparer
      OR NOT has_privileged_financial_authority(NEW.company_id,NEW.reviewed_by)
      OR length(regexp_replace(COALESCE(NEW.override_reason,''),'\s','','g')) < 10 THEN
      RAISE EXCEPTION 'invalid cash evidence reviewer or override' USING ERRCODE='55000';
    END IF;
  ELSIF NEW.verification_type IS DISTINCT FROM 'independent_human'
    OR NEW.override_actor IS NOT NULL OR NEW.override_preparer IS NOT NULL OR NEW.override_reason IS NOT NULL THEN
    RAISE EXCEPTION 'override is only valid for preparer self-review' USING ERRCODE='55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM opening_balance_items WHERE id=NEW.item_id AND review_id=NEW.review_id
    AND company_id=NEW.company_id AND category='cash_on_hand' AND version=NEW.item_version) THEN
    RAISE EXCEPTION 'cash verification item does not match review' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;

-- G-17: same body as migration 121, except that the creator or poster may review the line with the privileged financial authority.
CREATE OR REPLACE FUNCTION validate_manual_bank_journal_uncertainty_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM journal_lines l
    JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id
    JOIN bank_account_ledger_links b ON b.company_id=l.company_id AND b.account_id=l.account_id
      AND b.bank_account_id=NEW.bank_account_id
      AND b.valid_from<=j.accounting_date AND (b.valid_to IS NULL OR b.valid_to>=j.accounting_date)
    WHERE l.id=NEW.journal_line_id AND l.company_id=NEW.company_id
      AND l.journal_entry_id=NEW.journal_entry_id AND l.account_id=NEW.bank_ledger_account_id
      AND l.bank_transaction_id IS NULL AND j.status='posted' AND j.entry_type='standard'
      AND j.source_type IS NULL AND j.reversal_of_journal_id IS NULL
      AND ((NEW.reviewed_by IS DISTINCT FROM j.created_by AND (j.posted_by IS NULL OR NEW.reviewed_by IS DISTINCT FROM j.posted_by))
        OR has_privileged_financial_authority(NEW.company_id,NEW.reviewed_by))
  ) THEN
    RAISE EXCEPTION 'manual bank journal uncertainty review does not match an eligible posting' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
