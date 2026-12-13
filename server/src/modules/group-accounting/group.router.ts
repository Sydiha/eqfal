import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import pool from '../../db/pool';
import { getAuthenticatedContext, requireAuth } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { GROUP_CAPABILITIES, GroupError, gErr, translateDbError } from './group.access';
import { cents } from '../accounting/cutover-supplements';
import { GroupService } from './group.service';
import { GroupRunService } from './group-run.service';
import { GroupAcquisitionService } from './group-acquisition.service';
import { GroupStatementService } from './group-statement.service';
import { EQUITY_COMPONENTS, FORMATION_TYPES, GroupConsolidationService } from './group-consolidation.service';
import { RestatementError, RestatementService } from '../restatements/restatement.service';

/** Group routes are NOT company-scoped: authorization is explicit group membership plus per-company access checks inside the services. */
export const groupRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const PCT = /^(?:100(?:\.0{1,4})?|\d{1,2}(?:\.\d{1,4})?)$/;
const bad = (m = 'Invalid group request') => gErr(400, 'GROUP_INVALID', m);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[]) => { if (Object.keys(o).some((k) => !keys.includes(k))) throw bad('Unsupported fields'); return o; };
const body = (q: Request, keys: string[]) => { if (!plain(q.body)) throw bad(); return only(q.body, keys); };
const id = (v: unknown) => { if (typeof v !== 'string' || !UUID.test(v)) throw bad(); return v; };
const optId = (v: unknown) => (v === undefined || v === null || v === '' ? null : id(v));
const date = (v: unknown) => {
  if (typeof v !== 'string' || !DATE.test(v)) throw bad();
  const t = new Date(`${v}T00:00:00Z`).getTime();
  const year = Number(v.slice(0, 4));
  if (Number.isNaN(t) || year < 1900 || year > 2999 || new Date(t).toISOString().slice(0, 10) !== v) throw bad('Invalid date');
  return v;
};
/** A reversed or empty range gets its own stable code so the client can point at the two date fields instead of a generic message. */
const rangeErr = () => gErr(400, 'GROUP_DATE_RANGE_INVALID', 'Invalid date range: the end date is before the start date');
const span = (from: string, to: string | null) => { if (to && to < from) throw rangeErr(); };
const optDate = (v: unknown) => (v === undefined || v === null || v === '' ? null : date(v));
const str = (v: unknown, min: number, max: number) => { if (typeof v !== 'string') throw bad(); const t = v.trim(); if (t.length < min || t.length > max) throw bad(); return t; };
const optStr = (v: unknown, max: number) => (v === undefined || v === null || v === '' ? null : str(v, 1, max));
const ver = (v: unknown) => { if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw bad(); return v; };
const bool = (v: unknown) => { if (typeof v !== 'boolean') throw bad(); return v; };
/** Monetary values are exact decimal STRINGS (never JSON numbers, never floats); more than two decimals is rejected, not rounded. */
const amt = (v: unknown) => {
  if (typeof v !== 'string' || !MONEY.test(v)) throw bad('Invalid amount');
  const [whole, frac = ''] = v.split('.');
  return `${whole}.${frac.padEnd(2, '0')}`;
};
const user = (q: Request) => { const c = getAuthenticatedContext(q); if (!c) throw gErr(401, 'UNAUTHENTICATED', 'Unauthenticated'); return c.user.id; };
const caps = (v: unknown) => { if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !(GROUP_CAPABILITIES as readonly string[]).includes(x))) throw bad(); return [...new Set(v as string[])]; };

