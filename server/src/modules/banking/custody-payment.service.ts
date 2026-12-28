import { Pool, PoolClient } from 'pg';
import { operationalDate } from '../../operational-date';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { findReferencingTable } from '../../shared/delete-guard';
import { custodyPaymentCashFlowIssue } from '../accounting/custody-payment-cash-flow';
import { resolveCustodyLedgerAccount } from '../accounting/custody-posting';
import { reverseJournalInTransaction } from '../accounting/journal-reversal';
import { JournalPostingValidationError, JournalReversalBlockedError } from '../accounting/journal-posting-errors';
import { retryOnDeadlock } from '../../shared/deadlock-retry';
import { CUSTODY_HISTORICAL_BALANCE_CODE, custodyHistoricalShortfall } from './custody-history';

/**
 * EQFAL-CUSTODY-002 (accrual model B): a custody payment settles the payable of an expense document whose expense and input VAT were recognised in full by its
 * obligation recognition journal. It never recognises expense or VAT. Reversing it is a compensating journal of the payment only (Dr custody / Cr payable).
 * Caps (obligation: bank settlements + active custody payments + approved personal payments; custody: funded - legacy allocations - returns - active payments) are enforced here for clear
 * errors and again by the database (migration 148) for concurrent or direct writes.
 */
export class CustodyPaymentError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string, readonly code: string) { super(message); }
}
const AMOUNT_RE = /^\d{1,16}(?:\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v: unknown): v is string => typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const cents = (v: string): bigint => { const [w = '0', f = ''] = v.split('.'); return BigInt(w) * 100n + BigInt((f + '00').slice(0, 2)); };
const money = (v: bigint): string => `${v < 0n ? '-' : ''}${(v < 0n ? -v : v) / 100n}.${((v < 0n ? -v : v) % 100n).toString().padStart(2, '0')}`;

type Runner = Pick<PoolClient, 'query'>;
export type CustodyPayment = {
  id: string; custody_id: string; document_id: string; obligation_id: string; amount: string; payment_date: string; note: string | null;
  created_by_user_id: string; created_at: Date; reversed_at: Date | null; reversal_date: string | null; reversal_reason: string | null; reversal_journal_id: string | null;
  original_filename?: string; journal_status?: string | null;
};

export async function loadCustodyPayments(db: Runner, custodyId: string, companyId: string): Promise<CustodyPayment[]> {
  return (await db.query<CustodyPayment>(
    `SELECT p.id,p.custody_id,p.document_id,p.obligation_id,p.amount::text,p.payment_date::text,p.note,p.created_by_user_id,p.created_at,p.reversed_at,
            p.reversal_date::text,p.reversal_reason,p.reversal_journal_id,d.original_filename,
            (SELECT j.status FROM journal_entries j WHERE j.company_id=p.company_id AND j.source_type='custody_payment' AND j.source_id=p.id LIMIT 1) AS journal_status
       FROM custody_obligation_payments p JOIN documents d ON d.id=p.document_id AND d.company_id=p.company_id
      WHERE p.custody_id=$1 AND p.company_id=$2 ORDER BY p.payment_date DESC,p.created_at DESC`, [custodyId, companyId])).rows;
}
export async function activeCustodyPaymentsTotal(db: Runner, custodyId: string, companyId: string): Promise<string> {
  return (await db.query<{ total: string }>(
    'SELECT COALESCE(SUM(amount),0)::text total FROM custody_obligation_payments WHERE custody_id=$1 AND company_id=$2 AND reversed_at IS NULL', [custodyId, companyId])).rows[0]!.total;
}

export type PayableDocument = { id: string; original_filename: string; reference_number: string | null; counterparty_name: string | null; document_date: string | null; total_amount: string; remaining_amount: string };
/**
 * Read-only picker source for the payment form: approved expense documents with a confirmed payable obligation whose recognition journal is posted, no legacy
 * custody allocation, and an amount still payable. create() re-validates everything (cash-flow classification, dates, caps) and returns the actionable error.
 */
