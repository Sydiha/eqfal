import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { bankingConflictBody, isPostedSourceRefusal } from './banking-error-codes';
import { Pool, PoolClient } from 'pg';
import pool from '../../db/pool';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { correctedPostingDate } from '../accounting/correction-dates';
import { AccountingPeriodClosedError, assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { AuthSessionContext } from '../auth/session.service';
import { retryOnDeadlock } from '../../shared/deadlock-retry';

/** G-14: reference (SADAD, bill or assessment number) and period of a government payment. */
export type GovernmentPaymentDetails = { paymentReference: string | null; periodFrom: string | null; periodTo: string | null };
const NO_DETAILS: GovernmentPaymentDetails = { paymentReference: null, periodFrom: null, periodTo: null };

export const documentSettlementRouter = Router();

const VIEW = 'bank.view';
const SETTLE = 'payment.settle';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AMOUNT_RE = /^\d{1,16}(?:\.\d{1,2})?$/;

type ActiveAuthContext = AuthSessionContext & { activeCompanyId: string };
type DocumentRow = { id: string; company_id: string; status: string; total_amount: string | null; original_filename: string; counterparty_type?: string | null };
type TransactionRow = { id: string; company_id: string; transaction_date: string; amount: string };
type MatchRow = { bank_transaction_id: string; company_id: string; document_id: string };
type DocumentObligationRow = { id: string; original_amount: string };
type SettlementRow = {
  id: string;
  company_id: string;
  document_id: string;
  bank_transaction_id: string;
  amount: string;
  created_by_user_id: string;
  created_at: Date;
  note: string | null;
  posting_date: string | null;
  payment_reference: string | null;
  period_from: string | null;
  period_to: string | null;
};

type SettlementView = SettlementRow & {
  transaction_date: string;
  transaction_description: string | null;
  bank_reference: string | null;
  transaction_amount: string;
};

export class DocumentSettlementNotFoundError extends Error {}
export class DocumentSettlementConflictError extends Error {}
export class DocumentSettlementValidationError extends Error {}

function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => void handler(req, res, next).catch(next);
}

function activeContext(req: Request, res: Response): ActiveAuthContext | null {
  const context = getAuthenticatedContext(req);
  if (!context?.activeCompanyId) {
    res.status(403).json({ error: 'No active company', code: 'NO_ACTIVE_COMPANY' });
    return null;
  }
  return context as ActiveAuthContext;
}

function serviceOr503(res: Response): DocumentSettlementService | null {
  if (!pool) {
    res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    return null;
  }
  return new DocumentSettlementService(pool);
}

function parseId(value: unknown): string | null {
  return typeof value === 'string' && UUID_RE.test(value) ? value : null;
}

function parseCreateBody(body: unknown): { transactionId: string; amount: string; note: string | null; details: GovernmentPaymentDetails } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const x = body as Record<string, unknown>;
  if (Object.keys(x).some((key) => !['bank_transaction_id', 'amount', 'note', 'payment_reference', 'period_from', 'period_to'].includes(key))) return null;
  const transactionId = parseId(x.bank_transaction_id);
  const amount = typeof x.amount === 'string' ? x.amount.trim() : typeof x.amount === 'number' ? String(x.amount) : '';
  if (!transactionId || !AMOUNT_RE.test(amount) || moneyToCents(amount) <= 0n) return null;
  if (x.note !== undefined && x.note !== null && typeof x.note !== 'string') return null;
  const note = typeof x.note === 'string' ? x.note.trim() || null : null;
  if (note && note.length > 500) return null;
  const reference = x.payment_reference ?? null, from = x.period_from ?? null, to = x.period_to ?? null;
  if (reference !== null && (typeof reference !== 'string' || reference.trim().length > 100)) return null;
  const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  if ((from === null) !== (to === null) || (from !== null && (!isDate(from) || !isDate(to) || to < from))) return null;
  return { transactionId, amount, note, details: { paymentReference: (reference as string | null)?.trim() || null, periodFrom: from as string | null, periodTo: to as string | null } };
}

function parseDeleteBody(body: unknown): { reason: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const x = body as Record<string, unknown>;
  if (Object.keys(x).length !== 1 || typeof x.reason !== 'string') return null;
  const reason = x.reason.trim();
  if (!reason || reason.length > 500) return null;
  return { reason };
}

