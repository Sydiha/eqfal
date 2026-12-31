-- Migration 155: EQFAL-REMEDIATION-002 batch C - purchase invoice lines with their own account, asset purchases, reverse-charge VAT and import VAT.
--
-- Additive. No invoice, note, journal, asset or VAT snapshot is changed; new columns are NULL (or 0) on existing rows.
--  * invoice_lines.account_id: the account that carries the cost of a purchase line; NULL means the mapped purchase account, as before.
--  * invoice_lines.asset_category_id: the line buys a fixed asset. Its cost goes to the asset account of the category, and approval creates the draft asset of that line
--    (fixed_assets.source_invoice_line_id), so the purchase is recorded once in the ledger and once in the register.
--  * vat_treatment 'reverse_charge': the supplier charges no VAT (rate and VAT of the line stay 0); self_vat_rate and self_vat_amount hold the VAT the company accounts for itself,
--    as output VAT and, for the stated recoverable part, as input VAT.
--  * vat_treatment 'import': VAT paid at customs. The line has no net amount: vat_base_amount is the value it is computed on, and the VAT is payable to the counterparty of the invoice.
--  * the VAT snapshot (reviews and groups) and the credit/debit note lines carry the same amounts; invoice_adjustment_lines.invoice_line_id names the corrected line.
--  * line_recoverable(), check_invoice_vat_review() and check_invoice_adjustment_exact() are extended accordingly.
-- Rollback (before the rollback of migration 154; refused while a new treatment, a line account or an invoice asset is recorded, because the previous version cannot read them):
--   DO $$ BEGIN IF EXISTS (SELECT 1 FROM invoice_lines WHERE account_id IS NOT NULL OR vat_treatment IN ('reverse_charge','import')) OR EXISTS (SELECT 1 FROM recurring_invoice_template_lines WHERE account_id IS NOT NULL OR vat_treatment='reverse_charge')
--     OR EXISTS (SELECT 1 FROM invoice_adjustment_lines WHERE invoice_line_id IS NOT NULL) OR EXISTS (SELECT 1 FROM fixed_assets WHERE source_type='invoice_line')
--     THEN RAISE EXCEPTION 'purchase line accounts, reverse charge or import VAT are recorded: migration 155 cannot be rolled back'; END IF; END $$;
--   DROP INDEX fixed_assets_invoice_line_uidx;
--   ALTER TABLE fixed_assets DROP CONSTRAINT fixed_assets_source_type_check,
--     DROP CONSTRAINT fixed_assets_check2;
--   ALTER TABLE fixed_assets DROP COLUMN source_invoice_line_id;
--   ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_source_type_check CHECK ((source_type = ANY (ARRAY['document'::text, 'manual_opening'::text])));
--   ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_check2 CHECK ((((source_type = 'document'::text) AND (source_document_id IS NOT NULL) AND (manual_reason IS NULL)) OR ((source_type = 'manual_opening'::text) AND (source_document_id IS NULL) AND (length(btrim(manual_reason)) > 0) AND (length(btrim(source_reference)) > 0))));
--   ALTER TABLE recurring_invoice_template_lines DROP CONSTRAINT recurring_invoice_template_lines_vat_treatment_check,
--     DROP CONSTRAINT recurring_template_lines_recoverability_check;
--   ALTER TABLE recurring_invoice_template_lines DROP COLUMN account_id;
--   ALTER TABLE recurring_invoice_template_lines ADD CONSTRAINT recurring_invoice_template_lines_vat_treatment_check CHECK (((vat_treatment IS NULL) OR (vat_treatment = ANY (ARRAY['standard'::text, 'zero_rated'::text, 'exempt'::text, 'out_of_scope'::text]))));
--   ALTER TABLE recurring_invoice_template_lines ADD CONSTRAINT recurring_template_lines_recoverability_check CHECK ((((vat_recoverability IS NULL) AND (vat_recoverable_percent IS NULL)) OR ((vat_treatment = 'standard'::text) AND (((vat_recoverability = ANY (ARRAY['fully_recoverable'::text, 'non_recoverable'::text])) AND (vat_recoverable_percent IS NULL)) OR ((vat_recoverability = 'partially_recoverable'::text) AND (vat_recoverable_percent > (0)::numeric) AND (vat_recoverable_percent < (100)::numeric))))));
--   ALTER TABLE invoice_adjustment_lines DROP CONSTRAINT invoice_adjustment_lines_vat_treatment_check,
--     DROP CONSTRAINT invoice_adjustment_lines_treatment_rate_check,
--     DROP CONSTRAINT invoice_adjustment_lines_recoverability_check,
--     DROP CONSTRAINT invoice_adjustment_lines_net_amount_check;
--   ALTER TABLE invoice_adjustment_lines DROP CONSTRAINT invoice_adjustment_lines_self_vat_check, DROP CONSTRAINT invoice_adjustment_lines_vat_base_check, DROP COLUMN invoice_line_id, DROP COLUMN vat_base_amount, DROP COLUMN self_vat_rate, DROP COLUMN self_vat_amount;
--   ALTER TABLE invoice_adjustment_lines ADD CONSTRAINT invoice_adjustment_lines_vat_treatment_check CHECK ((vat_treatment = ANY (ARRAY['standard'::text, 'zero_rated'::text, 'exempt'::text, 'out_of_scope'::text])));
--   ALTER TABLE invoice_adjustment_lines ADD CONSTRAINT invoice_adjustment_lines_treatment_rate_check CHECK ((((vat_treatment = 'standard'::text) AND (vat_rate > (0)::numeric)) OR ((vat_treatment <> 'standard'::text) AND (vat_rate = (0)::numeric) AND (vat_amount = (0)::numeric))));
--   ALTER TABLE invoice_adjustment_lines ADD CONSTRAINT invoice_adjustment_lines_recoverability_check CHECK ((((vat_recoverability IS NULL) AND (vat_recoverable_percent IS NULL)) OR ((vat_treatment = 'standard'::text) AND (((vat_recoverability = ANY (ARRAY['fully_recoverable'::text, 'non_recoverable'::text])) AND (vat_recoverable_percent IS NULL)) OR ((vat_recoverability = 'partially_recoverable'::text) AND (vat_recoverable_percent IS NOT NULL) AND (vat_recoverable_percent > (0)::numeric) AND (vat_recoverable_percent < (100)::numeric))))));
--   ALTER TABLE invoice_adjustment_lines ADD CONSTRAINT invoice_adjustment_lines_net_amount_check CHECK ((net_amount > (0)::numeric));
--   ALTER TABLE invoice_vat_review_groups DROP CONSTRAINT invoice_vat_review_groups_vat_treatment_check,
--     DROP CONSTRAINT invoice_vat_review_groups_treatment_check;
--   ALTER TABLE invoice_vat_review_groups DROP CONSTRAINT invoice_vat_review_groups_self_vat_check, DROP CONSTRAINT invoice_vat_review_groups_vat_base_check, DROP COLUMN self_vat_amount, DROP COLUMN self_recoverable_vat_amount, DROP COLUMN vat_base_amount;
--   ALTER TABLE invoice_vat_review_groups ADD CONSTRAINT invoice_vat_review_groups_vat_treatment_check CHECK ((vat_treatment = ANY (ARRAY['standard'::text, 'zero_rated'::text, 'exempt'::text, 'out_of_scope'::text])));
--   ALTER TABLE invoice_vat_review_groups ADD CONSTRAINT invoice_vat_review_groups_treatment_check CHECK ((((vat_treatment = 'standard'::text) AND (vat_rate > (0)::numeric)) OR ((vat_treatment <> 'standard'::text) AND (vat_rate = (0)::numeric) AND (vat_amount = (0)::numeric))));
--   ALTER TABLE invoice_vat_reviews DROP CONSTRAINT invoice_vat_reviews_self_vat_check, DROP COLUMN self_vat_amount, DROP COLUMN self_recoverable_vat_amount;
--   ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_vat_treatment_check,
--     DROP CONSTRAINT invoice_lines_treatment_rate_check,
--     DROP CONSTRAINT invoice_lines_recoverability_check;
--   ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_self_vat_check, DROP CONSTRAINT invoice_lines_vat_base_check, DROP CONSTRAINT invoice_lines_asset_account_check, DROP CONSTRAINT invoice_lines_id_company_id_key, DROP COLUMN account_id, DROP COLUMN asset_category_id, DROP COLUMN vat_base_amount, DROP COLUMN self_vat_rate, DROP COLUMN self_vat_amount;
--   ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_vat_treatment_check CHECK ((vat_treatment = ANY (ARRAY['standard'::text, 'zero_rated'::text, 'exempt'::text, 'out_of_scope'::text])));
--   ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_treatment_rate_check CHECK (((vat_treatment IS NULL) OR ((vat_treatment = 'standard'::text) AND (vat_rate > (0)::numeric)) OR ((vat_treatment <> 'standard'::text) AND (vat_rate = (0)::numeric) AND (vat_amount = (0)::numeric))));
--   ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_recoverability_check CHECK ((((vat_recoverability IS NULL) AND (vat_recoverable_percent IS NULL)) OR ((vat_treatment = 'standard'::text) AND (((vat_recoverability = ANY (ARRAY['fully_recoverable'::text, 'non_recoverable'::text])) AND (vat_recoverable_percent IS NULL)) OR ((vat_recoverability = 'partially_recoverable'::text) AND (vat_recoverable_percent IS NOT NULL) AND (vat_recoverable_percent > (0)::numeric) AND (vat_recoverable_percent < (100)::numeric))))));
--   CREATE OR REPLACE FUNCTION line_recoverable(direction TEXT, treatment TEXT, vat NUMERIC, recoverability TEXT, percent NUMERIC) RETURNS NUMERIC LANGUAGE sql IMMUTABLE AS $$
--     SELECT CASE
--       WHEN direction <> 'purchase' THEN NULL
--       WHEN treatment <> 'standard' THEN 0
--       WHEN recoverability = 'fully_recoverable' THEN vat
--       WHEN recoverability = 'non_recoverable' THEN 0
--       WHEN recoverability = 'partially_recoverable' THEN ROUND(vat * percent / 100, 2)
--     END
--   $$;
--   Run again the CREATE FUNCTION statement of check_invoice_vat_review() in migration 074 and of check_invoice_adjustment_exact() in migration 072, as CREATE OR REPLACE.
--   DELETE FROM _schema_migrations WHERE filename = '155_purchase_lines_reverse_charge_import.sql';

