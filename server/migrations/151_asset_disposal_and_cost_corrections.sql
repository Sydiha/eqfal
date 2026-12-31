-- Migration 151: EQFAL-REMEDIATION-001 PR-2 - asset disposal at its actual date, corrections of depreciation already posted, and corrections of a registered cost.
--
-- Additive only. No existing row is changed or recalculated: every new column is NULL (or 0) on existing disposals, and the new tables start empty.
--  * asset_disposals: `disposal_date` stays the actual date. `accounting_date` is set only when the period of the actual date is closed (NULL = disposal_date).
--    Proceeds come from exactly one source: the linked sale document, a recognised receivable (an insurance claim, for example), or an unlinked cash account.
--  * asset_depreciation_adjustments + lines: one posted journal each. The depreciation rows already posted are never edited; the effective depreciation of a row is its
--    amount plus its adjustment lines (asset_effective_depreciation()).
--  * asset_cost_corrections: the registered cost before and after, with the evidence checked against the general ledger.
--  * cash_flow_presentation_exemptions: years already closed today keep the cash flow statement they were closed with. Collected proceeds of asset disposals are shown as
--    investing in every other year.
--  * asset_restatement_links: the approved restatement (migration 143) that carries the comparative figures of each closed year a MATERIAL prior-period error affects.
-- Rollback (only while asset_depreciation_adjustments and asset_cost_corrections are empty; otherwise the register would no longer equal the ledger):
--   DROP TABLE cash_flow_presentation_exemptions, asset_restatement_links, asset_depreciation_adjustment_lines, asset_depreciation_adjustments, asset_cost_corrections;
--   DROP INDEX asset_disposals_sale_document_idx;
--   DROP FUNCTION asset_effective_depreciation(UUID,UUID,DATE); DROP FUNCTION asset_correction_append_only();
--   ALTER TABLE asset_disposals DROP COLUMN accounting_date, DROP COLUMN source_obligation_id, DROP COLUMN proceeds_cash_account_id, DROP COLUMN prior_period_materiality,
--     DROP COLUMN prior_period_basis, DROP COLUMN retained_earnings_account_id;
--   DELETE FROM _schema_migrations WHERE filename = '151_asset_disposal_and_cost_corrections.sql';
-- The previous application version runs on this schema (checked): ledger, statements and postings are the same, but it shows posted depreciation without its corrections and
-- collected disposal proceeds as operating, and it cannot post a disposal entry.

