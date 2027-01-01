-- Migration 157: EQFAL-REMEDIATION-002 final batch - linked correction of personal payments, payroll, asset disposal, depreciation errors and VAT correction entries (G-08, G-22).
--
-- Additive. No posted journal or operational row is changed by the migration; new columns are NULL (or 0) on existing rows.
--  * posted_source_corrections, journal_reversal_guard() and journal_reversal_source_link(): the new sources. A reversal always leaves its correction record.
--  * personal_payments.status 'corrected': the payment stays as history, and its document or obligation can be paid or recognised again.
--  * payroll_drafts.status 'reversed': a posted run whose month is open is reversed and prepared again in a new run of the same month; its recoveries become 'reversed' and its
--    advances are owed again. One run per month that is not reversed.
--  * payroll_settlement_allocations.posting_date: as for the other settlements (154), only for a bank row whose month is closed and whose earlier entry was corrected.
--    payroll_settlement_sod_exceptions.settlement_id keeps the id of a corrected settlement as history, so it is no longer a foreign key.
--  * payroll_prior_period_differences: the signed difference of a posted run whose month is closed, carried in a later run. A difference of an earlier fiscal year needs the written
--    IAS 8 assessment that it is not material; a material one is a restatement, not a payroll line.
--  * asset_cost_corrections: also the correction of a wrong useful life, residual value or start date (an error of IAS 8.41), with the evidence that it was an error when it was
--    made. New information is a prospective change of estimate (asset_estimate_changes) and is not recorded here.
--  * asset_depreciation_adjustments.source_correction_id: depreciation of the closed months after a reversed disposal.
--  * invoice_adjustment_lines.result_account_id: the other income or other expense account of a note whose asset is disposed of, when the disposal itself has none.
-- Rollback (before the rollback of migration 156; refused while a record of the new kinds exists, because the previous version cannot read it):
--   DO $$ BEGIN IF EXISTS (SELECT 1 FROM posted_source_corrections WHERE source_type IN ('personal_payment','personal_payment_reimbursement','payroll','payroll_settlement','asset_disposal','asset_depreciation_adjustment','vat_correction'))
--       OR EXISTS (SELECT 1 FROM payroll_prior_period_differences) OR EXISTS (SELECT 1 FROM asset_cost_corrections WHERE cost_before = cost_after OR estimate_error_evidence IS NOT NULL)
--       OR EXISTS (SELECT 1 FROM invoice_adjustment_lines WHERE result_account_id IS NOT NULL)
--     THEN RAISE EXCEPTION 'corrections are posted: migration 157 cannot be rolled back'; END IF; END $$;
--   Run again the CREATE FUNCTION statement of journal_reversal_guard() in migration 154,
--   journal_reversal_source_link() in migration 154,
--   personal_payment_guard() in migration 089,
--   personal_payment_document_claim_reverse() in migration 089,
--   personal_payment_reimbursement_guard() in migration 089,
--   personal_payment_reimbursement_bank_guard() in migration 089,
--   guard_payroll_bank_ownership() in migration 134,
--   verify_payroll_settlement_evidence() in migration 120,
--   guard_payroll_recovery_history() in migration 138,
--   guard_employee_advance_installment_plan() in migration 138,
--   guard_employee_advance_installment() in migration 138,
--   asset_correction_append_only() in migration 151, as CREATE OR REPLACE.
--   CREATE OR REPLACE FUNCTION obligation_adjustment_net(p_obligation UUID, p_company UUID, p_as_of DATE DEFAULT NULL) RETURNS NUMERIC AS $$
--     SELECT COALESCE((SELECT SUM(CASE a.adjustment_type WHEN 'debit' THEN a.total_amount ELSE a.excess_amount - a.total_amount END)
--                        FROM obligations o JOIN invoice_adjustments a ON a.original_invoice_id = o.invoice_id AND a.company_id = o.company_id AND a.status = 'approved'
--                       WHERE o.id = p_obligation AND o.company_id = p_company AND o.source_type = 'invoice' AND (p_as_of IS NULL OR a.adjustment_date <= p_as_of)), 0)
--          - COALESCE((SELECT SUM(p.amount) FROM personal_payments p
--                       WHERE p.obligation_id = p_obligation AND p.company_id = p_company AND p.status = 'approved' AND (p_as_of IS NULL OR p.accounting_date <= p_as_of)), 0)
--          - COALESCE((SELECT SUM(f.amount) FROM obligation_offsets f WHERE (f.payable_obligation_id = p_obligation OR f.receivable_obligation_id = p_obligation) AND f.company_id = p_company
--                       AND CASE WHEN p_as_of IS NULL THEN f.reversed_at IS NULL ELSE f.offset_date <= p_as_of AND (f.reversal_date IS NULL OR f.reversal_date > p_as_of) END), 0)
--          - CASE WHEN p_as_of IS NULL THEN 0 ELSE COALESCE((SELECT SUM(c.amount) FROM posted_source_corrections c
--                       WHERE c.obligation_id = p_obligation AND c.company_id = p_company AND c.source_type IN ('obligation_settlement','document_settlement') AND c.original_date <= p_as_of AND c.reversal_date > p_as_of), 0) END
--          + CASE WHEN p_as_of IS NULL THEN 0 ELSE COALESCE((SELECT SUM(s.amount) FROM obligation_settlements s JOIN bank_transactions t ON t.id = s.bank_transaction_id AND t.company_id = s.company_id
--                       WHERE s.obligation_id = p_obligation AND s.company_id = p_company AND s.posting_date > p_as_of AND t.transaction_date <= p_as_of), 0)
--                 + COALESCE((SELECT SUM(s.amount) FROM obligations o JOIN document_settlements s ON s.document_id = o.document_id AND s.company_id = o.company_id JOIN bank_transactions t ON t.id = s.bank_transaction_id AND t.company_id = s.company_id
--                       WHERE o.id = p_obligation AND o.company_id = p_company AND o.source_type = 'document' AND s.posting_date > p_as_of AND t.transaction_date <= p_as_of), 0) END;
--   $$ LANGUAGE sql STABLE;
--   DROP TRIGGER payroll_reversed_draft_guard ON payroll_drafts; DROP FUNCTION guard_payroll_reversed_draft();
--   DROP TABLE payroll_prior_period_differences; DROP FUNCTION guard_payroll_prior_period_difference(); DROP FUNCTION apply_payroll_prior_period_difference();
--   ALTER TABLE payroll_draft_employees DROP CONSTRAINT payroll_draft_employees_check, DROP CONSTRAINT payroll_draft_employees_prior_employer_check, DROP COLUMN prior_period_earnings, DROP COLUMN prior_period_employer,
--     ADD CONSTRAINT payroll_draft_employees_check CHECK (salary+allowances+bonus+overtime>=deductions);
--   DROP INDEX payroll_drafts_month_uidx;
--   ALTER TABLE payroll_drafts DROP CONSTRAINT payroll_drafts_status_check, DROP CONSTRAINT payroll_approval_fields_check,
--     ADD CONSTRAINT payroll_drafts_company_id_period_month_key UNIQUE (company_id, period_month),
--     ADD CONSTRAINT payroll_drafts_status_check CHECK(status IN('draft','approved','cancelled','invalidated')),
--     ADD CONSTRAINT payroll_approval_fields_check CHECK(
--    (status='draft' AND approved_by IS NULL AND approved_at IS NULL) OR
--    (status='approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL) OR
--    (status IN('cancelled','invalidated') AND lifecycle_reason IS NOT NULL));
--   ALTER TABLE payroll_employee_advance_recoveries DROP CONSTRAINT payroll_employee_advance_recoveries_status_check, DROP CONSTRAINT payroll_employee_advance_recoveries_check,
--     ADD CONSTRAINT payroll_employee_advance_recoveries_status_check CHECK(status IN('selected','reserved','posted','released','expired')),
--     ADD CONSTRAINT payroll_employee_advance_recoveries_check CHECK((status='selected' AND expires_at IS NULL AND journal_entry_id IS NULL) OR
--    (status='reserved' AND expires_at>reserved_at AND reserved_at IS NOT NULL AND journal_entry_id IS NULL AND ended_at IS NULL) OR
--    (status='posted' AND expires_at IS NULL AND journal_entry_id IS NOT NULL AND journal_line_id IS NOT NULL AND ended_at IS NULL) OR
--    (status IN('released','expired') AND ended_at IS NOT NULL AND journal_entry_id IS NULL));
--   ALTER TABLE payroll_settlement_allocations DROP COLUMN posting_date;
--   ALTER TABLE payroll_settlement_sod_exceptions ADD CONSTRAINT payroll_settlement_sod_exceptions_settlement_id_company_id_fkey
--     FOREIGN KEY (settlement_id, company_id) REFERENCES payroll_settlement_allocations(id, company_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;
--   DROP TRIGGER personal_payment_document_claim ON personal_payments;
--   CREATE TRIGGER personal_payment_document_claim BEFORE INSERT OR UPDATE OF document_id, status ON personal_payments
--     FOR EACH ROW WHEN (NEW.document_id IS NOT NULL AND NEW.status <> 'rejected') EXECUTE FUNCTION personal_payment_document_claim();
--   DROP INDEX personal_payments_document_uidx;
--   CREATE UNIQUE INDEX personal_payments_document_uidx ON personal_payments (document_id) WHERE document_id IS NOT NULL AND status <> 'rejected';
--   ALTER TABLE personal_payments DROP CONSTRAINT personal_payments_status_check, DROP CONSTRAINT personal_payments_state_check,
--     ADD CONSTRAINT personal_payments_status_check CHECK (status IN ('draft','submitted','approved','rejected')),
--     ADD CONSTRAINT personal_payments_state_check CHECK (
--       (status = 'draft' AND journal_entry_id IS NULL AND submitted_by IS NULL AND submitted_at IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL
--          AND rejection_reason IS NULL AND debit_account_id IS NULL AND credit_account_id IS NULL)
--       OR (status = 'submitted' AND journal_entry_id IS NULL AND submitted_by IS NOT NULL AND submitted_at IS NOT NULL AND reviewed_by IS NULL
--          AND reviewed_at IS NULL AND rejection_reason IS NULL)
--       OR (status = 'approved' AND journal_entry_id IS NOT NULL AND submitted_by IS NOT NULL AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
--          AND rejection_reason IS NULL AND debit_account_id IS NOT NULL AND credit_account_id IS NOT NULL)
--       OR (status = 'rejected' AND journal_entry_id IS NULL AND submitted_by IS NOT NULL AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
--          AND rejection_reason IS NOT NULL AND debit_account_id IS NULL AND credit_account_id IS NULL));
--   ALTER TABLE personal_payment_events DROP CONSTRAINT personal_payment_events_event_type_check,
--     ADD CONSTRAINT personal_payment_events_event_type_check CHECK (event_type IN ('submitted','approved','rejected','reopened','reimbursed'));
--   ALTER TABLE asset_depreciation_adjustments DROP CONSTRAINT asset_depreciation_adjustments_check, DROP COLUMN source_correction_id,
--     ADD CONSTRAINT asset_depreciation_adjustments_check CHECK (num_nonnulls(disposal_id, cost_correction_id) = 1);
--   ALTER TABLE asset_cost_corrections DROP CONSTRAINT asset_cost_corrections_check, DROP CONSTRAINT asset_cost_corrections_estimates_check,
--     DROP COLUMN life_before, DROP COLUMN life_after, DROP COLUMN residual_before, DROP COLUMN residual_after, DROP COLUMN start_before, DROP COLUMN start_after, DROP COLUMN estimate_error_evidence,
--     ADD CONSTRAINT asset_cost_corrections_check CHECK (cost_before <> cost_after);
--   ALTER TABLE invoice_adjustment_lines DROP COLUMN result_account_id;
--   ALTER TABLE posted_source_corrections DROP CONSTRAINT posted_source_corrections_id_company_id_key, DROP CONSTRAINT posted_source_corrections_source_type_check,
--     ADD CONSTRAINT posted_source_corrections_source_type_check CHECK (source_type IN ('obligation','obligation_settlement','document_settlement','custody_allocation','custody_funding'));
--   DELETE FROM _schema_migrations WHERE filename = '157_remaining_posted_corrections.sql';

ALTER TABLE posted_source_corrections DROP CONSTRAINT posted_source_corrections_source_type_check,
  ADD CONSTRAINT posted_source_corrections_id_company_id_key UNIQUE (id, company_id),
  ADD CONSTRAINT posted_source_corrections_source_type_check CHECK (source_type IN ('obligation','obligation_settlement','document_settlement','custody_allocation','custody_funding',
    'personal_payment','personal_payment_reimbursement','payroll','payroll_settlement','asset_disposal','asset_depreciation_adjustment','vat_correction'));

ALTER TABLE personal_payments DROP CONSTRAINT personal_payments_status_check, DROP CONSTRAINT personal_payments_state_check,
  ADD CONSTRAINT personal_payments_status_check CHECK (status IN ('draft','submitted','approved','rejected','corrected')),
  ADD CONSTRAINT personal_payments_state_check CHECK (
    (status = 'draft' AND journal_entry_id IS NULL AND submitted_by IS NULL AND submitted_at IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL
       AND rejection_reason IS NULL AND debit_account_id IS NULL AND credit_account_id IS NULL)
    OR (status = 'submitted' AND journal_entry_id IS NULL AND submitted_by IS NOT NULL AND submitted_at IS NOT NULL AND reviewed_by IS NULL
       AND reviewed_at IS NULL AND rejection_reason IS NULL)
    OR (status IN ('approved','corrected') AND journal_entry_id IS NOT NULL AND submitted_by IS NOT NULL AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
       AND rejection_reason IS NULL AND debit_account_id IS NOT NULL AND credit_account_id IS NOT NULL)
    OR (status = 'rejected' AND journal_entry_id IS NULL AND submitted_by IS NOT NULL AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
       AND rejection_reason IS NOT NULL AND debit_account_id IS NULL AND credit_account_id IS NULL));
DROP INDEX personal_payments_document_uidx;
CREATE UNIQUE INDEX personal_payments_document_uidx ON personal_payments (document_id) WHERE document_id IS NOT NULL AND status NOT IN ('rejected','corrected');
DROP TRIGGER personal_payment_document_claim ON personal_payments;
CREATE TRIGGER personal_payment_document_claim BEFORE INSERT OR UPDATE OF document_id, status ON personal_payments
  FOR EACH ROW WHEN (NEW.document_id IS NOT NULL AND NEW.status NOT IN ('rejected','corrected')) EXECUTE FUNCTION personal_payment_document_claim();
ALTER TABLE personal_payment_events DROP CONSTRAINT personal_payment_events_event_type_check,
  ADD CONSTRAINT personal_payment_events_event_type_check CHECK (event_type IN ('submitted','approved','rejected','reopened','reimbursed','reimbursement_corrected','corrected'));

ALTER TABLE payroll_settlement_allocations ADD COLUMN posting_date DATE;
ALTER TABLE payroll_settlement_sod_exceptions DROP CONSTRAINT payroll_settlement_sod_exceptions_settlement_id_company_id_fkey;

ALTER TABLE payroll_drafts DROP CONSTRAINT payroll_drafts_company_id_period_month_key, DROP CONSTRAINT payroll_drafts_status_check, DROP CONSTRAINT payroll_approval_fields_check,
  ADD CONSTRAINT payroll_drafts_status_check CHECK(status IN('draft','approved','cancelled','invalidated','reversed')),
  ADD CONSTRAINT payroll_approval_fields_check CHECK(
 (status='draft' AND approved_by IS NULL AND approved_at IS NULL) OR
 (status='approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL) OR
 (status IN('cancelled','invalidated') AND lifecycle_reason IS NOT NULL) OR
 (status='reversed' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND lifecycle_reason IS NOT NULL));
CREATE UNIQUE INDEX payroll_drafts_month_uidx ON payroll_drafts(company_id, period_month) WHERE status <> 'reversed';
ALTER TABLE payroll_employee_advance_recoveries DROP CONSTRAINT payroll_employee_advance_recoveries_status_check, DROP CONSTRAINT payroll_employee_advance_recoveries_check,
  ADD CONSTRAINT payroll_employee_advance_recoveries_status_check CHECK(status IN('selected','reserved','posted','released','expired','reversed')),
  ADD CONSTRAINT payroll_employee_advance_recoveries_check CHECK((status='selected' AND expires_at IS NULL AND journal_entry_id IS NULL) OR
 (status='reserved' AND expires_at>reserved_at AND reserved_at IS NOT NULL AND journal_entry_id IS NULL AND ended_at IS NULL) OR
 (status='posted' AND expires_at IS NULL AND journal_entry_id IS NOT NULL AND journal_line_id IS NOT NULL AND ended_at IS NULL) OR
 (status IN('released','expired') AND ended_at IS NOT NULL AND journal_entry_id IS NULL) OR
 (status='reversed' AND expires_at IS NULL AND journal_entry_id IS NOT NULL AND journal_line_id IS NOT NULL AND ended_at IS NOT NULL AND end_reason IS NOT NULL));

-- A run is reversed only after the posted reversal of its entry and the correction of its payments, and stays reversed.
CREATE FUNCTION guard_payroll_reversed_draft() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'reversed' THEN RAISE EXCEPTION 'a reversed payroll run is history' USING ERRCODE = '55000'; END IF;
  IF NEW.status = 'reversed' AND (OLD.status <> 'approved' OR NOT EXISTS (
       SELECT 1 FROM journal_entries j JOIN journal_entries r ON r.company_id = j.company_id AND r.reversal_of_journal_id = j.id AND r.status = 'posted'
        WHERE j.company_id = OLD.company_id AND j.source_type = 'payroll' AND j.source_id = OLD.id)
     OR EXISTS (SELECT 1 FROM payroll_settlement_allocations p JOIN journal_lines l ON l.id = p.liability_line_id AND l.company_id = p.company_id
        JOIN journal_entries j ON j.id = l.journal_entry_id AND j.company_id = l.company_id WHERE p.company_id = OLD.company_id AND j.source_type = 'payroll' AND j.source_id = OLD.id)) THEN
    RAISE EXCEPTION 'a payroll run is reversed only with its posted entry, after its payments' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payroll_reversed_draft_guard BEFORE UPDATE ON payroll_drafts FOR EACH ROW EXECUTE FUNCTION guard_payroll_reversed_draft();

ALTER TABLE payroll_draft_employees DROP CONSTRAINT payroll_draft_employees_check,
  ADD COLUMN prior_period_earnings NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN prior_period_employer NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT payroll_draft_employees_check CHECK (salary+allowances+bonus+overtime+prior_period_earnings>=deductions),
  ADD CONSTRAINT payroll_draft_employees_prior_employer_check CHECK (employer_contributions+prior_period_employer>=0);
CREATE TABLE payroll_prior_period_differences (
  id                       UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               UUID          NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  draft_id                 UUID          NOT NULL,
  employee_id              UUID          NOT NULL,
  origin_draft_id          UUID          NOT NULL,
  kind                     TEXT          NOT NULL CHECK (kind IN ('earnings','employer_contributions')),
  -- Signed: what the posted run should have carried less what it carried.
  amount                   NUMERIC(18,2) NOT NULL CHECK (amount <> 0),
  reason                   TEXT          NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  prior_period_materiality TEXT          CHECK (prior_period_materiality = 'not_material'),
  prior_period_basis       TEXT          CHECK (prior_period_basis IS NULL OR char_length(btrim(prior_period_basis)) BETWEEN 10 AND 2000),
  created_by               UUID          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at               TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, draft_id, employee_id, origin_draft_id, kind),
  CHECK (draft_id <> origin_draft_id),
  CHECK ((prior_period_materiality IS NULL) = (prior_period_basis IS NULL)),
  FOREIGN KEY (company_id, draft_id, employee_id) REFERENCES payroll_draft_employees(company_id, draft_id, employee_id) ON DELETE CASCADE,
  FOREIGN KEY (origin_draft_id, company_id) REFERENCES payroll_drafts(id, company_id) ON DELETE RESTRICT
);
CREATE INDEX payroll_prior_period_differences_origin_idx ON payroll_prior_period_differences (company_id, origin_draft_id);
CREATE FUNCTION guard_payroll_prior_period_difference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target payroll_drafts%ROWTYPE; origin payroll_drafts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO target FROM payroll_drafts WHERE id = OLD.draft_id AND company_id = OLD.company_id;
    IF FOUND AND target.status <> 'draft' THEN RAISE EXCEPTION 'the payroll run is no longer editable' USING ERRCODE = '55000'; END IF;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'a payroll difference is removed and entered again' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO target FROM payroll_drafts WHERE id = NEW.draft_id AND company_id = NEW.company_id FOR UPDATE;
  SELECT * INTO origin FROM payroll_drafts WHERE id = NEW.origin_draft_id AND company_id = NEW.company_id;
  IF target.status IS DISTINCT FROM 'draft' OR origin.status IS DISTINCT FROM 'approved' OR origin.period_month >= target.period_month
     OR NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.company_id = NEW.company_id AND j.source_type = 'payroll' AND j.source_id = origin.id AND j.status = 'posted') THEN
    RAISE EXCEPTION 'a payroll difference belongs to an earlier posted run and a run in preparation' USING ERRCODE = '23514';
  END IF;
  -- Another fiscal year: only with the written assessment that the error is not material.
  IF NEW.prior_period_materiality IS NULL AND (SELECT f.id FROM fiscal_years f WHERE f.company_id = NEW.company_id AND origin.period_month BETWEEN f.start_date AND f.end_date)
       IS DISTINCT FROM (SELECT f.id FROM fiscal_years f WHERE f.company_id = NEW.company_id AND target.period_month BETWEEN f.start_date AND f.end_date) THEN
    RAISE EXCEPTION 'a difference of an earlier fiscal year needs its materiality assessment' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payroll_prior_period_difference_guard BEFORE INSERT OR UPDATE OR DELETE ON payroll_prior_period_differences FOR EACH ROW EXECUTE FUNCTION guard_payroll_prior_period_difference();
-- The totals on the payroll line are always the sum of the recorded differences.
CREATE FUNCTION apply_payroll_prior_period_difference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d payroll_prior_period_differences%ROWTYPE;
BEGIN
  d := COALESCE(NEW, OLD);
  UPDATE payroll_draft_employees e SET
    prior_period_earnings = (SELECT COALESCE(SUM(x.amount), 0) FROM payroll_prior_period_differences x WHERE x.company_id = e.company_id AND x.draft_id = e.draft_id AND x.employee_id = e.employee_id AND x.kind = 'earnings'),
    prior_period_employer = (SELECT COALESCE(SUM(x.amount), 0) FROM payroll_prior_period_differences x WHERE x.company_id = e.company_id AND x.draft_id = e.draft_id AND x.employee_id = e.employee_id AND x.kind = 'employer_contributions'),
    version = version + 1, updated_at = NOW()
   WHERE e.company_id = d.company_id AND e.draft_id = d.draft_id AND e.employee_id = d.employee_id;
  RETURN NULL;
END $$;
CREATE TRIGGER payroll_prior_period_difference_total AFTER INSERT OR DELETE ON payroll_prior_period_differences FOR EACH ROW EXECUTE FUNCTION apply_payroll_prior_period_difference();

ALTER TABLE asset_cost_corrections DROP CONSTRAINT asset_cost_corrections_check,
  ADD COLUMN life_before INTEGER, ADD COLUMN life_after INTEGER CHECK (life_after > 0),
  ADD COLUMN residual_before NUMERIC(18,2), ADD COLUMN residual_after NUMERIC(18,2) CHECK (residual_after >= 0),
  ADD COLUMN start_before DATE, ADD COLUMN start_after DATE,
  ADD COLUMN estimate_error_evidence TEXT CHECK (char_length(btrim(estimate_error_evidence)) BETWEEN 10 AND 2000),
  ADD CONSTRAINT asset_cost_corrections_check CHECK (cost_before <> cost_after OR life_before IS DISTINCT FROM life_after OR residual_before IS DISTINCT FROM residual_after OR start_before IS DISTINCT FROM start_after),
  ADD CONSTRAINT asset_cost_corrections_estimates_check CHECK (num_nonnulls(life_before, life_after, residual_before, residual_after, start_before, start_after) IN (0,6)
    AND (estimate_error_evidence IS NOT NULL) = (life_before IS DISTINCT FROM life_after OR residual_before IS DISTINCT FROM residual_after OR start_before IS DISTINCT FROM start_after));
ALTER TABLE asset_depreciation_adjustments ADD COLUMN source_correction_id UUID, DROP CONSTRAINT asset_depreciation_adjustments_check,
  ADD CONSTRAINT asset_depreciation_adjustments_check CHECK (num_nonnulls(disposal_id, cost_correction_id, source_correction_id) = 1),
  ADD CONSTRAINT asset_depreciation_adjustments_source_correction_fk FOREIGN KEY (source_correction_id, company_id) REFERENCES posted_source_corrections(id, company_id) ON DELETE RESTRICT;
ALTER TABLE invoice_adjustment_lines ADD COLUMN result_account_id UUID,
  ADD CONSTRAINT invoice_adjustment_lines_result_account_fk FOREIGN KEY (result_account_id, company_id) REFERENCES accounts(id, company_id);

-- Functions below are the latest versions (089, 120, 134, 138, 151, 154) with the additions described above.
CREATE OR REPLACE FUNCTION journal_reversal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o journal_entries%ROWTYPE;
BEGIN
  IF NEW.reversal_of_journal_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO o FROM journal_entries WHERE id = NEW.reversal_of_journal_id AND company_id = NEW.company_id;
  IF NOT FOUND OR o.status <> 'posted' THEN RAISE EXCEPTION 'only a posted journal can be reversed' USING ERRCODE = '23514'; END IF;
  IF (o.source_type IS NOT NULL AND o.source_type NOT IN ('custody_return','custody_payment','custody_allocation','custody_funding','obligation','obligation_settlement','document_settlement','obligation_offset',
      'personal_payment','personal_payment_reimbursement','payroll','payroll_settlement','asset_disposal','asset_depreciation_adjustment','vat_correction')) OR o.entry_type <> 'standard' THEN
    RAISE EXCEPTION 'only a posted manual journal can be reversed' USING ERRCODE = '23514';
  END IF;
  IF o.reversal_of_journal_id IS NOT NULL THEN RAISE EXCEPTION 'a reversal journal cannot be reversed' USING ERRCODE = '23514'; END IF;
  IF NEW.accounting_date < o.accounting_date THEN
    RAISE EXCEPTION 'reversal date cannot precede the original journal date' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION journal_reversal_source_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind TEXT;
BEGIN
  SELECT source_type INTO kind FROM journal_entries WHERE id = NEW.reversal_of_journal_id AND company_id = NEW.company_id;
  IF kind IN ('custody_allocation','custody_funding','obligation','obligation_settlement','document_settlement','personal_payment','personal_payment_reimbursement','payroll','payroll_settlement','asset_disposal','asset_depreciation_adjustment','vat_correction')
     AND NOT EXISTS (SELECT 1 FROM posted_source_corrections c WHERE c.reversal_journal_id = NEW.id AND c.original_journal_id = NEW.reversal_of_journal_id) THEN
    RAISE EXCEPTION 'the reversal of an operational journal needs its correction record' USING ERRCODE = '23514';
  ELSIF kind = 'obligation_offset' AND NOT EXISTS (SELECT 1 FROM obligation_offsets f WHERE f.reversal_journal_id = NEW.id) THEN
    RAISE EXCEPTION 'the reversal of an offset journal needs its reversed offset' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION obligation_adjustment_net(p_obligation UUID, p_company UUID, p_as_of DATE DEFAULT NULL) RETURNS NUMERIC AS $$
  SELECT COALESCE((SELECT SUM(CASE a.adjustment_type WHEN 'debit' THEN a.total_amount ELSE a.excess_amount - a.total_amount END)
                     FROM obligations o JOIN invoice_adjustments a ON a.original_invoice_id = o.invoice_id AND a.company_id = o.company_id AND a.status = 'approved'
                    WHERE o.id = p_obligation AND o.company_id = p_company AND o.source_type = 'invoice' AND (p_as_of IS NULL OR a.adjustment_date <= p_as_of)), 0)
       - COALESCE((SELECT SUM(p.amount) FROM personal_payments p
                    WHERE p.obligation_id = p_obligation AND p.company_id = p_company AND p.status = 'approved' AND (p_as_of IS NULL OR p.accounting_date <= p_as_of)), 0)
       - COALESCE((SELECT SUM(f.amount) FROM obligation_offsets f WHERE (f.payable_obligation_id = p_obligation OR f.receivable_obligation_id = p_obligation) AND f.company_id = p_company
                    AND CASE WHEN p_as_of IS NULL THEN f.reversed_at IS NULL ELSE f.offset_date <= p_as_of AND (f.reversal_date IS NULL OR f.reversal_date > p_as_of) END), 0)
       - CASE WHEN p_as_of IS NULL THEN 0 ELSE COALESCE((SELECT SUM(c.amount) FROM posted_source_corrections c
                    WHERE c.obligation_id = p_obligation AND c.company_id = p_company AND c.source_type IN ('obligation_settlement','document_settlement','personal_payment') AND c.original_date <= p_as_of AND c.reversal_date > p_as_of), 0) END
       + CASE WHEN p_as_of IS NULL THEN 0 ELSE COALESCE((SELECT SUM(s.amount) FROM obligation_settlements s JOIN bank_transactions t ON t.id = s.bank_transaction_id AND t.company_id = s.company_id
                    WHERE s.obligation_id = p_obligation AND s.company_id = p_company AND s.posting_date > p_as_of AND t.transaction_date <= p_as_of), 0)
              + COALESCE((SELECT SUM(s.amount) FROM obligations o JOIN document_settlements s ON s.document_id = o.document_id AND s.company_id = o.company_id JOIN bank_transactions t ON t.id = s.bank_transaction_id AND t.company_id = s.company_id
                    WHERE o.id = p_obligation AND o.company_id = p_company AND o.source_type = 'document' AND s.posting_date > p_as_of AND t.transaction_date <= p_as_of), 0) END;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION personal_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' AND EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN
      RAISE EXCEPTION 'a submitted, approved or rejected personal payment cannot be deleted' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.id, NEW.company_id, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'personal payment identity is immutable' USING ERRCODE = '55000';
  END IF;
  -- A posted payment becomes "corrected" once its entry has a posted reversal and nothing repaid it; nothing else on it changes.
  IF OLD.status = 'approved' AND NEW.status = 'corrected'
     AND (to_jsonb(OLD) - ARRAY['status','version','updated_at']) = (to_jsonb(NEW) - ARRAY['status','version','updated_at'])
     AND EXISTS(SELECT 1 FROM journal_entries r WHERE r.reversal_of_journal_id=OLD.journal_entry_id AND r.company_id=OLD.company_id AND r.status='posted')
     AND NOT EXISTS (SELECT 1 FROM personal_payment_reimbursements b WHERE b.payment_id = OLD.id AND b.company_id = OLD.company_id) THEN
    RETURN NEW;
  END IF;
  IF OLD.status IN ('approved','corrected') THEN
    RAISE EXCEPTION 'an approved personal payment is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'rejected' AND NEW.status <> 'draft' THEN
    RAISE EXCEPTION 'a rejected personal payment can only be reopened as a draft' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'submitted' THEN
    IF NEW.status NOT IN ('submitted','approved','rejected') THEN
      RAISE EXCEPTION 'a submitted personal payment can only be approved or rejected' USING ERRCODE = '55000';
    END IF;
    IF (NEW.payer_id, NEW.treatment, NEW.payment_date, NEW.accounting_date, NEW.amount, NEW.currency_code, NEW.purpose, NEW.counterparty_id, NEW.document_id,
        NEW.obligation_id, NEW.expense_account_id, NEW.submitted_by, NEW.submitted_at)
       IS DISTINCT FROM
       (OLD.payer_id, OLD.treatment, OLD.payment_date, OLD.accounting_date, OLD.amount, OLD.currency_code, OLD.purpose, OLD.counterparty_id, OLD.document_id,
        OLD.obligation_id, OLD.expense_account_id, OLD.submitted_by, OLD.submitted_at) THEN
      RAISE EXCEPTION 'a submitted personal payment cannot be edited' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF OLD.status = 'draft' AND NEW.status NOT IN ('draft','submitted') THEN
    RAISE EXCEPTION 'a draft personal payment must be submitted before review' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION personal_payment_document_claim_reverse() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE doc UUID;
BEGIN
  doc := (to_jsonb(NEW) ->> 'document_id')::uuid;
  IF doc IS NULL OR COALESCE((to_jsonb(NEW) ->> 'is_cancelled')::boolean, FALSE) THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('personal-payment-document:' || doc::text, 0));
  IF EXISTS (SELECT 1 FROM personal_payments p WHERE p.document_id = doc AND p.company_id = NEW.company_id AND p.status NOT IN ('rejected','corrected')) THEN
    RAISE EXCEPTION 'the document is already recognized by a personal payment' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION personal_payment_reimbursement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Removed only by its correction, after the posted reversal of its entry.
    IF EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) AND NOT EXISTS(SELECT 1 FROM journal_entries r WHERE r.reversal_of_journal_id=OLD.journal_entry_id AND r.company_id=OLD.company_id AND r.status='posted') THEN
      RAISE EXCEPTION 'a personal payment reimbursement cannot be deleted' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.journal_entry_id IS NULL AND NEW.journal_entry_id IS NOT NULL
     AND (NEW.id, NEW.company_id, NEW.payment_id, NEW.bank_transaction_id, NEW.amount, NEW.reimbursement_date, NEW.debit_account_id, NEW.credit_account_id, NEW.note, NEW.created_by, NEW.created_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.company_id, OLD.payment_id, OLD.bank_transaction_id, OLD.amount, OLD.reimbursement_date, OLD.debit_account_id, OLD.credit_account_id, OLD.note, OLD.created_by, OLD.created_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a personal payment reimbursement is immutable' USING ERRCODE = '55000';
END $$;

CREATE OR REPLACE FUNCTION personal_payment_reimbursement_bank_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bt RECORD;
BEGIN
  SELECT * INTO bt FROM bank_transactions WHERE id = NEW.bank_transaction_id AND company_id = NEW.company_id FOR UPDATE;
  IF NOT FOUND OR bt.amount >= 0 OR -bt.amount <> NEW.amount OR NEW.reimbursement_date < bt.transaction_date
     -- A later date than the bank row is possible only when an entry of that row was corrected and its month is closed.
     OR (NEW.reimbursement_date > bt.transaction_date AND NOT EXISTS (SELECT 1 FROM posted_source_corrections c WHERE c.company_id = NEW.company_id AND c.bank_transaction_id = NEW.bank_transaction_id)) THEN
    RAISE EXCEPTION 'the bank transaction must be a company outflow of exactly the reimbursement amount and date' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM bank_transaction_matches WHERE bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM document_settlements WHERE bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM obligation_settlements WHERE bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM partner_transactions WHERE bank_transaction_id = NEW.bank_transaction_id AND status IN ('draft','posted')) THEN
    RAISE EXCEPTION 'bank transaction already explained' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_payroll_bank_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bank_value NUMERIC; protected BOOLEAN; liability_value NUMERIC; allocated NUMERIC; bank_account UUID;
