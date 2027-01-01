-- Migration 154: EQFAL-REMEDIATION-002 batch B - correction of posted settlements and recognitions, counterparty advances and credits, credit notes on paid invoices.
--
-- Additive. No journal, settlement, obligation or note is changed; new columns are NULL (or 0) on existing rows.
--  * posted_source_corrections: append-only history. A posted settlement, custody entry or recognition is corrected by a linked reversal in an open period; the row it
--    came from is then removed (settlements, custody) or cancelled (obligations), and this table keeps what it was and until when it counted.
--  * obligations.corrected_on: the date from which a corrected recognition no longer counts. A document may then be recognised again.
--  * settlements.posting_date: only for a bank row whose own month is closed and whose earlier settlement was corrected; NULL means the bank date.
--  * document_settlements: payment reference and period of a government payment, as for obligations.
--  * obligations.source_type 'advance' and 'credit_note': money received or paid without an invoice, and a credit note above what is still owed. An advance is a pair:
--    the amount to receive (or pay), which the bank row settles, and the balance owed to (or by) the counterparty, recognised by the same journal.
--  * obligation_offsets: applies such a balance to an invoice or obligation of the same counterparty, with its own journal; reversible, never edited.
--  * invoice_adjustments.excess_amount: the part of a credit note above the open amount of the invoice.
--  * journal_reversal_guard(), guard_posted_operational_source(), guard_posted_custody_match(), obligation_adjustment_net(), document_obligation_peak_settled(),
--    guard_invoice_obligation_adjusted_settlement() and guard_invoice_adjustment() are extended accordingly.
-- Rollback (before the rollback of migration 153; refused while a correction, an advance, an offset or an excess credit exists, because the previous version cannot read them):
--   DO $$ BEGIN IF EXISTS (SELECT 1 FROM posted_source_corrections) OR EXISTS (SELECT 1 FROM obligation_offsets) OR EXISTS (SELECT 1 FROM obligations WHERE source_type IN ('advance','credit_note'))
--     THEN RAISE EXCEPTION 'corrections or advances are posted: migration 154 cannot be rolled back'; END IF; END $$;
--   DROP TRIGGER journal_reversal_source_link ON journal_entries; DROP FUNCTION journal_reversal_source_link();
--   DROP TABLE obligation_offsets; DROP FUNCTION obligation_offset_guard(); DROP FUNCTION obligation_outstanding(UUID, UUID);
--   Run again the CREATE FUNCTION statement of journal_reversal_guard() in migration 148, of guard_posted_operational_source() in migration 022, of guard_posted_custody_match() in
--     migration 147, of guard_invoice_obligation_adjusted_settlement() in migration 093 and of guard_invoice_adjustment() in migration 093, as CREATE OR REPLACE.
--   CREATE OR REPLACE FUNCTION obligation_adjustment_net(p_obligation UUID, p_company UUID, p_as_of DATE DEFAULT NULL) RETURNS NUMERIC AS $$
--     SELECT COALESCE((SELECT SUM(CASE a.adjustment_type WHEN 'debit' THEN a.total_amount ELSE -a.total_amount END)
--                        FROM obligations o JOIN invoice_adjustments a ON a.original_invoice_id = o.invoice_id AND a.company_id = o.company_id AND a.status = 'approved'
--                       WHERE o.id = p_obligation AND o.company_id = p_company AND o.source_type = 'invoice' AND (p_as_of IS NULL OR a.adjustment_date <= p_as_of)), 0)
--          - COALESCE((SELECT SUM(p.amount) FROM personal_payments p
--                       WHERE p.obligation_id = p_obligation AND p.company_id = p_company AND p.status = 'approved' AND (p_as_of IS NULL OR p.accounting_date <= p_as_of)), 0);
--   $$ LANGUAGE sql STABLE;
--   CREATE OR REPLACE FUNCTION document_obligation_peak_settled(p_obligation UUID, p_company UUID, p_from DATE, p_except UUID DEFAULT NULL) RETURNS NUMERIC AS $$
--     WITH events AS (
--       SELECT t.transaction_date AS on_date, s.amount FROM obligations o
--         JOIN document_settlements s ON s.document_id=o.document_id AND s.company_id=o.company_id
--         JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id
--        WHERE o.id=p_obligation AND o.company_id=p_company AND o.source_type='document' AND s.id IS DISTINCT FROM p_except
--       UNION ALL SELECT p.payment_date, p.amount FROM custody_obligation_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company
--       UNION ALL SELECT p.reversal_date, -p.amount FROM custody_obligation_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company AND p.reversed_at IS NOT NULL
--       UNION ALL SELECT p.accounting_date, p.amount FROM personal_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company AND p.status='approved'
--     ), dates AS (SELECT p_from AS on_date UNION SELECT on_date FROM events WHERE on_date>p_from)
--     SELECT COALESCE(MAX((SELECT COALESCE(SUM(e.amount),0) FROM events e WHERE e.on_date<=d.on_date)),0) FROM dates d;
--   $$ LANGUAGE sql STABLE;
--   DROP TABLE posted_source_corrections; DROP FUNCTION posted_source_corrections_append_only();
--   ALTER TABLE invoice_adjustments DROP COLUMN excess_amount;
--   ALTER TABLE document_settlements DROP COLUMN posting_date, DROP COLUMN payment_reference, DROP COLUMN period_from, DROP COLUMN period_to;
--   ALTER TABLE obligation_settlements DROP COLUMN posting_date;
--   DROP INDEX obligations_one_document_idx;
--   ALTER TABLE obligations DROP CONSTRAINT obligations_source_type_check, DROP CONSTRAINT obligations_source_link_check, DROP CONSTRAINT obligations_corrected_check,
--     DROP COLUMN corrected_on, DROP COLUMN advance_of_obligation_id, DROP COLUMN invoice_adjustment_id,
--     ADD CONSTRAINT obligations_source_type_check CHECK (source_type IN ('document','opening_balance','manual','invoice')),
--     ADD CONSTRAINT obligations_source_link_check CHECK ((source_type='document' AND document_id IS NOT NULL AND invoice_id IS NULL) OR (source_type='invoice' AND invoice_id IS NOT NULL AND document_id IS NULL)
--       OR (source_type IN ('opening_balance','manual') AND document_id IS NULL AND invoice_id IS NULL));
--   CREATE UNIQUE INDEX obligations_one_document_idx ON obligations(document_id) WHERE source_type='document';
--   DELETE FROM _schema_migrations WHERE filename = '154_payment_corrections_advances.sql';

