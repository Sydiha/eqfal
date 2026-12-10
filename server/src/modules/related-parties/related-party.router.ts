import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import pool from '../../db/pool';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { FiscalYearClosedError, JournalPostingConflictError, JournalPostingNotFoundError, JournalPostingValidationError, LedgerSourceAuthorityBlockedError } from '../accounting/journal-posting';
import { AccountingPeriodClosedError } from '../monthly-close/accounting-period.guard';
import { isRelatedPartyType } from '../accounting/related-party-posting';
import { PartnerTransactionError, PartnerTransactionService } from '../partners/partner-transaction.service';
import { RELATIONSHIPS, RelatedPartyError, RelatedPartyService, Relationship, TxInput } from './related-party.service';

export const relatedPartyRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v: unknown): v is string => typeof v === 'string' && DATE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const bad = (m = 'Invalid related-party request', code = 'RELATED_PARTY_INVALID') => new RelatedPartyError(400, code, m);
const ctx = (r: Request) => getAuthenticatedContext(r)! as NonNullable<ReturnType<typeof getAuthenticatedContext>> & { activeCompanyId: string };
const asyncRoute = (h: (q: Request, s: Response, n: NextFunction) => Promise<void>): RequestHandler => (q, s, n) => void h(q, s, n).catch(n);
function handle(e: unknown, res: Response): boolean {
  if (e instanceof RelatedPartyError || e instanceof PartnerTransactionError) { res.status(e.status).json({ error: e.message, code: e.code }); return true; }
  if (e instanceof JournalPostingValidationError) { res.status(400).json({ error: e.message, code: 'RELATED_PARTY_JOURNAL_INVALID' }); return true; }
  if (e instanceof JournalPostingNotFoundError) { res.status(404).json({ error: 'Not found', code: 'RELATED_PARTY_TRANSACTION_NOT_FOUND' }); return true; }
  if (e instanceof LedgerSourceAuthorityBlockedError) { res.status(409).json({ error: e.message, code: e.code }); return true; }
  if (e instanceof FiscalYearClosedError) { res.status(409).json({ error: e.message, code: 'RELATED_PARTY_FISCAL_YEAR_CLOSED' }); return true; }
  if (e instanceof AccountingPeriodClosedError) { res.status(409).json({ error: e.message, code: 'RELATED_PARTY_PERIOD_CLOSED' }); return true; }
  if (e instanceof JournalPostingConflictError) { res.status(409).json({ error: e.message, code: 'RELATED_PARTY_JOURNAL_CONFLICT' }); return true; }
  return false;
}
const run = (fn: (s: RelatedPartyService, q: Request, r: Response) => Promise<void>): RequestHandler => asyncRoute(async (q, r) => {
  if (!pool) { r.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  try { await fn(new RelatedPartyService(pool), q, r); } catch (e) { if (!handle(e, r)) throw e; }
});
const text = (v: unknown, max: number): string | null => { if (v == null) return null; if (typeof v !== 'string') throw bad(); const t = v.trim(); if (!t) return null; if (t.length > max) throw bad(); return t; };
const optUuid = (v: unknown) => { if (v === null || v === undefined || v === '') return null; const id = uuid(v); if (!id) throw bad(); return id; };
const intVersion = (v: unknown): number => { if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw bad(); return v; };

function parseTx(body: unknown): TxInput {
  if (!plain(body) || !only(body, ['related_party_id', 'transaction_type', 'transaction_date', 'amount', 'channel', 'bank_account_id', 'bank_transaction_id', 'document_id', 'reference', 'description', 'version'])) throw bad();
  const partyId = uuid(body['related_party_id']);
  const type = body['transaction_type'];
  const amount = typeof body['amount'] === 'number' ? String(body['amount']) : body['amount'];
  if (!partyId || !isRelatedPartyType(type) || !validDate(body['transaction_date']) || typeof amount !== 'string' || !MONEY.test(amount) || Number(amount) <= 0) throw bad();
  if (body['channel'] !== 'bank' && body['channel'] !== 'cash') throw bad();
  return { relatedPartyId: partyId, type, date: body['transaction_date'], amount: Number(amount).toFixed(2), channel: body['channel'], bankAccountId: optUuid(body['bank_account_id']),
    bankTransactionId: optUuid(body['bank_transaction_id']), documentId: optUuid(body['document_id']), reference: text(body['reference'], 200), description: text(body['description'], 1000) };
}
const read = [requireAuth, requireActiveCompany, requireCapability('related_party.view')];
const write = [requireSameOrigin, requireAuth, requireActiveCompany];
const manage = requireCapability('related_party.manage');

relatedPartyRouter.get('/related-parties', ...read, run(async (s, q, r) => { r.json(await s.listParties(ctx(q).activeCompanyId)); }));
relatedPartyRouter.post('/related-parties', ...write, manage, run(async (s, q, r) => {
  const b = q.body;
  if (!plain(b) || !only(b, ['name', 'relationship_type', 'linked_company_id']) || typeof b['name'] !== 'string' || !b['name'].trim() || b['name'].trim().length > 200 || !(RELATIONSHIPS as readonly string[]).includes(b['relationship_type'] as string)) throw bad();
  r.status(201).json(await s.createParty(ctx(q).activeCompanyId, ctx(q).user.id, { name: b['name'].trim(), relationship: b['relationship_type'] as Relationship, linkedCompanyId: optUuid(b['linked_company_id']) }));
}));
relatedPartyRouter.patch('/related-parties/:id', ...write, manage, run(async (s, q, r) => {
  const id = uuid(q.params['id']); const b = q.body;
  if (!id || !plain(b) || !only(b, ['name', 'relationship_type', 'is_active', 'version']) || typeof b['name'] !== 'string' || !b['name'].trim() || b['name'].trim().length > 200
    || !(RELATIONSHIPS as readonly string[]).includes(b['relationship_type'] as string) || typeof b['is_active'] !== 'boolean') throw bad();
  r.json(await s.updateParty(ctx(q).activeCompanyId, ctx(q).user.id, id, { name: b['name'].trim(), relationship: b['relationship_type'] as Relationship, isActive: b['is_active'], version: intVersion(b['version']) }));
}));

relatedPartyRouter.get('/related-parties/balances', ...read, run(async (s, q, r) => {
  const asOf = q.query['as_of']; if (!validDate(asOf)) throw bad('as_of must be a valid date');
  r.json(await s.balances(ctx(q).activeCompanyId, asOf));
}));
relatedPartyRouter.get('/related-parties/account-mappings', ...read, run(async (s, q, r) => { r.json(await s.mappings(ctx(q).activeCompanyId, ctx(q).capabilities.includes('related_party.manage'))); }));
relatedPartyRouter.put('/related-parties/:id/account-mappings/:key', ...write, manage, run(async (s, q, r) => {
  const id = uuid(q.params['id']); const b = q.body;
  if (!id || !plain(b) || !only(b, ['account_id']) || !uuid(b['account_id'])) throw bad();
  await s.setMapping(ctx(q).activeCompanyId, ctx(q).user.id, id, q.params['key'], b['account_id'] as string);
  r.json(await s.mappings(ctx(q).activeCompanyId, true));
}));
relatedPartyRouter.delete('/related-parties/:id/account-mappings/:key', ...write, manage, run(async (s, q, r) => {
  const id = uuid(q.params['id']); if (!id) throw bad();
  await s.clearMapping(ctx(q).activeCompanyId, ctx(q).user.id, id, q.params['key']);
  r.json(await s.mappings(ctx(q).activeCompanyId, true));
}));
// The cash/bank ledger account is shared with partner transactions (one mapping per bank account); a related-party manager may set it without partner permissions.
relatedPartyRouter.put('/related-parties/cash-account-mappings/:target', ...write, manage, run(async (_s, q, r) => {
  const target = q.params['target'] === 'cash' ? null : uuid(q.params['target']) ?? undefined; const b = q.body;
  if (target === undefined || !plain(b) || !only(b, ['account_id']) || !uuid(b['account_id'])) throw bad();
  if (!pool) return;
  await new PartnerTransactionService(pool).setCashMapping(ctx(q).activeCompanyId, ctx(q).user.id, target, b['account_id'] as string);
  r.json(await new RelatedPartyService(pool).mappings(ctx(q).activeCompanyId, true));
}));

relatedPartyRouter.get('/related-parties/transactions', ...read, run(async (s, q, r) => {
  const partyId = q.query['related_party_id'] === undefined ? undefined : uuid(q.query['related_party_id']);
  const status = q.query['status']; const from = q.query['from']; const to = q.query['to'];
  const limit = q.query['limit'] === undefined ? 200 : Number(q.query['limit']);
  if (partyId === null || (status !== undefined && (typeof status !== 'string' || !['draft', 'posted', 'reversed'].includes(status))) || (from !== undefined && !validDate(from)) || (to !== undefined && !validDate(to)) || !Number.isInteger(limit) || limit < 1 || limit > 500) throw bad();
  if (typeof from === 'string' && typeof to === 'string' && to < from) throw bad('Invalid date range: the "to" date is before the "from" date');
  r.json(await s.list(ctx(q).activeCompanyId, { partyId, status: status as string | undefined, from: from as string | undefined, to: to as string | undefined, limit }));
}));
relatedPartyRouter.get('/related-parties/transactions/:id', ...read, run(async (s, q, r) => {
  const id = uuid(q.params['id']); if (!id) throw new RelatedPartyError(404, 'RELATED_PARTY_TRANSACTION_NOT_FOUND', 'Not found');
  r.json(await s.get(ctx(q).activeCompanyId, id));
}));
relatedPartyRouter.post('/related-parties/transactions', ...write, requireCapability('related_party.transaction.create'), run(async (s, q, r) => {
  const input = parseTx(q.body); if ('version' in (q.body as Record<string, unknown>)) throw bad();
  r.status(201).json(await s.create(ctx(q).activeCompanyId, ctx(q).user.id, input));
}));
relatedPartyRouter.patch('/related-parties/transactions/:id', ...write, requireCapability('related_party.transaction.create'), run(async (s, q, r) => {
  const id = uuid(q.params['id']); if (!id) throw new RelatedPartyError(404, 'RELATED_PARTY_TRANSACTION_NOT_FOUND', 'Not found');
  r.json(await s.update(ctx(q).activeCompanyId, ctx(q).user.id, id, parseTx(q.body), intVersion((q.body as Record<string, unknown> | undefined)?.['version'])));
}));
relatedPartyRouter.delete('/related-parties/transactions/:id', ...write, requireCapability('related_party.transaction.create'), run(async (s, q, r) => {
  const id = uuid(q.params['id']); const v = Number(q.query['version']);
  if (!id || !Number.isInteger(v) || v < 1) throw bad();
  await s.remove(ctx(q).activeCompanyId, ctx(q).user.id, id, v); r.status(204).end();
}));
relatedPartyRouter.post('/related-parties/transactions/:id/post', ...write, requireCapability('related_party.transaction.post'), run(async (s, q, r) => {
  const id = uuid(q.params['id']); if (!id) throw new RelatedPartyError(404, 'RELATED_PARTY_TRANSACTION_NOT_FOUND', 'Not found');
  if (!(q.body === undefined || (plain(q.body) && Object.keys(q.body).length === 0))) throw bad();
  r.json(await s.post(ctx(q).activeCompanyId, ctx(q).user.id, id));
}));
relatedPartyRouter.post('/related-parties/transactions/:id/reverse', ...write, requireCapability('related_party.transaction.reverse'), run(async (s, q, r) => {
  const id = uuid(q.params['id']); const b = q.body;
  if (!id || !plain(b) || !only(b, ['reversal_date', 'reason']) || !validDate(b['reversal_date']) || typeof b['reason'] !== 'string' || !b['reason'].trim() || b['reason'].trim().length > 500) throw bad('A reversal date and a reason of 1-500 characters are required');
  r.json(await s.reverse(ctx(q).activeCompanyId, ctx(q).user.id, id, { date: b['reversal_date'], reason: b['reason'].trim() }));
}));
relatedPartyRouter.post('/related-parties/transactions/:id/link', ...write, requireCapability('related_party.reconcile'), run(async (s, q, r) => {
  const id = uuid(q.params['id']); const b = q.body;
  if (!id || !plain(b) || !only(b, ['counterpart_company_id', 'counterpart_transaction_id']) || !uuid(b['counterpart_company_id']) || !uuid(b['counterpart_transaction_id'])) throw bad();
  r.json(await s.link(ctx(q).activeCompanyId, ctx(q).user.id, id, b['counterpart_company_id'] as string, b['counterpart_transaction_id'] as string));
}));
relatedPartyRouter.get('/related-parties/:id/statement', ...read, run(async (s, q, r) => {
  const id = uuid(q.params['id']); const from = q.query['from']; const to = q.query['to'];
  if (!id || !validDate(from) || !validDate(to) || to < from) throw bad('A valid from/to range is required');
  r.json(await s.statement(ctx(q).activeCompanyId, id, from, to));
}));
relatedPartyRouter.get('/related-parties/:id/reconciliation', ...read, requireCapability('related_party.reconcile'), run(async (s, q, r) => {
  const id = uuid(q.params['id']); const asOf = q.query['as_of'];
  if (!id || !validDate(asOf)) throw bad('A valid as_of date is required');
  r.json(await s.reconciliation(ctx(q).activeCompanyId, ctx(q).user.id, id, asOf));
}));
