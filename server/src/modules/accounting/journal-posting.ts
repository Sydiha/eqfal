import { bonusAdjustmentIsExact, bonusRecognitionIsExact } from '../employee-costs/bonus-recognition';
import { PoolClient } from 'pg';
import { payrollJournalIsExact } from '../payroll/payroll-journal-verification';
import { payrollRecoveryCorrectionJournalIsExact } from '../payroll/payroll-recovery-correction-verification';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { assertCustodyJournalControls } from './custody-posting';
import { assertEmployeeAdvanceJournal } from './employee-advance-posting';
import { RecognitionJournalBlockedError, verifyManualObligationRecognitionJournal } from './obligation-recognition-posting';
import { SettlementJournalBlockedError, verifyObligationSettlementJournal } from './obligation-settlement-posting';
import { isOperationalSourceType, operationalSourceQuery, OperationalSource, JournalOperationalSourceType } from './operational-sources';
import { depreciationAdjustmentIsExact, DisposalJournalBlockedError, verifyAssetDisposalJournal } from './asset-disposal-posting';
import { assertVatPosting, enforceVatRecognition } from './vat-recognition';
import { vatCorrectionIsExact } from '../vat/vat-correction-posting';
import { assertDocumentRecognitionControl, assertSettlementControl } from './settlement-control';
import { invoiceVatRecognitionIsExact } from '../vat/vat-invoice';
import { invoiceAssetLinesAreExact } from '../invoices/purchase-lines';
import { invoiceAdjustmentJournalIsExact } from '../vat/vat-invoice-adjustment';
import { JournalPostingValidationError, JournalPostingNotFoundError, JournalPostingConflictError, OpeningBalanceJournalBlockedError, LedgerSourceAuthorityBlockedError, OPENING_BALANCE_MANUAL_CODE, OPENING_BALANCE_CONTEXT_CODE, CARRYFORWARD_RECONCILIATION_CODE } from './journal-posting-errors';
import { verifyCarryforwardReview } from '../fiscal-years/fiscal-year-carryforward';
import { assertLedgerSourceAuthority, assertFiscalYearNotInCutoverPath, assertCutoverPostingContext } from './ledger-source-authority';
import { assertFiscalYearOpen, FiscalYearClosedError } from './fiscal-year-posting.guard';
import { partnerJournalIsExact, partnerReversalJournalIsExact } from './partner-transaction-posting';
import { relatedPartyJournalIsExact, relatedPartyReversalJournalIsExact } from './related-party-posting';
import { isPersonalPaymentSourceType, personalPaymentJournalIsExact, personalReimbursementJournalIsExact, resolveBankLedgerAccount } from './personal-payment-posting';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';

export { JournalPostingValidationError, JournalPostingNotFoundError, JournalPostingConflictError, OpeningBalanceJournalBlockedError, LedgerSourceAuthorityBlockedError };
export { FiscalYearClosedError };

type Journal = {
  id: string;
  company_id: string;
  fiscal_year_id: string;
  accounting_date: string;
  description: string;
  reference: string | null;
  source_type: string | null;
  source_id: string | null;
  entry_type: 'standard' | 'opening_balance' | 'cutover_balance';
  status: 'draft' | 'posted' | 'voided';
  created_by: string;
  posted_by: string | null;
  posted_at: Date | null;
  created_at: Date;
  updated_at: Date;
  reversal_of_journal_id?: string | null;
};

async function source(companyId: string, type: string, id: string, client: PoolClient) {
  if (type !== 'periodic_adjustment' && type !== 'partner_transaction' && type !== 'partner_transaction_reversal' && type !== 'related_party_transaction' && type !== 'related_party_transaction_reversal' && !isPersonalPaymentSourceType(type) && !isOperationalSourceType(type)) {
    throw new JournalPostingValidationError('Unsupported operational source type');
  }
  const row = (
    await client.query<OperationalSource>(operationalSourceQuery(type as JournalOperationalSourceType), [id, companyId])
  ).rows[0];
  if (!row) throw new JournalPostingNotFoundError();
  return row;
}

/**
 * In-process only (never derived from a request): the opening-balance review that is approving this journal. An
 * `opening_balance` journal is postable only when this review is verified inside the posting transaction.
 */