ALTER TABLE obligations
  ADD COLUMN corrected_on DATE,
  ADD COLUMN advance_of_obligation_id UUID,
  ADD COLUMN invoice_adjustment_id UUID,
  ADD CONSTRAINT obligations_corrected_check CHECK (corrected_on IS NULL OR is_cancelled),
  ADD CONSTRAINT obligations_advance_of_fk FOREIGN KEY (advance_of_obligation_id, company_id) REFERENCES obligations(id, company_id),
  ADD CONSTRAINT obligations_invoice_adjustment_fk FOREIGN KEY (invoice_adjustment_id, company_id) REFERENCES invoice_adjustments(id, company_id),
  DROP CONSTRAINT obligations_source_type_check,
  DROP CONSTRAINT obligations_source_link_check;
ALTER TABLE obligations
  ADD CONSTRAINT obligations_source_type_check CHECK (source_type IN ('document','opening_balance','manual','invoice','advance','credit_note')),
  ADD CONSTRAINT obligations_source_link_check CHECK (
    (source_type='document' AND document_id IS NOT NULL AND invoice_id IS NULL AND advance_of_obligation_id IS NULL AND invoice_adjustment_id IS NULL)
    OR (source_type='invoice' AND invoice_id IS NOT NULL AND document_id IS NULL AND advance_of_obligation_id IS NULL AND invoice_adjustment_id IS NULL)
    OR (source_type IN ('opening_balance','manual') AND document_id IS NULL AND invoice_id IS NULL AND advance_of_obligation_id IS NULL AND invoice_adjustment_id IS NULL)
    OR (source_type='advance' AND document_id IS NULL AND invoice_id IS NULL AND invoice_adjustment_id IS NULL)
    OR (source_type='credit_note' AND document_id IS NULL AND invoice_id IS NULL AND advance_of_obligation_id IS NULL AND invoice_adjustment_id IS NOT NULL));