BEGIN
  IF TG_TABLE_NAME='payroll_settlement_allocations' AND TG_OP='DELETE' THEN
    IF EXISTS(SELECT 1 FROM journal_entries r WHERE r.reversal_of_journal_id=OLD.journal_entry_id AND r.company_id=OLD.company_id AND r.status='posted') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'payroll settlement history is immutable' USING ERRCODE='55000';
  END IF;
  IF TG_TABLE_NAME='payroll_settlement_allocations' AND TG_OP<>'INSERT' THEN RAISE EXCEPTION 'payroll settlement history is immutable' USING ERRCODE='55000'; END IF;
  IF NEW.bank_transaction_id IS NULL THEN RETURN NEW; END IF;
  SELECT amount,manual_journal_binding_protected,bank_account_id INTO bank_value,protected,bank_account FROM bank_transactions WHERE id=NEW.bank_transaction_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'bank transaction not found' USING ERRCODE='23503'; END IF;
  IF TG_TABLE_NAME<>'payroll_settlement_allocations' THEN
    IF EXISTS(SELECT 1 FROM payroll_settlement_allocations WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id) THEN RAISE EXCEPTION 'bank transaction belongs to payroll settlement' USING ERRCODE='23505'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.posting_date IS NOT NULL AND (NEW.posting_date<=(SELECT transaction_date FROM bank_transactions WHERE id=NEW.bank_transaction_id AND company_id=NEW.company_id)
    OR NOT EXISTS(SELECT 1 FROM posted_source_corrections c WHERE c.company_id=NEW.company_id AND c.bank_transaction_id=NEW.bank_transaction_id)) THEN
    RAISE EXCEPTION 'a later posting date needs a corrected entry of the same bank row' USING ERRCODE='23514'; END IF;
  PERFORM 1 FROM bank_accounts WHERE id=bank_account AND company_id=NEW.company_id FOR UPDATE;
  IF NOT protected OR bank_value>=0 OR EXISTS(SELECT 1 FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id WHERE l.company_id=NEW.company_id AND l.bank_transaction_id=NEW.bank_transaction_id AND j.status='posted')
    OR EXISTS(SELECT 1 FROM bank_transaction_matches WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id)
    OR EXISTS(SELECT 1 FROM document_settlements WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id)
    OR EXISTS(SELECT 1 FROM employee_cost_payment_allocations WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id)
    OR EXISTS(SELECT 1 FROM obligation_settlements WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id)
    OR EXISTS(SELECT 1 FROM personal_payment_reimbursements WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id)
    OR EXISTS(SELECT 1 FROM partner_transactions WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id AND status IN('draft','posted')) THEN
    RAISE EXCEPTION 'bank transaction unavailable for payroll settlement' USING ERRCODE='23505'; END IF;
  IF EXISTS(SELECT 1 FROM bank_account_ledger_links b JOIN journal_lines l ON l.company_id=b.company_id AND l.account_id=b.account_id JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id LEFT JOIN manual_bank_journal_uncertainty_reviews r ON r.company_id=l.company_id AND r.journal_line_id=l.id AND r.bank_account_id=b.bank_account_id WHERE b.company_id=NEW.company_id AND b.bank_account_id=bank_account AND b.valid_from<=j.accounting_date AND (b.valid_to IS NULL OR b.valid_to>=j.accounting_date) AND l.bank_transaction_id IS NULL AND j.status='posted' AND j.entry_type='standard' AND j.source_type IS NULL AND j.reversal_of_journal_id IS NULL AND r.id IS NULL) THEN
    RAISE EXCEPTION 'bank account has unresolved manual journal uncertainty' USING ERRCODE='23505'; END IF;
  IF EXISTS (
    SELECT 1 FROM payroll_settlement_allocations p
    JOIN journal_lines l ON l.id=p.liability_line_id AND l.company_id=p.company_id
    JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id
    WHERE p.company_id=NEW.company_id AND p.bank_transaction_id=NEW.bank_transaction_id
      AND (j.source_type='employee_bonus_recognition' OR EXISTS (
        SELECT 1 FROM journal_lines target
        JOIN journal_entries source ON source.id=target.journal_entry_id AND source.company_id=target.company_id
        WHERE target.id=NEW.liability_line_id AND target.company_id=NEW.company_id
          AND source.source_type='employee_bonus_recognition'
      ))
  ) THEN
    RAISE EXCEPTION 'bonus bank transaction already allocated' USING ERRCODE='23505';
  END IF;
  SELECT l.credit INTO liability_value FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id
    LEFT JOIN payroll_drafts d ON j.source_type='payroll' AND d.id=j.source_id AND d.company_id=j.company_id
    LEFT JOIN payroll_recovery_corrections rc ON j.source_type='payroll_recovery_correction' AND rc.journal_entry_id=j.id AND rc.company_id=j.company_id AND rc.status='posted'
    LEFT JOIN payroll_employee_advance_recoveries r ON r.id=rc.recovery_id AND r.company_id=rc.company_id
    LEFT JOIN payroll_drafts od ON od.id=r.draft_id AND od.company_id=r.company_id
    WHERE l.id=NEW.liability_line_id AND l.company_id=NEW.company_id AND j.status='posted' AND l.debit=0 AND l.credit>0 AND
      ((j.source_type='payroll' AND d.status='approved' AND l.memo IN('net_payroll_liability','employee_deduction_liability','employer_contribution_liability')) OR
       (j.source_type='employee_bonus_recognition' AND EXISTS (
         SELECT 1 FROM employee_bonus_recognitions bonus WHERE bonus.company_id=j.company_id
           AND bonus.journal_id=j.id AND bonus.liability_account_id=l.account_id
           AND bonus.accounting_date<=(SELECT transaction_date FROM bank_transactions WHERE id=NEW.bank_transaction_id)
       )) OR
       (j.source_type='payroll_recovery_correction' AND rc.status='posted' AND od.status='approved' AND l.memo='employee_salary_advance_payroll_liability_reversal')) FOR UPDATE OF l;
  IF NOT FOUND THEN RAISE EXCEPTION 'posted payroll liability not found' USING ERRCODE='23514'; END IF;
  SELECT COALESCE(SUM(amount),0) INTO allocated FROM payroll_settlement_allocations WHERE company_id=NEW.company_id AND liability_line_id=NEW.liability_line_id;
  IF allocated+NEW.amount>liability_value AND NOT EXISTS (
    SELECT 1 FROM journal_lines l JOIN employee_bonus_recognitions r
      ON r.company_id=l.company_id AND r.journal_id=l.journal_entry_id AND r.liability_account_id=l.account_id
    WHERE l.company_id=NEW.company_id AND l.id=NEW.liability_line_id
  ) THEN RAISE EXCEPTION 'payroll liability exceeded' USING ERRCODE='23514'; END IF;
  SELECT COALESCE(SUM(amount),0) INTO allocated FROM payroll_settlement_allocations WHERE company_id=NEW.company_id AND bank_transaction_id=NEW.bank_transaction_id;
  IF allocated+NEW.amount>ABS(bank_value) THEN RAISE EXCEPTION 'bank amount exceeded' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION verify_payroll_settlement_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE valid BOOLEAN;