ALTER TABLE invoice_lines
  ADD COLUMN account_id UUID,
  ADD COLUMN asset_category_id UUID,
  ADD COLUMN vat_base_amount NUMERIC(18,2),
  ADD COLUMN self_vat_rate NUMERIC(5,2),
  ADD COLUMN self_vat_amount NUMERIC(18,2),
  DROP CONSTRAINT invoice_lines_vat_treatment_check,
  ADD CONSTRAINT invoice_lines_vat_treatment_check CHECK (vat_treatment IN ('standard','zero_rated','exempt','out_of_scope','reverse_charge','import')),
  DROP CONSTRAINT invoice_lines_treatment_rate_check,
  ADD CONSTRAINT invoice_lines_treatment_rate_check CHECK (vat_treatment IS NULL OR (vat_treatment = 'standard' AND vat_rate > 0) OR (vat_treatment = 'import' AND vat_rate > 0 AND net_amount = 0) OR (vat_treatment NOT IN ('standard','import') AND vat_rate = 0 AND vat_amount = 0)),
  DROP CONSTRAINT invoice_lines_recoverability_check,
  ADD CONSTRAINT invoice_lines_recoverability_check CHECK (((vat_recoverability IS NULL) AND (vat_recoverable_percent IS NULL)) OR (vat_treatment IN ('standard','reverse_charge','import') AND ((vat_recoverability IN ('fully_recoverable','non_recoverable') AND vat_recoverable_percent IS NULL)
    OR (vat_recoverability = 'partially_recoverable' AND vat_recoverable_percent IS NOT NULL AND vat_recoverable_percent > 0 AND vat_recoverable_percent < 100)))),
  ADD CONSTRAINT invoice_lines_self_vat_check CHECK ((vat_treatment IS NOT DISTINCT FROM 'reverse_charge' AND self_vat_rate > 0 AND self_vat_rate <= 100 AND self_vat_amount >= 0 AND self_vat_rate IS NOT NULL AND self_vat_amount IS NOT NULL)
    OR (vat_treatment IS DISTINCT FROM 'reverse_charge' AND self_vat_rate IS NULL AND self_vat_amount IS NULL)),
  ADD CONSTRAINT invoice_lines_vat_base_check CHECK ((vat_treatment IS NOT DISTINCT FROM 'import') = (vat_base_amount IS NOT NULL) AND (vat_base_amount IS NULL OR vat_base_amount > 0)),
  ADD CONSTRAINT invoice_lines_asset_account_check CHECK (asset_category_id IS NULL OR account_id IS NOT NULL),
  ADD CONSTRAINT invoice_lines_id_company_id_key UNIQUE (id, company_id),
  ADD CONSTRAINT invoice_lines_account_fk FOREIGN KEY (account_id, company_id) REFERENCES accounts(id, company_id),
  ADD CONSTRAINT invoice_lines_asset_category_fk FOREIGN KEY (asset_category_id, company_id) REFERENCES asset_categories(id, company_id);