const read = [requireAuth];
const write = [requireSameOrigin, requireAuth];
const route = (fn: (q: Request, s: Response, g: GroupService, r: GroupRunService) => Promise<void>): RequestHandler => (q: Request, s: Response, n: NextFunction) => {
  if (!pool) { s.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  fn(q, s, new GroupService(pool), new GroupRunService(pool)).catch((e) => {
    const err = translateDbError(e);
    if (err instanceof GroupError) { s.status(err.status).json({ error: err.message, code: err.code, details: err.details }); return; }
    n(err);
  });
};
const p = (q: Request, k: string) => id(q.params[k]);

groupRouter.get('/groups', ...read, route(async (q, s, g) => { s.json(await g.listMine(user(q))); }));
groupRouter.post('/groups', ...write, route(async (q, s, g) => {
  const b = body(q, ['name', 'name_ar', 'description']);
  s.status(201).json(await g.create(user(q), { name: str(b['name'], 1, 200), nameAr: optStr(b['name_ar'], 200), description: optStr(b['description'], 1000) }));
}));
groupRouter.get('/groups/:gid', ...read, route(async (q, s, g) => { s.json(await g.detail(user(q), p(q, 'gid'))); }));
groupRouter.patch('/groups/:gid', ...write, route(async (q, s, g) => {
  const b = body(q, ['version', 'name', 'name_ar', 'description', 'status']);
  if (b['status'] !== undefined && b['status'] !== 'active' && b['status'] !== 'archived') throw bad();
  s.json(await g.update(user(q), p(q, 'gid'), ver(b['version']), { name: b['name'] === undefined ? undefined : str(b['name'], 1, 200), nameAr: b['name_ar'] === undefined ? undefined : optStr(b['name_ar'], 200),
    description: b['description'] === undefined ? undefined : optStr(b['description'], 1000), status: b['status'] as 'active' | 'archived' | undefined }));
}));
groupRouter.post('/groups/:gid/members', ...write, route(async (q, s, g) => {
  const b = body(q, ['email', 'capabilities']);
  s.status(201).json(await g.addMember(user(q), p(q, 'gid'), str(b['email'], 3, 254), caps(b['capabilities'])));
}));
groupRouter.patch('/groups/:gid/members/:mid', ...write, route(async (q, s, g) => {
  const b = body(q, ['capabilities', 'is_active']);
  s.json(await g.updateMember(user(q), p(q, 'gid'), p(q, 'mid'), b['capabilities'] === undefined ? undefined : caps(b['capabilities']), b['is_active'] === undefined ? undefined : bool(b['is_active'])));
}));
groupRouter.post('/groups/:gid/companies', ...write, route(async (q, s, g) => {
  const b = body(q, ['company_id', 'is_parent']);
  s.status(201).json(await g.addCompany(user(q), p(q, 'gid'), id(b['company_id']), b['is_parent'] === undefined ? false : bool(b['is_parent'])));
}));
groupRouter.delete('/groups/:gid/companies/:cid', ...write, route(async (q, s, g) => { s.json(await g.deactivateCompany(user(q), p(q, 'gid'), p(q, 'cid'))); }));

groupRouter.post('/groups/:gid/assessments', ...write, route(async (q, s, g) => {
  const b = body(q, ['group_company_id', 'conclusion', 'effective_from', 'effective_to', 'basis', 'evidence_reference']);
  if (!['control', 'significant_influence', 'joint_control', 'none'].includes(String(b['conclusion']))) throw bad();
  span(date(b['effective_from']), optDate(b['effective_to']));
  s.status(201).json(await g.createAssessment(user(q), p(q, 'gid'), { groupCompanyId: id(b['group_company_id']), conclusion: String(b['conclusion']), from: date(b['effective_from']), to: optDate(b['effective_to']),
    basis: str(b['basis'], 10, 4000), evidence: str(b['evidence_reference'], 1, 500) }));
}));
groupRouter.post('/groups/:gid/assessments/:aid/approve', ...write, route(async (q, s, g) => { s.json(await g.approveAssessment(user(q), p(q, 'gid'), p(q, 'aid'), ver(body(q, ['version'])['version']))); }));
groupRouter.post('/groups/:gid/assessments/:aid/revoke', ...write, route(async (q, s, g) => { const b = body(q, ['version', 'reason']); s.json(await g.revokeAssessment(user(q), p(q, 'gid'), p(q, 'aid'), ver(b['version']), str(b['reason'], 1, 500))); }));

groupRouter.post('/groups/:gid/investments', ...write, route(async (q, s, g) => {
  const b = body(q, ['investor_group_company_id', 'investee_group_company_id', 'classification', 'ownership_percentage', 'effective_from', 'effective_to', 'control_assessment_id', 'exclusion_reason']);
  const cls = String(b['classification']);
  if (!['subsidiary', 'associate', 'joint_arrangement', 'excluded'].includes(cls)) throw bad();
  const pct = b['ownership_percentage'];
  if (typeof pct !== 'string' || !PCT.test(pct)) throw bad('Ownership percentage must be a decimal string');
  span(date(b['effective_from']), optDate(b['effective_to']));
  s.status(201).json(await g.createInvestment(user(q), p(q, 'gid'), { investor: id(b['investor_group_company_id']), investee: id(b['investee_group_company_id']), classification: cls as 'subsidiary', percentage: pct,
    from: date(b['effective_from']), to: optDate(b['effective_to']), assessmentId: optId(b['control_assessment_id']), exclusionReason: optStr(b['exclusion_reason'], 1000) }));
}));
groupRouter.patch('/groups/:gid/investments/:iid', ...write, route(async (q, s, g) => { const b = body(q, ['version', 'effective_to']); s.json(await g.endInvestment(user(q), p(q, 'gid'), p(q, 'iid'), ver(b['version']), date(b['effective_to']))); }));
groupRouter.delete('/groups/:gid/investments/:iid', ...write, route(async (q, s, g) => { s.json(await g.deleteInvestment(user(q), p(q, 'gid'), p(q, 'iid'))); }));

groupRouter.get('/groups/:gid/accounts', ...read, route(async (q, s, g) => { s.json(await g.listAccounts(user(q), p(q, 'gid'))); }));
groupRouter.post('/groups/:gid/accounts', ...write, route(async (q, s, g) => {
  const b = body(q, ['code', 'name_en', 'name_ar', 'account_type', 'statement_category']);
  s.status(201).json(await g.createAccount(user(q), p(q, 'gid'), { code: str(b['code'], 1, 50), nameEn: str(b['name_en'], 1, 200), nameAr: str(b['name_ar'], 1, 200), type: str(b['account_type'], 1, 20), category: str(b['statement_category'], 1, 40) }));
}));
groupRouter.patch('/groups/:gid/accounts/:aid', ...write, route(async (q, s, g) => {
  const b = body(q, ['version', 'name_en', 'name_ar', 'is_active', 'code', 'account_type', 'statement_category']);
  s.json(await g.updateAccount(user(q), p(q, 'gid'), p(q, 'aid'), ver(b['version']), { nameEn: b['name_en'] === undefined ? undefined : str(b['name_en'], 1, 200), nameAr: b['name_ar'] === undefined ? undefined : str(b['name_ar'], 1, 200),
    isActive: b['is_active'] === undefined ? undefined : bool(b['is_active']), code: b['code'] === undefined ? undefined : str(b['code'], 1, 50), type: b['account_type'] === undefined ? undefined : str(b['account_type'], 1, 20),
    category: b['statement_category'] === undefined ? undefined : str(b['statement_category'], 1, 40) }));
}));
groupRouter.get('/groups/:gid/companies/:cid/mappings', ...read, route(async (q, s, g) => { s.json(await g.companyMappings(user(q), p(q, 'gid'), p(q, 'cid'))); }));
groupRouter.put('/groups/:gid/companies/:cid/mappings', ...write, route(async (q, s, g) => {
  const b = body(q, ['company_account_id', 'group_account_id']);
  s.json(await g.setMapping(user(q), p(q, 'gid'), p(q, 'cid'), id(b['company_account_id']), optId(b['group_account_id'])));
}));

groupRouter.get('/groups/:gid/readiness', ...read, route(async (q, s, _g, r) => { const a = date(q.query['period_start']), z = date(q.query['period_end']); if (z <= a) throw rangeErr();
  s.json(await r.readiness(user(q), p(q, 'gid'), a, z)); }));
groupRouter.get('/groups/:gid/runs', ...read, route(async (q, s, _g, r) => { s.json(await r.listRuns(user(q), p(q, 'gid'))); }));
groupRouter.post('/groups/:gid/runs', ...write, route(async (q, s, _g, r) => {
  const b = body(q, ['period_start', 'period_end']); const a = date(b['period_start']), z = date(b['period_end']); if (z <= a) throw rangeErr();
  s.status(201).json(await r.capture(user(q), p(q, 'gid'), a, z));
}));
groupRouter.get('/groups/:gid/runs/:rid', ...read, route(async (q, s, _g, r) => { s.json(await r.getRun(user(q), p(q, 'gid'), p(q, 'rid'))); }));
groupRouter.get('/groups/:gid/runs/:rid/report', ...read, route(async (q, s, _g, r) => { s.json(await r.report(user(q), p(q, 'gid'), p(q, 'rid'))); }));
groupRouter.get('/groups/:gid/runs/:rid/export.csv', ...read, route(async (q, s, _g, r) => {
  const csv = await r.exportCsv(user(q), p(q, 'gid'), p(q, 'rid'));
  s.setHeader('content-type', 'text/csv; charset=utf-8'); s.setHeader('content-disposition', 'attachment; filename="group-aggregation-preliminary.csv"'); s.send(csv);
}));
groupRouter.post('/groups/:gid/runs/:rid/approve', ...write, route(async (q, s, _g, r) => { const b = body(q, ['version', 'note']); s.json(await r.approve(user(q), p(q, 'gid'), p(q, 'rid'), ver(b['version']), optStr(b['note'], 1000))); }));
groupRouter.post('/groups/:gid/runs/:rid/discard', ...write, route(async (q, s, _g, r) => { const b = body(q, ['version', 'reason']); s.json(await r.discard(user(q), p(q, 'gid'), p(q, 'rid'), ver(b['version']), str(b['reason'], 1, 500))); }));
groupRouter.post('/groups/:gid/runs/:rid/adjustments', ...write, route(async (q, s, _g, r) => {
  const b = body(q, ['category', 'description', 'reason', 'evidence_reference', 'lines']);
  if (!Array.isArray(b['lines']) || b['lines'].length < 2 || b['lines'].length > 100) throw bad();
  const lines = b['lines'].map((x) => { if (!plain(x)) throw bad(); only(x, ['group_account_id', 'debit', 'credit', 'memo']);
    const debit = x['debit'] === undefined ? '0.00' : amt(x['debit']), credit = x['credit'] === undefined ? '0.00' : amt(x['credit']);
    if ((cents(debit) > 0n) === (cents(credit) > 0n)) throw bad('Each line needs either a debit or a credit');
    return { groupAccountId: id(x['group_account_id']), debit, credit, memo: optStr(x['memo'], 500) }; });
  s.status(201).json(await r.createAdjustment(user(q), p(q, 'gid'), p(q, 'rid'), { category: str(b['category'], 1, 60), description: str(b['description'], 1, 500), reason: str(b['reason'], 1, 1000), evidence: str(b['evidence_reference'], 1, 500), lines }));
}));
groupRouter.post('/groups/:gid/runs/:rid/adjustments/:jid/approve', ...write, route(async (q, s, _g, r) => { s.json(await r.decideAdjustment(user(q), p(q, 'gid'), p(q, 'rid'), p(q, 'jid'), ver(body(q, ['version'])['version']), 'approve', null)); }));
groupRouter.post('/groups/:gid/runs/:rid/adjustments/:jid/cancel', ...write, route(async (q, s, _g, r) => { const b = body(q, ['version', 'reason']); s.json(await r.decideAdjustment(user(q), p(q, 'gid'), p(q, 'rid'), p(q, 'jid'), ver(b['version']), 'cancel', str(b['reason'], 1, 500))); }));

// ---------------------------------------------------------------- eliminations, statements, restatements
const sroute = (fn: (q: Request, s: Response, st: GroupStatementService, rs: RestatementService) => Promise<void>): RequestHandler => (q: Request, s: Response, n: NextFunction) => {
  if (!pool) { s.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  fn(q, s, new GroupStatementService(pool), new RestatementService(pool)).catch((e) => {
    if (e instanceof RestatementError) { s.status(e.status).json({ error: e.message, code: e.code }); return; }
    const err = translateDbError(e);
    if (err instanceof GroupError) { s.status(err.status).json({ error: err.message, code: err.code, details: err.details }); return; }
    n(err);
  });
};
groupRouter.get('/groups/:gid/runs/:rid/eliminations', ...read, sroute(async (q, s, st) => { s.json(await st.eliminations(user(q), p(q, 'gid'), p(q, 'rid'))); }));
groupRouter.post('/groups/:gid/runs/:rid/eliminations/:eid/apply', ...write, sroute(async (q, s, st) => {
  const b = body(q, ['version', 'reason', 'evidence_reference']);
  s.json(await st.decideElimination(user(q), p(q, 'gid'), p(q, 'rid'), p(q, 'eid'), ver(b['version']), 'apply', str(b['reason'], 1, 1000), str(b['evidence_reference'], 1, 500)));
}));
groupRouter.post('/groups/:gid/runs/:rid/eliminations/:eid/dismiss', ...write, sroute(async (q, s, st) => {
  const b = body(q, ['version', 'reason', 'evidence_reference']);
  s.json(await st.decideElimination(user(q), p(q, 'gid'), p(q, 'rid'), p(q, 'eid'), ver(b['version']), 'dismiss', str(b['reason'], 1, 1000), str(b['evidence_reference'], 1, 500)));
}));
groupRouter.get('/groups/:gid/runs/:rid/statements/equity', ...read, sroute(async (q, s, st) => { s.json(await st.equity(user(q), p(q, 'gid'), p(q, 'rid'))); }));
groupRouter.get('/groups/:gid/runs/:rid/statements/cash-flow', ...read, sroute(async (q, s, st) => { s.json(await st.cashFlow(user(q), p(q, 'gid'), p(q, 'rid'))); }));
groupRouter.get('/groups/:gid/runs/:rid/statements/comparative', ...read, sroute(async (q, s, st) => { s.json(await st.comparative(user(q), p(q, 'gid'), p(q, 'rid'), id(q.query['prior_run_id']))); }));
groupRouter.get('/groups/:gid/runs/:rid/restatements', ...read, sroute(async (q, s, _st, rs) => { s.json(await rs.listGroup(user(q), p(q, 'gid'), p(q, 'rid'))); }));
const restatementBody = (q: Request, extra: string[] = []) => body(q, ['title', 'treatment_description', 'basis_reference', 'evidence_reference', 'materiality_note', 'lines', ...extra]);
const restatementLines = (v: unknown) => {
  if (!Array.isArray(v) || v.length < 2 || v.length > 100) throw bad();
  return v.map((x) => { if (!plain(x)) throw bad(); only(x, ['group_account_id', 'debit', 'credit', 'memo']);
    const debit = x['debit'] === undefined ? '0.00' : amt(x['debit']), credit = x['credit'] === undefined ? '0.00' : amt(x['credit']);
    if ((cents(debit) > 0n) === (cents(credit) > 0n)) throw bad('Each line needs either a debit or a credit');
    return { accountId: id(x['group_account_id']), debit, credit, memo: optStr(x['memo'], 500) }; });
};
groupRouter.post('/groups/:gid/runs/:rid/restatements', ...write, sroute(async (q, s, _st, rs) => {
  const b = restatementBody(q);
  s.status(201).json(await rs.createGroup(user(q), p(q, 'gid'), p(q, 'rid'), { title: str(b['title'], 1, 200), treatment: str(b['treatment_description'], 10, 4000), basis: str(b['basis_reference'], 1, 500),
    evidence: str(b['evidence_reference'], 1, 500), materialityNote: str(b['materiality_note'], 1, 2000), lines: restatementLines(b['lines']) }));
}));
for (const action of ['approve', 'reject', 'cancel'] as const) {
  groupRouter.post(`/groups/:gid/runs/:rid/restatements/:xid/${action}`, ...write, sroute(async (q, s, _st, rs) => {
    const b = body(q, ['version', 'reason']);
    s.json(await rs.decideGroup(user(q), p(q, 'gid'), p(q, 'rid'), p(q, 'xid'), ver(b['version']), action, action === 'approve' ? optStr(b['reason'], 1000) : str(b['reason'], 1, 1000)));
  }));
}

// ---------------------------------------------------------------- consolidation foundation (migration 145): ownership source, interests, policy versions, acquisition evidence, equity components
const PCT6 = /^(?:100(?:\.0{1,6})?|\d{1,2}(?:\.\d{1,6})?)$/;
const SIGNED_MONEY = /^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const pct6 = (v: unknown) => { if (typeof v !== 'string' || !PCT6.test(v)) throw bad('Percentage must be a decimal string with at most 6 decimals'); return v; };
const signedAmt = (v: unknown) => { if (typeof v !== 'string' || !SIGNED_MONEY.test(v)) throw bad('Invalid amount'); const [w, f = ''] = v.split('.'); return `${w}.${f.padEnd(2, '0')}`; };
const croute = (fn: (q: Request, s: Response, c: GroupConsolidationService) => Promise<void>): RequestHandler => (q: Request, s: Response, n: NextFunction) => {
  if (!pool) { s.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  fn(q, s, new GroupConsolidationService(pool)).catch((e) => {
    const err = translateDbError(e);
    if (err instanceof GroupError) { s.status(err.status).json({ error: err.message, code: err.code, details: err.details }); return; }
    n(err);
  });
};
groupRouter.get('/groups/:gid/consolidation', ...read, croute(async (q, s, c) => { s.json(await c.overview(user(q), p(q, 'gid'))); }));
groupRouter.put('/groups/:gid/ownership-source', ...write, croute(async (q, s, c) => {
  const b = body(q, ['ownership_source']);
  if (b['ownership_source'] !== 'legacy' && b['ownership_source'] !== 'interests') throw bad();
  s.json(await c.setOwnershipSource(user(q), p(q, 'gid'), b['ownership_source']));
}));
groupRouter.post('/groups/:gid/ownership-interests', ...write, croute(async (q, s, c) => {
  const b = body(q, ['owner_group_company_id', 'investee_group_company_id', 'economic_percentage', 'voting_percentage', 'effective_from', 'effective_to', 'formation_type', 'classification', 'control_assessment_id', 'evidence_reference']);
  const cls = String(b['classification']);
  if (!['subsidiary', 'associate', 'joint_arrangement', 'excluded'].includes(cls)) throw bad('Unknown classification');
  const ft = String(b['formation_type']);
  if (!(FORMATION_TYPES as readonly string[]).includes(ft)) throw bad('Unknown formation type');
  const from = date(b['effective_from']), to = optDate(b['effective_to']); span(from, to);
  s.status(201).json(await c.createInterest(user(q), p(q, 'gid'), { owner: id(b['owner_group_company_id']), investee: id(b['investee_group_company_id']), economic: pct6(b['economic_percentage']), voting: pct6(b['voting_percentage']),
    from, to, formation: ft, classification: cls, assessmentId: optId(b['control_assessment_id']), evidence: str(b['evidence_reference'], 1, 500) }));
}));
groupRouter.patch('/groups/:gid/ownership-interests/:iid', ...write, croute(async (q, s, c) => { const b = body(q, ['version', 'effective_to']); s.json(await c.endInterest(user(q), p(q, 'gid'), p(q, 'iid'), ver(b['version']), date(b['effective_to']))); }));
groupRouter.get('/groups/:gid/ownership-interests/effective', ...read, croute(async (q, s, c) => { s.json(await c.effective(user(q), p(q, 'gid'), date(q.query['as_of']))); }));
groupRouter.post('/groups/:gid/policies', ...write, croute(async (q, s, c) => {
  const b = body(q, ['framework', 'effective_from', 'effective_to', 'policy']);
  if (!plain(b['policy'])) throw bad('Policy must be an object');
  const from = date(b['effective_from']), to = optDate(b['effective_to']); span(from, to);
  s.status(201).json(await c.createPolicy(user(q), p(q, 'gid'), { framework: str(b['framework'], 1, 40), from, to, policy: b['policy'] }));
}));
groupRouter.post('/groups/:gid/policies/:pid/approve', ...write, croute(async (q, s, c) => { const b = body(q, ['version', 'accountant_reference']); s.json(await c.approvePolicy(user(q), p(q, 'gid'), p(q, 'pid'), ver(b['version']), str(b['accountant_reference'], 1, 500))); }));
groupRouter.post('/groups/:gid/policies/:pid/end', ...write, croute(async (q, s, c) => { const b = body(q, ['version', 'effective_to']); s.json(await c.endPolicy(user(q), p(q, 'gid'), p(q, 'pid'), ver(b['version']), date(b['effective_to']))); }));
groupRouter.post('/groups/:gid/policies/:pid/withdraw', ...write, croute(async (q, s, c) => { const b = body(q, ['version', 'reason']); s.json(await c.withdrawPolicy(user(q), p(q, 'gid'), p(q, 'pid'), ver(b['version']), str(b['reason'], 1, 1000))); }));
groupRouter.post('/groups/:gid/acquisitions', ...write, croute(async (q, s, c) => {
  const b = body(q, ['investee_group_company_id', 'acquisition_date', 'consideration_transferred', 'acquired_equity_book_value', 'evidence_reference', 'notes']);
  const consideration = signedAmt(b['consideration_transferred']);
  if (consideration.startsWith('-')) throw bad('Consideration cannot be negative');
  s.status(201).json(await c.createAcquisition(user(q), p(q, 'gid'), { investee: id(b['investee_group_company_id']), date: date(b['acquisition_date']), consideration, equity: signedAmt(b['acquired_equity_book_value']),
    evidence: str(b['evidence_reference'], 1, 500), notes: optStr(b['notes'], 2000) }));
}));
groupRouter.post('/groups/:gid/acquisitions/:aid/approve', ...write, croute(async (q, s, c) => { const b = body(q, ['version']); s.json(await c.approveAcquisition(user(q), p(q, 'gid'), p(q, 'aid'), ver(b['version']))); }));
groupRouter.post('/groups/:gid/acquisitions/:aid/withdraw', ...write, croute(async (q, s, c) => { const b = body(q, ['version', 'reason']); s.json(await c.withdrawAcquisition(user(q), p(q, 'gid'), p(q, 'aid'), ver(b['version']), str(b['reason'], 1, 1000))); }));
groupRouter.put('/groups/:gid/accounts/:aid/equity-component', ...write, croute(async (q, s, c) => {
  const b = body(q, ['component']);
  const comp = b['component'];
  if (comp !== null && !(EQUITY_COMPONENTS as readonly string[]).includes(String(comp))) throw bad('Unknown equity component');
  s.json(await c.setEquityComponent(user(q), p(q, 'gid'), p(q, 'aid'), comp === null ? null : String(comp)));
}));

// ---------------------------------------------------------------- acquisition accounting (migration 146, Batch 2A)
const aroute = (fn: (q: Request, s: Response, a: GroupAcquisitionService) => Promise<void>): RequestHandler => (q: Request, s: Response, n: NextFunction) => {
  if (!pool) { s.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  fn(q, s, new GroupAcquisitionService(pool)).catch((e) => {
    const err = translateDbError(e);
    if (err instanceof GroupError) { s.status(err.status).json({ error: err.message, code: err.code, details: err.details }); return; }
    n(err);
  });
};
const oneOf = (v: unknown, allowed: readonly string[]) => { if (typeof v !== 'string' || !allowed.includes(v)) throw bad(); return v; };
const optAmt = (v: unknown) => (v === undefined || v === null || v === '' ? null : amt(v));
const optInt = (v: unknown, max: number) => { if (v === undefined || v === null) return null; if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) throw bad(); return v; };
groupRouter.get('/groups/:gid/acquisition-accounting', ...read, aroute(async (q, s, a) => { s.json(await a.overview(user(q), p(q, 'gid'))); }));
groupRouter.put('/groups/:gid/consolidation-roles/:role', ...write, aroute(async (q, s, a) => {
  const b = body(q, ['group_account_id']);
  s.json(await a.setRole(user(q), p(q, 'gid'), String(q.params['role']), b['group_account_id'] === null ? null : id(b['group_account_id'])));
}));
groupRouter.post('/groups/:gid/tax-settings', ...write, aroute(async (q, s, a) => {
  const b = body(q, ['group_company_id', 'effective_from', 'effective_to', 'deferred_tax_applicable', 'tax_rate', 'evidence_reference', 'accountant_reference']);
  const from = date(b['effective_from']), to = optDate(b['effective_to']); span(from, to);
  if (typeof b['tax_rate'] !== 'string' || !PCT.test(b['tax_rate'])) throw bad('Rate must be a decimal string between 0 and 100');
  s.status(201).json(await a.createTaxSetting(user(q), p(q, 'gid'), { groupCompanyId: id(b['group_company_id']), from, to, applicable: bool(b['deferred_tax_applicable']), rate: b['tax_rate'], evidence: str(b['evidence_reference'], 1, 500), accountantReference: optStr(b['accountant_reference'], 300) }));
}));
groupRouter.post('/groups/:gid/tax-settings/:tid/approve', ...write, aroute(async (q, s, a) => { const b = body(q, ['version']); s.json(await a.approveTaxSetting(user(q), p(q, 'gid'), p(q, 'tid'), ver(b['version']))); }));
groupRouter.post('/groups/:gid/tax-settings/:tid/withdraw', ...write, aroute(async (q, s, a) => { const b = body(q, ['version', 'reason']); s.json(await a.withdrawTaxSetting(user(q), p(q, 'gid'), p(q, 'tid'), ver(b['version']), str(b['reason'], 1, 1000))); }));
groupRouter.post('/groups/:gid/acquisition-measurements', ...write, aroute(async (q, s, a) => {
  const b = body(q, ['acquisition_record_id', 'parent_percentage', 'contingent_amount', 'contingent_classification', 'contingent_probable_measurable', 'acquisition_costs', 'costs_location', 'investment_group_account_id', 'investment_carrying_amount',
    'nci_basis', 'nci_fair_value', 'goodwill_useful_life_months', 'bargain_reassessment_evidence', 'evidence_reference', 'notes', 'lines']);
  if (typeof b['parent_percentage'] !== 'string' || !PCT.test(b['parent_percentage'])) throw bad('Percentage must be a decimal string with at most 4 decimals');
  if (!Array.isArray(b['lines']) || b['lines'].length < 1 || b['lines'].length > 200) throw bad('Lines are required');
  const lines = b['lines'].map((raw) => {
    if (!plain(raw)) throw bad();
    const l = only(raw, ['kind', 'group_account_id', 'book_amount', 'fair_value_amount', 'life_months', 'expense_group_account_id', 'dta_recoverability_evidence']);
    const kind = oneOf(l['kind'], ['equity', 'fair_value']) as 'equity' | 'fair_value';
    return { kind, accountId: id(l['group_account_id']), book: amt(l['book_amount']), fair: kind === 'fair_value' ? amt(l['fair_value_amount']) : null, lifeMonths: optInt(l['life_months'], 1200), expenseAccountId: optId(l['expense_group_account_id']), dtaEvidence: optStr(l['dta_recoverability_evidence'], 1000) };
  });
  s.status(201).json(await a.createMeasurement(user(q), p(q, 'gid'), {
    acquisitionRecordId: id(b['acquisition_record_id']), parentPercentage: b['parent_percentage'], contingentAmount: amt(b['contingent_amount'] ?? '0'), contingentClassification: oneOf(b['contingent_classification'] ?? 'none', ['none', 'liability', 'equity']),
    contingentProbableMeasurable: b['contingent_probable_measurable'] === undefined ? false : bool(b['contingent_probable_measurable']), acquisitionCosts: amt(b['acquisition_costs'] ?? '0'),
    costsLocation: oneOf(b['costs_location'] ?? 'expensed_in_parent_pl', ['capitalised_in_parent_investment', 'expensed_in_parent_pl']), investmentAccountId: id(b['investment_group_account_id']), investmentCarrying: amt(b['investment_carrying_amount']),
    nciBasis: oneOf(b['nci_basis'] ?? 'proportionate', ['proportionate', 'fair_value']), nciFairValue: optAmt(b['nci_fair_value']), goodwillLifeMonths: optInt(b['goodwill_useful_life_months'], 1200),
    bargainEvidence: optStr(b['bargain_reassessment_evidence'], 1000), evidence: str(b['evidence_reference'], 1, 500), notes: optStr(b['notes'], 2000), lines }));
}));
groupRouter.post('/groups/:gid/acquisition-measurements/:mid/approve', ...write, aroute(async (q, s, a) => { const b = body(q, ['version']); s.json(await a.approveMeasurement(user(q), p(q, 'gid'), p(q, 'mid'), ver(b['version']))); }));
groupRouter.post('/groups/:gid/acquisition-measurements/:mid/withdraw', ...write, aroute(async (q, s, a) => { const b = body(q, ['version', 'reason']); s.json(await a.withdrawMeasurement(user(q), p(q, 'gid'), p(q, 'mid'), ver(b['version']), str(b['reason'], 1, 1000))); }));
groupRouter.post('/groups/:gid/acquisition-inputs', ...write, aroute(async (q, s, a) => {
  const b = body(q, ['measurement_id', 'period_start', 'period_end', 'dividends_declared_total', 'goodwill_impairment', 'contingent_change', 'evidence_reference']);
  const start = date(b['period_start']), end = date(b['period_end']); span(start, end);
  s.status(201).json(await a.createInput(user(q), p(q, 'gid'), { measurementId: id(b['measurement_id']), start, end, dividends: amt(b['dividends_declared_total'] ?? '0'), impairment: amt(b['goodwill_impairment'] ?? '0'), contingentChange: signedAmt(b['contingent_change'] ?? '0'), evidence: str(b['evidence_reference'], 1, 500) }));
}));
groupRouter.post('/groups/:gid/acquisition-inputs/:iid/approve', ...write, aroute(async (q, s, a) => { const b = body(q, ['version']); s.json(await a.approveInput(user(q), p(q, 'gid'), p(q, 'iid'), ver(b['version']))); }));
groupRouter.post('/groups/:gid/acquisition-inputs/:iid/withdraw', ...write, aroute(async (q, s, a) => { const b = body(q, ['version', 'reason']); s.json(await a.withdrawInput(user(q), p(q, 'gid'), p(q, 'iid'), ver(b['version']), str(b['reason'], 1, 1000))); }));
groupRouter.get('/groups/:gid/runs/:rid/acquisition-results', ...read, route(async (q, s, _g, r) => { s.json(await r.acquisitionResults(user(q), p(q, 'gid'), p(q, 'rid'))); }));
groupRouter.post('/groups/:gid/runs/:rid/acquisition-results/:xid/apply', ...write, route(async (q, s, _g, r) => {
  const b = body(q, ['version', 'reason']);
  s.json(await r.applyAcquisition(user(q), p(q, 'gid'), p(q, 'rid'), p(q, 'xid'), ver(b['version']), str(b['reason'], 1, 1000)));
}));
