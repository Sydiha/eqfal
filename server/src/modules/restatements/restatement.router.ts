import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import pool from '../../db/pool';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { RestatementError, RestatementService, RLine } from './restatement.service';

export const restatementRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const bad = (m = 'Invalid restatement request') => new RestatementError(400, 'RESTATEMENT_INVALID', m);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[]) => { if (Object.keys(o).some((k) => !keys.includes(k))) throw bad('Unsupported fields'); return o; };
const uuid = (v: unknown) => { if (typeof v !== 'string' || !UUID.test(v)) throw bad(); return v; };
const str = (v: unknown, min: number, max: number) => { if (typeof v !== 'string') throw bad(); const t = v.trim(); if (t.length < min || t.length > max) throw bad(); return t; };
const optStr = (v: unknown, max: number) => (v === undefined || v === null || v === '' ? null : str(v, 1, max));
const ver = (v: unknown) => { if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw bad(); return v; };
const amt = (v: unknown) => { if (typeof v !== 'string' || !MONEY.test(v)) throw bad('Amounts are exact decimal strings'); const [w, f = ''] = v.split('.'); return `${w}.${f.padEnd(2, '0')}`; };
const ctx = (q: Request) => getAuthenticatedContext(q)! as NonNullable<ReturnType<typeof getAuthenticatedContext>> & { activeCompanyId: string };
const run = (fn: (s: RestatementService, q: Request, r: Response) => Promise<void>): RequestHandler => (q: Request, r: Response, n: NextFunction) => {
  if (!pool) { r.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  fn(new RestatementService(pool), q, r).catch((e) => { if (e instanceof RestatementError) { r.status(e.status).json({ error: e.message, code: e.code }); return; } n(e); });
};
const base = [requireAuth, requireActiveCompany];
const write = [requireSameOrigin, requireAuth, requireActiveCompany];
const lines = (v: unknown): RLine[] => {
  if (!Array.isArray(v) || v.length < 2 || v.length > 100) throw bad();
  return v.map((x) => { if (!plain(x)) throw bad(); only(x, ['account_id', 'debit', 'credit', 'memo']);
    return { accountId: uuid(x['account_id']), debit: x['debit'] === undefined ? '0.00' : amt(x['debit']), credit: x['credit'] === undefined ? '0.00' : amt(x['credit']), memo: optStr(x['memo'], 500) }; });
};

restatementRouter.get('/restatements', ...base, requireCapability('restatement.view'), run(async (s, q, r) => {
  const fy = q.query['fiscal_year_id']; if (fy !== undefined) uuid(fy);
  r.json(await s.listCompany(ctx(q).activeCompanyId, fy as string | undefined));
}));
restatementRouter.get('/restatements/:id', ...base, requireCapability('restatement.view'), run(async (s, q, r) => { r.json(await s.getCompany(ctx(q).activeCompanyId, uuid(q.params['id']))); }));
restatementRouter.post('/restatements', ...write, requireCapability('restatement.create'), run(async (s, q, r) => {
  if (!plain(q.body)) throw bad();
  const b = only(q.body, ['correction_case_id', 'title', 'treatment_description', 'basis_reference', 'evidence_reference', 'materiality_note', 'lines']);
  r.status(201).json(await s.createCompany(ctx(q).activeCompanyId, ctx(q).user.id, uuid(b['correction_case_id']), { title: str(b['title'], 1, 200), treatment: str(b['treatment_description'], 10, 4000),
    basis: str(b['basis_reference'], 1, 500), evidence: str(b['evidence_reference'], 1, 500), materialityNote: str(b['materiality_note'], 1, 2000), lines: lines(b['lines']) }));
}));
restatementRouter.post('/restatements/:id/approve', ...write, requireCapability('restatement.approve'), run(async (s, q, r) => {
  if (!plain(q.body)) throw bad(); const b = only(q.body, ['version', 'note']);
  r.json(await s.decideCompany(ctx(q).activeCompanyId, ctx(q).user.id, uuid(q.params['id']), ver(b['version']), 'approve', optStr(b['note'], 1000)));
}));
for (const action of ['reject', 'cancel'] as const) {
  restatementRouter.post(`/restatements/:id/${action}`, ...write, requireCapability(action === 'reject' ? 'restatement.approve' : 'restatement.create'), run(async (s, q, r) => {
    if (!plain(q.body)) throw bad(); const b = only(q.body, ['version', 'reason']);
    r.json(await s.decideCompany(ctx(q).activeCompanyId, ctx(q).user.id, uuid(q.params['id']), ver(b['version']), action, str(b['reason'], 1, 1000)));
  }));
}
// Comparative financial statements of the active company: current year, comparative year as originally reported, approved restatement overlay, restated.
restatementRouter.get('/financial-statements/comparative', ...base, requireCapability('accounting.view'), run(async (s, q, r) => {
  const st = q.query['statement'];
  if (st !== 'profit_or_loss' && st !== 'financial_position') throw bad();
  r.json(await s.comparative(ctx(q).activeCompanyId, st, uuid(q.query['fiscal_year_id']), uuid(q.query['comparative_fiscal_year_id'])));
}));
