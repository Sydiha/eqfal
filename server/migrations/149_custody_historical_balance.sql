-- Migration 149: EQFAL-CUSTODY-003 - the custody balance must be sufficient on EVERY accounting date, not only today.
--
-- Defect (reproduced on main 98c453f): the caps of migration 148 and of the legacy custody paths compare the CURRENT balance only. A reversed payment releases its
-- amount on the reversal date, yet the same custody could pay another invoice, or take a bank return, dated BEFORE that reversal; a return or a legacy allocation
-- could also be dated before the funding. The custody ledger account was then in credit between the two dates.
--
-- Effective dates (identical to the journal dates, so the rule can be checked against posted journals):
--   + funding                 bank transaction date                         - return                 bank transaction date
--   - legacy allocation       document_date (NULL: counted from the start)  - custody payment        payment_date
--   + payment reversal        reversal_date
-- Rule: for every custody and every date t, the sum of the movements dated <= t is >= 0 (movements of one day net out at the end of that day).
-- Enforced here for every movement that can LOWER a historical balance: INSERT of a payment, a return or a legacy allocation; UPDATE of their amount or date
-- (bank transaction date/amount, document date, legacy allocation amount) and of the funding; DELETE of the funding. Movements that only RAISE a balance
-- (reversal, unlinking a return, removing an allocation or an unposted payment) are never blocked, so a custody that is already negative can still be corrected.
-- A missing document date is not accepted for a legacy allocation (its journal could not be dated); an old row without a date counts from the start.
-- Existing rows are not modified. custody_first_negative_date() is a read-only diagnostic and this migration only reports (NOTICE) how many custodies are
-- already negative on some date.
-- Invoices older than the custody can still be paid from it through the obligation payment path with a payment date on or after the funding date;
-- only the date of the payment is constrained, not the invoice date.
-- Lock order is unchanged: custody row first (FOR UPDATE), then document, then obligation.
-- Rollback (no data is touched): DROP TRIGGER custody_obligation_payment_history_guard ON custody_obligation_payments;
--   DROP TRIGGER custody_obligation_payment_reversal_date_guard ON custody_obligation_payments;
--   DROP TRIGGER custody_return_history_guard ON bank_transaction_matches; DROP TRIGGER custody_match_immutable_guard ON bank_transaction_matches;
--   DROP TRIGGER custody_funding_delete_guard ON bank_transaction_matches; DROP TRIGGER custody_allocation_history_insert_guard ON custody_document_allocations;
--   DROP TRIGGER custody_allocation_history_update_guard ON custody_document_allocations; DROP TRIGGER custody_document_date_history_guard ON documents;
--   DROP TRIGGER custody_bank_transaction_history_guard ON bank_transactions; DROP TRIGGER custody_journal_date_guard ON journal_entries;
--   DROP FUNCTION custody_obligation_payment_history_guard(), custody_obligation_payment_reversal_date_guard(), custody_return_history_guard(), custody_match_immutable_guard(),
--   custody_funding_delete_guard(), custody_allocation_history_guard(), custody_document_date_history_guard(), custody_bank_transaction_history_guard(),
--   custody_journal_date_guard(), custody_history_assert(UUID,UUID,DATE,NUMERIC,TEXT,UUID), custody_first_negative_date(UUID,UUID),
--   custody_min_balance_from(UUID,UUID,DATE,TEXT,UUID), custody_balance_events(UUID,UUID,TEXT,UUID).

-- Every dated movement of one custody. p_except_* leaves out the movement being changed ('payment' | 'allocation' | 'return' by its own id).
CREATE FUNCTION custody_balance_events(p_custody UUID, p_company UUID, p_except_kind TEXT DEFAULT NULL, p_except_id UUID DEFAULT NULL)
RETURNS TABLE(on_date DATE, delta NUMERIC) LANGUAGE sql STABLE AS $$
  SELECT t.transaction_date, -t.amount FROM bank_transaction_matches m
    JOIN bank_transactions t ON t.id=m.bank_transaction_id AND t.company_id=m.company_id
   WHERE m.custody_id=p_custody AND m.company_id=p_company AND m.match_type='custody_funding'
  UNION ALL
  SELECT COALESCE(d.document_date, DATE '0001-01-01'), -a.amount FROM custody_document_allocations a
    JOIN documents d ON d.id=a.document_id AND d.company_id=a.company_id
   WHERE a.custody_id=p_custody AND a.company_id=p_company AND (p_except_kind IS DISTINCT FROM 'allocation' OR a.id IS DISTINCT FROM p_except_id)
  UNION ALL
  SELECT t.transaction_date, -t.amount FROM bank_transaction_matches m
    JOIN bank_transactions t ON t.id=m.bank_transaction_id AND t.company_id=m.company_id
   WHERE m.custody_id=p_custody AND m.company_id=p_company AND m.match_type='custody_return' AND (p_except_kind IS DISTINCT FROM 'return' OR m.id IS DISTINCT FROM p_except_id)
  UNION ALL
  SELECT p.payment_date, -p.amount FROM custody_obligation_payments p
   WHERE p.custody_id=p_custody AND p.company_id=p_company AND (p_except_kind IS DISTINCT FROM 'payment' OR p.id IS DISTINCT FROM p_except_id)
  UNION ALL
  SELECT p.reversal_date, p.amount FROM custody_obligation_payments p
   WHERE p.custody_id=p_custody AND p.company_id=p_company AND p.reversed_at IS NOT NULL AND (p_except_kind IS DISTINCT FROM 'payment' OR p.id IS DISTINCT FROM p_except_id);
