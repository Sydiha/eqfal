import { Pool } from 'pg';
import { GroupRunService } from './group-run.service';
import { GroupEliminationService } from './group-elimination.service';
import { RestatementService } from '../restatements/restatement.service';
import { gErr } from './group.access';
import { CompanyStatements, RunData, buildCashFlow, buildComparative, buildEquity, priorCarryForwardBlocked } from './group-statements';

/** Group statements beyond the aggregated balance sheet / income statement. Every statement is `supported` only when its inputs are complete and reconcile exactly; otherwise it is `blocked` with codes. */
export class GroupStatementService {
  private readonly runs: GroupRunService;
  private readonly elim: GroupEliminationService;
  constructor(private readonly db: Pool) { this.runs = new GroupRunService(db); this.elim = new GroupEliminationService(db); }

  private async data(runId: string) {
    const d = await this.runs.load(this.db, runId);
    const approved = new Set(d.journals.filter((j) => j.status === 'approved').map((j) => j.id));
    const data: RunData = { accounts: d.accounts, companies: d.companies, balances: d.balances, adjustments: d.lines.filter((l) => approved.has(l.journal_id)) };
    return { d, data, categories: d.journals.filter((j) => j.status === 'approved').map((j) => j.category as string) };
  }
  private async statementsOf(runId: string) {
    const r = (await this.db.query<{ per_company: CompanyStatements[]; intercompany_period_transactions: number }>('SELECT per_company,intercompany_period_transactions FROM group_run_statements WHERE run_id=$1', [runId])).rows[0];
    return { per: r?.per_company ?? [], intercompany: r?.intercompany_period_transactions ?? 0, captured: !!r };
  }

  async eliminations(user: string, groupId: string, runId: string) {
    await this.runs.runAccess(user, groupId, runId, 'group.view');
    return this.elim.list(user, groupId, runId);
  }
  async decideElimination(user: string, groupId: string, runId: string, proposalId: string, version: number, action: 'apply' | 'dismiss', reason: string, evidence: string) {
    return this.elim.decide(user, groupId, runId, proposalId, version, action, reason, evidence, (c) => this.runs.runAccess(user, groupId, runId, 'group.elimination.decide', c, true));
  }

  /** Batch 2A results make a run a partial consolidation: equity, cash-flow and comparative statements stay blocked until Batch 2B/2C treatments exist. */
  private async partial(...runIds: string[]) {
    return (await this.db.query('SELECT 1 FROM group_run_acquisition_results WHERE run_id = ANY($1::uuid[]) LIMIT 1', [runIds])).rowCount! > 0;
  }
  private partialBlock(runId: string, run: { status: string }, d: { run: { period_start: string; period_end: string } }, statement: string) {
    return { run_id: runId, run_status: run.status, period_start: d.run.period_start, period_end: d.run.period_end, disclaimer: { label: 'preliminary_group_aggregation', not_consolidated_statements: true, internal_review_only: true, currency: 'SAR' }, statement, status: 'blocked', blockers: ['GROUP_ACQUISITION_PARTIAL_CONSOLIDATION'] };
  }

  async equity(user: string, groupId: string, runId: string) {
    const run = await this.runs.runAccess(user, groupId, runId, 'group.view');
    const { d, data } = await this.data(runId);
    const st = await this.statementsOf(runId);
    const prior = (await this.db.query<{ id: string }>("SELECT id FROM group_runs WHERE group_id=$1 AND status='approved' AND period_end = ($2::date - 1) AND id <> $3", [groupId, d.run.period_start, runId])).rows[0];
    if (prior) await this.runs.runAccess(user, groupId, prior.id, 'group.view');
    if (await this.partial(runId, ...(prior ? [prior.id] : []))) return this.partialBlock(runId, run, d, 'group_changes_in_equity');
    const priorData = prior ? (await this.data(prior.id)).data : null;
    return { run_id: runId, run_status: run.status, period_start: d.run.period_start, period_end: d.run.period_end, ...buildEquity(data, st.per, priorCarryForwardBlocked(priorData)) };
  }

  async cashFlow(user: string, groupId: string, runId: string) {
    const run = await this.runs.runAccess(user, groupId, runId, 'group.view');
    const { d, data, categories } = await this.data(runId);
    if (await this.partial(runId)) return this.partialBlock(runId, run, d, 'group_cash_flow');
    const st = await this.statementsOf(runId);
    return { run_id: runId, run_status: run.status, period_start: d.run.period_start, period_end: d.run.period_end, ...buildCashFlow(data, st.per, st.intercompany, categories) };
  }

  async comparative(user: string, groupId: string, runId: string, priorRunId: string) {
    await this.runs.runAccess(user, groupId, runId, 'group.view');
    await this.runs.runAccess(user, groupId, priorRunId, 'group.view');
    const cur = await this.data(runId), pri = await this.data(priorRunId);
    if (await this.partial(runId, priorRunId) && runId !== priorRunId && pri.d.run.status === 'approved' && pri.d.run.period_end < cur.d.run.period_start) return { run_id: runId, prior_run_id: priorRunId, current_status: cur.d.run.status, status: 'blocked', blockers: ['GROUP_ACQUISITION_PARTIAL_CONSOLIDATION'] };
    const pr = pri.d.run;
    if (runId === priorRunId || pr.status !== 'approved') throw gErr(409, 'GROUP_COMPARATIVE_PRIOR_NOT_APPROVED', 'The comparative run must be a different, approved run');
    if (pr.period_end >= cur.d.run.period_start) throw gErr(409, 'GROUP_COMPARATIVE_PRIOR_NOT_BEFORE', 'The comparative run must end before the current run starts');
    const overlay = await new RestatementService(this.db).approvedGroupLines(this.db, priorRunId);
    return { run_id: runId, prior_run_id: priorRunId, current_status: cur.d.run.status, ...buildComparative(cur.data, pri.data, overlay.map((l) => ({ group_account_id: l.group_account_id, debit: l.debit, credit: l.credit }))) };
  }
}