export type InternalPostingContext = { openingBalanceReviewId?: string; cutoverAuthorityId?: string; payrollDraftId?: string; payrollSettlementId?: string; payrollRecoveryCorrectionId?: string; bonusRecognitionId?: string; bonusAdjustmentId?: string; obligationOffsetId?: string; depreciationAdjustmentId?: string; vatCorrectionId?: string };

async function assertOpeningBalanceReviewContext(
  client: PoolClient,
  companyId: string,
  journal: Pick<Journal, 'id' | 'fiscal_year_id'>,
  reviewId: string | undefined,
): Promise<void> {
  const blocked = (message: string, code = OPENING_BALANCE_CONTEXT_CODE) => new OpeningBalanceJournalBlockedError(code, message);
  if (!reviewId) {
    throw blocked('Opening balance journals can only be posted by the approved opening balance review workflow', OPENING_BALANCE_MANUAL_CODE);
  }
  const review = (
    await client.query<{ fiscal_year_id: string; status: string; journal_entry_id: string | null }>(
      'SELECT fiscal_year_id,status,journal_entry_id FROM opening_balance_reviews WHERE id=$1 AND company_id=$2 FOR UPDATE',
      [reviewId, companyId],
    )
  ).rows[0];
  if (!review || review.fiscal_year_id !== journal.fiscal_year_id) throw blocked('Opening balance review does not match the journal');
  if (review.status !== 'in_review' || review.journal_entry_id) throw blocked('Opening balance review is not awaiting approval');
  const duplicate = await client.query(
    "SELECT 1 FROM journal_entries WHERE company_id=$1 AND fiscal_year_id=$2 AND entry_type='opening_balance' AND status='posted' AND id<>$3 LIMIT 1",
    [companyId, journal.fiscal_year_id, journal.id],
  );
  if (duplicate.rowCount) throw blocked('A posted opening balance journal already exists for this fiscal year');
  // Path exclusivity: a fiscal year governed by an active external-reference range follows the cut-over path, never the opening path.
  await assertFiscalYearNotInCutoverPath(client, companyId, journal.fiscal_year_id);
  // B1: a carry-forward review is posted only when it equals the originating year's closing position exactly. Every opening-balance
  // journal reaches the ledger through this function, so no other approval or posting path can skip it. Mismatches are never corrected.
  const carry = await verifyCarryforwardReview(client, companyId, reviewId, journal.id);
  if (carry) {
    throw new OpeningBalanceJournalBlockedError(CARRYFORWARD_RECONCILIATION_CODE,
      `Carry-forward opening balance does not reconcile with the closing balances of the originating fiscal year (${carry.reason})`, carry.mismatches);
  }
}

/**
 * D2 / R9: a document-settlement journal must move the bank ledger account that is linked to the settlement's bank account on the transaction date,
 * in the bank transaction's direction (receipt = net debit, payment = net credit), by exactly the allocation amount. Each allocation of a bank
 * transaction is checked on its own, so the allocations of one bank row together move the bank account by the bank amount. Already posted journals
 * are never re-checked.
 */
async function assertDocumentSettlementBankLine(client: PoolClient, companyId: string, journalId: string, source: OperationalSource): Promise<void> {
  const bankAccountId = source.context?.['bank_account_id'];
  const bankAmount = source.context?.['bank_amount'];
  if (typeof bankAccountId !== 'string' || typeof bankAmount !== 'string') {
    throw new JournalPostingValidationError('Settlement bank account cannot be determined');
  }
  const ledgerAccountId = await resolveBankLedgerAccount(client, companyId, bankAccountId, source.accounting_date, true);
  if (!ledgerAccountId) {
    throw new JournalPostingValidationError('Settlement bank account is not linked to an active bank ledger account on the transaction date');
  }
  const row = (await client.query<{ ok: boolean }>(
    `SELECT COALESCE(SUM(debit-credit),0)::numeric(18,2) = (CASE WHEN $4::numeric < 0 THEN -1 ELSE 1 END * $5::numeric)::numeric(18,2) ok
       FROM journal_lines WHERE journal_entry_id=$1 AND company_id=$2 AND account_id=$3`,
    [journalId, companyId, ledgerAccountId, bankAmount, source.amount],
  )).rows[0];
  if (row?.ok !== true) {
    throw new JournalPostingValidationError('Settlement journal must debit (receipt) or credit (payment) the linked bank ledger account by the settlement amount');
  }
}

