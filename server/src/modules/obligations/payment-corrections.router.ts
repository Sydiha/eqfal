import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import type { Pool } from 'pg';
import pool from '../../db/pool';
import { isCalendarDate } from '../../shared/validation-errors';
import { JournalPostingConflictError, JournalPostingValidationError } from '../accounting/journal-posting-errors';
import { SettlementJournalBlockedError } from '../accounting/obligation-settlement-posting';
import { SourceCorrectionError, SourceCorrectionService } from '../accounting/source-correction.service';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { AssetRuleError } from '../fixed-assets/asset-rule-error';
import { CounterpartyBalanceError, CounterpartyBalanceService } from './counterparty-balance.service';
import { MAX_SETTLEMENT_OBLIGATIONS, obligationErrorResponse } from './obligation.router';

/** Corrections of posted payments and recognitions (G-08), counterparty advances and offsets (G-13). */
export const paymentCorrectionsRouter = Router();
type Body = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const invalid = (code = 'PAYMENT_CORRECTION_INVALID') => new CounterpartyBalanceError(400, code, 'Invalid request');
const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const optionalId = (v: unknown): string | null => { if (v === undefined || v === null) return null; if (!isId(v)) throw invalid(); return v; };
const id = (v: unknown): string => { if (!isId(v)) throw invalid(); return v; };
const money = (v: unknown): string => { if (typeof v !== 'string' || !/^\d{1,16}(\.\d{1,2})?$/.test(v) || !/[1-9]/.test(v)) throw invalid(); return v; };
const text = (v: unknown, max = 500): string | null => { if (v === undefined || v === null) return null; if (typeof v !== 'string' || v.trim().length > max) throw invalid(); return v.trim() || null; };
const reason = (v: unknown): string => text(v) ?? (() => { throw invalid(); })();
const body = (raw: unknown, keys: string[]): Body => { if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((k) => !keys.includes(k))) throw invalid(); return raw as Body; };

function handle(error: unknown, res: Response) {
  if (error instanceof CounterpartyBalanceError || error instanceof SourceCorrectionError || error instanceof AssetRuleError) res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
  else if (error instanceof SettlementJournalBlockedError) res.status(409).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
  else if (error instanceof JournalPostingValidationError) res.status(400).json({ error: error.message });
  else if (error instanceof JournalPostingConflictError) res.status(409).json({ error: error.message, ...('code' in error ? { code: (error as { code?: unknown }).code } : {}) });
  else obligationErrorResponse(error, res);
}
const route = (run: (db: Pool, req: Request, companyId: string, actor: string, capabilities: string[]) => Promise<unknown>, status = 200): RequestHandler => (req, res, next: NextFunction) => void (async () => {
  if (!pool) { res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  const context = getAuthenticatedContext(req)!;
  try { res.status(status).json(await run(pool, req, context.activeCompanyId!, context.user.id, context.capabilities)); } catch (error) { handle(error, res); }
})().catch(next);
const read = [requireAuth, requireActiveCompany] as const, write = [requireSameOrigin, ...read] as const;

// The service checks the permission of the source as well; the reversal permission is the common part.
paymentCorrectionsRouter.post('/journals/:id/correct-source', ...write, requireCapability('accounting.journal.reverse'), route((db, req, company, actor, capabilities) => {
  const b = body(req.body, ['reason', 'replace']);
  if (b.replace !== undefined && typeof b.replace !== 'boolean') throw invalid();
  return new SourceCorrectionService(db).correct(company, actor, capabilities, id(req.params.id), reason(b.reason), b.replace !== false);
}, 201));
paymentCorrectionsRouter.get('/posted-corrections', ...read, requireCapability('accounting.view'), route((db, req, company) => new SourceCorrectionService(db).history(company, {
  obligationId: optionalId(req.query.obligation_id) ?? undefined, documentId: optionalId(req.query.document_id) ?? undefined, bankTransactionId: optionalId(req.query.bank_transaction_id) ?? undefined })));

// Registering a balance recognises it, posts its entry and links the bank row, so it needs the permission of each step.
paymentCorrectionsRouter.post('/obligation-advances', ...write, requireCapability('obligation.create'), requireCapability('obligation.confirm'), requireCapability('obligation.settlement.create'), requireCapability('accounting.journal.post'), route((db, req, company, actor) => {
  const b = body(req.body, ['bank_transaction_id', 'counterparty_id', 'amount', 'balance_account_id', 'control_account_id', 'not_consideration', 'allocations', 'note']), list = b.allocations ?? [];
  if (!Array.isArray(list) || list.length >= MAX_SETTLEMENT_OBLIGATIONS || (b.not_consideration !== undefined && typeof b.not_consideration !== 'boolean')) throw invalid();
  const allocations = list.map((x) => { const y = body(x, ['obligation_id', 'amount']); return { oid: id(y.obligation_id), value: money(y.amount) }; });
  if (new Set(allocations.map((x) => x.oid)).size !== allocations.length) throw invalid();
  return new CounterpartyBalanceService(db).createAdvance(company, actor, { bankTransactionId: id(b.bank_transaction_id), counterpartyId: id(b.counterparty_id), amount: money(b.amount), balanceAccountId: id(b.balance_account_id),
    controlAccountId: optionalId(b.control_account_id), notConsideration: b.not_consideration === true, allocations, note: text(b.note) });
}, 201));
paymentCorrectionsRouter.get('/obligation-offsets', ...read, requireCapability('obligation.view'), route((db, _req, company) => new CounterpartyBalanceService(db).offsets(company)));
paymentCorrectionsRouter.post('/obligation-offsets', ...write, requireCapability('obligation.settlement.create'), requireCapability('accounting.journal.post'), route((db, req, company, actor) => {
  const b = body(req.body, ['payable_obligation_id', 'receivable_obligation_id', 'amount', 'offset_date', 'payable_account_id', 'receivable_account_id', 'note']);
  if (!isCalendarDate(b.offset_date)) throw invalid();
  return new CounterpartyBalanceService(db).createOffset(company, actor, { payableId: id(b.payable_obligation_id), receivableId: id(b.receivable_obligation_id), amount: money(b.amount), date: b.offset_date,
    payableAccountId: optionalId(b.payable_account_id), receivableAccountId: optionalId(b.receivable_account_id), note: text(b.note) });
}, 201));
paymentCorrectionsRouter.post('/obligation-offsets/:id/reverse', ...write, requireCapability('obligation.settlement.remove'), requireCapability('accounting.journal.reverse'), route((db, req, company, actor) =>
  new CounterpartyBalanceService(db).reverseOffset(company, actor, id(req.params.id), reason(body(req.body, ['reason']).reason)), 201));
