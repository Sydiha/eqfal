import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import pool from '../../db/pool';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { FiscalYearClosedError, JournalPostingConflictError, JournalPostingNotFoundError, JournalPostingValidationError, LedgerSourceAuthorityBlockedError } from '../accounting/journal-posting';
import { AccountingPeriodClosedError } from '../monthly-close/accounting-period.guard';
import { CLASSIFICATIONS, CorrectionError, CorrectionService, LineInput, TAX_SCOPES, TREATMENTS } from './correction.service';

export const correctionRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v: unknown): v is string => typeof v === 'string' && DATE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const bad = (m = 'Invalid correction request', code = 'CORRECTION_INVALID') => new CorrectionError(400, code, m);
const ctx = (r: Request) => getAuthenticatedContext(r)! as NonNullable<ReturnType<typeof getAuthenticatedContext>> & { activeCompanyId: string };
const asyncRoute = (h: (q: Request, s: Response, n: NextFunction) => Promise<void>): RequestHandler => (q, s, n) => void h(q, s, n).catch(n);
const str = (v: unknown, min: number, max: number): string => { if (typeof v !== 'string') throw bad(); const t = v.trim(); if (t.length < min || t.length > max) throw bad(); return t; };
const optStr = (v: unknown, max: number): string | null => { if (v === undefined || v === null || v === '') return null; return str(v, 1, max); };
const optUuid = (v: unknown) => { if (v === undefined || v === null || v === '') return null; const id = uuid(v); if (!id) throw bad(); return id; };
const version = (v: unknown): number => { if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw bad(); return v; };
const amount = (v: unknown): string => { const s = typeof v === 'number' ? String(v) : v; if (typeof s !== 'string' || !MONEY.test(s) || Number(s) <= 0) throw bad(); return Number(s).toFixed(2); };