ALTER TABLE invoice_vat_reviews
  ADD COLUMN self_vat_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN self_recoverable_vat_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT invoice_vat_reviews_self_vat_check CHECK (self_vat_amount >= 0 AND self_recoverable_vat_amount >= 0 AND self_recoverable_vat_amount <= self_vat_amount AND (direction = 'purchase' OR self_vat_amount = 0));

ALTER TABLE invoice_vat_review_groups
  ADD COLUMN self_vat_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN self_recoverable_vat_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN vat_base_amount NUMERIC(18,2),
  DROP CONSTRAINT invoice_vat_review_groups_vat_treatment_check,
  ADD CONSTRAINT invoice_vat_review_groups_vat_treatment_check CHECK (vat_treatment IN ('standard','zero_rated','exempt','out_of_scope','reverse_charge','import')),
  DROP CONSTRAINT invoice_vat_review_groups_treatment_check,
  ADD CONSTRAINT invoice_vat_review_groups_treatment_check CHECK ((vat_treatment IN ('standard','import') AND vat_rate > 0) OR (vat_treatment NOT IN ('standard','import') AND vat_rate = 0 AND vat_amount = 0)),
  ADD CONSTRAINT invoice_vat_review_groups_self_vat_check CHECK (self_recoverable_vat_amount >= 0 AND self_recoverable_vat_amount <= self_vat_amount AND (vat_treatment = 'reverse_charge' OR self_vat_amount = 0)),
  ADD CONSTRAINT invoice_vat_review_groups_vat_base_check CHECK ((vat_treatment = 'import') = (vat_base_amount IS NOT NULL));

