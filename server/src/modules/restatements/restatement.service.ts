import { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { cents, money } from '../accounting/cutover-supplements';
import { FinancialStatementsService, FinancialStatementUnmappedError, FinancialStatementValidationError, FinancialStatementNotFoundError } from '../accounting/financial-statements';
import { GroupAccess, gErr } from '../group-accounting/group.access';

/**
 * Controlled retrospective restatement (migration 143). A restatement is a documented, evidenced and explicitly approved OVERLAY on the comparative
 * figures of a closed period. It never posts, edits or re-opens anything: ledgers, closed years, approved group runs and auditor packages are untouched.
 * Materiality, the accounting treatment and the regulatory basis are written by the accountant; nothing here decides them.
 */
export class RestatementError extends Error { constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); } }
const bad = (code: string, m: string, status = 409) => new RestatementError(status, code, m);

export type RLine = { accountId: string; debit: string; credit: string; memo: string | null };
export type RInput = { title: string; treatment: string; basis: string; evidence: string; materialityNote: string; lines: RLine[] };
type Runner = Pick<Pool | PoolClient, 'query'>;

const natural = (type: string, debit: string, credit: string) => (type === 'asset' || type === 'expense' ? cents(debit) - cents(credit) : cents(credit) - cents(debit));
function checkLines(lines: RLine[]) {
  const dr = lines.reduce((t, l) => t + cents(l.debit), 0n), cr = lines.reduce((t, l) => t + cents(l.credit), 0n);
  if (lines.length < 2 || dr !== cr || dr === 0n) throw bad('RESTATEMENT_UNBALANCED', 'A restatement needs at least two lines with equal debits and credits', 400);
}
const PL = ['revenue', 'cost_of_sales', 'operating_expense', 'finance_income', 'finance_expense', 'other_income', 'other_expense'];
const BS = ['current_asset', 'non_current_asset', 'current_liability', 'non_current_liability', 'equity'];
const isIncome = (c: string) => ['revenue', 'finance_income', 'other_income'].includes(c);

