import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import pool from '../../db/pool';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { DATE_RANGE_INVALID, INVALID_DATE, VALIDATION_FAILED, validationBody, type FieldIssues } from '../../shared/validation-errors';
import { auditLogFacets, searchAuditLog, AuditLogFilters } from './audit-log.query';

/**
 * Audit Log viewer. Strictly read-only: only GET routes exist (no create/update/delete),
 * and every query is bound to the session's active company, never to a client-supplied one.
 */
export const auditLogRouter = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const asyncRoute = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req: Request, res: Response, next: NextFunction) => void handler(req, res).catch(next);
const guards = [requireAuth, requireActiveCompany, requireCapability('audit.view')];
const MAX_LIMIT = 100;

/** Names the filter(s) that made the request invalid so the screen can point at them (AUD-02). */
function auditLogIssue(query: Request['query']) {
  const fields: FieldIssues = {};
  const from = single(query.from, 10), to = single(query.to, 10);
  if (from === null || (from && !validDate(from))) fields['from'] = INVALID_DATE;
  if (to === null || (to && !validDate(to))) fields['to'] = INVALID_DATE;
  if (!fields['from'] && !fields['to'] && from && to && from > to) { fields['from'] = DATE_RANGE_INVALID; fields['to'] = DATE_RANGE_INVALID; }
  for (const key of ['entity_id', 'actor_user_id']) { const v = single(query[key], 36); if (v === null || (v && !UUID.test(v))) fields[key] = 'INVALID_IDENTIFIER'; }
  for (const [key, max] of [['q', 200], ['action', 100], ['entity_type', 100]] as const) if (single(query[key], max) === null) fields[key] = 'VALUE_TOO_LONG';
  for (const key of ['limit', 'offset']) { const v = single(query[key], 9); if (v === null || (v !== undefined && !/^\d+$/.test(v))) fields[key] = 'INVALID_NUMBER'; }
  const issues = Object.values(fields);
  const code = issues.includes(DATE_RANGE_INVALID) ? DATE_RANGE_INVALID : issues.includes(INVALID_DATE) ? INVALID_DATE : VALIDATION_FAILED;
  return validationBody(code, fields, 'Invalid audit log request');
}

function single(value: unknown, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  return trimmed.length <= max ? trimmed : null;
}
function validDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

function parseFilters(query: Request['query']): AuditLogFilters | null {
  const q = single(query.q, 200), action = single(query.action, 100), entityType = single(query.entity_type, 100);
  const entityId = single(query.entity_id, 36), actor = single(query.actor_user_id, 36);
  const from = single(query.from, 10), to = single(query.to, 10);
  if ([q, action, entityType, entityId, actor, from, to].some((v) => v === null)) return null;
  if ((entityId && !UUID.test(entityId)) || (actor && !UUID.test(actor))) return null;
  if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) return null;
  const limitRaw = single(query.limit, 4), offsetRaw = single(query.offset, 9);
  if (limitRaw === null || offsetRaw === null) return null;
  const limit = limitRaw === undefined ? 50 : /^\d+$/.test(limitRaw) ? Number(limitRaw) : NaN;
  const offset = offsetRaw === undefined ? 0 : /^\d+$/.test(offsetRaw) ? Number(offsetRaw) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT || !Number.isInteger(offset)) return null;
  return { q: q ?? undefined, action: action ?? undefined, entity_type: entityType ?? undefined, entity_id: entityId ?? undefined, actor_user_id: actor ?? undefined, from: from ?? undefined, to: to ?? undefined, limit, offset };
}

auditLogRouter.get('/audit-log', ...guards, asyncRoute(async (req, res) => {
  if (!pool) { res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  const filters = parseFilters(req.query);
  if (!filters) { res.status(400).json(auditLogIssue(req.query)); return; }
  const companyId = getAuthenticatedContext(req)!.activeCompanyId!;
  const salaryVisible = getAuthenticatedContext(req)!.capabilities.includes('employee_cost.salary.view');
  const result = await searchAuditLog(pool, companyId, filters, salaryVisible, getAuthenticatedContext(req)!.capabilities.includes('payroll.view'));
  res.json({ ...result, limit: filters.limit, offset: filters.offset });
}));

auditLogRouter.get('/audit-log/facets', ...guards, asyncRoute(async (req, res) => {
  if (!pool) { res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  const context = getAuthenticatedContext(req)!;
  res.json(await auditLogFacets(pool, context.activeCompanyId!, context.capabilities.includes('employee_cost.salary.view'), context.capabilities.includes('payroll.view')));
}));