ALTER TABLE invoice_adjustment_lines
  ADD COLUMN invoice_line_id UUID,
  ADD COLUMN vat_base_amount NUMERIC(18,2),
  ADD COLUMN self_vat_rate NUMERIC(5,2),
  ADD COLUMN self_vat_amount NUMERIC(18,2),
  DROP CONSTRAINT invoice_adjustment_lines_vat_treatment_check,
  ADD CONSTRAINT invoice_adjustment_lines_vat_treatment_check CHECK (vat_treatment IN ('standard','zero_rated','exempt','out_of_scope','reverse_charge','import')),
  DROP CONSTRAINT invoice_adjustment_lines_treatment_rate_check,
  ADD CONSTRAINT invoice_adjustment_lines_treatment_rate_check CHECK ((vat_treatment = 'standard' AND vat_rate > 0) OR (vat_treatment = 'import' AND vat_rate > 0 AND net_amount = 0) OR (vat_treatment NOT IN ('standard','import') AND vat_rate = 0 AND vat_amount = 0)),
  DROP CONSTRAINT invoice_adjustment_lines_recoverability_check,
  ADD CONSTRAINT invoice_adjustment_lines_recoverability_check CHECK (((vat_recoverability IS NULL) AND (vat_recoverable_percent IS NULL)) OR (vat_treatment IN ('standard','reverse_charge','import') AND ((vat_recoverability IN ('fully_recoverable','non_recoverable') AND vat_recoverable_percent IS NULL)
    OR (vat_recoverability = 'partially_recoverable' AND vat_recoverable_percent IS NOT NULL AND vat_recoverable_percent > 0 AND vat_recoverable_percent < 100)))),
  DROP CONSTRAINT invoice_adjustment_lines_net_amount_check,
  ADD CONSTRAINT invoice_adjustment_lines_net_amount_check CHECK (net_amount > 0 OR (vat_treatment = 'import' AND net_amount = 0)),
  ADD CONSTRAINT invoice_adjustment_lines_self_vat_check CHECK ((vat_treatment IS NOT DISTINCT FROM 'reverse_charge' AND self_vat_rate > 0 AND self_vat_rate <= 100 AND self_vat_amount >= 0 AND self_vat_rate IS NOT NULL AND self_vat_amount IS NOT NULL)
    OR (vat_treatment IS DISTINCT FROM 'reverse_charge' AND self_vat_rate IS NULL AND self_vat_amount IS NULL)),
  ADD CONSTRAINT invoice_adjustment_lines_vat_base_check CHECK ((vat_treatment IS NOT DISTINCT FROM 'import') = (vat_base_amount IS NOT NULL) AND (vat_base_amount IS NULL OR vat_base_amount > 0)),
  ADD CONSTRAINT invoice_adjustment_lines_invoice_line_fk FOREIGN KEY (invoice_line_id, company_id) REFERENCES invoice_lines(id, company_id);