export async function loadPayableDocuments(db: Runner, companyId: string, term: string): Promise<PayableDocument[]> {
  const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
  return (await db.query<PayableDocument>(
    `SELECT * FROM (
       SELECT d.id,d.original_filename,d.reference_number,COALESCE(c.name,d.counterparty_name) AS counterparty_name,d.document_date::text,d.total_amount::text,
              (LEAST(d.total_amount,o.original_amount+obligation_adjustment_net(o.id,o.company_id))
                - COALESCE((SELECT SUM(s.amount) FROM document_settlements s WHERE s.document_id=d.id AND s.company_id=d.company_id),0)
                - COALESCE((SELECT SUM(p.amount) FROM custody_obligation_payments p WHERE p.document_id=d.id AND p.company_id=d.company_id AND p.reversed_at IS NULL),0))::text AS remaining_amount,
              d.created_at
         FROM documents d
         JOIN obligations o ON o.document_id=d.id AND o.company_id=d.company_id AND o.source_type='document' AND o.direction='payable' AND o.verification_status='confirmed' AND NOT o.is_cancelled
         LEFT JOIN counterparties c ON c.id=d.counterparty_id AND c.company_id=d.company_id
        WHERE d.company_id=$1 AND d.status='approved' AND d.document_type='expense' AND d.total_amount IS NOT NULL
          AND EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=o.company_id AND j.source_type='obligation' AND j.source_id=o.id AND j.status='posted')
          AND NOT EXISTS(SELECT 1 FROM custody_document_allocations a WHERE a.document_id=d.id AND a.company_id=d.company_id)
          AND ($2='' OR d.reference_number ILIKE $3 OR d.original_filename ILIKE $3 OR COALESCE(c.name,d.counterparty_name,'') ILIKE $3 OR d.total_amount::text LIKE $3)
     ) x WHERE x.remaining_amount::numeric>0 ORDER BY x.document_date DESC NULLS LAST,x.created_at DESC LIMIT 25`, [companyId, term, like])).rows
    .map(({ ...row }) => { delete (row as { created_at?: unknown }).created_at; return row; });
}

export type CreatePaymentInput = { documentId: string; amount: string; paymentDate: string; note: string | null };
export type ReversePaymentInput = { reversalDate: string; reason: string };

export class CustodyPaymentService {
  private audit = new AuditLogRepository();
  constructor(private db: Pool) {}

