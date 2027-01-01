-- Migration 158: one bank transaction has one explanation, on every database.
--
-- Migration 017 creates these two functions and three triggers, and no later migration removes them. A database that ran the first draft of 017 (pushed on 2026-08-17 16:49 UTC,
-- replaced before it was merged) has 017 recorded as applied without them, and without the index that migration 154 restored. There, a bank transaction that settles an obligation
-- could still be matched to a document. Migrations 113 and 147 refuse a second settlement, so no amount was settled twice.
--
-- The definitions are those of 017, word for word. Where they already exist nothing changes. No row is modified: existing double explanations are only reported.
--
-- Rollback (any time; the guards stay, because they belong to migration 017):
--   DELETE FROM _schema_migrations WHERE filename = '158_restore_bank_explanation_guards.sql';

CREATE OR REPLACE FUNCTION enforce_obligation_settlement_explanation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM bank_transactions WHERE id=NEW.bank_transaction_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM bank_transaction_matches WHERE bank_transaction_id=NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM document_settlements WHERE bank_transaction_id=NEW.bank_transaction_id) THEN
    RAISE EXCEPTION 'bank transaction already explained' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS obligation_settlement_explanation_guard ON obligation_settlements;
CREATE TRIGGER obligation_settlement_explanation_guard BEFORE INSERT OR UPDATE ON obligation_settlements
FOR EACH ROW EXECUTE FUNCTION enforce_obligation_settlement_explanation();

CREATE OR REPLACE FUNCTION enforce_document_explanation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM bank_transactions WHERE id=NEW.bank_transaction_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM obligation_settlements WHERE bank_transaction_id=NEW.bank_transaction_id) THEN
    RAISE EXCEPTION 'bank transaction already explained by obligation' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS document_settlement_obligation_guard ON document_settlements;
CREATE TRIGGER document_settlement_obligation_guard BEFORE INSERT OR UPDATE ON document_settlements
FOR EACH ROW EXECUTE FUNCTION enforce_document_explanation();
DROP TRIGGER IF EXISTS bank_match_obligation_guard ON bank_transaction_matches;
CREATE TRIGGER bank_match_obligation_guard BEFORE INSERT OR UPDATE ON bank_transaction_matches
FOR EACH ROW EXECUTE FUNCTION enforce_document_explanation();

-- Rows written while the guards were missing. Removing the wrong match in the banking screen corrects them.
DO $$
DECLARE found TEXT; total INTEGER;
BEGIN
  SELECT COUNT(*), string_agg(x.id::text, ', ' ORDER BY x.id) INTO total, found FROM (
    SELECT DISTINCT s.bank_transaction_id AS id FROM obligation_settlements s
     WHERE EXISTS (SELECT 1 FROM bank_transaction_matches m WHERE m.bank_transaction_id=s.bank_transaction_id)
        OR EXISTS (SELECT 1 FROM document_settlements d WHERE d.bank_transaction_id=s.bank_transaction_id)) x;
  IF total > 0 THEN RAISE WARNING 'migration 158: % bank transaction(s) settle an obligation and are also matched to something else: %', total, found; END IF;
END $$;
