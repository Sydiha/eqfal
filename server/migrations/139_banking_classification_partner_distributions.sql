-- Migration 139: bank transaction classifications (metadata only) + partner capital reductions and dividends.
-- Owner authorization 2026-12-07. Additive and backward compatible: no existing row, column or workflow is changed.
-- A classification NEVER drives accounting: it is a label that groups and filters bank rows. Accounting happens only through the existing
-- reviewed workflows (settlement, partner transaction, related-party transaction, accountant-posted manual journal bound to the bank row).
-- Rollback (only while no new-type row exists): DROP TABLE bank_transaction_classifications; restore the three CHECK constraints below
-- to their 087/106 definitions.

-- 1. Manual bank rows may now be entered for cash movements, transfers and bank charges. They have NO automatic accounting:
--    they resolve only through a posted manual journal bound to the row (migration 121) or a partner/related-party link.
ALTER TABLE bank_transactions DROP CONSTRAINT bank_transactions_manual_category_check;
ALTER TABLE bank_transactions ADD CONSTRAINT bank_transactions_manual_category_check CHECK (
  source_kind = 'import' OR (
    amount <> 0 AND (
      (manual_category IN ('customer_receipt','cash_deposit','incoming_transfer') AND amount > 0)
      OR (manual_category IN ('supplier_payment','government_payment','cash_withdrawal','outgoing_transfer','bank_fees') AND amount < 0)
      OR manual_category IN ('other','inter_account_transfer')
    )
  )
);

-- 2. One classification per bank transaction (duplicates impossible). company/bank row ownership by composite FK.
CREATE TABLE bank_transaction_classifications (
  company_id          UUID        NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  bank_transaction_id UUID        NOT NULL,
  classification      TEXT        NOT NULL CHECK (classification IN (
    'employee_salary','employee_advance','employee_bonus','employee_recovery',
    'custody_disbursement','custody_recovery',
    'partner_funding','partner_withdrawal','partner_repayment','capital_contribution','capital_reduction','dividend_payment','dividend_receipt',
    'related_party_transfer_in','related_party_transfer_out','intercompany_financing_given','intercompany_financing_received',
    'intercompany_repayment_received','intercompany_repayment_paid',
    'investment_funding','investment_recovery','investment_return','loan_receipt','loan_repayment',
    'zakat_tax','government_fee','bank_charge','internal_transfer','cash_deposit','cash_withdrawal',
    'operational_receipt','operational_payment')),
  partner_id          UUID,
  note                TEXT        CHECK (note IS NULL OR char_length(note) <= 500),
  classified_by       UUID        NOT NULL REFERENCES users(id),
  classified_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version             INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (company_id, bank_transaction_id),
  FOREIGN KEY (bank_transaction_id, company_id) REFERENCES bank_transactions(id, company_id) ON DELETE RESTRICT,
  FOREIGN KEY (partner_id, company_id) REFERENCES partners(id, company_id) ON DELETE RESTRICT
);
CREATE INDEX bank_transaction_classifications_kind_idx ON bank_transaction_classifications (company_id, classification);

-- 3. Partner capital reduction, dividend declaration and dividend payment (extends migration 087; same lifecycle, guards and exclusivity).
ALTER TABLE partner_transactions DROP CONSTRAINT partner_transactions_transaction_type_check;
ALTER TABLE partner_transactions ADD CONSTRAINT partner_transactions_transaction_type_check CHECK (transaction_type IN (
  'capital_contribution','current_deposit','current_withdrawal','loan_received','loan_repayment','capital_reduction','dividend_declaration','dividend_payment'));
ALTER TABLE partner_transactions DROP CONSTRAINT partner_transactions_channel_check;
ALTER TABLE partner_transactions ADD CONSTRAINT partner_transactions_channel_check CHECK (channel IN ('bank','cash','none'));
ALTER TABLE partner_transactions DROP CONSTRAINT partner_tx_channel_check;
ALTER TABLE partner_transactions ADD CONSTRAINT partner_tx_channel_check CHECK (
  (channel = 'bank' AND bank_account_id IS NOT NULL)
  OR (channel = 'cash' AND bank_account_id IS NULL AND bank_transaction_id IS NULL)
  OR (channel = 'none' AND bank_account_id IS NULL AND bank_transaction_id IS NULL));
-- A declaration is the only no-cash type and every other type moves cash.
ALTER TABLE partner_transactions ADD CONSTRAINT partner_tx_no_cash_type_check CHECK ((transaction_type = 'dividend_declaration') = (channel = 'none'));
-- Capital reductions and dividends need a supporting reference or document (resolution / approval number).
ALTER TABLE partner_transactions ADD CONSTRAINT partner_tx_support_reference_check CHECK (
  transaction_type NOT IN ('capital_reduction','dividend_declaration','dividend_payment')
  OR btrim(COALESCE(reference,'')) <> '' OR document_id IS NOT NULL);

ALTER TABLE partner_account_mappings DROP CONSTRAINT partner_account_mappings_mapping_key_check;
ALTER TABLE partner_account_mappings ADD CONSTRAINT partner_account_mappings_mapping_key_check CHECK (mapping_key IN ('capital','current','loan','distribution','dividend_payable'));