ALTER TABLE recurring_invoice_template_lines
  ADD COLUMN account_id UUID,
  DROP CONSTRAINT recurring_invoice_template_lines_vat_treatment_check,
  ADD CONSTRAINT recurring_invoice_template_lines_vat_treatment_check CHECK (vat_treatment IS NULL OR vat_treatment IN ('standard','zero_rated','exempt','out_of_scope','reverse_charge')),
  DROP CONSTRAINT recurring_template_lines_recoverability_check,
  ADD CONSTRAINT recurring_template_lines_recoverability_check CHECK (((vat_recoverability IS NULL) AND (vat_recoverable_percent IS NULL)) OR (vat_treatment IN ('standard','reverse_charge') AND ((vat_recoverability IN ('fully_recoverable','non_recoverable') AND vat_recoverable_percent IS NULL)
    OR (vat_recoverability = 'partially_recoverable' AND vat_recoverable_percent IS NOT NULL AND vat_recoverable_percent > 0 AND vat_recoverable_percent < 100)))),
  ADD CONSTRAINT recurring_invoice_template_lines_account_fk FOREIGN KEY (account_id, company_id) REFERENCES accounts(id, company_id);

ALTER TABLE fixed_assets
  ADD COLUMN source_invoice_line_id UUID,
  DROP CONSTRAINT fixed_assets_source_type_check,
  ADD CONSTRAINT fixed_assets_source_type_check CHECK (source_type IN ('document','manual_opening','invoice_line')),
  DROP CONSTRAINT fixed_assets_check2,
  ADD CONSTRAINT fixed_assets_check2 CHECK ((source_type = 'document' AND source_document_id IS NOT NULL AND manual_reason IS NULL AND source_invoice_line_id IS NULL)
    OR (source_type = 'manual_opening' AND source_document_id IS NULL AND length(btrim(manual_reason)) > 0 AND length(btrim(source_reference)) > 0 AND source_invoice_line_id IS NULL)
    OR (source_type = 'invoice_line' AND source_invoice_line_id IS NOT NULL AND source_document_id IS NULL AND manual_reason IS NULL)),
  ADD CONSTRAINT fixed_assets_source_invoice_line_fk FOREIGN KEY (source_invoice_line_id, company_id) REFERENCES invoice_lines(id, company_id);

CREATE UNIQUE INDEX fixed_assets_invoice_line_uidx ON fixed_assets(company_id, source_invoice_line_id) WHERE source_invoice_line_id IS NOT NULL AND status <> 'cancelled';

CREATE OR REPLACE FUNCTION line_recoverable(direction TEXT, treatment TEXT, vat NUMERIC, recoverability TEXT, percent NUMERIC) RETURNS NUMERIC LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN direction <> 'purchase' THEN NULL
    WHEN treatment NOT IN ('standard','import') THEN 0
    WHEN recoverability = 'fully_recoverable' THEN vat
    WHEN recoverability = 'non_recoverable' THEN 0
    WHEN recoverability = 'partially_recoverable' THEN ROUND(vat * percent / 100, 2)
  END