$$;

-- Lowest custody balance on p_from and on every later movement date.
CREATE FUNCTION custody_min_balance_from(p_custody UUID, p_company UUID, p_from DATE, p_except_kind TEXT DEFAULT NULL, p_except_id UUID DEFAULT NULL)
RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  WITH ev AS (SELECT on_date, delta FROM custody_balance_events(p_custody, p_company, p_except_kind, p_except_id)),
       dates AS (SELECT p_from AS on_date UNION SELECT on_date FROM ev WHERE on_date > p_from)
  SELECT COALESCE(MIN((SELECT COALESCE(SUM(e.delta),0) FROM ev e WHERE e.on_date <= d.on_date)), 0) FROM dates d;
$$;

-- Read-only diagnostic: the first date on which the custody balance is negative, or NULL. Never used to block a corrective action.
CREATE FUNCTION custody_first_negative_date(p_custody UUID, p_company UUID) RETURNS DATE LANGUAGE sql STABLE AS $$
  WITH ev AS (SELECT on_date, delta FROM custody_balance_events(p_custody, p_company))
  SELECT MIN(d.on_date) FROM (SELECT DISTINCT on_date FROM ev) d WHERE (SELECT SUM(e.delta) FROM ev e WHERE e.on_date <= d.on_date) < 0;
$$;

CREATE FUNCTION custody_history_assert(p_custody UUID, p_company UUID, p_date DATE, p_amount NUMERIC, p_kind TEXT, p_id UUID) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE available NUMERIC;
BEGIN
  available := custody_min_balance_from(p_custody, p_company, p_date, p_kind, p_id);
  IF available - p_amount < 0 THEN
    RAISE EXCEPTION 'custody balance would be negative on % or on a later date (lowest available %, needed %)', p_date, available, p_amount USING ERRCODE='23514';
  END IF;
END $$;

-- 1) custody payment: runs after the migration 148 guard (trigger names fire in alphabetical order), so the 148 messages keep priority.
CREATE FUNCTION custody_obligation_payment_history_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM custody_advances WHERE id=NEW.custody_id AND company_id=NEW.company_id FOR UPDATE;
  PERFORM custody_history_assert(NEW.custody_id, NEW.company_id, NEW.payment_date, NEW.amount, 'payment', NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER custody_obligation_payment_history_guard BEFORE INSERT ON custody_obligation_payments
  FOR EACH ROW EXECUTE FUNCTION custody_obligation_payment_history_guard();

-- 1b) the reversal date of the payment must be the date of its reversal journal (and the payment date the date of its journal): the ledger and this rule agree.
CREATE FUNCTION custody_obligation_payment_reversal_date_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.id=NEW.reversal_journal_id AND j.company_id=NEW.company_id AND j.accounting_date=NEW.reversal_date)
       OR NOT EXISTS (SELECT 1 FROM journal_entries o WHERE o.company_id=NEW.company_id AND o.source_type='custody_payment' AND o.source_id=NEW.id AND o.status='posted' AND o.accounting_date=NEW.payment_date) THEN
      RAISE EXCEPTION 'custody payment dates must equal the dates of its posted journal and of its reversal journal' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_obligation_payment_reversal_date_guard BEFORE UPDATE ON custody_obligation_payments
  FOR EACH ROW EXECUTE FUNCTION custody_obligation_payment_reversal_date_guard();