export class RestatementService {
  private readonly audit = new AuditLogRepository();
  readonly access: GroupAccess;
  constructor(private readonly db: Pool) { this.access = new GroupAccess(db); }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try { await c.query('BEGIN'); const v = await fn(c); await c.query('COMMIT'); return v; }
    catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      const err = e as { code?: string; constraint?: string };
      if (err.code === '23505') throw bad('RESTATEMENT_DUPLICATE', 'A live restatement already exists for this correction case');
      if (err.code === '23503') throw bad('RESTATEMENT_REFERENCE_INVALID', 'A referenced record does not belong to this scope', 400);
      if (err.code === '55000' || err.code === '23514') throw bad('RESTATEMENT_RULE_VIOLATION', 'The restatement rules do not allow this change');
      throw e;
    } finally { c.release(); }
  }
  private async event(c: PoolClient, id: string, actor: string, event: string, detail: Record<string, unknown>) {
    await c.query('INSERT INTO restatement_events(restatement_id,actor,event,detail) VALUES($1,$2,$3,$4)', [id, actor, event, JSON.stringify(detail)]);
  }

  private async insertLines(c: PoolClient, id: string, scope: 'company' | 'group', scopeIds: { companyId?: string; runId?: string }, lines: RLine[]) {
    let seq = 1;
    for (const l of lines) {
      const one = (cents(l.debit) > 0n) !== (cents(l.credit) > 0n);
      if (!one) throw bad('RESTATEMENT_LINE_INVALID', 'Each line needs either a debit or a credit', 400);
      await c.query('INSERT INTO restatement_lines(restatement_id,scope,company_id,account_id,run_id,group_account_id,sequence,debit,credit,memo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [id, scope, scope === 'company' ? scopeIds.companyId : null, scope === 'company' ? l.accountId : null, scope === 'group' ? scopeIds.runId : null, scope === 'group' ? l.accountId : null, seq++, l.debit, l.credit, l.memo]);
    }
  }

  // ------------------------------------------------------------------ company scope
  async createCompany(companyId: string, actor: string, caseId: string, i: RInput) {
    return this.tx(async (c) => {
      checkLines(i.lines);
      const k = (await c.query<{ status: string; treatment: string | null; affected_fiscal_year_id: string }>(
        'SELECT status,treatment,affected_fiscal_year_id FROM accounting_correction_cases WHERE id=$1 AND company_id=$2 FOR SHARE', [caseId, companyId])).rows[0];
      if (!k) throw bad('RESTATEMENT_CASE_NOT_FOUND', 'Correction case not found', 404);
      if (k.status !== 'approved' || k.treatment !== 'restatement_deferred') throw bad('RESTATEMENT_CASE_NOT_ELIGIBLE', 'Only an approved correction case whose accountant-assessed treatment is restatement can be restated');
      const fy = (await c.query<{ status: string }>('SELECT status FROM fiscal_years WHERE id=$1 AND company_id=$2', [k.affected_fiscal_year_id, companyId])).rows[0];
      if (fy?.status !== 'closed') throw bad('RESTATEMENT_YEAR_NOT_CLOSED', 'The restated fiscal year must be closed');
      const ids = [...new Set(i.lines.map((l) => l.accountId))];
      const accs = (await c.query<{ id: string; statement_category: string }>('SELECT id,statement_category FROM accounts WHERE company_id=$1 AND id = ANY($2::uuid[])', [companyId, ids])).rows;
      if (accs.length !== ids.length) throw bad('RESTATEMENT_REFERENCE_INVALID', 'Every account must belong to this company', 400);
      if (accs.some((a) => a.statement_category === 'unmapped')) throw bad('RESTATEMENT_ACCOUNT_UNMAPPED', 'Restatement accounts must be classified in the financial statements', 400);
      const r = (await c.query<{ id: string }>(
        `INSERT INTO restatements(scope,company_id,correction_case_id,fiscal_year_id,title,treatment_description,basis_reference,evidence_reference,materiality_note,created_by)
         VALUES('company',$1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [companyId, caseId, k.affected_fiscal_year_id, i.title, i.treatment, i.basis, i.evidence, i.materialityNote, actor])).rows[0]!;
      await this.insertLines(c, r.id, 'company', { companyId }, i.lines);
      await this.event(c, r.id, actor, 'created', { correction_case_id: caseId });
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'restatement.created', entity_type: 'restatement', entity_id: r.id, after_data: { correction_case_id: caseId, fiscal_year_id: k.affected_fiscal_year_id } }, c);
      return { id: r.id, status: 'draft', fiscal_year_id: k.affected_fiscal_year_id };
    });
  }

  private async decide(c: PoolClient, row: { id: string; status: string; version: number }, actor: string, version: number, action: 'approve' | 'reject' | 'cancel', note: string | null) {
    if (row.status !== 'draft' || row.version !== version) throw bad('RESTATEMENT_STALE', 'Only the current draft restatement can be decided');
    if (action === 'approve') await c.query("UPDATE restatements SET status='approved',approved_by=$2,approved_at=NOW(),approval_note=$3,version=version+1 WHERE id=$1", [row.id, actor, note]);
    else await c.query('UPDATE restatements SET status=$4,closed_by=$2,closed_reason=$3,version=version+1 WHERE id=$1', [row.id, actor, note, action === 'reject' ? 'rejected' : 'cancelled']);
    await this.event(c, row.id, actor, action, { note });
  }

  async decideCompany(companyId: string, actor: string, id: string, version: number, action: 'approve' | 'reject' | 'cancel', note: string | null) {
    return this.tx(async (c) => {
      const row = (await c.query<{ id: string; status: string; version: number }>("SELECT id,status,version FROM restatements WHERE id=$1 AND scope='company' AND company_id=$2 FOR UPDATE", [id, companyId])).rows[0];
      if (!row) throw bad('RESTATEMENT_NOT_FOUND', 'Restatement not found', 404);
      if (action !== 'approve' && !note) throw bad('RESTATEMENT_REASON_REQUIRED', 'A reason is required', 400);
      await this.decide(c, row, actor, version, action, note);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: `restatement.${action}`, entity_type: 'restatement', entity_id: id, after_data: { note } }, c);
      return { id, status: action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'cancelled' };
    });
  }

  async listCompany(companyId: string, fiscalYearId?: string) {
    return (await this.db.query(
      `SELECT id,correction_case_id,fiscal_year_id,title,status,created_at,approved_at,version FROM restatements WHERE scope='company' AND company_id=$1 AND ($2::uuid IS NULL OR fiscal_year_id=$2) ORDER BY created_at DESC`, [companyId, fiscalYearId ?? null])).rows;
  }
  async getCompany(companyId: string, id: string) {
    const r = (await this.db.query("SELECT * FROM restatements WHERE id=$1 AND scope='company' AND company_id=$2", [id, companyId])).rows[0];
    if (!r) throw bad('RESTATEMENT_NOT_FOUND', 'Restatement not found', 404);
    const lines = (await this.db.query('SELECT l.account_id,a.code,a.name,a.name_ar,l.debit::text,l.credit::text,l.memo FROM restatement_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.restatement_id=$1 ORDER BY l.sequence', [id])).rows;
    const events = (await this.db.query('SELECT actor,event,detail,created_at FROM restatement_events WHERE restatement_id=$1 ORDER BY created_at,id', [id])).rows;
    return { ...r, lines, events };
  }

  // ------------------------------------------------------------------ group scope (overlay on an approved run)
  private async groupRun(user: string, groupId: string, runId: string, cap: 'group.view' | 'group.restatement.create' | 'group.restatement.approve', r: Runner) {
    await this.access.requireGroup(user, groupId, cap, r);
    const run = (await r.query<{ status: string }>('SELECT status FROM group_runs WHERE id=$1 AND group_id=$2', [runId, groupId])).rows[0];
    if (!run) throw gErr(404, 'GROUP_RUN_NOT_FOUND', 'Run not found');
    const snap = (await r.query<{ company_id: string }>('SELECT company_id FROM group_run_companies WHERE run_id=$1', [runId])).rows.map((x) => x.company_id);
    await this.access.requireCompanies(user, [...snap, ...(await this.access.activeGroupCompanyIds(groupId, r))], r as PoolClient);
    return run;
  }
  async createGroup(user: string, groupId: string, runId: string, i: RInput) {
    return this.tx(async (c) => {
      checkLines(i.lines);
      const run = await this.groupRun(user, groupId, runId, 'group.restatement.create', c);
      if (run.status !== 'approved') throw bad('RESTATEMENT_RUN_NOT_APPROVED', 'Only an approved group run can be restated for comparative presentation');
      const r = (await c.query<{ id: string }>(
        `INSERT INTO restatements(scope,group_id,run_id,title,treatment_description,basis_reference,evidence_reference,materiality_note,created_by)
         VALUES('group',$1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [groupId, runId, i.title, i.treatment, i.basis, i.evidence, i.materialityNote, user])).rows[0]!;
      await this.insertLines(c, r.id, 'group', { runId }, i.lines);
      await this.event(c, r.id, user, 'created', { run_id: runId });
      await this.access.audit(c, groupId, user, 'group.restatement.created', 'restatement', r.id, null, { run_id: runId });
      return { id: r.id, status: 'draft' };
    });
  }
  async decideGroup(user: string, groupId: string, runId: string, id: string, version: number, action: 'approve' | 'reject' | 'cancel', note: string | null) {
    return this.tx(async (c) => {
      await this.groupRun(user, groupId, runId, action === 'approve' ? 'group.restatement.approve' : 'group.restatement.create', c);
      const row = (await c.query<{ id: string; status: string; version: number }>("SELECT id,status,version FROM restatements WHERE id=$1 AND scope='group' AND group_id=$2 AND run_id=$3 FOR UPDATE", [id, groupId, runId])).rows[0];
      if (!row) throw bad('RESTATEMENT_NOT_FOUND', 'Restatement not found', 404);
      if (action !== 'approve' && !note) throw bad('RESTATEMENT_REASON_REQUIRED', 'A reason is required', 400);
      await this.decide(c, row, user, version, action, note);
      await this.access.audit(c, groupId, user, `group.restatement.${action}`, 'restatement', id, { status: 'draft' }, { status: action }, note);
      return { id, status: action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'cancelled' };
    });
  }
  async listGroup(user: string, groupId: string, runId: string) {
    await this.groupRun(user, groupId, runId, 'group.view', this.db);
    const rows = (await this.db.query("SELECT id,title,treatment_description,basis_reference,evidence_reference,materiality_note,status,created_at,approved_at,version FROM restatements WHERE scope='group' AND group_id=$1 AND run_id=$2 ORDER BY created_at", [groupId, runId])).rows;
    const lines = (await this.db.query("SELECT l.restatement_id,l.group_account_id,a.code,a.name_en,a.name_ar,l.debit::text,l.credit::text,l.memo FROM restatement_lines l JOIN group_run_accounts a ON a.run_id=l.run_id AND a.group_account_id=l.group_account_id WHERE l.run_id=$1 ORDER BY l.restatement_id,l.sequence", [runId])).rows;
    return rows.map((r) => ({ ...r, lines: lines.filter((l) => l.restatement_id === r.id) }));
  }
  /** Approved overlay lines for a run, for comparative presentation. */
  async approvedGroupLines(r: Runner, runId: string) {
    return (await r.query<{ group_account_id: string; debit: string; credit: string }>(
      "SELECT l.group_account_id,l.debit::text,l.credit::text FROM restatement_lines l JOIN restatements s ON s.id=l.restatement_id WHERE s.scope='group' AND s.status='approved' AND l.run_id=$1", [runId])).rows;
  }

  // ------------------------------------------------------------------ company comparative statements
  async comparative(companyId: string, statement: 'profit_or_loss' | 'financial_position', fyId: string, priorFyId: string) {
    const years = (await this.db.query<{ id: string; name: string; start_date: string; end_date: string; status: string }>(
      'SELECT id,name,start_date::text,end_date::text,status FROM fiscal_years WHERE company_id=$1 AND id = ANY($2::uuid[])', [companyId, [fyId, priorFyId]])).rows;
    const cur = years.find((y) => y.id === fyId), pri = years.find((y) => y.id === priorFyId);
    if (!cur || !pri || fyId === priorFyId) throw bad('COMPARATIVE_YEAR_INVALID', 'Both fiscal years must belong to the company and differ', 400);
    if (pri.end_date >= cur.start_date) throw bad('COMPARATIVE_PRIOR_NOT_BEFORE', 'The comparative year must end before the current year starts', 400);
    const fs = new FinancialStatementsService(this.db);
    let a: any, b: any;
    try {
      [a, b] = statement === 'profit_or_loss' ? [await fs.profitOrLoss(companyId, fyId), await fs.profitOrLoss(companyId, priorFyId)] : [await fs.financialPosition(companyId, fyId), await fs.financialPosition(companyId, priorFyId)];
    } catch (e) {
      if (e instanceof FinancialStatementUnmappedError) throw bad('COMPARATIVE_UNMAPPED_ACCOUNTS', 'Posted activity exists on unclassified accounts; classify them first');
      if (e instanceof FinancialStatementValidationError || e instanceof FinancialStatementNotFoundError) throw bad('COMPARATIVE_UNAVAILABLE', 'The statement is not available for the selected years');
      throw e;
    }
    type Row = { account_id: string; code: string; name: string; name_ar: string | null; account_type: string; statement_category: string };
    const flat = (s: { sections: Array<{ category: string; accounts: Array<Row & { amount: string }> }> }) => s.sections.flatMap((x) => x.accounts);
    const cats = statement === 'profit_or_loss' ? PL : BS;
    const overlay = (await this.db.query<Row & { debit: string; credit: string }>(
      `SELECT a.id account_id,a.code,a.name,a.name_ar,a.account_type,a.statement_category,SUM(l.debit)::text debit,SUM(l.credit)::text credit
         FROM restatement_lines l JOIN restatements s ON s.id=l.restatement_id JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
        WHERE s.scope='company' AND s.status='approved' AND s.company_id=$1 AND s.fiscal_year_id=$2 GROUP BY a.id`, [companyId, priorFyId])).rows;
    const delta = new Map(overlay.map((o) => [o.account_id, natural(o.account_type, o.debit, o.credit)]));
    const rows = new Map<string, { meta: Row; cur: bigint; pri: bigint; rest: bigint }>();
    const touch = (m: Row) => { if (!rows.has(m.account_id)) rows.set(m.account_id, { meta: m, cur: 0n, pri: 0n, rest: 0n }); return rows.get(m.account_id)!; };
    for (const x of flat(a)) touch(x).cur = cents(x.amount);
    for (const x of flat(b)) touch(x).pri = cents(x.amount);
    for (const o of overlay) if (cats.includes(o.statement_category)) touch(o);
    const lines = [...rows.values()].map((r) => ({ ...r, rest: r.pri + (delta.get(r.meta.account_id) ?? 0n) }))
      .map((r) => ({ account_id: r.meta.account_id, code: r.meta.code, name: r.meta.name, name_ar: r.meta.name_ar, statement_category: r.meta.statement_category,
        current: money(r.cur), prior_original: money(r.pri), prior_restatement: money(delta.get(r.meta.account_id) ?? 0n), prior_restated: money(r.rest), variance_vs_restated: money(r.cur - r.rest) }))
      .sort((x, y) => x.code.localeCompare(y.code));
    // Totals from exact account amounts. Profit and (for the financial position) period earnings use the same income/expense signs as the company statements.
    const tot = (get: (l: (typeof lines)[number]) => string, cs: string[]) => lines.filter((l) => cs.includes(l.statement_category)).reduce((t, l) => t + cents(get(l)), 0n);
    const profit = (get: (l: (typeof lines)[number]) => string) => lines.filter((l) => PL.includes(l.statement_category)).reduce((t, l) => t + (isIncome(l.statement_category) ? 1n : -1n) * cents(get(l)), 0n);
    const cols = { current: (l: (typeof lines)[number]) => l.current, prior_original: (l: (typeof lines)[number]) => l.prior_original, prior_restated: (l: (typeof lines)[number]) => l.prior_restated };
    const mk = (f: (g: (l: (typeof lines)[number]) => string) => bigint) => { const c = f(cols.current), o = f(cols.prior_original), r = f(cols.prior_restated); return { current: money(c), prior_original: money(o), prior_restatement: money(r - o), prior_restated: money(r), variance_vs_restated: money(c - r) }; };
    const earn = statement === 'financial_position'
      ? { current: cents(a.current_period_earnings), prior: cents(b.current_period_earnings),
          restDelta: overlay.filter((o) => PL.includes(o.statement_category)).reduce((t, o) => t + (isIncome(o.statement_category) ? 1n : -1n) * (delta.get(o.account_id) ?? 0n), 0n) }
      : { current: 0n, prior: 0n, restDelta: 0n };
    const eq = (g: (l: (typeof lines)[number]) => string, e: bigint) => tot(g, ['equity']) + e;
    const totals = statement === 'profit_or_loss' ? { profit_or_loss: mk(profit) }
      : { total_assets: mk((g) => tot(g, ['current_asset', 'non_current_asset'])), total_liabilities: mk((g) => tot(g, ['current_liability', 'non_current_liability'])),
          total_equity_including_period_earnings: (() => { const c = eq(cols.current, earn.current), o = eq(cols.prior_original, earn.prior), r = eq(cols.prior_restated, earn.prior + earn.restDelta);
            return { current: money(c), prior_original: money(o), prior_restatement: money(r - o), prior_restated: money(r), variance_vs_restated: money(c - r) }; })() };
    return { status: 'supported', statement, current: { fiscal_year_id: cur.id, name: cur.name, start_date: cur.start_date, end_date: cur.end_date },
      prior: { fiscal_year_id: pri.id, name: pri.name, start_date: pri.start_date, end_date: pri.end_date }, has_restatement: overlay.length > 0,
      columns: ['current', 'prior_original', 'prior_restatement', 'prior_restated', 'variance_vs_restated'], lines, totals };
  }
}