-- Migration 017 created the one-obligation-per-document index, but a database changed outside the migrations may hold it under another name or not at all.
-- Every index with that same rule is replaced, because one that stays would refuse a document recognised again after a correction. The new index below is always
-- created: if duplicates entered while the rule was missing, it fails with the document concerned and the whole migration rolls back.
DO $$
DECLARE old_index REGCLASS;
BEGIN
  FOR old_index IN SELECT i.indexrelid::regclass FROM pg_index i WHERE i.indrelid = 'obligations'::regclass AND i.indisunique AND i.indnkeyatts = 1
      AND pg_get_indexdef(i.indexrelid, 1, TRUE) = 'document_id' AND pg_get_expr(i.indpred, i.indrelid) = '(source_type = ''document''::text)' LOOP
    EXECUTE format('DROP INDEX %s', old_index);
  END LOOP;
END $$;
CREATE UNIQUE INDEX obligations_one_document_idx ON obligations(document_id) WHERE source_type='document' AND corrected_on IS NULL;
CREATE UNIQUE INDEX obligations_one_advance_balance_idx ON obligations(advance_of_obligation_id) WHERE advance_of_obligation_id IS NOT NULL;
CREATE UNIQUE INDEX obligations_one_credit_note_idx ON obligations(invoice_adjustment_id) WHERE invoice_adjustment_id IS NOT NULL AND NOT is_cancelled;

ALTER TABLE obligation_settlements ADD COLUMN posting_date DATE;
ALTER TABLE document_settlements ADD COLUMN posting_date DATE, ADD COLUMN payment_reference TEXT, ADD COLUMN period_from DATE, ADD COLUMN period_to DATE,
  ADD CONSTRAINT document_settlements_payment_reference_chk CHECK (payment_reference IS NULL OR (payment_reference = btrim(payment_reference) AND char_length(payment_reference) BETWEEN 1 AND 100)),
  ADD CONSTRAINT document_settlements_period_chk CHECK ((period_from IS NULL) = (period_to IS NULL) AND (period_from IS NULL OR period_to >= period_from));

ALTER TABLE invoice_adjustments ADD COLUMN excess_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT invoice_adjustments_excess_check CHECK (excess_amount >= 0 AND excess_amount <= total_amount AND (excess_amount = 0 OR adjustment_type = 'credit'));

CREATE TABLE posted_source_corrections (
  id                        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source_type               TEXT        NOT NULL CHECK (source_type IN ('obligation','obligation_settlement','document_settlement','custody_allocation','custody_funding')),
  source_id                 UUID        NOT NULL,
  original_journal_id       UUID        NOT NULL UNIQUE,
  reversal_journal_id       UUID        NOT NULL UNIQUE,
  obligation_id             UUID,
  document_id               UUID,
  bank_transaction_id       UUID,
  replacement_obligation_id UUID,
  amount                    NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  original_date             DATE        NOT NULL,
  reversal_date             DATE        NOT NULL CHECK (reversal_date >= original_date),
  reason                    TEXT        NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  snapshot                  JSONB       NOT NULL,
  source_created_at         TIMESTAMPTZ NOT NULL,
  created_by                UUID        NOT NULL REFERENCES users(id),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (original_journal_id, company_id) REFERENCES journal_entries(id, company_id),
  FOREIGN KEY (reversal_journal_id, company_id) REFERENCES journal_entries(id, company_id),
  FOREIGN KEY (obligation_id, company_id) REFERENCES obligations(id, company_id),
  FOREIGN KEY (replacement_obligation_id, company_id) REFERENCES obligations(id, company_id)
);
CREATE INDEX posted_source_corrections_obligation_idx ON posted_source_corrections(obligation_id) WHERE obligation_id IS NOT NULL;
CREATE INDEX posted_source_corrections_bank_idx ON posted_source_corrections(company_id, bank_transaction_id) WHERE bank_transaction_id IS NOT NULL;
CREATE FUNCTION posted_source_corrections_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'the correction history is append-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER posted_source_corrections_append_only BEFORE UPDATE OR DELETE ON posted_source_corrections FOR EACH ROW EXECUTE FUNCTION posted_source_corrections_append_only();

