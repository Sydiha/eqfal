import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import config from '../../config';
import pool from '../../db/pool';
import { getStorage } from '../../storage/storage.factory';
import { readVerified } from '../../storage/integrity';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { buildAuditPackage, documentsPage, EVIDENCE_SQL, ExternalAuditSourceChangedError, ledgerPage, pagedRead } from './external-audit-package';
import { EXTERNAL_AUDIT_ACCESS, EXTERNAL_AUDIT_GRANT_MANAGE, ExternalAuditConflictError, ExternalAuditForbiddenError, ExternalAuditNotFoundError, ExternalAuditService } from './external-audit.service';

export const externalAuditRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const storage = getStorage('documents', config.documentStorageDir);
const noStore: RequestHandler = (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); };
const base = [noStore, requireAuth, requireActiveCompany];
const pageParams = (req: Request, max: number): { offset: number; limit: number; token: string } | null => {
  const token = req.query['token'];
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  const num = (v: unknown, d: number) => v === undefined ? d : typeof v === 'string' && /^\d{1,7}$/.test(v) ? Number(v) : NaN;
  const offset = num(req.query['offset'], 0), limit = num(req.query['limit'], max);
  return Number.isNaN(offset) || Number.isNaN(limit) || limit < 1 || limit > max ? null : { offset, limit, token };
};
const ctx = (req: Request) => getAuthenticatedContext(req)! as NonNullable<ReturnType<typeof getAuthenticatedContext>> & { activeCompanyId: string };
const route = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => (req, res, next) => void fn(req, res).catch((e) => handle(e, res, next));
function handle(e: unknown, res: Response, next: NextFunction) {
  if (e instanceof ExternalAuditNotFoundError) res.status(404).json({ error: 'Not found' });
  else if (e instanceof ExternalAuditForbiddenError) res.status(403).json({ error: 'Forbidden', code: e.code });
  else if (e instanceof ExternalAuditSourceChangedError) res.status(409).json({ error: e.message, code: e.code });
  else if (e instanceof ExternalAuditConflictError) res.status(409).json({ error: e.message, code: e.code });
  else next(e);
}
const service = (res: Response) => { if (!pool) { res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return null; } return new ExternalAuditService(pool); };

/**
 * Least privilege, enforced on the server for every auditor request: the caller must hold EXACTLY the auditor capability. A role that ever gains any other
 * capability stops working in this portal (fail closed), so an escalated role can neither use it nor be mistaken for a safe one.
 */
const onlyAuditor: RequestHandler = (req, res, next) => {
  const caps = ctx(req).capabilities;
  if (caps.length !== 1 || caps[0] !== EXTERNAL_AUDIT_ACCESS) { res.status(403).json({ error: 'Forbidden', code: 'EXTERNAL_AUDIT_ROLE_NOT_RESTRICTED' }); return; }
  next();
};
const yearGate = (req: Request, res: Response): string | null => {
  const id = req.params['fiscalYearId'] as string;
  if (!UUID.test(id)) { res.status(400).json({ error: 'Invalid fiscal year' }); return null; }
  return id;
};

// ── Access management (internal users holding external_audit.grant.manage) ──
externalAuditRouter.get('/external-audit/grants', ...base, requireCapability(EXTERNAL_AUDIT_GRANT_MANAGE), route(async (req, res) => {
  const s = service(res); if (!s) return; res.json({ grants: await s.list(ctx(req).activeCompanyId) });
}));
externalAuditRouter.get('/external-audit/options', ...base, requireCapability(EXTERNAL_AUDIT_GRANT_MANAGE), route(async (req, res) => {
  const s = service(res); if (!s) return; res.json(await s.options(ctx(req).activeCompanyId, ctx(req).user.id));
}));
externalAuditRouter.post('/external-audit/grants', requireSameOrigin, ...base, requireCapability(EXTERNAL_AUDIT_GRANT_MANAGE), route(async (req, res) => {
  const b = req.body as Record<string, unknown> | null;
  const text = (v: unknown, n: number) => v === undefined || v === null || (typeof v === 'string' && v.trim().length > 0 && v.length <= n);
  const expires = b?.['expires_at'];
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !['membership_id', 'fiscal_year_id', 'expires_at', 'note'].includes(k))
    || typeof b['membership_id'] !== 'string' || !UUID.test(b['membership_id']) || typeof b['fiscal_year_id'] !== 'string' || !UUID.test(b['fiscal_year_id'])
    || !(expires === undefined || expires === null || (typeof expires === 'string' && !Number.isNaN(Date.parse(expires)))) || !text(b['note'], 500)) {
    res.status(400).json({ error: 'Invalid request', code: 'VALIDATION_FAILED' }); return;
  }
  const s = service(res); if (!s) return;
  const grant = await s.grant(ctx(req).activeCompanyId, ctx(req).user.id, { membershipId: b['membership_id'], fiscalYearId: b['fiscal_year_id'], expiresAt: typeof expires === 'string' ? new Date(expires).toISOString() : null, note: (b['note'] as string | null | undefined)?.trim() ?? null });
  res.status(201).json({ grant });
}));
externalAuditRouter.post('/external-audit/grants/:grantId/revoke', requireSameOrigin, ...base, requireCapability(EXTERNAL_AUDIT_GRANT_MANAGE), route(async (req, res) => {
  if (!UUID.test(req.params['grantId']!)) { res.status(400).json({ error: 'Invalid request' }); return; }
  const s = service(res); if (!s) return; res.json({ grant: await s.revoke(ctx(req).activeCompanyId, ctx(req).user.id, req.params['grantId']!) });
}));