/** An offset moves one amount from the payable account of one balance to the receivable account of the other, on the date of the offset. */
async function obligationOffsetIsExact(client: PoolClient, companyId: string, journalId: string, offsetId: string): Promise<boolean> {
  return (await client.query<{ ok: boolean }>(
    `SELECT COUNT(*)=2 AND BOOL_AND(j.accounting_date=f.offset_date) AND COUNT(*) FILTER (WHERE l.debit=f.amount AND l.credit=0 AND a.account_type='liability')=1 AND COUNT(*) FILTER (WHERE l.credit=f.amount AND l.debit=0 AND a.account_type='asset')=1 ok
       FROM obligation_offsets f JOIN journal_entries j ON j.id=$2 AND j.company_id=f.company_id JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
      WHERE f.id=$3 AND f.company_id=$1`, [companyId, journalId, offsetId])).rows[0]?.ok === true;
}

/** G-07: the other side of a settlement is the recognised receivable or payable. A split across opening-balance accounts is the accountant's choice, so it is recorded. */
async function assertRecognisedControl(client: PoolClient, companyId: string, actor: string, journal: Journal, source: OperationalSource, audit: AuditLogRepository): Promise<void> {
  const kind = journal.source_type as 'obligation_settlement' | 'document_settlement';
  try {
    const control = await assertSettlementControl(client, companyId, journal.id, kind, journal.source_id!, { accountId: String(source.context['bank_account_id']), date: source.accounting_date });
    if (control && (control.split || control.basis !== 'recognition')) {
      await audit.logEvent({ company_id: companyId, actor_user_id: actor, action: `${kind}.control_account`, entity_type: kind, entity_id: journal.source_id!, before_data: null,
        after_data: { journal_entry_id: journal.id, basis: control.basis, control_account_ids: control.accounts } }, client);
    }
  } catch (error) { if (error instanceof SettlementJournalBlockedError) throw new JournalPostingValidationError(`${error.message} [${error.code}]`); throw error; }
}

/**
 * Canonical journal-posting contract.
 * Caller owns the surrounding transaction. This lets workflows such as
 * Opening Balance Review post a journal atomically with their own state change
 * without creating a second, weaker posting path.
 */
