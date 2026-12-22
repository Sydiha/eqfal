-- Migration 147: one bank transaction may settle several obligations (invoices), and an incorrectly linked custody return can be corrected.
--
-- 1) Obligation settlements (same idea as migration 100 for documents)
--    Before: one obligation settlement per bank transaction (017).
--    After:  several settlements may share a bank transaction, at most one per obligation, all for the same counterparty and direction, and
--            their sum never exceeds the absolute bank amount. They still never share it with another settlement workflow (113).
-- 2) Custody returns
--    A return whose journal is posted stays immutable (022) until that journal has a posted reversal; only then can the link be removed.
-- Existing rows are not modified; every existing row satisfies the new rules.

ALTER TABLE obligation_settlements DROP CONSTRAINT obligation_settlements_bank_transaction_id_key;
ALTER TABLE obligation_settlements
  ADD CONSTRAINT obligation_settlements_tx_obligation_uidx UNIQUE (bank_transaction_id, obligation_id);

-- Unchanged from migration 113 except that obligation settlements no longer exclude each other.
CREATE OR REPLACE FUNCTION guard_shared_bank_transaction_allocation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  tx UUID;
  co UUID;
  old_tx UUID;
  bank_amount NUMERIC;
  document_total NUMERIC := 0;
  employee_total NUMERIC := 0;
  whole_exists BOOLEAN := FALSE;
  current_whole BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  tx := NEW.bank_transaction_id;
  co := NEW.company_id;
  IF tx IS NULL THEN RETURN NEW; END IF;

  IF TG_OP='UPDATE' AND OLD.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'settlement allocation cannot move between companies' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND OLD.bank_transaction_id IS DISTINCT FROM NEW.bank_transaction_id THEN
    old_tx := OLD.bank_transaction_id;
    PERFORM id FROM bank_transactions WHERE company_id=co AND id IN (old_tx,tx) ORDER BY id FOR UPDATE;
  END IF;

  SELECT amount INTO bank_amount FROM bank_transactions
   WHERE id=tx AND company_id=co FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'bank transaction not found for company' USING ERRCODE='23503'; END IF;
  IF bank_amount = 0 THEN RAISE EXCEPTION 'zero-value bank transactions cannot be allocated' USING ERRCODE='23514'; END IF;

  SELECT COALESCE(SUM(amount),0) INTO document_total FROM document_settlements
   WHERE bank_transaction_id=tx AND company_id=co
     AND (TG_TABLE_NAME <> 'document_settlements' OR id <> NEW.id);
  SELECT COALESCE(SUM(amount),0) INTO employee_total FROM employee_cost_payment_allocations
   WHERE bank_transaction_id=tx AND company_id=co
     AND (TG_TABLE_NAME <> 'employee_cost_payment_allocations' OR id <> NEW.id);
  IF TG_TABLE_NAME='document_settlements' THEN document_total := document_total + NEW.amount; END IF;
  IF TG_TABLE_NAME='employee_cost_payment_allocations' THEN employee_total := employee_total + NEW.amount; END IF;

  SELECT
    EXISTS(SELECT 1 FROM obligation_settlements s WHERE s.bank_transaction_id=tx AND s.company_id=co
      AND TG_TABLE_NAME <> 'obligation_settlements')
    OR EXISTS(SELECT 1 FROM personal_payment_reimbursements r WHERE r.bank_transaction_id=tx AND r.company_id=co
      AND (TG_TABLE_NAME <> 'personal_payment_reimbursements' OR r.id <> NEW.id))
    OR EXISTS(SELECT 1 FROM partner_transactions p WHERE p.bank_transaction_id=tx AND p.company_id=co AND p.status IN ('draft','posted')
      AND (TG_TABLE_NAME <> 'partner_transactions' OR p.id <> NEW.id))
    OR EXISTS(SELECT 1 FROM bank_transaction_matches m WHERE m.bank_transaction_id=tx AND m.company_id=co AND m.match_type <> 'document'
      AND (TG_TABLE_NAME <> 'bank_transaction_matches' OR m.id <> NEW.id))
  INTO whole_exists;

  current_whole := TG_TABLE_NAME IN ('obligation_settlements','personal_payment_reimbursements');
  IF TG_TABLE_NAME='partner_transactions' THEN current_whole := NEW.status IN ('draft','posted'); END IF;
  IF TG_TABLE_NAME='bank_transaction_matches' THEN current_whole := NEW.match_type <> 'document'; END IF;

  IF (whole_exists OR current_whole) AND (document_total + employee_total > 0 OR whole_exists AND current_whole) THEN
    RAISE EXCEPTION 'bank transaction is already allocated through another settlement workflow' USING ERRCODE='23505';
  END IF;
  IF document_total + employee_total > ABS(bank_amount) THEN
    RAISE EXCEPTION 'combined bank transaction allocations exceed the bank transaction amount' USING ERRCODE='23514';
  END IF;

  IF TG_TABLE_NAME='employee_cost_payment_allocations' AND TG_OP='INSERT' THEN
    IF NEW.allocation_type='payment' AND bank_amount >= 0 THEN
      RAISE EXCEPTION 'employee cost payments require a bank outflow' USING ERRCODE='23514';
    ELSIF NEW.allocation_type='reversal' AND bank_amount <= 0 THEN
      RAISE EXCEPTION 'employee cost payment reversals require a bank inflow' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Backstop for the service rule. Deferred to commit so a request that writes several settlements is checked once, as a whole.