// ── Auditor portal (read-only; every request re-checks membership, role and an unrevoked grant for exactly this company and fiscal year) ──
externalAuditRouter.get('/external-audit/years', ...base, requireCapability(EXTERNAL_AUDIT_ACCESS), onlyAuditor, route(async (req, res) => {
  const s = service(res); if (!s) return; res.json({ years: await s.yearsFor(ctx(req).activeCompanyId, ctx(req).user.id) });
}));
externalAuditRouter.get('/external-audit/years/:fiscalYearId/package', ...base, requireCapability(EXTERNAL_AUDIT_ACCESS), onlyAuditor, route(async (req, res) => {
  const fy = yearGate(req, res); if (!fy) return; const s = service(res); if (!s || !pool) return;
  const c = ctx(req); const { grantId } = await s.authorize(c.activeCompanyId, c.user.id, fy);
  const pkg = await buildAuditPackage(pool, c.activeCompanyId, fy);
  await s.logAccess(c.activeCompanyId, c.user.id, 'external_audit.package_viewed', fy, { grant_id: grantId });
  res.setHeader('Cache-Control', 'no-store'); res.json(pkg);
}));
externalAuditRouter.get('/external-audit/years/:fiscalYearId/ledger', ...base, requireCapability(EXTERNAL_AUDIT_ACCESS), onlyAuditor, route(async (req, res) => {
  const fy = yearGate(req, res); if (!fy) return; const s = service(res); if (!s || !pool) return; const p = pageParams(req, 400); if (!p) { res.status(400).json({ error: 'Invalid request', code: 'VALIDATION_FAILED' }); return; }
  const c = ctx(req); await s.authorize(c.activeCompanyId, c.user.id, fy); res.json(await pagedRead(pool, c.activeCompanyId, fy, p.token, (db) => ledgerPage(db, c.activeCompanyId, fy, p.offset, p.limit)));
}));
externalAuditRouter.get('/external-audit/years/:fiscalYearId/documents', ...base, requireCapability(EXTERNAL_AUDIT_ACCESS), onlyAuditor, route(async (req, res) => {
  const fy = yearGate(req, res); if (!fy) return; const s = service(res); if (!s || !pool) return; const p = pageParams(req, 2000); if (!p) { res.status(400).json({ error: 'Invalid request', code: 'VALIDATION_FAILED' }); return; }
  const c = ctx(req); await s.authorize(c.activeCompanyId, c.user.id, fy); res.json(await pagedRead(pool, c.activeCompanyId, fy, p.token, (db) => documentsPage(db, c.activeCompanyId, fy, p.offset, p.limit)));
}));
externalAuditRouter.get('/external-audit/years/:fiscalYearId/documents/:documentId/file', ...base, requireCapability(EXTERNAL_AUDIT_ACCESS), onlyAuditor, route(async (req, res) => {
  const fy = yearGate(req, res); if (!fy) return; const s = service(res); if (!s || !pool) return;
  const docId = req.params['documentId']!; if (!UUID.test(docId)) { res.status(400).json({ error: 'Invalid document' }); return; }
  const c = ctx(req); const { grantId } = await s.authorize(c.activeCompanyId, c.user.id, fy);
  const fyRow = (await pool.query<{ start_date: string; end_date: string }>('SELECT start_date::text,end_date::text FROM fiscal_years WHERE id=$1 AND company_id=$2', [fy, c.activeCompanyId])).rows[0];
  if (!fyRow) { res.status(404).json({ error: 'Not found' }); return; }
  const doc = (await pool.query<{ id: string; original_filename: string; mime_type: string; sha256: string; storage_key: string }>(
    EVIDENCE_SQL.replace('SELECT d.id,', 'SELECT d.storage_key,d.id,') + ' AND d.id=$4', [c.activeCompanyId, fyRow.start_date, fyRow.end_date, docId])).rows[0];
  if (!doc) { res.status(404).json({ error: 'Document not found' }); return; }
  let data: Buffer;
  try { data = await readVerified(storage, doc.storage_key, doc.sha256); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') { res.status(404).json({ error: 'Document file not found' }); return; } throw e; }
  await s.logAccess(c.activeCompanyId, c.user.id, 'external_audit.document_downloaded', doc.id, { grant_id: grantId, fiscal_year_id: fy });
  res.setHeader('Content-Type', doc.mime_type); res.setHeader('Content-Length', String(data.length)); res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(doc.original_filename)}`); res.status(200).send(data);
}));