ALTER TABLE asset_disposals
  ADD COLUMN accounting_date              DATE,
  ADD COLUMN source_obligation_id         UUID,
  ADD COLUMN proceeds_cash_account_id     UUID,
  ADD COLUMN prior_period_materiality     TEXT CHECK (prior_period_materiality IN ('not_material','material')),
  ADD COLUMN prior_period_basis           TEXT CHECK (prior_period_basis IS NULL OR char_length(btrim(prior_period_basis)) BETWEEN 1 AND 2000),
  ADD COLUMN retained_earnings_account_id UUID,
  ADD CONSTRAINT asset_disposals_accounting_date_check CHECK (accounting_date IS NULL OR accounting_date >= disposal_date),
  ADD CONSTRAINT asset_disposals_one_proceeds_source_check CHECK (num_nonnulls(source_sale_document_id, source_obligation_id, proceeds_cash_account_id) <= 1),
  ADD CONSTRAINT asset_disposals_materiality_check CHECK (
    (prior_period_materiality IS NULL) = (prior_period_basis IS NULL) AND (retained_earnings_account_id IS NOT NULL) = (prior_period_materiality IS NOT DISTINCT FROM 'material')),
  ADD CONSTRAINT asset_disposals_obligation_fk FOREIGN KEY (source_obligation_id, company_id) REFERENCES obligations(id, company_id) ON DELETE RESTRICT,
  ADD CONSTRAINT asset_disposals_cash_account_fk FOREIGN KEY (proceeds_cash_account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT,
  ADD CONSTRAINT asset_disposals_retained_account_fk FOREIGN KEY (retained_earnings_account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT;
CREATE INDEX asset_disposals_sale_document_idx ON asset_disposals (company_id, source_sale_document_id) WHERE source_sale_document_id IS NOT NULL;
CREATE INDEX asset_disposals_obligation_idx ON asset_disposals (company_id, source_obligation_id) WHERE source_obligation_id IS NOT NULL;

CREATE TABLE asset_cost_corrections (
  id                           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                   UUID          NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  asset_id                     UUID          NOT NULL,
  cost_before                  NUMERIC(18,2) NOT NULL CHECK (cost_before > 0),
  cost_after                   NUMERIC(18,2) NOT NULL CHECK (cost_after > 0),
  accumulated_before           NUMERIC(18,2) NOT NULL CHECK (accumulated_before >= 0),
  accumulated_after            NUMERIC(18,2) NOT NULL CHECK (accumulated_after >= 0),
  -- The part of the depreciation correction that belongs to fiscal years already closed (signed like the change of accumulated depreciation).
  prior_period_amount          NUMERIC(18,2) NOT NULL DEFAULT 0,
  prior_period_materiality     TEXT          CHECK (prior_period_materiality IN ('not_material','material')),
  prior_period_basis           TEXT          CHECK (prior_period_basis IS NULL OR char_length(btrim(prior_period_basis)) BETWEEN 1 AND 2000),
  retained_earnings_account_id UUID,
  reason                       TEXT          NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
  ledger_evidence              JSONB         NOT NULL,
  accounting_date              DATE          NOT NULL,
  created_by                   UUID          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at                   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (id, company_id),
  FOREIGN KEY (asset_id, company_id) REFERENCES fixed_assets(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (retained_earnings_account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT,
  CHECK (cost_before <> cost_after),
  CHECK ((prior_period_amount <> 0) = (prior_period_materiality IS NOT NULL)),
  CHECK ((prior_period_materiality IS NULL) = (prior_period_basis IS NULL)),
  CHECK ((retained_earnings_account_id IS NOT NULL) = (prior_period_materiality IS NOT DISTINCT FROM 'material'))
);
CREATE INDEX asset_cost_corrections_asset_idx ON asset_cost_corrections (company_id, asset_id, created_at);

CREATE TABLE asset_depreciation_adjustments (
  id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         UUID          NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  asset_id           UUID          NOT NULL,
  disposal_id        UUID,
  cost_correction_id UUID,
  accounting_date    DATE          NOT NULL,
  -- Signed change of accumulated depreciation; negative when too much was charged.
  amount             NUMERIC(18,2) NOT NULL CHECK (amount <> 0),
  journal_entry_id   UUID          NOT NULL,
  created_by         UUID          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (id, company_id), UNIQUE (journal_entry_id),
  CHECK (num_nonnulls(disposal_id, cost_correction_id) = 1),
  FOREIGN KEY (asset_id, company_id) REFERENCES fixed_assets(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (disposal_id, company_id) REFERENCES asset_disposals(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (cost_correction_id, company_id) REFERENCES asset_cost_corrections(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (journal_entry_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT
);
CREATE INDEX asset_depreciation_adjustments_asset_idx ON asset_depreciation_adjustments (company_id, asset_id);

CREATE TABLE asset_depreciation_adjustment_lines (
  id                    UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            UUID          NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  adjustment_id         UUID          NOT NULL,
  depreciation_entry_id UUID          NOT NULL,
  amount                NUMERIC(18,2) NOT NULL CHECK (amount <> 0),
  UNIQUE (adjustment_id, depreciation_entry_id),
  FOREIGN KEY (adjustment_id, company_id) REFERENCES asset_depreciation_adjustments(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (depreciation_entry_id, company_id) REFERENCES asset_depreciation_entries(id, company_id) ON DELETE RESTRICT
);
CREATE INDEX asset_depreciation_adjustment_lines_entry_idx ON asset_depreciation_adjustment_lines (company_id, depreciation_entry_id);

CREATE TABLE asset_restatement_links (
  restatement_id     UUID        PRIMARY KEY REFERENCES restatements(id) ON DELETE RESTRICT,   -- one restatement discharges one correction only
  company_id         UUID        NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  fiscal_year_id     UUID        NOT NULL,
  disposal_id        UUID,
  cost_correction_id UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (num_nonnulls(disposal_id, cost_correction_id) = 1),
  UNIQUE (disposal_id, fiscal_year_id), UNIQUE (cost_correction_id, fiscal_year_id),
  FOREIGN KEY (fiscal_year_id, company_id) REFERENCES fiscal_years(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (disposal_id, company_id) REFERENCES asset_disposals(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (cost_correction_id, company_id) REFERENCES asset_cost_corrections(id, company_id) ON DELETE RESTRICT
);

CREATE FUNCTION asset_correction_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000'; END $$;
CREATE TRIGGER asset_cost_corrections_append_only BEFORE UPDATE OR DELETE ON asset_cost_corrections FOR EACH ROW EXECUTE FUNCTION asset_correction_append_only();
CREATE TRIGGER asset_depreciation_adjustments_append_only BEFORE UPDATE OR DELETE ON asset_depreciation_adjustments FOR EACH ROW EXECUTE FUNCTION asset_correction_append_only();
CREATE TRIGGER asset_depreciation_adjustment_lines_append_only BEFORE UPDATE OR DELETE ON asset_depreciation_adjustment_lines FOR EACH ROW EXECUTE FUNCTION asset_correction_append_only();
CREATE TRIGGER asset_restatement_links_append_only BEFORE UPDATE OR DELETE ON asset_restatement_links FOR EACH ROW EXECUTE FUNCTION asset_correction_append_only();

-- Posted depreciation of one asset after its corrections, for periods ending on or before p_through (NULL = all). Opening accumulated depreciation is not included.
CREATE FUNCTION asset_effective_depreciation(p_company UUID, p_asset UUID, p_through DATE) RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT SUM(e.depreciation_amount) FROM asset_depreciation_entries e
                    WHERE e.company_id = p_company AND e.asset_id = p_asset AND e.status = 'posted' AND (p_through IS NULL OR e.period_end <= p_through)), 0)
       + COALESCE((SELECT SUM(l.amount) FROM asset_depreciation_adjustment_lines l
                     JOIN asset_depreciation_entries e ON e.id = l.depreciation_entry_id AND e.company_id = l.company_id
                    WHERE l.company_id = p_company AND e.asset_id = p_asset AND e.status = 'posted' AND (p_through IS NULL OR e.period_end <= p_through)), 0)
$$;

-- One row per fiscal year closed before the investing presentation of collected disposal proceeds existed: its statement stays exactly as it was closed.
CREATE TABLE cash_flow_presentation_exemptions (
  fiscal_year_id UUID        PRIMARY KEY,
  company_id     UUID        NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (fiscal_year_id, company_id) REFERENCES fiscal_years(id, company_id) ON DELETE RESTRICT
);
INSERT INTO cash_flow_presentation_exemptions (fiscal_year_id, company_id) SELECT id, company_id FROM fiscal_years WHERE status = 'closed';
CREATE TRIGGER cash_flow_presentation_exemptions_append_only BEFORE UPDATE OR DELETE ON cash_flow_presentation_exemptions FOR EACH ROW EXECUTE FUNCTION asset_correction_append_only();