CREATE FUNCTION enforce_obligation_settlement_bank_cap() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE total NUMERIC; parties INTEGER; bank_amount NUMERIC;
BEGIN
  SELECT ABS(amount) INTO bank_amount FROM bank_transactions WHERE id=NEW.bank_transaction_id;
  SELECT COALESCE(SUM(s.amount),0), COUNT(DISTINCT (o.counterparty_id,o.direction)) INTO total, parties
    FROM obligation_settlements s JOIN obligations o ON o.id=s.obligation_id AND o.company_id=s.company_id
   WHERE s.bank_transaction_id=NEW.bank_transaction_id;
  IF total > bank_amount THEN
    RAISE EXCEPTION 'obligation settlements exceed the bank transaction amount' USING ERRCODE='23514';
  END IF;
  IF parties > 1 THEN
    RAISE EXCEPTION 'obligation settlements of one bank transaction must share the counterparty and direction' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER obligation_settlement_bank_cap_guard
AFTER INSERT OR UPDATE OF amount, bank_transaction_id, obligation_id ON obligation_settlements
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_obligation_settlement_bank_cap();

-- Unchanged from migration 080 except that a custody return journal may be reversed (the service allows it only from the custody correction).
CREATE OR REPLACE FUNCTION journal_reversal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o journal_entries%ROWTYPE;
BEGIN
  IF NEW.reversal_of_journal_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO o FROM journal_entries WHERE id = NEW.reversal_of_journal_id AND company_id = NEW.company_id;
  IF NOT FOUND OR o.status <> 'posted' THEN RAISE EXCEPTION 'only a posted journal can be reversed' USING ERRCODE = '23514'; END IF;
  IF (o.source_type IS NOT NULL AND o.source_type <> 'custody_return') OR o.entry_type <> 'standard' THEN
    RAISE EXCEPTION 'only a posted manual journal can be reversed' USING ERRCODE = '23514';
  END IF;
  IF o.reversal_of_journal_id IS NOT NULL THEN RAISE EXCEPTION 'a reversal journal cannot be reversed' USING ERRCODE = '23514'; END IF;
  IF NEW.accounting_date < o.accounting_date THEN
    RAISE EXCEPTION 'reversal date cannot precede the original journal date' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
-- Unchanged from migration 022 except that a custody return may be removed once its posted journal has a posted reversal.
CREATE OR REPLACE FUNCTION guard_posted_custody_match() RETURNS trigger AS $$
BEGIN
  IF OLD.match_type IN ('custody_funding','custody_return') AND EXISTS(
    SELECT 1 FROM journal_entries j WHERE j.company_id=OLD.company_id AND j.source_type=OLD.match_type AND j.source_id=OLD.id AND j.status='posted'
      AND NOT (TG_OP='DELETE' AND OLD.match_type='custody_return' AND EXISTS(
        SELECT 1 FROM journal_entries r WHERE r.company_id=j.company_id AND r.reversal_of_journal_id=j.id AND r.status='posted')))
  THEN RAISE EXCEPTION 'posted operational source is immutable' USING ERRCODE='23505'; END IF;
  RETURN COALESCE(NEW,OLD);
END; $$ LANGUAGE plpgsql;