BEGIN
  -- Serialize evidence validation with a concurrent end-date change.
  PERFORM b.id FROM bank_account_ledger_links b JOIN bank_transactions t
    ON t.company_id=b.company_id AND t.bank_account_id=b.bank_account_id
    WHERE t.id=NEW.bank_transaction_id AND t.company_id=NEW.company_id
      AND b.valid_from<=t.transaction_date AND (b.valid_to IS NULL OR b.valid_to>=t.transaction_date)
    FOR SHARE OF b;
  SELECT EXISTS (
    SELECT 1 FROM journal_entries j
    JOIN bank_transactions t ON t.id=NEW.bank_transaction_id AND t.company_id=NEW.company_id
    JOIN journal_lines original ON original.id=NEW.liability_line_id AND original.company_id=NEW.company_id
    JOIN bank_account_ledger_links b ON b.company_id=t.company_id AND b.bank_account_id=t.bank_account_id
      AND b.valid_from<=t.transaction_date AND (b.valid_to IS NULL OR b.valid_to>=t.transaction_date)
    WHERE j.id=NEW.journal_entry_id AND j.company_id=NEW.company_id AND j.status='posted'
      AND j.source_type='payroll_settlement' AND j.source_id=NEW.id AND j.accounting_date=COALESCE(NEW.posting_date,t.transaction_date)
      AND b.account_id<>original.account_id
      AND (SELECT COUNT(*) FROM journal_lines l WHERE l.company_id=j.company_id AND l.journal_entry_id=j.id)=2
      AND EXISTS (SELECT 1 FROM journal_lines l WHERE l.company_id=j.company_id AND l.journal_entry_id=j.id
           AND l.account_id=original.account_id AND l.debit=NEW.amount AND l.credit=0)
      AND EXISTS (SELECT 1 FROM journal_lines l WHERE l.company_id=j.company_id AND l.journal_entry_id=j.id
           AND l.account_id=b.account_id AND l.credit=NEW.amount AND l.debit=0)
  ) INTO valid;
  IF NOT valid THEN RAISE EXCEPTION 'payroll settlement journal does not match its evidence' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION guard_payroll_recovery_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN IF NEW.status='posted' THEN RAISE EXCEPTION 'payroll recovery can only post from an approved reservation' USING ERRCODE='23514'; END IF; RETURN NEW; END IF;
 -- The reversal of the whole run gives the recovered amount back to the advance; the row stays as history.
 IF TG_OP='UPDATE' AND OLD.status='posted' AND NEW.status='reversed' AND (to_jsonb(OLD)-ARRAY['status','ended_at','end_reason'])=(to_jsonb(NEW)-ARRAY['status','ended_at','end_reason'])
   AND EXISTS(SELECT 1 FROM journal_entries r WHERE r.reversal_of_journal_id=OLD.journal_entry_id AND r.company_id=OLD.company_id AND r.status='posted')
   AND NOT EXISTS(SELECT 1 FROM payroll_recovery_corrections c WHERE c.company_id=OLD.company_id AND c.recovery_id=OLD.id AND c.status IN('pending','approved','posted')) THEN RETURN NEW; END IF;
 IF TG_OP='DELETE' OR OLD.status IN('posted','released','expired','reversed') THEN RAISE EXCEPTION 'payroll recovery history is immutable' USING ERRCODE='55000'; END IF;
 IF OLD.status='selected' AND NEW.status='selected' THEN
   -- Review evidence may be recorded once and is immutable afterwards.
   IF (to_jsonb(NEW)-'reviewed_by'-'reviewed_at') IS DISTINCT FROM (to_jsonb(OLD)-'reviewed_by'-'reviewed_at')
     OR OLD.reviewed_by IS NOT NULL OR OLD.reviewed_at IS NOT NULL OR NEW.reviewed_by IS NULL THEN
     RAISE EXCEPTION 'invalid or immutable payroll recovery transition' USING ERRCODE='55000'; END IF;
   RETURN NEW;
 END IF;
 IF (NEW.id,NEW.company_id,NEW.draft_id,NEW.employee_id,NEW.advance_id,NEW.amount,NEW.created_by,NEW.created_at,NEW.installment_id,NEW.origin,NEW.reviewed_by,NEW.reviewed_at)
   IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.draft_id,OLD.employee_id,OLD.advance_id,OLD.amount,OLD.created_by,OLD.created_at,OLD.installment_id,OLD.origin,OLD.reviewed_by,OLD.reviewed_at)
 OR NOT ((OLD.status='selected' AND NEW.status IN('reserved','released')) OR (OLD.status='reserved' AND NEW.status IN('posted','released','expired'))) THEN
   RAISE EXCEPTION 'invalid or immutable payroll recovery transition' USING ERRCODE='55000'; END IF;
 IF OLD.status='reserved' AND NEW.status='posted' AND (OLD.expires_at IS NULL OR OLD.expires_at<=clock_timestamp()) THEN
   RAISE EXCEPTION 'expired payroll recovery reservation cannot post' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_employee_advance_installment_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE adv RECORD;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'installment plan history is immutable' USING ERRCODE='55000'; END IF;
 IF TG_OP='INSERT' THEN
   IF NEW.status<>'draft' THEN RAISE EXCEPTION 'installment plans must be created as draft' USING ERRCODE='23514'; END IF;
   IF NOT EXISTS(SELECT 1 FROM employee_salary_advances a WHERE a.id=NEW.advance_id AND a.company_id=NEW.company_id AND a.employee_id=NEW.employee_id) THEN
     RAISE EXCEPTION 'installment plan employee must own the advance' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF (NEW.id,NEW.company_id,NEW.advance_id,NEW.employee_id,NEW.supersedes_plan_id,NEW.idempotency_key,NEW.created_by,NEW.created_at)
   IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.advance_id,OLD.employee_id,OLD.supersedes_plan_id,OLD.idempotency_key,OLD.created_by,OLD.created_at) THEN
   RAISE EXCEPTION 'installment plan identity is immutable' USING ERRCODE='55000'; END IF;
 IF OLD.status='draft' AND NEW.status IN('draft','cancelled') THEN RETURN NEW; END IF;
 IF (NEW.method,NEW.fixed_amount,NEW.percentage,NEW.first_month,NEW.agreement_date,NEW.agreement_reference,NEW.agreement_document_id)
   IS DISTINCT FROM (OLD.method,OLD.fixed_amount,OLD.percentage,OLD.first_month,OLD.agreement_date,OLD.agreement_reference,OLD.agreement_document_id) THEN
   RAISE EXCEPTION 'installment plan terms are immutable once decided' USING ERRCODE='55000'; END IF;
 IF OLD.status='draft' AND NEW.status='approved' THEN
   IF NEW.approved_by=NEW.created_by AND NOT has_privileged_financial_authority(NEW.company_id,NEW.approved_by) THEN
     RAISE EXCEPTION 'installment plan requires an independent approver' USING ERRCODE='42501'; END IF;
   SELECT status,issue_date INTO adv FROM employee_salary_advances WHERE id=NEW.advance_id AND company_id=NEW.company_id FOR UPDATE;
   IF adv.status IS DISTINCT FROM 'issued' THEN RAISE EXCEPTION 'installment plan requires an issued advance' USING ERRCODE='23514'; END IF;
   IF NEW.first_month<date_trunc('month',adv.issue_date)::date THEN RAISE EXCEPTION 'first installment month precedes the advance issue month' USING ERRCODE='23514'; END IF;
   -- Only an editable (draft) or not yet created payroll month may start a plan.
   -- approved covers posted payroll; cancelled/invalidated months keep their unique
   -- period row (114) and can never carry payroll again.
   IF EXISTS(SELECT 1 FROM payroll_drafts d WHERE d.company_id=NEW.company_id AND d.period_month=NEW.first_month AND d.status NOT IN('draft','reversed'))
     OR EXISTS(SELECT 1 FROM journal_entries j JOIN payroll_drafts d ON d.id=j.source_id AND d.company_id=j.company_id
       WHERE j.company_id=NEW.company_id AND j.source_type='payroll' AND j.status='posted' AND d.status<>'reversed' AND d.period_month=NEW.first_month) THEN
     RAISE EXCEPTION 'first installment month payroll is no longer editable' USING ERRCODE='23514'; END IF;
   -- Same closed-period rules as assertAccountingDateWritable (fiscal year, then monthly close).
   -- Future months without a fiscal year or close period row are not restricted here.
   IF EXISTS(SELECT 1 FROM fiscal_years f WHERE f.company_id=NEW.company_id AND f.status='closed' AND NEW.first_month BETWEEN f.start_date AND f.end_date)
     OR EXISTS(SELECT 1 FROM monthly_close_periods m WHERE m.company_id=NEW.company_id AND m.status='closed' AND NEW.first_month BETWEEN m.period_start AND m.period_end) THEN
     RAISE EXCEPTION 'first installment month is in a closed accounting period' USING ERRCODE='23514'; END IF;
   IF NOT EXISTS(SELECT 1 FROM payroll_deduction_policies p WHERE p.company_id=NEW.company_id AND p.status='approved' AND p.effective_from<=NEW.first_month) THEN
     RAISE EXCEPTION 'an approved payroll deduction policy is required' USING ERRCODE='23514'; END IF;
   IF NEW.supersedes_plan_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM employee_advance_installment_plans s WHERE s.id=NEW.supersedes_plan_id AND s.company_id=NEW.company_id AND s.advance_id=NEW.advance_id AND s.status='superseded') THEN
     RAISE EXCEPTION 'superseded plan must be ended first' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF OLD.status='approved' AND NEW.status IN('superseded','cancelled') AND (NEW.approved_by,NEW.approved_at) IS NOT DISTINCT FROM (OLD.approved_by,OLD.approved_at) THEN
   -- Active selected or reserved recoveries under the old terms must be released first
   -- (selected: replace the selection; reserved: return the payroll draft to draft).
   IF EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r JOIN employee_advance_installments i ON i.id=r.installment_id AND i.company_id=r.company_id
     WHERE i.company_id=OLD.company_id AND i.plan_id=OLD.id AND r.status IN('selected','reserved')) THEN
     RAISE EXCEPTION 'release selected or reserved installment recoveries before ending the plan' USING ERRCODE='55000'; END IF;
   RETURN NEW;
 END IF;
 RAISE EXCEPTION 'invalid or immutable installment plan transition' USING ERRCODE='55000';