-- 2) custody return: a new link, and any later change of the link itself.
CREATE FUNCTION custody_return_history_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE t RECORD;
BEGIN
  PERFORM 1 FROM custody_advances WHERE id=NEW.custody_id AND company_id=NEW.company_id FOR UPDATE;
  SELECT transaction_date, amount INTO t FROM bank_transactions WHERE id=NEW.bank_transaction_id AND company_id=NEW.company_id;
  IF NOT FOUND OR t.amount <= 0 THEN RAISE EXCEPTION 'custody return needs an inbound bank transaction' USING ERRCODE='23514'; END IF;
  PERFORM custody_history_assert(NEW.custody_id, NEW.company_id, t.transaction_date, t.amount, 'return', NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER custody_return_history_guard BEFORE INSERT ON bank_transaction_matches
  FOR EACH ROW WHEN (NEW.match_type='custody_return') EXECUTE FUNCTION custody_return_history_guard();

CREATE FUNCTION custody_match_immutable_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.match_type IN ('custody_funding','custody_return') OR NEW.match_type IN ('custody_funding','custody_return'))
     AND (OLD.match_type, OLD.custody_id, OLD.bank_transaction_id, OLD.company_id) IS DISTINCT FROM (NEW.match_type, NEW.custody_id, NEW.bank_transaction_id, NEW.company_id) THEN
    RAISE EXCEPTION 'a custody bank link cannot be changed; unlink it and link again' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_match_immutable_guard BEFORE UPDATE ON bank_transaction_matches
  FOR EACH ROW EXECUTE FUNCTION custody_match_immutable_guard();

-- 3) funding removal (also by cascade from its bank transaction): refused while anything depends on it.
CREATE FUNCTION custody_funding_delete_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM custody_advances WHERE id=OLD.custody_id AND company_id=OLD.company_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM custody_obligation_payments p WHERE p.custody_id=OLD.custody_id AND p.company_id=OLD.company_id)
     OR EXISTS (SELECT 1 FROM custody_document_allocations a WHERE a.custody_id=OLD.custody_id AND a.company_id=OLD.company_id)
     OR EXISTS (SELECT 1 FROM bank_transaction_matches m WHERE m.custody_id=OLD.custody_id AND m.company_id=OLD.company_id AND m.match_type='custody_return') THEN
    RAISE EXCEPTION 'custody funding cannot be removed while payments, allocations or returns depend on it' USING ERRCODE='23514';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER custody_funding_delete_guard BEFORE DELETE ON bank_transaction_matches
  FOR EACH ROW WHEN (OLD.match_type='custody_funding') EXECUTE FUNCTION custody_funding_delete_guard();

-- 4) legacy allocation: dated by its document; an undated document is refused so that the journal date and the checked date cannot differ.
CREATE FUNCTION custody_allocation_history_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE doc_date DATE;
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.custody_id, OLD.document_id, OLD.company_id) IS DISTINCT FROM (NEW.custody_id, NEW.document_id, NEW.company_id) THEN
    RAISE EXCEPTION 'a custody allocation cannot move to another custody or document' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM custody_advances WHERE id=NEW.custody_id AND company_id=NEW.company_id FOR UPDATE;
  SELECT document_date INTO doc_date FROM documents WHERE id=NEW.document_id AND company_id=NEW.company_id;
  IF doc_date IS NULL THEN RAISE EXCEPTION 'a custody allocation needs a document with a document date' USING ERRCODE='23514'; END IF;
  PERFORM custody_history_assert(NEW.custody_id, NEW.company_id, doc_date, NEW.amount, 'allocation', CASE WHEN TG_OP='UPDATE' THEN NEW.id END);
  RETURN NEW;
END $$;
CREATE TRIGGER custody_allocation_history_insert_guard BEFORE INSERT ON custody_document_allocations
  FOR EACH ROW EXECUTE FUNCTION custody_allocation_history_guard();
CREATE TRIGGER custody_allocation_history_update_guard BEFORE UPDATE OF amount, custody_id, document_id ON custody_document_allocations
  FOR EACH ROW EXECUTE FUNCTION custody_allocation_history_guard();