  private run<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> { return retryOnDeadlock(() => this.attempt(fn)); }
  private async attempt<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) {
      await c.query('ROLLBACK');
      const code = (e as { code?: string }).code;
      if (code === '23514' || code === '23505') {
        const message = (e as { message?: string }).message ?? 'Custody payment rejected by a database guard';
        throw new CustodyPaymentError(409, message, 'CUSTODY_PAYMENT_GUARD');
      }
      throw e;
    } finally { c.release(); }
  }

  private async openCustody(c: PoolClient, custodyId: string, companyId: string) {
    const custody = (await c.query<{ id: string; status: string }>('SELECT id,status FROM custody_advances WHERE id=$1 AND company_id=$2 FOR UPDATE', [custodyId, companyId])).rows[0];
    if (!custody) throw new CustodyPaymentError(404, 'Custody not found', 'CUSTODY_NOT_FOUND');
    if (custody.status !== 'open') throw new CustodyPaymentError(409, 'Custody is closed', 'CUSTODY_CLOSED');
  }

  async create(custodyId: string, companyId: string, actor: string, input: CreatePaymentInput): Promise<CustodyPayment> {
    if (!AMOUNT_RE.test(input.amount) || cents(input.amount) <= 0n) throw new CustodyPaymentError(400, 'A positive amount with at most two decimals is required', 'CUSTODY_PAYMENT_AMOUNT_INVALID');
    if (!validDate(input.paymentDate)) throw new CustodyPaymentError(400, 'A valid payment date is required', 'CUSTODY_PAYMENT_DATE_INVALID');
    if (input.paymentDate > operationalDate()) throw new CustodyPaymentError(400, 'Payment date cannot be in the future', 'CUSTODY_PAYMENT_DATE_IN_FUTURE');
    return this.run(async (c) => {
      await this.openCustody(c, custodyId, companyId);
      const funding = (await c.query<{ amount: string; transaction_date: string }>(
        `SELECT t.amount::text,t.transaction_date::text FROM bank_transaction_matches m JOIN bank_transactions t ON t.id=m.bank_transaction_id AND t.company_id=m.company_id
          WHERE m.custody_id=$1 AND m.company_id=$2 AND m.match_type='custody_funding'`, [custodyId, companyId])).rows[0];
      if (!funding) throw new CustodyPaymentError(409, 'Custody funding transaction is missing', 'CUSTODY_FUNDING_MISSING');
      const doc = (await c.query<{ status: string; document_type: string | null; total_amount: string | null }>(
        'SELECT status,document_type,total_amount::text FROM documents WHERE id=$1 AND company_id=$2 FOR UPDATE', [input.documentId, companyId])).rows[0];
      if (!doc) throw new CustodyPaymentError(404, 'Document not found', 'DOCUMENT_NOT_FOUND');
      if (doc.status !== 'approved' || doc.document_type !== 'expense' || doc.total_amount === null) {
        throw new CustodyPaymentError(409, 'Document must be an approved expense with a total amount', 'CUSTODY_PAYMENT_DOCUMENT_INELIGIBLE');
      }
      const ob = (await c.query<{ id: string; original_amount: string; recognized_on: string }>(
        `SELECT id,original_amount::text,recognized_on::text FROM obligations WHERE document_id=$1 AND company_id=$2 AND source_type='document' AND direction='payable'
            AND verification_status='confirmed' AND NOT is_cancelled FOR UPDATE`, [input.documentId, companyId])).rows[0];
      if (!ob) throw new CustodyPaymentError(409, 'The document needs a confirmed payable obligation (with its supplier) before it can be paid from custody', 'CUSTODY_PAYMENT_OBLIGATION_REQUIRED');
      if (!(await c.query("SELECT 1 FROM journal_entries WHERE company_id=$1 AND source_type='obligation' AND source_id=$2 AND status='posted'", [companyId, ob.id])).rows.length) {
        throw new CustodyPaymentError(409, 'The document obligation recognition journal must be posted before a custody payment', 'CUSTODY_PAYMENT_OBLIGATION_NOT_POSTED');
      }
      if ((await c.query('SELECT 1 FROM custody_document_allocations WHERE document_id=$1 AND company_id=$2', [input.documentId, companyId])).rows.length) {
        throw new CustodyPaymentError(409, 'Document already has a legacy custody allocation', 'CUSTODY_PAYMENT_LEGACY_ALLOCATION_EXISTS');
      }
      const cashFlow = await custodyPaymentCashFlowIssue(c, companyId, ob.id, await resolveCustodyLedgerAccount(c, companyId, false));
      if (cashFlow) throw new CustodyPaymentError(409, cashFlow.message, cashFlow.code);
      if (input.paymentDate < ob.recognized_on) throw new CustodyPaymentError(409, 'Payment date cannot precede the obligation recognition date', 'CUSTODY_PAYMENT_DATE_BEFORE_OBLIGATION');
      if (input.paymentDate < funding.transaction_date) throw new CustodyPaymentError(409, 'Payment date cannot precede the custody funding date', 'CUSTODY_PAYMENT_DATE_BEFORE_FUNDING');
      await assertAccountingDateWritable(companyId, input.paymentDate, c);

      const requested = cents(input.amount);
      const bank = cents((await c.query<{ t: string }>('SELECT COALESCE(SUM(amount),0)::text t FROM document_settlements WHERE document_id=$1 AND company_id=$2', [input.documentId, companyId])).rows[0]!.t);
      const docCustody = cents((await c.query<{ t: string }>('SELECT COALESCE(SUM(amount),0)::text t FROM custody_obligation_payments WHERE document_id=$1 AND company_id=$2 AND reversed_at IS NULL', [input.documentId, companyId])).rows[0]!.t);
      // Read after the obligation lock: approved personal payments (and any other adjustment) lower what is still payable.
      const payable = cents((await c.query<{ t: string }>('SELECT (original_amount+obligation_adjustment_net(id,company_id))::text t FROM obligations WHERE id=$1 AND company_id=$2', [ob.id, companyId])).rows[0]!.t);
      const cap = cents(doc.total_amount) < payable ? cents(doc.total_amount) : payable;
      const docRemaining = cap - bank - docCustody;
      if (requested > docRemaining) throw new CustodyPaymentError(409, 'Payment exceeds the document remaining amount', 'CUSTODY_PAYMENT_EXCEEDS_DOCUMENT');
      // A reversed payment stays effective until its reversal date, so the amount must also have been open on the payment date and every date after it.
      const peak = cents((await c.query<{ t: string }>('SELECT document_obligation_peak_settled($1,$2,$3::date)::text t', [ob.id, companyId, input.paymentDate])).rows[0]!.t);
      if (peak + requested > cents(ob.original_amount)) {
        throw new CustodyPaymentError(409, 'The obligation was already settled on that date by a payment reversed later; date this payment on or after the reversal date', 'CUSTODY_PAYMENT_OVERLAPS_REVERSED_PAYMENT');
      }
      const legacy = cents((await c.query<{ t: string }>('SELECT COALESCE(SUM(amount),0)::text t FROM custody_document_allocations WHERE custody_id=$1 AND company_id=$2', [custodyId, companyId])).rows[0]!.t);
      const returned = cents((await c.query<{ t: string }>(
        `SELECT COALESCE(SUM(t.amount),0)::text t FROM bank_transaction_matches m JOIN bank_transactions t ON t.id=m.bank_transaction_id AND t.company_id=m.company_id
          WHERE m.custody_id=$1 AND m.company_id=$2 AND m.match_type='custody_return'`, [custodyId, companyId])).rows[0]!.t);
      const paid = cents(await activeCustodyPaymentsTotal(c, custodyId, companyId));
      const custodyRemaining = -cents(funding.amount) - legacy - returned - paid;
      if (requested > custodyRemaining) throw new CustodyPaymentError(409, 'Payment exceeds the custody remaining amount', 'CUSTODY_PAYMENT_EXCEEDS_CUSTODY');
      // The balance must also suffice on the payment date and every later movement date (a reversal releases funds only from its own date).
      const historical = await custodyHistoricalShortfall(c, custodyId, companyId, input.paymentDate, requested);
      if (historical) throw new CustodyPaymentError(409, historical, CUSTODY_HISTORICAL_BALANCE_CODE);

      const payment = (await c.query<CustodyPayment>(
        `INSERT INTO custody_obligation_payments(company_id,custody_id,document_id,obligation_id,amount,payment_date,note,created_by_user_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,custody_id,document_id,obligation_id,amount::text,payment_date::text,note,created_by_user_id,created_at,reversed_at,reversal_date::text,reversal_reason,reversal_journal_id`,
        [companyId, custodyId, input.documentId, ob.id, input.amount, input.paymentDate, input.note, actor])).rows[0]!;
      await this.audit.logEvent({
        company_id: companyId, actor_user_id: actor, action: 'custody.payment.create', entity_type: 'custody', entity_id: custodyId,
        before_data: { custody_remaining_amount: money(custodyRemaining), document_remaining_amount: money(docRemaining) },
        after_data: { payment_id: payment.id, document_id: input.documentId, obligation_id: ob.id, amount: input.amount, payment_date: input.paymentDate, note: input.note,
          custody_remaining_amount: money(custodyRemaining - requested), document_remaining_amount: money(docRemaining - requested) },
      }, c);
      return payment;
    });
  }

  /** Compensating journal of the payment only; the payment row is kept and marked reversed. The caller has checked custody.manage and accounting.journal.reverse. */
  async reverse(custodyId: string, paymentId: string, companyId: string, actor: string, input: ReversePaymentInput): Promise<CustodyPayment> {
    const reason = input.reason.trim();
    if (!reason || reason.length > 500) throw new CustodyPaymentError(400, 'A reversal reason of 1-500 characters is required', 'CUSTODY_PAYMENT_REASON_INVALID');
    if (!validDate(input.reversalDate)) throw new CustodyPaymentError(400, 'A valid reversal date is required', 'CUSTODY_PAYMENT_DATE_INVALID');
    return this.run(async (c) => {
      await this.openCustody(c, custodyId, companyId);
      const located = (await c.query<{ document_id: string }>('SELECT document_id FROM custody_obligation_payments WHERE id=$1 AND custody_id=$2 AND company_id=$3', [paymentId, custodyId, companyId])).rows[0];
      if (!located) throw new CustodyPaymentError(404, 'Custody payment not found', 'CUSTODY_PAYMENT_NOT_FOUND');
      await c.query('SELECT 1 FROM documents WHERE id=$1 AND company_id=$2 FOR UPDATE', [located.document_id, companyId]);
      const payment = (await c.query<CustodyPayment>(
        'SELECT id,custody_id,document_id,obligation_id,amount::text,payment_date::text,note,created_by_user_id,created_at,reversed_at,reversal_date::text,reversal_reason,reversal_journal_id FROM custody_obligation_payments WHERE id=$1 AND custody_id=$2 AND company_id=$3 FOR UPDATE',
        [paymentId, custodyId, companyId])).rows[0]!;
      if (payment.reversed_at) throw new CustodyPaymentError(409, 'Custody payment is already reversed', 'CUSTODY_PAYMENT_ALREADY_REVERSED');
      const journal = (await c.query<{ id: string; status: string; accounting_date: string }>(
        "SELECT id,status,accounting_date::text FROM journal_entries WHERE company_id=$1 AND source_type='custody_payment' AND source_id=$2 FOR UPDATE", [companyId, paymentId])).rows[0];
      if (!journal || journal.status !== 'posted') {
        throw new CustodyPaymentError(409, 'Only a payment with a posted journal can be reversed; cancel an unposted payment instead', 'CUSTODY_PAYMENT_JOURNAL_NOT_POSTED');
      }
      if (input.reversalDate < payment.payment_date) throw new CustodyPaymentError(400, 'Reversal date cannot precede the payment date', 'CUSTODY_PAYMENT_REVERSAL_DATE_BEFORE_PAYMENT');
      await assertAccountingDateWritable(companyId, input.reversalDate, c);
      let reversal;
      try { reversal = await reverseJournalInTransaction(c, companyId, actor, journal.id, { accountingDate: input.reversalDate, reason }, 'custody_payment'); }
      catch (e) {
        if (e instanceof JournalReversalBlockedError || e instanceof JournalPostingValidationError) throw new CustodyPaymentError(409, e.message, 'CUSTODY_PAYMENT_REVERSAL_BLOCKED');
        throw e;
      }
      const updated = (await c.query<CustodyPayment>(
        `UPDATE custody_obligation_payments SET reversed_at=NOW(),reversed_by_user_id=$4,reversal_date=$5,reversal_reason=$6,reversal_journal_id=$7
          WHERE id=$1 AND custody_id=$2 AND company_id=$3 RETURNING id,custody_id,document_id,obligation_id,amount::text,payment_date::text,note,created_by_user_id,created_at,reversed_at,reversal_date::text,reversal_reason,reversal_journal_id`,
        [paymentId, custodyId, companyId, actor, input.reversalDate, reason, reversal.reversal.id])).rows[0]!;
      await this.audit.logEvent({
        company_id: companyId, actor_user_id: actor, action: 'custody.payment.reverse', entity_type: 'custody', entity_id: custodyId,
        before_data: { payment_id: paymentId, amount: payment.amount, payment_date: payment.payment_date, journal_entry_id: journal.id },
        after_data: { payment_id: paymentId, reversal_journal_id: reversal.reversal.id, reversal_date: input.reversalDate },
        reason,
      }, c);
      return updated;
    });
  }

  /**
   * Cancels an unposted payment. Its draft journal, if any, is deleted in the same transaction, which releases the document, the custody balance and the
   * obligation together. A posted journal is never deleted: the payment is then corrected only by reversal. Locks: custody -> document -> payment -> journal,
   * so a concurrent posting either finishes first (this is refused) or finds the journal gone.
   */
  async remove(custodyId: string, paymentId: string, companyId: string, actor: string, reasonValue: string, canDeleteJournal: boolean): Promise<void> {
    const reason = reasonValue.trim();
    if (!reason || reason.length > 500) throw new CustodyPaymentError(400, 'A reason of 1-500 characters is required', 'CUSTODY_PAYMENT_REASON_INVALID');
    await this.run(async (c) => {
      await this.openCustody(c, custodyId, companyId);
      const located = (await c.query<{ document_id: string }>('SELECT document_id FROM custody_obligation_payments WHERE id=$1 AND custody_id=$2 AND company_id=$3', [paymentId, custodyId, companyId])).rows[0];
      if (!located) throw new CustodyPaymentError(404, 'Custody payment not found', 'CUSTODY_PAYMENT_NOT_FOUND');
      await c.query('SELECT 1 FROM documents WHERE id=$1 AND company_id=$2 FOR UPDATE', [located.document_id, companyId]);
      const payment = (await c.query<CustodyPayment>(
        'SELECT id,custody_id,document_id,obligation_id,amount::text,payment_date::text,note,created_by_user_id,created_at,reversed_at,reversal_date::text,reversal_reason,reversal_journal_id FROM custody_obligation_payments WHERE id=$1 AND custody_id=$2 AND company_id=$3 FOR UPDATE',
        [paymentId, custodyId, companyId])).rows[0]!;
      if (payment.reversed_at) throw new CustodyPaymentError(409, 'Custody payment is already reversed', 'CUSTODY_PAYMENT_ALREADY_REVERSED');
      const journal = (await c.query<{ id: string; status: string; accounting_date: string; description: string; reference: string | null }>(
        "SELECT id,status,accounting_date::text,description,reference FROM journal_entries WHERE company_id=$1 AND source_type='custody_payment' AND source_id=$2 FOR UPDATE", [companyId, paymentId])).rows[0];
      if (journal && journal.status !== 'draft') throw new CustodyPaymentError(409, 'The payment journal is posted; reverse the payment instead', 'CUSTODY_PAYMENT_HAS_JOURNAL');
      if (journal && !canDeleteJournal) throw new CustodyPaymentError(403, 'Cancelling a payment with a draft journal also requires the journal deletion permission', 'CUSTODY_PAYMENT_JOURNAL_DELETE_FORBIDDEN');
      await assertAccountingDateWritable(companyId, payment.payment_date, c);
      if (journal) {
        if (journal.accounting_date !== payment.payment_date) await assertAccountingDateWritable(companyId, journal.accounting_date, c);
        const reference = await findReferencingTable(c, 'journal_entries', journal.id, companyId, ['journal_lines']);
        if (reference) throw new CustodyPaymentError(409, 'The draft journal is used by another record', 'CUSTODY_PAYMENT_JOURNAL_REFERENCED');
        const lines = (await c.query<{ account_id: string; debit: string; credit: string; memo: string | null; sequence: number }>(
          'SELECT account_id,debit::text,credit::text,memo,sequence FROM journal_lines WHERE journal_entry_id=$1 AND company_id=$2 ORDER BY sequence', [journal.id, companyId])).rows;
        await c.query("DELETE FROM journal_entries WHERE id=$1 AND company_id=$2 AND status='draft'", [journal.id, companyId]);
        await this.audit.logEvent({
          company_id: companyId, actor_user_id: actor, action: 'journal.delete', entity_type: 'journal_entry', entity_id: journal.id,
          before_data: { ...journal, source_type: 'custody_payment', source_id: paymentId, lines }, after_data: null, reason,
        }, c);
      }
      await c.query('DELETE FROM custody_obligation_payments WHERE id=$1 AND custody_id=$2 AND company_id=$3', [paymentId, custodyId, companyId]);
      await this.audit.logEvent({
        company_id: companyId, actor_user_id: actor, action: 'custody.payment.remove', entity_type: 'custody', entity_id: custodyId,
        before_data: { payment_id: paymentId, document_id: payment.document_id, amount: payment.amount, payment_date: payment.payment_date, draft_journal_id: journal?.id ?? null }, after_data: { reason },
      }, c);
    });
  }
}
