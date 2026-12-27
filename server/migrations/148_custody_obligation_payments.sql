-- Migration 148: EQFAL-CUSTODY-002 - custody payments of expense obligations (accrual model B) with reversal.
--
-- Accounting model (Owner decision 2026-12-26):
--   * The expense and its input VAT are recognised in full, once, by the existing obligation recognition journal of the document (Dr expense / Dr VAT_INPUT / Cr payable).
--   * A custody payment only settles that payable: Dr payable control account / Cr custody ledger account, for the payment amount and on the payment date.
--   * Reversing a payment is a compensating journal of the payment only (Dr custody / Cr payable). Expense and VAT are never touched; cancelling the invoice stays a separate path.
--   * Legacy custody_document_allocations (expense + VAT + custody in one journal) are not modified and never coexist with obligation payments for one document.
-- Database-enforced caps (shared with bank settlements):
--   * per document: bank document settlements + ACTIVE custody payments <= document total, and together with APPROVED personal payments and any other
--     obligation adjustment (obligation_adjustment_net, 089) <= obligation amount. Every path locks the obligation row FOR UPDATE before it reads the balance;
--   * the same cap holds on every date: a reversed payment stays effective until its reversal date (as-of rule), so a payment dated inside that window is refused
--     unless the amount was open on each of those dates. Otherwise the supplier account would be in debit between the two dates;
--   * an obligation that comes from a document is settled through its document only: a direct obligation_settlements row for it is refused;
--   * per custody: funded - legacy allocations - returns - ACTIVE custody payments >= 0 and the custody is open.
-- Existing rows are not modified; no data is moved. New triggers on document_settlements and custody_document_allocations apply to rows written from now on.
-- Rollback (only while custody_obligation_payments is empty): DROP TRIGGER document_settlement_shared_cap_guard ON document_settlements;
--   DROP TRIGGER custody_allocation_exclusivity_guard ON custody_document_allocations; DROP TRIGGER obligation_custody_payment_guard ON obligations;
--   DROP TRIGGER custody_payment_journal_source_guard ON journal_entries; DROP TRIGGER personal_payment_obligation_insert_guard ON personal_payments;
--   DROP TRIGGER obligation_settlement_document_guard ON obligation_settlements; DROP FUNCTION obligation_settlement_document_guard();
--   DROP TABLE custody_obligation_payments; DROP FUNCTION custody_payment_journal_source_guard(), custody_payment_guard(), document_settlement_shared_cap_guard(), custody_allocation_exclusivity_guard(), obligation_custody_payment_guard();
--   then restore journal_reversal_guard() from migration 147 and personal_payment_obligation_approval_guard() from migration 089, and
--   DROP FUNCTION document_obligation_peak_settled(UUID, UUID, DATE, UUID).