export async function postJournalInTransaction(
  client: PoolClient,
  companyId: string,
  actor: string,
  id: string,
  internal: InternalPostingContext = {},
): Promise<Journal> {
  const audit = new AuditLogRepository();
  const journal = (
    await client.query<Journal>(
      'SELECT *,accounting_date::text FROM journal_entries WHERE id=$1 AND company_id=$2 FOR UPDATE',
      [id, companyId],
    )
  ).rows[0];
  if (!journal) throw new JournalPostingNotFoundError();
  if (journal.status === 'voided') throw new JournalPostingConflictError('Journal is voided and cannot be posted');
  if (journal.status !== 'draft') throw new JournalPostingConflictError('Journal is already posted');

  const year = await assertFiscalYearOpen(companyId, journal.fiscal_year_id, journal.accounting_date, client);
  if (journal.entry_type === 'opening_balance' && journal.accounting_date !== year.start_date) {
    throw new JournalPostingValidationError('Opening balance date must equal fiscal year start');
  }
  if (journal.entry_type === 'opening_balance') {
    await assertOpeningBalanceReviewContext(client, companyId, journal, internal.openingBalanceReviewId);
  }

  if (journal.entry_type === 'cutover_balance') {
    // In-process only (the DRAFT range being activated). Posted before the range turns active, so the active-range block never applies to it.
    await assertCutoverPostingContext(client, companyId, journal, internal.cutoverAuthorityId);
  }

  if (journal.entry_type === 'standard' && !journal.source_type && !journal.source_id) {
    const today = (
      await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text AS today`)
    ).rows[0]!.today;
    if (journal.accounting_date > today) {
      throw new JournalPostingValidationError('Manual journal accounting date is in the future');
    }
  }

  await assertAccountingDateWritable(companyId, journal.accounting_date, client);
  // Runs after the month lock above so a concurrent authority change is strictly ordered with this posting (no new lock).
  await assertLedgerSourceAuthority(client, companyId, journal.accounting_date);

  const summary = (
    await client.query<{ count: string; debit: string; credit: string; active: string }>(
      `SELECT COUNT(*)::text count,
              COALESCE(SUM(l.debit),0)::text debit,
              COALESCE(SUM(l.credit),0)::text credit,
              COUNT(*) FILTER(WHERE a.is_active)::text active
       FROM journal_lines l
       JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
       WHERE l.journal_entry_id=$1 AND l.company_id=$2`,
      [id, companyId],
    )
  ).rows[0]!;

  if (Number(summary.count) < 2) throw new JournalPostingValidationError('A posted journal requires at least two lines');
  if (summary.count !== summary.active) throw new JournalPostingValidationError('Inactive accounts cannot receive postings');
  if (summary.debit !== summary.credit) throw new JournalPostingValidationError('Journal is not balanced');

  if (journal.source_type === 'payroll') {
    if (!internal.payrollDraftId || journal.source_id !== internal.payrollDraftId || journal.entry_type !== 'standard' || !(await payrollJournalIsExact(client,companyId,id,internal.payrollDraftId))) {
      throw new JournalPostingValidationError('Payroll journals can only be posted by the payroll workflow');
    }
  } else if (journal.source_type === 'payroll_settlement') {
    if (!internal.payrollSettlementId || internal.payrollSettlementId !== journal.source_id || journal.entry_type !== 'standard') {
      throw new JournalPostingValidationError('Payroll settlement journals can only be posted by the settlement workflow');
    }
    const valid = (await client.query<{valid:boolean}>(`SELECT EXISTS (
      SELECT 1 FROM payroll_settlement_allocations p
      JOIN journal_lines original ON original.id=p.liability_line_id AND original.company_id=p.company_id
      JOIN bank_transactions t ON t.id=p.bank_transaction_id AND t.company_id=p.company_id
      JOIN bank_account_ledger_links b ON b.company_id=t.company_id AND b.bank_account_id=t.bank_account_id
        AND b.valid_from<=t.transaction_date AND (b.valid_to IS NULL OR b.valid_to>=t.transaction_date)
      WHERE p.id=$3 AND p.company_id=$1 AND p.journal_entry_id=$2 AND COALESCE(p.posting_date,t.transaction_date)=$4::date
        AND b.account_id<>original.account_id
        AND (SELECT COUNT(*) FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=$2)=2
        AND EXISTS(SELECT 1 FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=$2 AND l.account_id=original.account_id AND l.debit=p.amount AND l.credit=0)
        AND EXISTS(SELECT 1 FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=$2 AND l.account_id=b.account_id AND l.credit=p.amount AND l.debit=0)
    ) valid`,[companyId,id,internal.payrollSettlementId,journal.accounting_date])).rows[0]?.valid;
    if (!valid) throw new JournalPostingValidationError('Payroll settlement journal does not match its allocation');
  } else if (journal.source_type === 'payroll_recovery_correction') {
    if(!internal.payrollRecoveryCorrectionId||internal.payrollRecoveryCorrectionId!==journal.source_id||journal.entry_type!=='standard'||!(await payrollRecoveryCorrectionJournalIsExact(client,companyId,id,internal.payrollRecoveryCorrectionId))){
      throw new JournalPostingValidationError('Payroll recovery correction journals can only be posted by the correction workflow');
    }
  } else if (journal.source_type === 'employee_bonus_recognition') {
    if (!internal.bonusRecognitionId || internal.bonusRecognitionId !== journal.source_id ||
        journal.entry_type !== 'standard' ||
        !(await bonusRecognitionIsExact(client, companyId, id, internal.bonusRecognitionId))) {
      throw new JournalPostingValidationError('Bonus recognition journal does not match its verified entitlement');
    }
  } else if (journal.source_type === 'employee_bonus_adjustment') {
    if (!internal.bonusAdjustmentId || internal.bonusAdjustmentId !== journal.source_id ||
        journal.entry_type !== 'standard' ||
        !(await bonusAdjustmentIsExact(client, companyId, id, internal.bonusAdjustmentId))) {
      throw new JournalPostingValidationError('Bonus adjustment journal does not match its balance entry');
    }
  } else if (journal.source_type === 'asset_depreciation_adjustment') {
    if (!internal.depreciationAdjustmentId || internal.depreciationAdjustmentId !== journal.source_id || journal.entry_type !== 'standard' ||
        !(await depreciationAdjustmentIsExact(client, companyId, id, internal.depreciationAdjustmentId))) {
      throw new JournalPostingValidationError('Depreciation corrections can only be posted by the fixed assets workflow');
    }
  } else if (journal.source_type === 'obligation_offset') {
    if (!internal.obligationOffsetId || internal.obligationOffsetId !== journal.source_id || journal.entry_type !== 'standard' || !(await obligationOffsetIsExact(client, companyId, id, internal.obligationOffsetId))) {
      throw new JournalPostingValidationError('Offset journals can only be posted by the offset workflow');
    }
  } else if (journal.source_type === 'vat_correction') {
    if (!internal.vatCorrectionId || internal.vatCorrectionId !== journal.source_id || journal.entry_type !== 'standard' || !(await vatCorrectionIsExact(client, companyId, id, internal.vatCorrectionId))) {
      throw new JournalPostingValidationError('VAT correction journals can only be posted by the VAT correction workflow');
    }
  } else if (journal.source_type && journal.source_id) {
    const operationalSource = await source(companyId, journal.source_type, journal.source_id, client);
    if (journal.accounting_date !== operationalSource.accounting_date) {
      throw new JournalPostingValidationError('Operational source date changed');
    }
    const amount = (
      await client.query<{ matches: boolean }>(
        'SELECT $1::numeric(18,2)=$2::numeric(18,2) matches',
        [summary.debit, operationalSource.amount],
      )
    ).rows[0]!.matches;
    if (!amount) throw new JournalPostingValidationError('Journal total must match the operational source amount');

    // Invoice VAT (V1 sales, V2 purchases). A journal that carries invoice VAT is postable only when it matches the immutable reviewed
    // VAT snapshot exactly (one VAT line per standard-rate group: VAT_OUTPUT liability credit for sales, VAT_INPUT asset debit for
    // purchases; no tolerance). A purchase approved before V2 has no snapshot: it stays postable only when it carries no VAT.
    const invoiceId = journal.source_type === 'obligation' ? operationalSource.context?.invoice_id : undefined;
    if (typeof invoiceId === 'string') {
      const row = (await client.query<{ direction: string; reviewed: boolean }>(
        'SELECT i.direction, EXISTS (SELECT 1 FROM invoice_vat_reviews r WHERE r.invoice_id=i.id AND r.company_id=i.company_id) reviewed FROM invoices i WHERE i.id=$1 AND i.company_id=$2', [invoiceId, companyId])).rows[0];
      if (row?.direction === 'sales' || row?.reviewed) {
        if (!(await invoiceVatRecognitionIsExact(client, companyId, id, invoiceId))) {
          throw new JournalPostingConflictError('Invoice VAT recognition does not match the reviewed VAT snapshot; this journal cannot be posted');
        }
        if (!(await invoiceAssetLinesAreExact(client, companyId, id, invoiceId))) {
          throw new JournalPostingConflictError('The entry must carry the cost of the asset lines of this invoice on their fixed asset accounts; this journal cannot be posted');
        }
      } else if (Number(operationalSource.context?.invoice_vat_amount ?? 0) > 0) {
        throw new JournalPostingConflictError('Purchase invoice VAT has no reviewed VAT snapshot; this journal cannot be posted');
      }
    }

    // Manual / government obligation recognition: exact two-line contract (amount, direction, control account type), no free-form lines.
    if (journal.source_type === 'obligation' && ['manual', 'advance', 'credit_note'].includes(String(operationalSource.context?.obligation_source_type))) {
      try { await verifyManualObligationRecognitionJournal(client, companyId, id, operationalSource.context?.direction, operationalSource.amount); }
      catch (error) { if (error instanceof RecognitionJournalBlockedError) throw new JournalPostingValidationError(`${error.message} [${error.code}]`); throw error; }
    }

    if (journal.source_type === 'obligation' && operationalSource.context?.obligation_source_type === 'document') {
      try { await assertDocumentRecognitionControl(client, companyId, id, operationalSource.context?.direction); }
      catch (error) { if (error instanceof SettlementJournalBlockedError) throw new JournalPostingValidationError(`${error.message} [${error.code}]`); throw error; }
    }

    // Externally issued credit/debit note (F4): its VAT lines must match the approved note exactly (same rule as invoice VAT, mirrored for credit notes).
    if (journal.source_type === 'invoice_adjustment' && !(await invoiceAdjustmentJournalIsExact(client, companyId, id, journal.source_id))) {
      throw new JournalPostingConflictError('Credit/debit note VAT recognition does not match the approved note; this journal cannot be posted');
    }

    if (journal.source_type === 'asset_depreciation') {
      const mapped = (
        await client.query<{ valid: boolean }>(
          `SELECT COUNT(*)=2 AND BOOL_AND(
             (l.account_id=$2 AND l.debit=$4::numeric AND l.credit=0)
             OR (l.account_id=$3 AND l.credit=$4::numeric AND l.debit=0)
           ) valid
           FROM journal_lines l
           WHERE l.journal_entry_id=$1 AND l.company_id=$5`,
          [
            id,
            operationalSource.context.depreciation_expense_account_id,
            operationalSource.context.accumulated_depreciation_account_id,
            operationalSource.amount,
            companyId,
          ],
        )
      ).rows[0]?.valid;
      if (!mapped) {
        throw new JournalPostingValidationError(
          'Depreciation journal must use the configured expense and accumulated depreciation accounts',
        );
      }
    }

    // G-02: whatever screen created it, a disposal journal is exactly the derecognition of that asset, against proceeds its own source recognised.
    if (journal.source_type === 'asset_disposal') {
      try { await verifyAssetDisposalJournal(client, companyId, id, journal.source_id); }
      catch (error) { if (error instanceof DisposalJournalBlockedError) throw new JournalPostingValidationError(`${error.message} [${error.code}]`); throw error; }
    }

    if (journal.source_type === 'periodic_adjustment') {
      const adjustmentType = String(operationalSource.context.adjustment_type ?? '');
      const expense = adjustmentType === 'accrued_expense' || adjustmentType === 'prepaid_expense';
      const debitAccount = expense
        ? operationalSource.context.pnl_account_id
        : operationalSource.context.balance_account_id;
      const creditAccount = expense
        ? operationalSource.context.balance_account_id
        : operationalSource.context.pnl_account_id;
      const mapped = (
        await client.query<{ valid: boolean }>(
          `SELECT COUNT(*)=2 AND BOOL_AND(
             (l.account_id=$2 AND l.debit=$4::numeric AND l.credit=0)
             OR (l.account_id=$3 AND l.credit=$4::numeric AND l.debit=0)
           ) valid
           FROM journal_lines l
           WHERE l.journal_entry_id=$1 AND l.company_id=$5`,
          [id, debitAccount, creditAccount, operationalSource.amount, companyId],
        )
      ).rows[0]?.valid;
      if (!mapped) {
        throw new JournalPostingValidationError(
          'Periodic adjustment journal must use the configured balance-sheet and P&L accounts',
        );
      }
    }

    if (journal.source_type === 'document_settlement') {
      await assertDocumentSettlementBankLine(client, companyId, id, operationalSource);
      await assertRecognisedControl(client, companyId, actor, journal, operationalSource, audit);
    }

    if (journal.source_type === 'obligation_settlement') {
      // Same bank-line contract as a document settlement (linked bank ledger account, direction, exact amount) for every obligation settlement; an invoice
      // settlement that can be prefilled must additionally be exactly its two-line plan (payable/receivable control account against the bank ledger account).
      await assertDocumentSettlementBankLine(client, companyId, id, operationalSource);
      let exact: 'exact' | 'manual_exception';
      try { exact = await verifyObligationSettlementJournal(client, companyId, id, journal.source_id!); }
      catch (error) { if (error instanceof SettlementJournalBlockedError) throw new JournalPostingValidationError(`${error.message} [${error.code}]`); throw error; }
      if (exact === 'manual_exception') await assertRecognisedControl(client, companyId, actor, journal, operationalSource, audit);
    }

    await assertCustodyJournalControls(client, companyId, id, operationalSource);
    await assertEmployeeAdvanceJournal(client, companyId, id, operationalSource);

    if (journal.source_type === 'partner_transaction' && !(await partnerJournalIsExact(client, companyId, id, operationalSource.context, operationalSource.amount))) {
      throw new JournalPostingValidationError('Partner transaction journal must use the configured partner and cash/bank accounts');
    }

    if (journal.source_type === 'related_party_transaction' && !(await relatedPartyJournalIsExact(client, companyId, id, operationalSource.context, operationalSource.amount))) {
      throw new JournalPostingValidationError('Related-party transaction journal must use the configured related-party and cash/bank accounts');
    }

    if (journal.source_type === 'related_party_transaction_reversal' && !(await relatedPartyReversalJournalIsExact(client, companyId, id, operationalSource.context))) {
      throw new JournalPostingValidationError('Related-party transaction reversal journal must mirror the original journal');
    }

    if (journal.source_type === 'personal_payment' && !(await personalPaymentJournalIsExact(client, companyId, id, operationalSource.context, operationalSource.amount))) {
      throw new JournalPostingValidationError('Personal payment journal must use the payer account and the approved debit account');
    }

    if (journal.source_type === 'personal_payment_reimbursement' && !(await personalReimbursementJournalIsExact(client, companyId, id, operationalSource.context, operationalSource.amount))) {
      throw new JournalPostingValidationError('Personal payment reimbursement journal must be debit payer account and credit the bank ledger account');
    }

    if (journal.source_type === 'partner_transaction_reversal' && !(await partnerReversalJournalIsExact(client, companyId, id, operationalSource.context))) {
      throw new JournalPostingValidationError('Partner transaction reversal journal must mirror the original journal');
    }

  }

  if (!(await assertVatPosting(client, companyId, journal)) && journal.source_type && journal.source_id) {
    await enforceVatRecognition(companyId, id, journal.source_type, journal.source_id, client);
  }

  const after = (
    await client.query<Journal>(
      // The opening entry takes the time after its locks, so it always compares correctly with the closing time of the months closed before it.
      "UPDATE journal_entries SET status='posted',posted_by=$3,posted_at=CASE WHEN entry_type='standard' THEN NOW() ELSE clock_timestamp() END,updated_at=NOW() WHERE id=$1 AND company_id=$2 AND status='draft' RETURNING *,accounting_date::text",
      [id, companyId, actor],
    )
  ).rows[0];
  if (!after) throw new JournalPostingConflictError('Journal is already posted');

  if (journal.source_type === 'employee_advance_funding' && journal.source_id) {
    const issued=(await client.query(`UPDATE employee_salary_advances a SET status='issued',journal_entry_id=$3,version=version+1
      FROM bank_transaction_matches m WHERE a.company_id=$1 AND a.bank_transaction_match_id=m.id AND m.id=$2
      AND a.status='pending_posting' AND m.match_type='employee_advance_funding' RETURNING a.id,a.amount::text,a.employee_id`,[companyId,journal.source_id,id])).rows[0];
    if(!issued)throw new JournalPostingConflictError('Employee salary advance is no longer pending posting');
    await audit.logEvent({company_id:companyId,actor_user_id:actor,action:'employee_salary_advance.issue_posted',entity_type:'employee_salary_advance',entity_id:issued.id,before_data:{status:'pending_posting'},after_data:{status:'issued',journal_entry_id:id,amount:issued.amount,employee_id:issued.employee_id}},client);
  }

  if (journal.source_type === 'asset_depreciation' && journal.source_id) {
    const linked = (
      await client.query(
        "UPDATE asset_depreciation_entries SET status='posted',journal_entry_id=$3,updated_at=NOW() WHERE id=$1 AND company_id=$2 AND status='pending' RETURNING asset_id",
        [journal.source_id, companyId, id],
      )
    ).rows[0];
    if (!linked) throw new JournalPostingConflictError('Depreciation source is already consumed');
    if (
      !(await client.query("SELECT 1 FROM asset_depreciation_entries WHERE company_id=$1 AND asset_id=$2 AND status='pending'", [companyId, linked.asset_id])).rowCount
    ) {
      await client.query(
        "UPDATE fixed_assets SET status='fully_depreciated',updated_at=NOW() WHERE id=$1 AND company_id=$2 AND status='active'",
        [linked.asset_id, companyId],
      );
    }
    await audit.logEvent(
      {
        company_id: companyId,
        actor_user_id: actor,
        action: 'asset.depreciation.post',
        entity_type: 'asset_depreciation_entry',
        entity_id: journal.source_id,
        before_data: { status: 'pending' },
        after_data: { status: 'posted', journal_entry_id: id },
      },
      client,
    );
  }

  await audit.logEvent(
    {
      company_id: companyId,
      actor_user_id: actor,
      action: 'journal.post',
      entity_type: 'journal_entry',
      entity_id: id,
      before_data: { status: 'draft' },
      after_data: { status: 'posted', posted_by: actor, posted_at: after.posted_at },
    },
    client,
  );

  return after;
}