CREATE TABLE obligation_offsets (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  payable_obligation_id    UUID        NOT NULL,
  receivable_obligation_id UUID        NOT NULL,
  amount                   NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  offset_date              DATE        NOT NULL,
  note                     TEXT        CHECK (note IS NULL OR char_length(note) <= 500),
  created_by               UUID        NOT NULL REFERENCES users(id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reversed_at              TIMESTAMPTZ,
  reversed_by              UUID        REFERENCES users(id),
  reversal_date            DATE,
  reversal_journal_id      UUID,
  reversal_reason          TEXT,
  UNIQUE (id, company_id),
  FOREIGN KEY (payable_obligation_id, company_id) REFERENCES obligations(id, company_id),
  FOREIGN KEY (receivable_obligation_id, company_id) REFERENCES obligations(id, company_id),
  FOREIGN KEY (reversal_journal_id, company_id) REFERENCES journal_entries(id, company_id),
  CONSTRAINT obligation_offsets_reversal_check CHECK (num_nonnulls(reversed_at, reversed_by, reversal_date, reversal_journal_id, reversal_reason) IN (0,5) AND (reversal_date IS NULL OR reversal_date >= offset_date))
);
CREATE INDEX obligation_offsets_payable_idx ON obligation_offsets(payable_obligation_id);
CREATE INDEX obligation_offsets_receivable_idx ON obligation_offsets(receivable_obligation_id);

-- Outstanding amount of an obligation. With a date: what counted on that date. Every reader computes original + obligation_adjustment_net() - settled, so this function also carries
--  * offsets of advances and credits (from their date until their reversal date);
--  * settlements that were corrected later: they still count between their own date and the date of the reversal;
--  * settlements entered again in a later month than their bank row: they count from their posting date.
CREATE OR REPLACE FUNCTION obligation_adjustment_net(p_obligation UUID, p_company UUID, p_as_of DATE DEFAULT NULL) RETURNS NUMERIC AS $$
  SELECT COALESCE((SELECT SUM(CASE a.adjustment_type WHEN 'debit' THEN a.total_amount ELSE a.excess_amount - a.total_amount END)
                     FROM obligations o JOIN invoice_adjustments a ON a.original_invoice_id = o.invoice_id AND a.company_id = o.company_id AND a.status = 'approved'
                    WHERE o.id = p_obligation AND o.company_id = p_company AND o.source_type = 'invoice' AND (p_as_of IS NULL OR a.adjustment_date <= p_as_of)), 0)
       - COALESCE((SELECT SUM(p.amount) FROM personal_payments p
                    WHERE p.obligation_id = p_obligation AND p.company_id = p_company AND p.status = 'approved' AND (p_as_of IS NULL OR p.accounting_date <= p_as_of)), 0)
       - COALESCE((SELECT SUM(f.amount) FROM obligation_offsets f WHERE (f.payable_obligation_id = p_obligation OR f.receivable_obligation_id = p_obligation) AND f.company_id = p_company
                    AND CASE WHEN p_as_of IS NULL THEN f.reversed_at IS NULL ELSE f.offset_date <= p_as_of AND (f.reversal_date IS NULL OR f.reversal_date > p_as_of) END), 0)
       - CASE WHEN p_as_of IS NULL THEN 0 ELSE COALESCE((SELECT SUM(c.amount) FROM posted_source_corrections c
                    WHERE c.obligation_id = p_obligation AND c.company_id = p_company AND c.source_type IN ('obligation_settlement','document_settlement') AND c.original_date <= p_as_of AND c.reversal_date > p_as_of), 0) END
       + CASE WHEN p_as_of IS NULL THEN 0 ELSE COALESCE((SELECT SUM(s.amount) FROM obligation_settlements s JOIN bank_transactions t ON t.id = s.bank_transaction_id AND t.company_id = s.company_id
                    WHERE s.obligation_id = p_obligation AND s.company_id = p_company AND s.posting_date > p_as_of AND t.transaction_date <= p_as_of), 0)
              + COALESCE((SELECT SUM(s.amount) FROM obligations o JOIN document_settlements s ON s.document_id = o.document_id AND s.company_id = o.company_id JOIN bank_transactions t ON t.id = s.bank_transaction_id AND t.company_id = s.company_id
                    WHERE o.id = p_obligation AND o.company_id = p_company AND o.source_type = 'document' AND s.posting_date > p_as_of AND t.transaction_date <= p_as_of), 0) END;
$$ LANGUAGE sql STABLE;

CREATE FUNCTION obligation_outstanding(p_obligation UUID, p_company UUID) RETURNS NUMERIC AS $$
  SELECT CASE WHEN o.is_cancelled THEN 0 ELSE o.original_amount + obligation_adjustment_net(o.id, o.company_id)
      - CASE WHEN o.source_type = 'document' THEN COALESCE((SELECT SUM(s.amount) FROM document_settlements s WHERE s.document_id = o.document_id AND s.company_id = o.company_id), 0)
             + COALESCE((SELECT SUM(p.amount) FROM custody_obligation_payments p WHERE p.obligation_id = o.id AND p.company_id = o.company_id AND p.reversed_at IS NULL), 0)
             ELSE COALESCE((SELECT SUM(s.amount) FROM obligation_settlements s WHERE s.obligation_id = o.id AND s.company_id = o.company_id), 0) END END
    FROM obligations o WHERE o.id = p_obligation AND o.company_id = p_company;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION document_obligation_peak_settled(p_obligation UUID, p_company UUID, p_from DATE, p_except UUID DEFAULT NULL) RETURNS NUMERIC AS $$
  WITH events AS (
    SELECT COALESCE(s.posting_date, t.transaction_date) AS on_date, s.amount FROM obligations o
      JOIN document_settlements s ON s.document_id=o.document_id AND s.company_id=o.company_id
      JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id
     WHERE o.id=p_obligation AND o.company_id=p_company AND o.source_type='document' AND s.id IS DISTINCT FROM p_except
    UNION ALL SELECT p.payment_date, p.amount FROM custody_obligation_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company
    UNION ALL SELECT p.reversal_date, -p.amount FROM custody_obligation_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company AND p.reversed_at IS NOT NULL
    UNION ALL SELECT p.accounting_date, p.amount FROM personal_payments p WHERE p.obligation_id=p_obligation AND p.company_id=p_company AND p.status='approved'
    UNION ALL SELECT f.offset_date, f.amount FROM obligation_offsets f WHERE (f.payable_obligation_id=p_obligation OR f.receivable_obligation_id=p_obligation) AND f.company_id=p_company AND f.reversed_at IS NULL
  ), dates AS (SELECT p_from AS on_date UNION SELECT on_date FROM events WHERE on_date>p_from)
  SELECT COALESCE(MAX((SELECT COALESCE(SUM(e.amount),0) FROM events e WHERE e.on_date<=d.on_date)),0) FROM dates d;
$$ LANGUAGE sql STABLE;

-- An offset joins a payable and a receivable of one counterparty, at least one of them an advance or credit balance, and never exceeds either. Only its reversal is written later.
CREATE FUNCTION obligation_offset_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p obligations%ROWTYPE; r obligations%ROWTYPE; old_j JSONB; new_j JSONB; rev TEXT[] := ARRAY['reversed_at','reversed_by','reversal_date','reversal_journal_id','reversal_reason'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'an offset is reversed, never deleted' USING ERRCODE = '23514';
  ELSIF TG_OP = 'UPDATE' THEN
    old_j := to_jsonb(OLD) - rev; new_j := to_jsonb(NEW) - rev;
    IF OLD.reversed_at IS NOT NULL OR NEW.reversed_at IS NULL OR old_j <> new_j OR NOT EXISTS (SELECT 1 FROM journal_entries x JOIN journal_entries j ON j.id = x.reversal_of_journal_id AND j.company_id = x.company_id
         WHERE x.id = NEW.reversal_journal_id AND x.company_id = NEW.company_id AND x.status = 'posted' AND x.accounting_date = NEW.reversal_date AND j.source_type = 'obligation_offset' AND j.source_id = NEW.id) THEN
      RAISE EXCEPTION 'only the reversal of an offset can be recorded' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.reversed_at IS NOT NULL THEN RAISE EXCEPTION 'an offset starts active' USING ERRCODE = '23514'; END IF;
  PERFORM 1 FROM obligations WHERE id IN (NEW.payable_obligation_id, NEW.receivable_obligation_id) AND company_id = NEW.company_id ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM obligations WHERE id = NEW.payable_obligation_id AND company_id = NEW.company_id;
  SELECT * INTO r FROM obligations WHERE id = NEW.receivable_obligation_id AND company_id = NEW.company_id;
  IF p.id IS NULL OR r.id IS NULL OR p.direction <> 'payable' OR r.direction <> 'receivable' OR p.counterparty_id <> r.counterparty_id OR p.is_cancelled OR r.is_cancelled
     OR p.verification_status <> 'confirmed' OR r.verification_status <> 'confirmed' OR p.id = r.advance_of_obligation_id OR r.id = p.advance_of_obligation_id
     OR NOT (p.source_type IN ('advance','credit_note') OR r.source_type IN ('advance','credit_note')) THEN
    RAISE EXCEPTION 'an offset needs an advance or credit and an open balance of the same counterparty' USING ERRCODE = '23514';
  END IF;
  IF NEW.offset_date < GREATEST(p.recognized_on, r.recognized_on) THEN RAISE EXCEPTION 'an offset cannot precede the balances it joins' USING ERRCODE = '23514'; END IF;
  IF NEW.amount > obligation_outstanding(p.id, p.company_id) OR NEW.amount > obligation_outstanding(r.id, r.company_id) THEN
    RAISE EXCEPTION 'the offset exceeds an outstanding balance' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER obligation_offsets_guard BEFORE INSERT OR UPDATE OR DELETE ON obligation_offsets FOR EACH ROW EXECUTE FUNCTION obligation_offset_guard();

-- Every settlement stays within what is outstanding, whatever the source of the obligation (072/093 checked invoices only).
CREATE OR REPLACE FUNCTION guard_invoice_obligation_adjusted_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ob RECORD; prior NUMERIC;
BEGIN
  SELECT original_amount, source_type INTO ob FROM obligations WHERE id = NEW.obligation_id AND company_id = NEW.company_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  SELECT COALESCE(SUM(amount), 0) INTO prior FROM obligation_settlements WHERE obligation_id = NEW.obligation_id AND company_id = NEW.company_id AND id <> NEW.id;
  IF prior + NEW.amount > ob.original_amount + obligation_adjustment_net(NEW.obligation_id, NEW.company_id) THEN
    RAISE EXCEPTION 'settlement exceeds the adjusted invoice amount' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END; $$;

-- A posted source stays immutable. Once its journal has a posted reversal, a settlement or custody entry may be removed, and an obligation may only become cancelled with its correction date.
CREATE OR REPLACE FUNCTION guard_posted_operational_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source_kind text := TG_ARGV[0]; row_j jsonb := to_jsonb(OLD); source_uuid uuid; source_company uuid := OLD.company_id; is_reversed boolean;
BEGIN
  source_uuid := CASE WHEN source_kind='obligation' THEN COALESCE((row_j->>'advance_of_obligation_id')::uuid, OLD.id) ELSE OLD.id END;
  IF source_kind='obligation' AND row_j->>'corrected_on' IS NOT NULL THEN RAISE EXCEPTION 'posted operational source is immutable' USING ERRCODE='23505'; END IF;
  SELECT EXISTS (SELECT 1 FROM journal_entries r WHERE r.company_id=j.company_id AND r.reversal_of_journal_id=j.id AND r.status='posted') INTO is_reversed
    FROM journal_entries j WHERE j.company_id=source_company AND j.source_type=source_kind AND j.source_id=source_uuid AND j.status='posted';
  IF NOT FOUND THEN RETURN COALESCE(NEW,OLD); END IF;
  IF is_reversed AND source_kind='obligation' AND TG_OP='UPDATE' AND NOT (row_j->>'is_cancelled')::boolean
     AND (to_jsonb(NEW)->>'is_cancelled')::boolean AND to_jsonb(NEW)->>'corrected_on' IS NOT NULL
     AND (row_j - ARRAY['is_cancelled','corrected_on','version','updated_at']) = (to_jsonb(NEW) - ARRAY['is_cancelled','corrected_on','version','updated_at']) THEN RETURN NEW; END IF;
  IF is_reversed AND source_kind<>'obligation' AND TG_OP='DELETE' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'posted operational source is immutable' USING ERRCODE='23505';
END; $$;

CREATE OR REPLACE FUNCTION guard_posted_custody_match() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.match_type IN ('custody_funding','custody_return') AND EXISTS(
    SELECT 1 FROM journal_entries j WHERE j.company_id=OLD.company_id AND j.source_type=OLD.match_type AND j.source_id=OLD.id AND j.status='posted'
      AND NOT (TG_OP='DELETE' AND EXISTS(
        SELECT 1 FROM journal_entries r WHERE r.company_id=j.company_id AND r.reversal_of_journal_id=j.id AND r.status='posted')))
  THEN RAISE EXCEPTION 'posted operational source is immutable' USING ERRCODE='23505'; END IF;
  RETURN COALESCE(NEW,OLD);
END; $$;

CREATE OR REPLACE FUNCTION journal_reversal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o journal_entries%ROWTYPE;
BEGIN
  IF NEW.reversal_of_journal_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO o FROM journal_entries WHERE id = NEW.reversal_of_journal_id AND company_id = NEW.company_id;
  IF NOT FOUND OR o.status <> 'posted' THEN RAISE EXCEPTION 'only a posted journal can be reversed' USING ERRCODE = '23514'; END IF;
  IF (o.source_type IS NOT NULL AND o.source_type NOT IN ('custody_return','custody_payment','custody_allocation','custody_funding','obligation','obligation_settlement','document_settlement','obligation_offset')) OR o.entry_type <> 'standard' THEN
    RAISE EXCEPTION 'only a posted manual journal can be reversed' USING ERRCODE = '23514';
  END IF;
  IF o.reversal_of_journal_id IS NOT NULL THEN RAISE EXCEPTION 'a reversal journal cannot be reversed' USING ERRCODE = '23514'; END IF;
  IF NEW.accounting_date < o.accounting_date THEN
    RAISE EXCEPTION 'reversal date cannot precede the original journal date' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- A reversed operational journal always leaves its record: the correction history, or the reversal of the offset.
CREATE FUNCTION journal_reversal_source_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind TEXT;
BEGIN
  SELECT source_type INTO kind FROM journal_entries WHERE id = NEW.reversal_of_journal_id AND company_id = NEW.company_id;
  IF kind IN ('custody_allocation','custody_funding','obligation','obligation_settlement','document_settlement')
     AND NOT EXISTS (SELECT 1 FROM posted_source_corrections c WHERE c.reversal_journal_id = NEW.id AND c.original_journal_id = NEW.reversal_of_journal_id) THEN
    RAISE EXCEPTION 'the reversal of an operational journal needs its correction record' USING ERRCODE = '23514';
  ELSIF kind = 'obligation_offset' AND NOT EXISTS (SELECT 1 FROM obligation_offsets f WHERE f.reversal_journal_id = NEW.id) THEN
    RAISE EXCEPTION 'the reversal of an offset journal needs its reversed offset' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_reversal_source_link AFTER INSERT ON journal_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.reversal_of_journal_id IS NOT NULL) EXECUTE FUNCTION journal_reversal_source_link();

-- guard_invoice_adjustment(): identical to 093 except that approval may also set excess_amount.
CREATE OR REPLACE FUNCTION guard_invoice_adjustment() RETURNS trigger AS $$
DECLARE
  meta_keys TEXT[] := ARRAY['updated_at','version'];
  approval_keys TEXT[] := ARRAY['status','approved_by_user_id','approved_at','fiscal_year_id','internal_number','excess_amount'];
  cancel_keys TEXT[] := ARRAY['status','cancelled_by_user_id','cancelled_at','cancellation_reason'];
  old_j JSONB; new_j JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'a note is registered as a draft' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN RETURN OLD; END IF;
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'only draft adjustments can be deleted' USING ERRCODE = '23514'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'approved' AND NEW.status = 'cancelled'
     AND current_setting('eqfal.adjustment_void', true) IS NOT DISTINCT FROM OLD.id::text
     AND (to_jsonb(OLD) - meta_keys - cancel_keys) = (to_jsonb(NEW) - meta_keys - cancel_keys) THEN
    RETURN NEW;
  END IF;
  IF OLD.status IN ('approved','cancelled') THEN
    RAISE EXCEPTION 'approved or cancelled adjustments are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.original_invoice_id <> OLD.original_invoice_id
     OR NEW.direction <> OLD.direction OR NEW.adjustment_type <> OLD.adjustment_type THEN
    RAISE EXCEPTION 'adjustment identity columns are immutable' USING ERRCODE = '23514';
  END IF;
  old_j := to_jsonb(OLD); new_j := to_jsonb(NEW);
  IF NEW.status = 'approved' AND (old_j - meta_keys - approval_keys) <> (new_j - meta_keys - approval_keys) THEN
    RAISE EXCEPTION 'approval cannot also alter the adjustment' USING ERRCODE = '23514';
  ELSIF NEW.status = 'cancelled' AND (old_j - meta_keys - cancel_keys) <> (new_j - meta_keys - cancel_keys) THEN
    RAISE EXCEPTION 'cancellation cannot also alter the adjustment' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
