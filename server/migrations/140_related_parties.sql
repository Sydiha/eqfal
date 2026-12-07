-- Migration 140: minimal related-party / intercompany framework (parent, subsidiary, sister, other; EQFAL companies or external entities).
-- Owner authorization 2026-12-07. Additive only. Rollback (only while empty): DROP the four tables and the functions/triggers below, DELETE the capabilities.
-- Principles (Owner policy):
--  * Each legal entity keeps its OWN records, approvals and journals. A relationship row grants NO access to the other company and posts NOTHING there.
--  * Accounting follows the documented substance of each transaction (loan, current account, investment, dividend). Accounts come only from the
--    accountant's mappings (never hardcoded); posting needs every mapping, a supporting reference and a user holding related_party.transaction.post.
--  * Reciprocal matching links two already-posted records, one per company, and needs reconcile permission in BOTH companies.

INSERT INTO capabilities (id) VALUES
  ('related_party.view'), ('related_party.manage'), ('related_party.transaction.create'),
  ('related_party.transaction.post'), ('related_party.transaction.reverse'), ('related_party.reconcile')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE related_parties (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name              TEXT        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  relationship_type TEXT        NOT NULL CHECK (relationship_type IN ('parent','subsidiary','sister','other')),
  -- Set only when the related entity is itself a company in EQFAL. It is an identifier for matching, never an access grant.
  linked_company_id UUID        REFERENCES companies(id) ON DELETE RESTRICT,
  is_active         BOOLEAN     NOT NULL DEFAULT TRUE,
  created_by        UUID        NOT NULL REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version           INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, company_id),
  CONSTRAINT related_parties_not_self CHECK (linked_company_id IS NULL OR linked_company_id <> company_id)
);
CREATE UNIQUE INDEX related_parties_linked_uidx ON related_parties (company_id, linked_company_id) WHERE linked_company_id IS NOT NULL;
CREATE UNIQUE INDEX related_parties_name_uidx ON related_parties (company_id, lower(btrim(name)));

CREATE TABLE related_party_account_mappings (
  company_id         UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  related_party_id   UUID        NOT NULL,
  mapping_key        TEXT        NOT NULL CHECK (mapping_key IN ('loan_receivable','loan_payable','current_receivable','current_payable','investment','dividend_income','distribution')),
  account_id         UUID        NOT NULL,
  updated_by_user_id UUID        NOT NULL REFERENCES users(id),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, related_party_id, mapping_key),
  FOREIGN KEY (related_party_id, company_id) REFERENCES related_parties(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, company_id) REFERENCES accounts(id, company_id) ON DELETE RESTRICT
);