CREATE TABLE custody_obligation_payments (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID          NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  custody_id          UUID          NOT NULL,
  document_id         UUID          NOT NULL,
  obligation_id       UUID          NOT NULL,
  amount              NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  payment_date        DATE          NOT NULL,
  note                TEXT          CHECK (note IS NULL OR char_length(note) <= 500),
  created_by_user_id  UUID          NOT NULL REFERENCES users(id),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  reversed_at         TIMESTAMPTZ,
  reversed_by_user_id UUID          REFERENCES users(id),
  reversal_date       DATE,
  reversal_reason     TEXT,
  reversal_journal_id UUID,
  UNIQUE (id, company_id),
  UNIQUE (reversal_journal_id),
  FOREIGN KEY (custody_id, company_id) REFERENCES custody_advances(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (document_id, company_id) REFERENCES documents(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (obligation_id, company_id) REFERENCES obligations(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (reversal_journal_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT,
  CHECK (
    (reversed_at IS NULL AND reversed_by_user_id IS NULL AND reversal_date IS NULL AND reversal_reason IS NULL AND reversal_journal_id IS NULL)
    OR
    (reversed_at IS NOT NULL AND reversed_by_user_id IS NOT NULL AND reversal_date IS NOT NULL AND reversal_date >= payment_date
     AND reversal_reason IS NOT NULL AND char_length(reversal_reason) BETWEEN 1 AND 500 AND reversal_journal_id IS NOT NULL)
  )
);
CREATE INDEX custody_obligation_payments_document_idx ON custody_obligation_payments (company_id, document_id) WHERE reversed_at IS NULL;
CREATE INDEX custody_obligation_payments_custody_idx ON custody_obligation_payments (company_id, custody_id, created_at DESC);
CREATE INDEX custody_obligation_payments_obligation_idx ON custody_obligation_payments (company_id, obligation_id);

-- Highest amount settled on any date from p_from on, for an obligation that comes from a document. Bank settlements count from the bank date, approved personal
-- payments from their accounting date, custody payments from the payment date until the reversal date: the same dates as their journals and the aging report.
-- p_except leaves out the document settlement being changed.
CREATE FUNCTION document_obligation_peak_settled(p_obligation UUID, p_company UUID, p_from DATE, p_except UUID DEFAULT NULL) RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  WITH events AS (
    SELECT t.transaction_date AS on_date, s.amount FROM obligations o
      JOIN document_settlements s ON s.document_id=o.document_id AND s.company_id=o.company_id
      JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id
     WHERE o.id=p_obligation AND o.company_id=p_company AND o.source_type='document' AND s.id IS DISTINCT FROM p_except
    UNION ALL SELECT p.payment_date, p.amount FROM custody_obligation_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company
    UNION ALL SELECT p.reversal_date, -p.amount FROM custody_obligation_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company AND p.reversed_at IS NOT NULL
    UNION ALL SELECT p.accounting_date, p.amount FROM personal_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company AND p.status='approved'
  ), dates AS (SELECT p_from AS on_date UNION SELECT on_date FROM events WHERE on_date>p_from)
  SELECT COALESCE(MAX((SELECT COALESCE(SUM(e.amount),0) FROM events e WHERE e.on_date<=d.on_date)),0) FROM dates d;
$$;

-- Lock order everywhere: custody -> document -> obligation (matches the custody service); bank settlements lock bank transaction -> document -> obligation;
-- approving a personal payment locks the payment -> obligation. The obligation is the last business row of each path, so the three serialize on it
-- (a lock cycle with the monthly accounting-period lock aborts one transaction, which the services run again).
CREATE FUNCTION custody_payment_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  doc RECORD; ob RECORD; cust RECORD;
  funded NUMERIC; funding_date DATE; legacy NUMERIC; returned NUMERIC; active_paid NUMERIC; bank_paid NUMERIC; doc_paid NUMERIC;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.reversed_at IS NOT NULL OR EXISTS (SELECT 1 FROM journal_entries j WHERE j.company_id=OLD.company_id AND j.source_type='custody_payment' AND j.source_id=OLD.id) THEN
      RAISE EXCEPTION 'custody payment with a journal or a reversal cannot be deleted' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Only the one-time reversal may change a row; every business column is frozen and a reversed row is final.
    IF OLD.reversed_at IS NOT NULL THEN RAISE EXCEPTION 'reversed custody payment is immutable' USING ERRCODE='23514'; END IF;
    IF (OLD.company_id, OLD.custody_id, OLD.document_id, OLD.obligation_id, OLD.amount, OLD.payment_date, OLD.note, OLD.created_by_user_id, OLD.created_at)
       IS DISTINCT FROM (NEW.company_id, NEW.custody_id, NEW.document_id, NEW.obligation_id, NEW.amount, NEW.payment_date, NEW.note, NEW.created_by_user_id, NEW.created_at) THEN
      RAISE EXCEPTION 'custody payment cannot be changed; reverse it instead' USING ERRCODE='23514';
    END IF;
    IF NEW.reversed_at IS NULL THEN RETURN NEW; END IF;
    PERFORM 1 FROM custody_advances WHERE id=NEW.custody_id AND company_id=NEW.company_id FOR UPDATE;
    PERFORM 1 FROM documents WHERE id=NEW.document_id AND company_id=NEW.company_id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.id=NEW.reversal_journal_id AND j.company_id=NEW.company_id AND j.status='posted'
                    AND j.reversal_of_journal_id IN (SELECT o.id FROM journal_entries o WHERE o.company_id=NEW.company_id AND o.source_type='custody_payment' AND o.source_id=NEW.id AND o.status='posted')) THEN
      RAISE EXCEPTION 'custody payment reversal needs the posted reversal of its posted payment journal' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;

  -- INSERT
  SELECT * INTO cust FROM custody_advances WHERE id=NEW.custody_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR cust.status <> 'open' THEN RAISE EXCEPTION 'custody must exist and be open' USING ERRCODE='23514'; END IF;
  SELECT * INTO doc FROM documents WHERE id=NEW.document_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR doc.status <> 'approved' OR doc.document_type <> 'expense' OR doc.total_amount IS NULL THEN
    RAISE EXCEPTION 'custody payment needs an approved expense document with a total' USING ERRCODE='23514';
  END IF;
  SELECT * INTO ob FROM obligations WHERE id=NEW.obligation_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR ob.source_type <> 'document' OR ob.document_id IS DISTINCT FROM NEW.document_id OR ob.direction <> 'payable'
     OR ob.verification_status <> 'confirmed' OR ob.is_cancelled THEN
    RAISE EXCEPTION 'custody payment needs the confirmed payable obligation of the document' USING ERRCODE='23514';
  END IF;
  IF NEW.payment_date < ob.recognized_on THEN RAISE EXCEPTION 'custody payment cannot precede the obligation recognition date' USING ERRCODE='23514'; END IF;
  IF EXISTS (SELECT 1 FROM custody_document_allocations a WHERE a.document_id=NEW.document_id AND a.company_id=NEW.company_id) THEN
    RAISE EXCEPTION 'document already has a legacy custody allocation' USING ERRCODE='23505';
  END IF;

  SELECT COALESCE(SUM(s.amount),0) INTO bank_paid FROM document_settlements s WHERE s.document_id=NEW.document_id AND s.company_id=NEW.company_id;
  SELECT COALESCE(SUM(p.amount),0) INTO doc_paid FROM custody_obligation_payments p WHERE p.document_id=NEW.document_id AND p.company_id=NEW.company_id AND p.reversed_at IS NULL;
  IF bank_paid + doc_paid + NEW.amount > LEAST(doc.total_amount, ob.original_amount + obligation_adjustment_net(ob.id, ob.company_id)) THEN
    RAISE EXCEPTION 'custody payment exceeds the document remaining amount' USING ERRCODE='23514';
  END IF;
  IF document_obligation_peak_settled(ob.id, ob.company_id, NEW.payment_date) + NEW.amount > ob.original_amount THEN
    RAISE EXCEPTION 'the obligation was already settled on that date by a payment reversed later' USING ERRCODE='23514';
  END IF;

  SELECT -t.amount, t.transaction_date INTO funded, funding_date FROM bank_transaction_matches m
    JOIN bank_transactions t ON t.id=m.bank_transaction_id AND t.company_id=m.company_id
   WHERE m.custody_id=NEW.custody_id AND m.company_id=NEW.company_id AND m.match_type='custody_funding';
  IF funded IS NULL THEN RAISE EXCEPTION 'custody funding is missing' USING ERRCODE='23514'; END IF;
  IF NEW.payment_date < funding_date THEN RAISE EXCEPTION 'custody payment cannot precede the custody funding date' USING ERRCODE='23514'; END IF;
  SELECT COALESCE(SUM(a.amount),0) INTO legacy FROM custody_document_allocations a WHERE a.custody_id=NEW.custody_id AND a.company_id=NEW.company_id;
  SELECT COALESCE(SUM(t.amount),0) INTO returned FROM bank_transaction_matches m
    JOIN bank_transactions t ON t.id=m.bank_transaction_id AND t.company_id=m.company_id
   WHERE m.custody_id=NEW.custody_id AND m.company_id=NEW.company_id AND m.match_type='custody_return';
  SELECT COALESCE(SUM(p.amount),0) INTO active_paid FROM custody_obligation_payments p WHERE p.custody_id=NEW.custody_id AND p.company_id=NEW.company_id AND p.reversed_at IS NULL;
  IF funded - legacy - returned - active_paid - NEW.amount < 0 THEN
    RAISE EXCEPTION 'custody payment exceeds the custody remaining amount' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER custody_obligation_payment_guard BEFORE INSERT OR UPDATE OR DELETE ON custody_obligation_payments
  FOR EACH ROW EXECUTE FUNCTION custody_payment_guard();

-- Shared cap: a bank document settlement can no longer over-settle a document that custody payments or approved personal payments already cover (and vice versa above).
CREATE FUNCTION document_settlement_shared_cap_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE doc RECORD; ob RECORD; others NUMERIC; custody_paid NUMERIC;
BEGIN
  SELECT d.total_amount INTO doc FROM documents d WHERE d.id=NEW.document_id AND d.company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR doc.total_amount IS NULL THEN RETURN NEW; END IF;
  SELECT o.id, o.company_id, o.original_amount INTO ob FROM obligations o
   WHERE o.document_id=NEW.document_id AND o.company_id=NEW.company_id AND o.source_type='document' AND NOT o.is_cancelled FOR UPDATE;
  SELECT COALESCE(SUM(s.amount),0) INTO others FROM document_settlements s
   WHERE s.document_id=NEW.document_id AND s.company_id=NEW.company_id AND (TG_OP='INSERT' OR s.id<>NEW.id);
  SELECT COALESCE(SUM(p.amount),0) INTO custody_paid FROM custody_obligation_payments p
   WHERE p.document_id=NEW.document_id AND p.company_id=NEW.company_id AND p.reversed_at IS NULL;
  IF others + custody_paid + NEW.amount > doc.total_amount THEN
    RAISE EXCEPTION 'settlements and custody payments exceed the document total' USING ERRCODE='23514';
  END IF;
  IF ob.id IS NOT NULL AND others + custody_paid + NEW.amount > ob.original_amount + obligation_adjustment_net(ob.id, ob.company_id) THEN
    RAISE EXCEPTION 'settlements, custody payments and personal payments exceed the outstanding obligation amount' USING ERRCODE='23514';
  END IF;
  IF ob.id IS NOT NULL AND document_obligation_peak_settled(ob.id, ob.company_id,
       (SELECT t.transaction_date FROM bank_transactions t WHERE t.id=NEW.bank_transaction_id AND t.company_id=NEW.company_id), NEW.id) + NEW.amount > ob.original_amount THEN
    RAISE EXCEPTION 'the obligation was already settled on that date by a payment reversed later' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER document_settlement_shared_cap_guard BEFORE INSERT OR UPDATE OF amount, document_id, bank_transaction_id ON document_settlements
  FOR EACH ROW EXECUTE FUNCTION document_settlement_shared_cap_guard();

-- Unchanged from migration 089 except that ACTIVE custody payments also count as settled (approving a personal payment cannot settle what a custody already paid),
-- on the payment date as well as today.
CREATE OR REPLACE FUNCTION personal_payment_obligation_approval_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ob RECORD; settled NUMERIC;
BEGIN
  SELECT * INTO ob FROM obligations WHERE id = NEW.obligation_id AND company_id = NEW.company_id FOR UPDATE;
  IF NOT FOUND OR ob.direction <> 'payable' OR ob.verification_status <> 'confirmed' OR ob.is_cancelled THEN
    RAISE EXCEPTION 'the obligation is not an open confirmed payable' USING ERRCODE = '23514';
  END IF;
  IF ob.source_type = 'document' THEN
    SELECT COALESCE(SUM(amount), 0) INTO settled FROM document_settlements WHERE document_id = ob.document_id AND company_id = ob.company_id;
    settled := settled + (SELECT COALESCE(SUM(p.amount), 0) FROM custody_obligation_payments p
                           WHERE p.obligation_id = ob.id AND p.company_id = ob.company_id AND p.reversed_at IS NULL);
  ELSE
    SELECT COALESCE(SUM(amount), 0) INTO settled FROM obligation_settlements WHERE obligation_id = ob.id AND company_id = ob.company_id;
  END IF;
  IF NEW.amount > ob.original_amount + obligation_adjustment_net(ob.id, ob.company_id) - settled THEN
    RAISE EXCEPTION 'the personal payment exceeds the outstanding obligation amount' USING ERRCODE = '23514';
  END IF;
  IF ob.source_type = 'document' AND document_obligation_peak_settled(ob.id, ob.company_id, NEW.accounting_date) + NEW.amount > ob.original_amount THEN
    RAISE EXCEPTION 'the obligation was already settled on that date by a payment reversed later' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
-- Migration 089 checks the approval step only. The application always inserts a draft; a row written directly as approved now passes the same check.
CREATE TRIGGER personal_payment_obligation_insert_guard BEFORE INSERT ON personal_payments
  FOR EACH ROW WHEN (NEW.status = 'approved' AND NEW.obligation_id IS NOT NULL) EXECUTE FUNCTION personal_payment_obligation_approval_guard();

-- An obligation that comes from a document is settled through document_settlements, custody payments or personal payments. The service already refuses a direct
-- obligation settlement for it, and no balance reads one, so such a row would escape the cap. Existing rows are not touched.
CREATE FUNCTION obligation_settlement_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM obligations o WHERE o.id=NEW.obligation_id AND o.company_id=NEW.company_id AND o.source_type='document') THEN
    RAISE EXCEPTION 'an obligation that comes from a document is settled through its document' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER obligation_settlement_document_guard BEFORE INSERT OR UPDATE OF obligation_id, company_id, amount ON obligation_settlements
  FOR EACH ROW EXECUTE FUNCTION obligation_settlement_document_guard();

-- Never record the same expense through both paths: a legacy allocation needs a document without obligation payments and without a live document obligation.
CREATE FUNCTION custody_allocation_exclusivity_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM custody_obligation_payments p WHERE p.document_id=NEW.document_id AND p.company_id=NEW.company_id) THEN
    RAISE EXCEPTION 'document already has custody obligation payments' USING ERRCODE='23505';
  END IF;
  IF EXISTS (SELECT 1 FROM obligations o WHERE o.document_id=NEW.document_id AND o.company_id=NEW.company_id AND o.source_type='document'
              AND o.verification_status='confirmed' AND NOT o.is_cancelled) THEN
    RAISE EXCEPTION 'document already has an obligation recognition path' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER custody_allocation_exclusivity_guard BEFORE INSERT ON custody_document_allocations
  FOR EACH ROW EXECUTE FUNCTION custody_allocation_exclusivity_guard();

-- An obligation with active custody payments cannot be cancelled or unconfirmed: reverse the payments first.
CREATE FUNCTION obligation_custody_payment_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF ((NEW.is_cancelled AND NOT OLD.is_cancelled) OR (OLD.verification_status='confirmed' AND NEW.verification_status<>'confirmed'))
     AND EXISTS (SELECT 1 FROM custody_obligation_payments p WHERE p.obligation_id=OLD.id AND p.company_id=OLD.company_id AND p.reversed_at IS NULL) THEN
    RAISE EXCEPTION 'obligation has active custody payments' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER obligation_custody_payment_guard BEFORE UPDATE OF is_cancelled, verification_status ON obligations
  FOR EACH ROW EXECUTE FUNCTION obligation_custody_payment_guard();

-- Unchanged from migration 147 except that a custody payment journal may be reversed (the service allows it only from the custody payment reversal).
CREATE OR REPLACE FUNCTION journal_reversal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o journal_entries%ROWTYPE;
BEGIN
  IF NEW.reversal_of_journal_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO o FROM journal_entries WHERE id = NEW.reversal_of_journal_id AND company_id = NEW.company_id;
  IF NOT FOUND OR o.status <> 'posted' THEN RAISE EXCEPTION 'only a posted journal can be reversed' USING ERRCODE = '23514'; END IF;
  IF (o.source_type IS NOT NULL AND o.source_type NOT IN ('custody_return','custody_payment')) OR o.entry_type <> 'standard' THEN
    RAISE EXCEPTION 'only a posted manual journal can be reversed' USING ERRCODE = '23514';
  END IF;
  IF o.reversal_of_journal_id IS NOT NULL THEN RAISE EXCEPTION 'a reversal journal cannot be reversed' USING ERRCODE = '23514'; END IF;
  IF NEW.accounting_date < o.accounting_date THEN
    RAISE EXCEPTION 'reversal date cannot precede the original journal date' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- A payment journal needs a live payment. The row lock orders it with a concurrent cancellation, so cancelling never leaves an orphan draft journal.
CREATE FUNCTION custody_payment_journal_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM custody_obligation_payments p WHERE p.id=NEW.source_id AND p.company_id=NEW.company_id AND p.reversed_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'custody payment journal needs an active custody payment' USING ERRCODE='23505'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_payment_journal_source_guard BEFORE INSERT ON journal_entries
  FOR EACH ROW WHEN (NEW.source_type='custody_payment') EXECUTE FUNCTION custody_payment_journal_source_guard();