function moneyToCents(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2));
}

function centsToMoney(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / 100n;
  const fraction = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

class DocumentSettlementRepository {
  constructor(private readonly db: Pool) {}

  async document(id: string, companyId: string, client?: PoolClient, lock = false): Promise<DocumentRow | null> {
    const db = client ?? this.db;
    const { rows } = await db.query<DocumentRow>(
      `SELECT id,company_id,status,total_amount,original_filename,(SELECT c.type FROM counterparties c WHERE c.id=documents.counterparty_id AND c.company_id=documents.company_id) counterparty_type FROM documents WHERE id=$1 AND company_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [id, companyId],
    );
    return rows[0] ?? null;
  }

  async transaction(id: string, companyId: string, client: PoolClient, lock = false): Promise<TransactionRow | null> {
    const { rows } = await client.query<TransactionRow>(
      `SELECT id,company_id,transaction_date::text,amount::text FROM bank_transactions WHERE id=$1 AND company_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [id, companyId],
    );
    return rows[0] ?? null;
  }

  async match(transactionId: string, documentId: string, companyId: string, client: PoolClient): Promise<MatchRow | null> {
    const { rows } = await client.query<MatchRow>(
      'SELECT bank_transaction_id,company_id,document_id FROM bank_transaction_matches WHERE bank_transaction_id=$1 AND document_id=$2 AND company_id=$3',
      [transactionId, documentId, companyId],
    );
    return rows[0] ?? null;
  }

  async settledTotal(documentId: string, companyId: string, client?: PoolClient): Promise<string> {
    const db = client ?? this.db;
    const { rows } = await db.query<{ total: string }>(
      'SELECT COALESCE(SUM(amount),0)::text AS total FROM document_settlements WHERE document_id=$1 AND company_id=$2',
      [documentId, companyId],
    );
    return rows[0]?.total ?? '0';
  }

  /** Paid outside the bank from the same outstanding amount: active custody payments and approved personal payments of the document or its obligation. */
  async otherPaidTotal(documentId: string, companyId: string, client?: PoolClient): Promise<string> {
    const db = client ?? this.db;
    const { rows } = await db.query<{ total: string }>(
      `SELECT (COALESCE((SELECT SUM(amount) FROM custody_obligation_payments WHERE document_id=$1 AND company_id=$2 AND reversed_at IS NULL),0)
              +COALESCE((SELECT SUM(f.amount) FROM obligation_offsets f JOIN obligations x ON x.company_id=f.company_id AND x.id IN (f.payable_obligation_id,f.receivable_obligation_id)
                          WHERE f.company_id=$2 AND f.reversed_at IS NULL AND x.document_id=$1),0)
              +COALESCE((SELECT SUM(p.amount) FROM personal_payments p LEFT JOIN obligations o ON o.id=p.obligation_id AND o.company_id=p.company_id AND o.source_type='document'
                          WHERE p.company_id=$2 AND p.status='approved' AND (p.document_id=$1 OR o.document_id=$1)),0))::text AS total`,
      [documentId, companyId],
    );
    return rows[0]?.total ?? '0';
  }

  async peakSettled(obligationId: string, companyId: string, from: string, client: PoolClient): Promise<string> {
    const { rows } = await client.query<{ peak: string }>('SELECT document_obligation_peak_settled($1,$2,$3::date)::text AS peak', [obligationId, companyId, from]);
    return rows[0]?.peak ?? '0';
  }

  async transactionAllocatedTotal(transactionId: string, companyId: string, client: PoolClient): Promise<string> {
    const { rows } = await client.query<{ total: string }>(
      'SELECT COALESCE(SUM(amount),0)::text AS total FROM document_settlements WHERE bank_transaction_id=$1 AND company_id=$2',
      [transactionId, companyId],
    );
    return rows[0]?.total ?? '0';
  }

  async linkedObligation(documentId: string, companyId: string, client: PoolClient): Promise<DocumentObligationRow | null> {
    const { rows } = await client.query<DocumentObligationRow>(
      "SELECT id,original_amount::text FROM obligations WHERE document_id=$1 AND company_id=$2 AND source_type='document' AND corrected_on IS NULL FOR UPDATE",
      [documentId, companyId],
    );
    return rows[0] ?? null;
  }

  async list(documentId: string, companyId: string): Promise<SettlementView[]> {
    const { rows } = await this.db.query<SettlementView>(
      `SELECT s.*, s.posting_date::text, s.period_from::text, s.period_to::text, t.transaction_date::text, t.description AS transaction_description, t.bank_reference, t.amount::text AS transaction_amount
       FROM document_settlements s
       JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id
       WHERE s.document_id=$1 AND s.company_id=$2
       ORDER BY s.created_at DESC`,
      [documentId, companyId],
    );
    return rows;
  }

  async settlement(id: string, documentId: string, companyId: string, client: PoolClient, lock = false): Promise<SettlementRow | null> {
    const { rows } = await client.query<SettlementRow>(
      `SELECT *,posting_date::text FROM document_settlements WHERE id=$1 AND document_id=$2 AND company_id=$3${lock ? ' FOR UPDATE' : ''}`,
      [id, documentId, companyId],
    );
    return rows[0] ?? null;
  }

  async create(input: { companyId: string; documentId: string; transactionId: string; amount: string; actor: string; note: string | null; postingDate: string | null; details: GovernmentPaymentDetails }, client: PoolClient): Promise<SettlementRow> {
    const { rows } = await client.query<SettlementRow>(
      `INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id,note,posting_date,payment_reference,period_from,period_to)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *,posting_date::text,period_from::text,period_to::text`,
      [input.companyId, input.documentId, input.transactionId, input.amount, input.actor, input.note, input.postingDate, input.details.paymentReference, input.details.periodFrom, input.details.periodTo],
    );
    return rows[0]!;
  }

  async delete(id: string, documentId: string, companyId: string, client: PoolClient): Promise<void> {
    await client.query('DELETE FROM document_settlements WHERE id=$1 AND document_id=$2 AND company_id=$3', [id, documentId, companyId]);
  }
}

export class DocumentSettlementService {
  private readonly repo: DocumentSettlementRepository;
  private readonly audit = new AuditLogRepository();

  constructor(private readonly db: Pool) {
    this.repo = new DocumentSettlementRepository(db);
  }

  private tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> { return retryOnDeadlock(() => this.attempt(fn)); }
  private async attempt<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async summary(documentId: string, companyId: string) {
    const document = await this.repo.document(documentId, companyId);
    if (!document) throw new DocumentSettlementNotFoundError('Document not found');
    const [settledAmount, settlements] = await Promise.all([
      this.repo.settledTotal(documentId, companyId),
      this.repo.list(documentId, companyId),
    ]);
    const total = document.total_amount === null ? null : moneyToCents(document.total_amount);
    const settled = moneyToCents(settledAmount) + moneyToCents(await this.repo.otherPaidTotal(documentId, companyId));
    const remaining = total === null ? null : total > settled ? total - settled : 0n;
    const paymentStatus = total === null || settled === 0n ? 'unpaid' : settled < total ? 'partially_paid' : 'paid';
    return {
      document: { id: document.id, status: document.status, original_filename: document.original_filename, total_amount: document.total_amount, counterparty_type: document.counterparty_type ?? null },
      settled_amount: centsToMoney(settled),
      remaining_amount: remaining === null ? null : centsToMoney(remaining),
      payment_status: paymentStatus,
      settlements,
    };
  }

  async create(documentId: string, companyId: string, actor: string, transactionId: string, amount: string, note: string | null, details: GovernmentPaymentDetails = NO_DETAILS) {
    return this.tx((client) => this.createInTransaction(documentId, companyId, actor, transactionId, amount, note, client, details)).catch((error) => {
      if ((error as { code?: string }).code === '23505') throw new DocumentSettlementConflictError('Bank transaction already has a settlement');
      if ((error as { code?: string }).code === '23514') throw new DocumentSettlementConflictError('Settlement amount exceeds an allowed limit');
      if ((error as { code?: string }).code === '23503') throw new DocumentSettlementConflictError('Settlement relationship is no longer valid');
      throw error;
    });
  }

  async createInTransaction(documentId: string, companyId: string, actor: string, transactionId: string, amount: string, note: string | null, client: PoolClient, details: GovernmentPaymentDetails = NO_DETAILS) {
      // Lock order (every settlement write path): bank transaction first, then documents in ascending id order.
      const transaction = await this.repo.transaction(transactionId, companyId, client, true);
      if (!transaction) throw new DocumentSettlementNotFoundError('Bank transaction not found');
      const document = await this.repo.document(documentId, companyId, client, true);
      if (!document) throw new DocumentSettlementNotFoundError('Document not found');
      if (document.status !== 'approved') throw new DocumentSettlementConflictError('Document must be approved before settlement');
      if (document.total_amount === null) throw new DocumentSettlementConflictError('Document total amount is required before settlement');
      const postingDate = await correctedPostingDate(client, companyId, transactionId, transaction.transaction_date);
      const effectiveDate = postingDate ?? transaction.transaction_date;
      await assertAccountingDateWritable(companyId, effectiveDate, client);
      if (details.paymentReference !== null || details.periodFrom !== null) {
        const type = (await client.query<{ type: string }>('SELECT c.type FROM documents d JOIN counterparties c ON c.id=d.counterparty_id AND c.company_id=d.company_id WHERE d.id=$1 AND d.company_id=$2', [documentId, companyId])).rows[0]?.type;
        if (type !== 'government') throw new DocumentSettlementValidationError('A payment reference and period apply to government payments only');
      }
      if ((await client.query('SELECT 1 FROM obligation_settlements WHERE bank_transaction_id=$1', [transactionId])).rowCount) {
        throw new DocumentSettlementConflictError('Bank transaction already has an obligation settlement');
      }
      const match = await this.repo.match(transactionId, documentId, companyId, client);
      if (!match) throw new DocumentSettlementConflictError('Bank transaction must be matched to this document first');

      // The obligation is locked before the balance is read, so a custody payment or a personal payment approval cannot slip in between.
      const obligation = await this.repo.linkedObligation(documentId, companyId, client);
      const before = moneyToCents(await this.repo.settledTotal(documentId, companyId, client)) + moneyToCents(await this.repo.otherPaidTotal(documentId, companyId, client));
      const requested = moneyToCents(amount);
      const bankAmount = moneyToCents(transaction.amount.replace(/^-/, ''));
      const allocated = moneyToCents(await this.repo.transactionAllocatedTotal(transactionId, companyId, client));
      if (allocated + requested > bankAmount) throw new DocumentSettlementConflictError('Settlement amount exceeds bank transaction unallocated amount');
      const total = moneyToCents(document.total_amount);
      if (before + requested > total) throw new DocumentSettlementConflictError('Settlement amount exceeds document remaining amount');
      if (obligation && requested > moneyToCents(obligation.original_amount) - before) {
        throw new DocumentSettlementConflictError('Settlement amount exceeds linked obligation remaining amount');
      }
      // A reversed custody payment stays effective until its reversal date, so the amount must also have been open on the bank date and every date after it.
      const peak = obligation ? await this.repo.peakSettled(obligation.id, companyId, effectiveDate, client) : null;
      if (obligation && peak !== null && moneyToCents(peak) + requested > moneyToCents(obligation.original_amount)) {
        throw new DocumentSettlementConflictError('Obligation was already settled on that date by a payment reversed later');
      }

      const settlement = await this.repo.create({ companyId, documentId, transactionId, amount, actor, note, postingDate, details }, client);
      const after = before + requested;
      await this.audit.logEvent({
        company_id: companyId,
        actor_user_id: actor,
        action: 'document_settlement.create',
        entity_type: 'document_settlement',
        entity_id: settlement.id,
        before_data: { document_id: documentId, settled_amount: centsToMoney(before) },
        after_data: { document_id: documentId, bank_transaction_id: transactionId, amount, settled_amount: centsToMoney(after), note },
      }, client);
      return { settlement, settled_amount: centsToMoney(after), remaining_amount: centsToMoney(total - after) };
  }

  async delete(documentId: string, settlementId: string, companyId: string, actor: string, reason: string) {
    return this.tx(async (client) => {
      // Same lock order as creation: bank transaction, then document, then the settlement row.
      const located = await this.repo.settlement(settlementId, documentId, companyId, client);
      if (!located) throw new DocumentSettlementNotFoundError('Settlement not found');
      const transaction = await this.repo.transaction(located.bank_transaction_id, companyId, client, true);
      if (!transaction) throw new DocumentSettlementNotFoundError('Bank transaction not found');
      const document = await this.repo.document(documentId, companyId, client, true);
      if (!document) throw new DocumentSettlementNotFoundError('Document not found');
      const settlement = await this.repo.settlement(settlementId, documentId, companyId, client, true);
      if (!settlement) throw new DocumentSettlementNotFoundError('Settlement not found');
      await assertAccountingDateWritable(companyId, settlement.posting_date ?? transaction.transaction_date, client);
      const before = moneyToCents(await this.repo.settledTotal(documentId, companyId, client)) + moneyToCents(await this.repo.otherPaidTotal(documentId, companyId, client));
      await this.repo.delete(settlementId, documentId, companyId, client).catch((error) => {
        if (isPostedSourceRefusal(error)) throw new DocumentSettlementConflictError('Settlement has a posted journal; correct that journal instead of deleting the settlement');
        throw error;
      });
      const settlementAmount = moneyToCents(settlement.amount);
      const after = before > settlementAmount ? before - settlementAmount : 0n;
      await this.audit.logEvent({
        company_id: companyId,
        actor_user_id: actor,
        action: 'document_settlement.delete',
        entity_type: 'document_settlement',
        entity_id: settlementId,
        before_data: { document_id: documentId, bank_transaction_id: settlement.bank_transaction_id, amount: settlement.amount, settled_amount: centsToMoney(before) },
        after_data: { document_id: documentId, settled_amount: centsToMoney(after), reason },
      }, client);
      return { status: 'deleted' as const, settled_amount: centsToMoney(after) };
    });
  }
}

function handleError(error: unknown, res: Response): boolean {
  if (error instanceof DocumentSettlementValidationError) { res.status(400).json({ error: error.message }); return true; }
  if (error instanceof DocumentSettlementNotFoundError) { res.status(404).json({ error: error.message }); return true; }
  if (error instanceof AccountingPeriodClosedError) { res.status(409).json({ error: error.message, code: error.code }); return true; }
  if (error instanceof DocumentSettlementConflictError) { res.status(409).json(bankingConflictBody(error.message)); return true; }
  return false;
}

documentSettlementRouter.get('/documents/:id/settlements', requireAuth, requireActiveCompany, requireCapability(VIEW), asyncRoute(async (req, res) => {
  const context = activeContext(req, res); if (!context) return;
  const documentId = parseId(req.params.id);
  if (!documentId) { res.status(400).json({ error: 'Invalid document id' }); return; }
  const service = serviceOr503(res); if (!service) return;
  try { res.json(await service.summary(documentId, context.activeCompanyId)); } catch (error) { if (!handleError(error, res)) throw error; }
}));

documentSettlementRouter.post('/documents/:id/settlements', requireSameOrigin, requireAuth, requireActiveCompany, requireCapability(SETTLE), asyncRoute(async (req, res) => {
  const context = activeContext(req, res); if (!context) return;
  const documentId = parseId(req.params.id); const body = parseCreateBody(req.body);
  if (!documentId || !body) { res.status(400).json({ error: 'Invalid settlement request' }); return; }
  const service = serviceOr503(res); if (!service) return;
  try { res.status(201).json(await service.create(documentId, context.activeCompanyId, context.user.id, body.transactionId, body.amount, body.note, body.details)); } catch (error) { if (!handleError(error, res)) throw error; }
}));

documentSettlementRouter.delete('/documents/:documentId/settlements/:settlementId', requireSameOrigin, requireAuth, requireActiveCompany, requireCapability(SETTLE), asyncRoute(async (req, res) => {
  const context = activeContext(req, res); if (!context) return;
  const documentId = parseId(req.params.documentId); const settlementId = parseId(req.params.settlementId); const body = parseDeleteBody(req.body);
  if (!documentId || !settlementId || !body) { res.status(400).json({ error: 'Invalid settlement deletion request' }); return; }
  const service = serviceOr503(res); if (!service) return;
  try { res.json(await service.delete(documentId, settlementId, context.activeCompanyId, context.user.id, body.reason)); } catch (error) { if (!handleError(error, res)) throw error; }
}));