$$;

CREATE OR REPLACE FUNCTION check_invoice_vat_review() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE inv RECORD; grp_taxable NUMERIC; grp_vat NUMERIC; grp_self NUMERIC; grp_self_rec NUMERIC; mismatch INTEGER;
BEGIN
  SELECT * INTO inv FROM invoices WHERE id = NEW.invoice_id AND company_id = NEW.company_id;
  IF NOT FOUND OR inv.status <> 'approved' OR inv.direction <> NEW.direction THEN
    RAISE EXCEPTION 'a VAT review requires an approved invoice of the same direction' USING ERRCODE = '23514';
  END IF;
  IF inv.approved_by_user_id IS DISTINCT FROM NEW.reviewed_by_user_id THEN
    RAISE EXCEPTION 'the VAT review must be made by the invoice approver' USING ERRCODE = '23514';
  END IF;
  IF inv.tax_point_date IS DISTINCT FROM NEW.tax_date THEN
    RAISE EXCEPTION 'the VAT review tax date must equal the invoice tax point date' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = NEW.invoice_id AND company_id = NEW.company_id AND vat_treatment IS NULL) THEN
    RAISE EXCEPTION 'every invoice line needs an explicit VAT treatment' USING ERRCODE = '23514';
  END IF;
  IF NEW.direction = 'sales' THEN
    IF EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = NEW.invoice_id AND company_id = NEW.company_id
                 AND (vat_treatment IN ('reverse_charge','import') OR account_id IS NOT NULL OR asset_category_id IS NOT NULL)) THEN
      RAISE EXCEPTION 'reverse charge, import VAT and line accounts apply to purchase invoices only' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = NEW.invoice_id AND company_id = NEW.company_id AND vat_recoverability IS NOT NULL)
       OR EXISTS (SELECT 1 FROM invoice_vat_review_groups WHERE review_id = NEW.id AND company_id = NEW.company_id AND recoverable_vat_amount IS NOT NULL) THEN
      RAISE EXCEPTION 'sales VAT has no recoverability' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = NEW.invoice_id AND company_id = NEW.company_id AND vat_treatment IN ('standard','reverse_charge','import')
                 AND vat_recoverability IS NULL)
       OR EXISTS (SELECT 1 FROM invoice_vat_review_groups WHERE review_id = NEW.id AND company_id = NEW.company_id AND recoverable_vat_amount IS NULL) THEN
      RAISE EXCEPTION 'every purchase line with VAT needs an explicit recoverability' USING ERRCODE = '23514';
    END IF;
    IF NEW.recoverable_vat_amount IS DISTINCT FROM (SELECT SUM(recoverable_vat_amount) FROM invoice_vat_review_groups WHERE review_id = NEW.id AND company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'the recoverable VAT of the review differs from the sum of its groups' USING ERRCODE = '23514';
    END IF;
  END IF;
  SELECT COALESCE(SUM(taxable_amount),0), COALESCE(SUM(vat_amount),0), COALESCE(SUM(self_vat_amount),0), COALESCE(SUM(self_recoverable_vat_amount),0)
    INTO grp_taxable, grp_vat, grp_self, grp_self_rec
    FROM invoice_vat_review_groups WHERE review_id = NEW.id AND company_id = NEW.company_id;
  IF grp_taxable <> NEW.taxable_amount OR grp_vat <> NEW.vat_amount OR grp_self <> NEW.self_vat_amount OR grp_self_rec <> NEW.self_recoverable_vat_amount
     OR NEW.taxable_amount <> inv.subtotal_amount OR NEW.vat_amount <> inv.vat_amount THEN
    RAISE EXCEPTION 'VAT review totals differ from the invoice' USING ERRCODE = '23514';
  END IF;
  SELECT COUNT(*) INTO mismatch FROM (
    (SELECT vat_treatment, vat_rate, COUNT(*)::int AS line_count, SUM(net_amount) AS taxable_amount, SUM(vat_amount) AS vat_amount, SUM(line_recoverable(NEW.direction, vat_treatment, vat_amount, vat_recoverability, vat_recoverable_percent)) AS recoverable_vat_amount, COALESCE(SUM(self_vat_amount),0), COALESCE(SUM(line_recoverable(NEW.direction, 'standard', self_vat_amount, vat_recoverability, vat_recoverable_percent)) FILTER (WHERE self_vat_amount IS NOT NULL),0), SUM(vat_base_amount)
       FROM invoice_lines WHERE invoice_id = NEW.invoice_id AND company_id = NEW.company_id GROUP BY vat_treatment, vat_rate
     EXCEPT
     SELECT vat_treatment, vat_rate, line_count, taxable_amount, vat_amount, recoverable_vat_amount, self_vat_amount, self_recoverable_vat_amount, vat_base_amount FROM invoice_vat_review_groups WHERE review_id = NEW.id AND company_id = NEW.company_id)
    UNION ALL
    (SELECT vat_treatment, vat_rate, line_count, taxable_amount, vat_amount, recoverable_vat_amount, self_vat_amount, self_recoverable_vat_amount, vat_base_amount FROM invoice_vat_review_groups WHERE review_id = NEW.id AND company_id = NEW.company_id
     EXCEPT
     SELECT vat_treatment, vat_rate, COUNT(*)::int, SUM(net_amount), SUM(vat_amount), SUM(line_recoverable(NEW.direction, vat_treatment, vat_amount, vat_recoverability, vat_recoverable_percent)), COALESCE(SUM(self_vat_amount),0), COALESCE(SUM(line_recoverable(NEW.direction, 'standard', self_vat_amount, vat_recoverability, vat_recoverable_percent)) FILTER (WHERE self_vat_amount IS NOT NULL),0), SUM(vat_base_amount)
       FROM invoice_lines WHERE invoice_id = NEW.invoice_id AND company_id = NEW.company_id GROUP BY vat_treatment, vat_rate)
  ) diff;
  IF mismatch > 0 THEN RAISE EXCEPTION 'VAT review groups differ from the invoice lines' USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END; $$;

CREATE OR REPLACE FUNCTION check_invoice_adjustment_exact() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE inv RECORD; sums RECORD;
BEGIN
  SELECT * INTO inv FROM invoices WHERE id = NEW.original_invoice_id AND company_id = NEW.company_id;
  IF NOT FOUND OR inv.status <> 'approved' OR inv.direction <> NEW.direction OR inv.counterparty_id <> NEW.counterparty_id THEN
    RAISE EXCEPTION 'a note requires an approved invoice of the same direction and counterparty' USING ERRCODE = '23514';
  END IF;
  IF NEW.adjustment_date < inv.issue_date THEN
    RAISE EXCEPTION 'a note cannot be dated before its original invoice' USING ERRCODE = '23514';
  END IF;
  SELECT COUNT(*) AS n, COALESCE(SUM(net_amount),0) AS net, COALESCE(SUM(vat_amount),0) AS vat INTO sums
    FROM invoice_adjustment_lines WHERE adjustment_id = NEW.id AND company_id = NEW.company_id;
  IF sums.n = 0 OR sums.net <> NEW.subtotal_amount OR sums.vat <> NEW.vat_amount THEN
    RAISE EXCEPTION 'adjustment lines differ from the adjustment totals' USING ERRCODE = '23514';
  END IF;
  IF NEW.direction = 'sales' AND EXISTS (SELECT 1 FROM invoice_adjustment_lines WHERE adjustment_id = NEW.id AND company_id = NEW.company_id AND (vat_recoverability IS NOT NULL OR vat_treatment IN ('reverse_charge','import') OR invoice_line_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'sales VAT has no recoverability' USING ERRCODE = '23514';
  END IF;
  IF NEW.direction = 'purchase' AND EXISTS (SELECT 1 FROM invoice_adjustment_lines WHERE adjustment_id = NEW.id AND company_id = NEW.company_id AND vat_treatment IN ('standard','reverse_charge','import') AND vat_recoverability IS NULL) THEN
    RAISE EXCEPTION 'every purchase note line with VAT needs an explicit recoverability' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE company_id = NEW.company_id AND source_type = 'invoice_adjustment' AND source_id = NEW.id) THEN
    RAISE EXCEPTION 'an approved note needs its own journal' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END; $$;