CREATE TABLE related_party_transactions (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID          NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  related_party_id    UUID          NOT NULL,
  transaction_type    TEXT          NOT NULL CHECK (transaction_type IN (
    'loan_given','loan_repayment_received','loan_received','loan_repayment_paid',
    'current_paid','current_collected','current_received','current_repaid',
    'investment_contribution','investment_recovery','dividend_received','dividend_paid')),
  transaction_date    DATE          NOT NULL,
  amount              NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  channel             TEXT          NOT NULL CHECK (channel IN ('bank','cash')),
  bank_account_id     UUID,
  bank_transaction_id UUID,
  document_id         UUID,
  reference           TEXT          CHECK (reference IS NULL OR char_length(reference) <= 200),
  description         TEXT          CHECK (description IS NULL OR char_length(description) <= 1000),
  status              TEXT          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','reversed')),
  journal_entry_id    UUID,
  reversal_journal_id UUID,
  posted_by           UUID          REFERENCES users(id),
  posted_at           TIMESTAMPTZ,
  reversed_by         UUID          REFERENCES users(id),
  reversed_at         TIMESTAMPTZ,
  reversal_date       DATE,
  reversal_reason     TEXT          CHECK (reversal_reason IS NULL OR char_length(reversal_reason) BETWEEN 1 AND 500),
  created_by          UUID          NOT NULL REFERENCES users(id),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  version             INTEGER       NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (id, company_id),
  FOREIGN KEY (related_party_id, company_id) REFERENCES related_parties(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (bank_account_id, company_id) REFERENCES bank_accounts(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (bank_transaction_id, company_id) REFERENCES bank_transactions(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (document_id, company_id) REFERENCES documents(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (journal_entry_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (reversal_journal_id, company_id) REFERENCES journal_entries(id, company_id) ON DELETE RESTRICT,
  CONSTRAINT rpt_channel_check CHECK ((channel = 'bank' AND bank_account_id IS NOT NULL) OR (channel = 'cash' AND bank_account_id IS NULL AND bank_transaction_id IS NULL)),
  -- Every related-party transaction needs a supporting reference or document (also the key used for reciprocal matching).
  CONSTRAINT rpt_support_check CHECK (btrim(COALESCE(reference,'')) <> '' OR document_id IS NOT NULL),
  CONSTRAINT rpt_state_check CHECK (
    (status = 'draft' AND journal_entry_id IS NULL AND posted_by IS NULL AND posted_at IS NULL AND reversal_journal_id IS NULL
       AND reversed_by IS NULL AND reversed_at IS NULL AND reversal_date IS NULL AND reversal_reason IS NULL)
    OR (status = 'posted' AND journal_entry_id IS NOT NULL AND posted_by IS NOT NULL AND posted_at IS NOT NULL AND reversal_journal_id IS NULL
       AND reversed_by IS NULL AND reversed_at IS NULL AND reversal_date IS NULL AND reversal_reason IS NULL)
    OR (status = 'reversed' AND journal_entry_id IS NOT NULL AND posted_by IS NOT NULL AND posted_at IS NOT NULL AND reversal_journal_id IS NOT NULL
       AND reversed_by IS NOT NULL AND reversed_at IS NOT NULL AND reversal_date IS NOT NULL AND reversal_reason IS NOT NULL AND reversal_date >= transaction_date))
);
CREATE INDEX rpt_party_idx ON related_party_transactions (company_id, related_party_id, transaction_date, created_at);
CREATE UNIQUE INDEX rpt_journal_uidx ON related_party_transactions (journal_entry_id) WHERE journal_entry_id IS NOT NULL;
CREATE UNIQUE INDEX rpt_reversal_journal_uidx ON related_party_transactions (reversal_journal_id) WHERE reversal_journal_id IS NOT NULL;
CREATE UNIQUE INDEX rpt_bank_transaction_uidx ON related_party_transactions (bank_transaction_id) WHERE bank_transaction_id IS NOT NULL AND status IN ('draft','posted');

CREATE FUNCTION related_party_transaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' AND EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN
      RAISE EXCEPTION 'a posted or reversed related-party transaction cannot be deleted' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'reversed' THEN RAISE EXCEPTION 'a reversed related-party transaction is immutable' USING ERRCODE = '55000'; END IF;
  IF OLD.status = 'posted' THEN
    IF NEW.status <> 'reversed'
       OR (NEW.company_id, NEW.related_party_id, NEW.transaction_type, NEW.transaction_date, NEW.amount, NEW.channel, NEW.bank_account_id, NEW.bank_transaction_id,
           NEW.document_id, NEW.reference, NEW.description, NEW.journal_entry_id, NEW.posted_by, NEW.posted_at, NEW.created_by, NEW.created_at)
          IS DISTINCT FROM
          (OLD.company_id, OLD.related_party_id, OLD.transaction_type, OLD.transaction_date, OLD.amount, OLD.channel, OLD.bank_account_id, OLD.bank_transaction_id,
           OLD.document_id, OLD.reference, OLD.description, OLD.journal_entry_id, OLD.posted_by, OLD.posted_at, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'a posted related-party transaction is immutable; reverse it instead' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'reversed' THEN RAISE EXCEPTION 'a draft related-party transaction cannot be reversed' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER related_party_transaction_guard BEFORE UPDATE OR DELETE ON related_party_transactions FOR EACH ROW EXECUTE FUNCTION related_party_transaction_guard();

-- A bank row backs at most ONE accounting record across every workflow (same serialisation as 087: lock the bank row, then check).
CREATE FUNCTION related_party_bank_exclusivity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.bank_transaction_id IS NULL OR NEW.status NOT IN ('draft','posted') THEN RETURN NEW; END IF;
  PERFORM 1 FROM bank_transactions WHERE id = NEW.bank_transaction_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM bank_transaction_matches WHERE bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM document_settlements WHERE bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM obligation_settlements WHERE bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM partner_transactions WHERE bank_transaction_id = NEW.bank_transaction_id AND status IN ('draft','posted'))
     OR EXISTS (SELECT 1 FROM payroll_settlement_allocations WHERE company_id = NEW.company_id AND bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM employee_cost_payment_allocations WHERE company_id = NEW.company_id AND bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM personal_payment_reimbursements WHERE company_id = NEW.company_id AND bank_transaction_id = NEW.bank_transaction_id)
     OR EXISTS (SELECT 1 FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id
                 WHERE l.bank_transaction_id = NEW.bank_transaction_id AND l.company_id = NEW.company_id AND j.status IN ('draft','posted')) THEN
    RAISE EXCEPTION 'bank transaction already explained' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER related_party_bank_exclusivity BEFORE INSERT OR UPDATE OF bank_transaction_id, status ON related_party_transactions FOR EACH ROW EXECUTE FUNCTION related_party_bank_exclusivity();

-- Reverse direction: no other workflow may claim a bank row that a live related-party transaction already explains.
CREATE FUNCTION related_party_bank_claim_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM bank_transactions WHERE id = NEW.bank_transaction_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM related_party_transactions WHERE bank_transaction_id = NEW.bank_transaction_id AND status IN ('draft','posted')) THEN
    RAISE EXCEPTION 'bank transaction already explained by a related-party transaction' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rpt_claim_guard BEFORE INSERT OR UPDATE ON bank_transaction_matches FOR EACH ROW EXECUTE FUNCTION related_party_bank_claim_guard();
CREATE TRIGGER rpt_claim_guard BEFORE INSERT OR UPDATE ON document_settlements FOR EACH ROW EXECUTE FUNCTION related_party_bank_claim_guard();
CREATE TRIGGER rpt_claim_guard BEFORE INSERT OR UPDATE ON obligation_settlements FOR EACH ROW EXECUTE FUNCTION related_party_bank_claim_guard();
CREATE TRIGGER rpt_claim_guard BEFORE INSERT OR UPDATE ON payroll_settlement_allocations FOR EACH ROW EXECUTE FUNCTION related_party_bank_claim_guard();
CREATE TRIGGER rpt_claim_guard BEFORE INSERT OR UPDATE ON employee_cost_payment_allocations FOR EACH ROW EXECUTE FUNCTION related_party_bank_claim_guard();
CREATE TRIGGER rpt_claim_guard BEFORE INSERT OR UPDATE ON personal_payment_reimbursements FOR EACH ROW EXECUTE FUNCTION related_party_bank_claim_guard();
CREATE TRIGGER rpt_claim_guard BEFORE INSERT OR UPDATE ON partner_transactions FOR EACH ROW WHEN (NEW.bank_transaction_id IS NOT NULL AND NEW.status IN ('draft','posted')) EXECUTE FUNCTION related_party_bank_claim_guard();

-- A manual journal may not be posted against a bank row that a live related-party transaction explains.
CREATE FUNCTION related_party_manual_journal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM journal_lines l JOIN related_party_transactions r ON r.company_id=l.company_id AND r.bank_transaction_id=l.bank_transaction_id AND r.status IN ('draft','posted')
              WHERE l.company_id=NEW.company_id AND l.journal_entry_id=NEW.id AND l.bank_transaction_id IS NOT NULL) THEN
    RAISE EXCEPTION 'bank transaction already explained by a related-party transaction' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER related_party_manual_journal_guard BEFORE UPDATE OF status ON journal_entries
  FOR EACH ROW WHEN (NEW.status='posted' AND OLD.status IS DISTINCT FROM 'posted') EXECUTE FUNCTION related_party_manual_journal_guard();

-- Reciprocal links. One row per company per transaction: each entity records the match in its OWN books; neither row is a posting.
CREATE TABLE related_party_links (
  id                          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                  UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  transaction_id              UUID        NOT NULL,
  counterpart_company_id      UUID        NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  counterpart_transaction_id  UUID        NOT NULL,
  linked_by                   UUID        NOT NULL REFERENCES users(id),
  linked_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (transaction_id, company_id) REFERENCES related_party_transactions(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (counterpart_transaction_id, counterpart_company_id) REFERENCES related_party_transactions(id, company_id) ON DELETE RESTRICT,
  CONSTRAINT rpl_distinct_companies CHECK (company_id <> counterpart_company_id)
);
CREATE UNIQUE INDEX rpl_transaction_uidx ON related_party_links (company_id, transaction_id);
CREATE UNIQUE INDEX rpl_counterpart_uidx ON related_party_links (counterpart_company_id, counterpart_transaction_id);
-- Links are evidence: immutable once written (a reversed transaction keeps its historical link visible).
CREATE FUNCTION related_party_link_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'related-party links are immutable' USING ERRCODE = '55000'; END $$;
CREATE TRIGGER related_party_link_immutable BEFORE UPDATE ON related_party_links FOR EACH ROW EXECUTE FUNCTION related_party_link_immutable();

ALTER TABLE bank_transaction_classifications ADD COLUMN related_party_id UUID;
ALTER TABLE bank_transaction_classifications ADD CONSTRAINT btc_related_party_fk FOREIGN KEY (related_party_id, company_id) REFERENCES related_parties(id, company_id) ON DELETE RESTRICT;