END $$;

CREATE OR REPLACE FUNCTION guard_employee_advance_installment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p RECORD; target UUID;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'installment history is immutable' USING ERRCODE='55000'; END IF;
 IF TG_OP='UPDATE' THEN
   IF (NEW.id,NEW.company_id,NEW.advance_id,NEW.employee_id,NEW.due_month,NEW.created_by,NEW.created_at)
     IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.advance_id,OLD.employee_id,OLD.due_month,OLD.created_by,OLD.created_at) THEN
     RAISE EXCEPTION 'installment identity is immutable' USING ERRCODE='55000'; END IF;
   -- Frozen once payroll for the month left draft or a reservation/posting references it.
   IF EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=OLD.company_id AND r.installment_id=OLD.id AND r.status IN('reserved','posted'))
     OR EXISTS(SELECT 1 FROM payroll_drafts d WHERE d.company_id=OLD.company_id AND d.period_month=OLD.due_month AND d.status NOT IN('draft','reversed')) THEN
     RAISE EXCEPTION 'installment is frozen by payroll history' USING ERRCODE='55000'; END IF;
   IF (NEW.plan_id IS DISTINCT FROM OLD.plan_id OR NEW.status IS DISTINCT FROM OLD.status)
     AND EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=OLD.company_id AND r.installment_id=OLD.id AND r.status='selected') THEN
     RAISE EXCEPTION 'release the selected recovery before changing the installment' USING ERRCODE='55000'; END IF;
 ELSE
   IF EXISTS(SELECT 1 FROM payroll_drafts d WHERE d.company_id=NEW.company_id AND d.period_month=NEW.due_month AND d.status NOT IN('draft','reversed')) THEN
     RAISE EXCEPTION 'installment month payroll is no longer editable' USING ERRCODE='55000'; END IF;
 END IF;
 IF TG_OP='INSERT' OR NEW.plan_id IS DISTINCT FROM OLD.plan_id THEN
   SELECT status,advance_id,employee_id,first_month INTO p FROM employee_advance_installment_plans WHERE id=NEW.plan_id AND company_id=NEW.company_id FOR SHARE;
   IF p.status IS DISTINCT FROM 'approved' OR p.advance_id<>NEW.advance_id OR p.employee_id<>NEW.employee_id OR NEW.due_month<p.first_month THEN
     RAISE EXCEPTION 'installment must belong to the approved plan of its advance' USING ERRCODE='23514'; END IF;
 END IF;
 IF NEW.policy_id IS NOT NULL AND (TG_OP='INSERT' OR NEW.policy_id IS DISTINCT FROM OLD.policy_id OR NEW.policy_cap_amount IS DISTINCT FROM OLD.policy_cap_amount) THEN
   SELECT id INTO target FROM payroll_deduction_policies WHERE company_id=NEW.company_id AND status='approved' AND effective_from<=NEW.due_month ORDER BY effective_from DESC LIMIT 1;
   IF target IS DISTINCT FROM NEW.policy_id THEN RAISE EXCEPTION 'installment must use the deduction policy in force for its month' USING ERRCODE='23514'; END IF;
 END IF;
 NEW.updated_at:=NOW();
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION asset_correction_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- The reversal of a disposal reverses its depreciation corrections; the rows are removed once their entry has a posted reversal and stay in posted_source_corrections.
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME IN ('asset_depreciation_adjustments','asset_depreciation_adjustment_lines') AND EXISTS (
    SELECT 1 FROM asset_depreciation_adjustments a JOIN journal_entries r ON r.company_id = a.company_id AND r.reversal_of_journal_id = a.journal_entry_id AND r.status = 'posted'
     WHERE a.company_id = OLD.company_id AND a.disposal_id IS NOT NULL
       AND a.id = (CASE TG_TABLE_NAME WHEN 'asset_depreciation_adjustments' THEN to_jsonb(OLD) ->> 'id' ELSE to_jsonb(OLD) ->> 'adjustment_id' END)::uuid) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;