function handle(e: unknown, res: Response): boolean {
  if (e instanceof CorrectionError) { res.status(e.status).json({ error: e.message, code: e.code }); return true; }
  if (e instanceof JournalPostingValidationError) { res.status(400).json({ error: e.message, code: 'CORRECTION_JOURNAL_INVALID' }); return true; }
  if (e instanceof JournalPostingNotFoundError) { res.status(404).json({ error: 'Not found', code: 'CORRECTION_NOT_FOUND' }); return true; }
  if (e instanceof LedgerSourceAuthorityBlockedError) { res.status(409).json({ error: e.message, code: e.code }); return true; }
  if (e instanceof FiscalYearClosedError) { res.status(409).json({ error: e.message, code: 'CORRECTION_POSTING_YEAR_CLOSED' }); return true; }
  if (e instanceof AccountingPeriodClosedError) { res.status(409).json({ error: e.message, code: 'CORRECTION_PERIOD_CLOSED' }); return true; }
  if (e instanceof JournalPostingConflictError) { res.status(409).json({ error: e.message, code: 'CORRECTION_JOURNAL_CONFLICT' }); return true; }
  return false;
}
const run = (fn: (s: CorrectionService, q: Request, r: Response) => Promise<void>): RequestHandler => asyncRoute(async (q, r) => {
  if (!pool) { r.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  try { await fn(new CorrectionService(pool), q, r); } catch (e) { if (!handle(e, r)) throw e; }
});
const caseId = (q: Request) => { const id = uuid(q.params['id']); if (!id) throw new CorrectionError(404, 'CORRECTION_NOT_FOUND', 'Not found'); return id; };
const body = (q: Request, keys: string[]) => { const b = q.body; if (!plain(b) || !only(b, keys)) throw bad(); return b; };
function parseLines(v: unknown): LineInput[] {
  if (!Array.isArray(v)) throw bad();
  return v.map((l) => {
    if (!plain(l) || !only(l, ['account_id', 'debit', 'credit', 'memo'])) throw bad();
    const account = uuid(l['account_id']); if (!account) throw bad();
    const d = l['debit'] === undefined || l['debit'] === '' || l['debit'] === 0 ? '0.00' : amount(l['debit']);
    const k = l['credit'] === undefined || l['credit'] === '' || l['credit'] === 0 ? '0.00' : amount(l['credit']);
    return { accountId: account, debit: d, credit: k, memo: optStr(l['memo'], 500) };
  });
}
const taxScope = (v: unknown) => { const t = v === undefined ? 'none' : v; if (typeof t !== 'string' || !(TAX_SCOPES as readonly string[]).includes(t)) throw bad(); return t; };

const read = [requireAuth, requireActiveCompany, requireCapability('correction.view')];
const write = [requireSameOrigin, requireAuth, requireActiveCompany];

correctionRouter.get('/accounting-corrections', ...read, run(async (s, q, r) => {
  const status = q.query['status']; const fy = q.query['fiscal_year_id']; const limit = q.query['limit'] === undefined ? 200 : Number(q.query['limit']);
  if ((status !== undefined && typeof status !== 'string') || (fy !== undefined && !uuid(fy)) || !Number.isInteger(limit) || limit < 1 || limit > 500) throw bad();
  r.json(await s.list(ctx(q).activeCompanyId, { status: status as string | undefined, fiscalYearId: fy as string | undefined, limit }));
}));
correctionRouter.get('/accounting-corrections/addenda', ...read, run(async (s, q, r) => {
  const fy = uuid(q.query['fiscal_year_id']); if (!fy) throw bad();
  r.json(await s.listAddenda(ctx(q).activeCompanyId, fy));
}));
correctionRouter.post('/accounting-corrections/addenda', ...write, requireCapability('correction.addendum'), run(async (s, q, r) => {
  const b = body(q, ['fiscal_year_id']); const fy = uuid(b['fiscal_year_id']); if (!fy) throw bad();
  const out = await s.issueAddendum(ctx(q).activeCompanyId, ctx(q).user.id, fy);
  r.status(out.replayed ? 200 : 201).json(out);
}));
correctionRouter.get('/accounting-corrections/:id', ...read, run(async (s, q, r) => { r.json(await s.get(ctx(q).activeCompanyId, caseId(q))); }));
correctionRouter.get('/accounting-corrections/:id/impact', ...read, run(async (s, q, r) => { r.json(await s.impact(ctx(q).activeCompanyId, caseId(q))); }));
correctionRouter.post('/accounting-corrections', ...write, requireCapability('correction.create'), run(async (s, q, r) => {
  const b = body(q, ['title', 'description', 'fiscal_year_id', 'original_journal_id', 'omitted_reference', 'tax_scope', 'lines']);
  const fy = uuid(b['fiscal_year_id']); const origin = optUuid(b['original_journal_id']); const omitted = optStr(b['omitted_reference'], 200);
  if (!fy || (origin === null) === (omitted === null)) throw bad('Provide either the original journal or the omitted-transaction reference', 'CORRECTION_ORIGIN_INVALID');
  r.status(201).json(await s.create(ctx(q).activeCompanyId, ctx(q).user.id, {
    title: str(b['title'], 1, 200), description: str(b['description'], 1, 2000), fiscalYearId: fy, originJournalId: origin, omittedReference: omitted,
    taxScope: taxScope(b['tax_scope']), lines: b['lines'] === undefined ? [] : parseLines(b['lines']),
  }));
}));
correctionRouter.patch('/accounting-corrections/:id', ...write, requireCapability('correction.create'), run(async (s, q, r) => {
  const b = body(q, ['title', 'description', 'tax_scope', 'lines', 'version']);
  r.json(await s.updateDraft(ctx(q).activeCompanyId, ctx(q).user.id, caseId(q), version(b['version']), {
    title: str(b['title'], 1, 200), description: str(b['description'], 1, 2000), taxScope: taxScope(b['tax_scope']), lines: parseLines(b['lines']),
  }));
}));
correctionRouter.post('/accounting-corrections/:id/evidence', ...write, requireCapability('correction.create'), run(async (s, q, r) => {
  const b = body(q, ['document_id', 'reference', 'note']); const doc = optUuid(b['document_id']); const ref = optStr(b['reference'], 200);
  if (!doc && !ref) throw bad('A document or a reference is required', 'CORRECTION_EVIDENCE_REQUIRED');
  r.status(201).json(await s.addEvidence(ctx(q).activeCompanyId, ctx(q).user.id, caseId(q), { documentId: doc, reference: ref, note: optStr(b['note'], 1000) }));
}));
correctionRouter.post('/accounting-corrections/:id/assess', ...write, requireCapability('correction.assess'), run(async (s, q, r) => {
  const b = body(q, ['classification', 'materiality', 'assessment_basis', 'treatment', 'planned_posting_date', 'version']);
  const planned = b['planned_posting_date'] === undefined || b['planned_posting_date'] === null || b['planned_posting_date'] === '' ? null : b['planned_posting_date'];
  if (!(CLASSIFICATIONS as readonly string[]).includes(b['classification'] as string) || !['material', 'not_material'].includes(b['materiality'] as string)
    || !(TREATMENTS as readonly string[]).includes(b['treatment'] as string) || (planned !== null && !validDate(planned))) throw bad();
  r.json(await s.assess(ctx(q).activeCompanyId, ctx(q).user.id, caseId(q), version(b['version']), {
    classification: b['classification'] as string, materiality: b['materiality'] as string, basis: str(b['assessment_basis'], 1, 2000), treatment: b['treatment'] as string, plannedDate: planned as string | null,
  }));
}));
correctionRouter.post('/accounting-corrections/:id/approve', ...write, requireCapability('correction.approve'), run(async (s, q, r) => {
  const b = body(q, ['note', 'version']);
  r.json(await s.approve(ctx(q).activeCompanyId, ctx(q).user.id, caseId(q), version(b['version']), optStr(b['note'], 1000)));
}));
correctionRouter.post('/accounting-corrections/:id/reject', ...write, requireCapability('correction.approve'), run(async (s, q, r) => {
  const b = body(q, ['reason', 'version']);
  r.json(await s.close(ctx(q).activeCompanyId, ctx(q).user.id, caseId(q), version(b['version']), 'reject', str(b['reason'], 1, 1000)));
}));
correctionRouter.post('/accounting-corrections/:id/cancel', ...write, requireCapability('correction.create'), run(async (s, q, r) => {
  const b = body(q, ['reason', 'version']);
  r.json(await s.close(ctx(q).activeCompanyId, ctx(q).user.id, caseId(q), version(b['version']), 'cancel', str(b['reason'], 1, 1000)));
}));
correctionRouter.post('/accounting-corrections/:id/post', ...write, requireCapability('correction.post'), run(async (s, q, r) => {
  const b = body(q, ['idempotency_key', 'posting_date', 'amounts']);
  const key = str(b['idempotency_key'], 8, 100); if (!validDate(b['posting_date'])) throw bad();
  let amounts: Array<{ lineId: string; amount: string }> | null = null;
  if (b['amounts'] !== undefined) {
    if (!Array.isArray(b['amounts']) || !b['amounts'].length) throw bad();
    amounts = b['amounts'].map((a) => { if (!plain(a) || !only(a, ['line_id', 'amount']) || !uuid(a['line_id'])) throw bad(); return { lineId: a['line_id'] as string, amount: amount(a['amount']) }; });
  }
  const out = await s.post(ctx(q).activeCompanyId, ctx(q).user.id, caseId(q), { key, date: b['posting_date'], amounts });
  r.status(out.replayed ? 200 : 201).json(out);
}));