-- 5) the date of the document of a legacy allocation: moving it re-checks the allocation (an old undated row may be dated, never un-dated).
CREATE FUNCTION custody_document_date_history_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE a RECORD;
BEGIN
  FOR a IN SELECT id, custody_id, amount FROM custody_document_allocations WHERE document_id=NEW.id AND company_id=NEW.company_id ORDER BY custody_id LOOP
    IF NEW.document_date IS NULL THEN RAISE EXCEPTION 'the document of a custody allocation must keep its document date' USING ERRCODE='23514'; END IF;
    PERFORM 1 FROM custody_advances WHERE id=a.custody_id AND company_id=NEW.company_id FOR UPDATE;
    PERFORM custody_history_assert(a.custody_id, NEW.company_id, NEW.document_date, a.amount, 'allocation', a.id);
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_document_date_history_guard BEFORE UPDATE OF document_date ON documents
  FOR EACH ROW WHEN (OLD.document_date IS DISTINCT FROM NEW.document_date) EXECUTE FUNCTION custody_document_date_history_guard();

-- 6) the bank transaction of a custody funding or return: a changed date or amount re-checks the custody (the posted-journal guard of migration 022 still applies).
CREATE FUNCTION custody_bank_transaction_history_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE m RECORD;
BEGIN
  FOR m IN SELECT id, custody_id, match_type FROM bank_transaction_matches
            WHERE bank_transaction_id=NEW.id AND company_id=NEW.company_id AND match_type IN ('custody_funding','custody_return') LOOP
    PERFORM 1 FROM custody_advances WHERE id=m.custody_id AND company_id=NEW.company_id FOR UPDATE;
    IF m.match_type = 'custody_funding' THEN
      IF EXISTS (SELECT 1 FROM custody_obligation_payments p WHERE p.custody_id=m.custody_id AND p.company_id=NEW.company_id)
         OR EXISTS (SELECT 1 FROM custody_document_allocations a WHERE a.custody_id=m.custody_id AND a.company_id=NEW.company_id)
         OR EXISTS (SELECT 1 FROM bank_transaction_matches r WHERE r.custody_id=m.custody_id AND r.company_id=NEW.company_id AND r.match_type='custody_return') THEN
        RAISE EXCEPTION 'custody funding date or amount cannot change while payments, allocations or returns depend on it' USING ERRCODE='23514';
      END IF;
    ELSE
      IF NEW.amount <= 0 THEN RAISE EXCEPTION 'custody return needs an inbound bank transaction' USING ERRCODE='23514'; END IF;
      PERFORM custody_history_assert(m.custody_id, NEW.company_id, NEW.transaction_date, NEW.amount, 'return', m.id);
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_bank_transaction_history_guard BEFORE UPDATE OF amount, transaction_date ON bank_transactions
  FOR EACH ROW WHEN (OLD.amount IS DISTINCT FROM NEW.amount OR OLD.transaction_date IS DISTINCT FROM NEW.transaction_date) EXECUTE FUNCTION custody_bank_transaction_history_guard();

-- 7) a custody journal carries exactly the date the rule uses (payment_date, document_date, bank transaction date). Reversal journals are exempt (they take the reversal date).
CREATE FUNCTION custody_journal_date_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE expected DATE;
BEGIN
  IF NEW.source_type = 'custody_payment' THEN
    SELECT payment_date INTO expected FROM custody_obligation_payments WHERE id=NEW.source_id AND company_id=NEW.company_id;
  ELSIF NEW.source_type = 'custody_allocation' THEN
    SELECT d.document_date INTO expected FROM custody_document_allocations a JOIN documents d ON d.id=a.document_id AND d.company_id=a.company_id
     WHERE a.id=NEW.source_id AND a.company_id=NEW.company_id;
  ELSE
    SELECT t.transaction_date INTO expected FROM bank_transaction_matches m JOIN bank_transactions t ON t.id=m.bank_transaction_id AND t.company_id=m.company_id
     WHERE m.id=NEW.source_id AND m.company_id=NEW.company_id;
  END IF;
  IF expected IS NOT NULL AND expected <> NEW.accounting_date THEN
    RAISE EXCEPTION 'a custody journal must carry the date of its source (%)', expected USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_journal_date_guard BEFORE INSERT OR UPDATE OF accounting_date, source_type, source_id ON journal_entries
  FOR EACH ROW WHEN (NEW.reversal_of_journal_id IS NULL AND NEW.source_type IN ('custody_payment','custody_allocation','custody_funding','custody_return'))
  EXECUTE FUNCTION custody_journal_date_guard();

-- Report only: how many custodies are already negative on some date. Nothing is changed.
DO $$
DECLARE n INTEGER;
BEGIN
  SELECT COUNT(*) INTO n FROM custody_advances c WHERE custody_first_negative_date(c.id, c.company_id) IS NOT NULL;
  RAISE NOTICE 'migration 149: % custody(ies) already have a negative balance on some date (read-only report; use custody_first_negative_date(id, company_id) to list them)', n;
END $$;
