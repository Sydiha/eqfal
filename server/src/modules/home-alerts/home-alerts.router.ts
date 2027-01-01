import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { Pool } from 'pg';
import pool from '../../db/pool';
import { companyPolicyStatus } from '../companies/policy-activation.service';
import { operationalDate } from '../../operational-date';
import { getAuthenticatedContext, requireActiveCompany, requireAuth } from '../auth/auth.middleware';
import { followUpAlerts, followUpItems } from './follow-up-alerts';

export const homeAlertsRouter = Router();

type AlertClass = 'needs_action_now' | 'upcoming_due' | 'needs_review_completion';
type AlertOwnership = 'current_user' | 'waiting_for_accountant' | 'waiting_for_team' | 'upcoming';
type Destination = 'obligations' | 'documents' | 'banks' | 'monthlyPayroll' | 'corrections' | 'monthlyClose' | 'sales' | 'purchases' | 'vat' | 'annualClosing';
export type HomeAlert = {
  key: string;
  class: AlertClass;
  ownership: AlertOwnership;
  count: number;
  destination: Destination;
  parameters: Record<string, string>;
};

const route = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next: NextFunction) => void handler(req, res).catch(next);

const addDays = (date: string, days: number) => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

const ownsAction = (capabilities: readonly string[], capability: string, otherwise: AlertOwnership): AlertOwnership =>
  capabilities.includes(capability) ? 'current_user' : otherwise;

const ITEM_LIMIT = 10;
type ClosePeriod = { id: string; status: string; period_start: string; period_end: string; ready: boolean; external_period: boolean; has_hidden_blockers: boolean; blockers: Record<string, number> };
export type AlertItem = {
  id: string; label: string; date: string | null; amount: string | null; reason: string; action: string; days: number | null;
  destination: Destination; parameters: Record<string, string>; blockers?: Record<string, number>;
};

export class HomeAlertsService {
  constructor(private db: Pool) {}

  async list(companyId: string, capabilities: readonly string[]) {
    const alerts: HomeAlert[] = [];
    const today = operationalDate();
    const dueThrough = addDays(today, 30);

    if (capabilities.includes('obligation.view')) {
      const { rows } = await this.db.query<{ overdue: string; upcoming: string; unconfirmed: string }>(`WITH remaining AS (
        SELECT o.id,o.due_on,o.verification_status,o.is_cancelled,
          o.original_amount+obligation_adjustment_net(o.id,o.company_id)-COALESCE(CASE WHEN o.source_type='document' THEN ds.settled ELSE os.settled END,0) remaining
        FROM obligations o
        LEFT JOIN (SELECT company_id,obligation_id,SUM(amount) settled FROM obligation_settlements GROUP BY company_id,obligation_id) os
          ON os.company_id=o.company_id AND os.obligation_id=o.id
        LEFT JOIN (SELECT company_id,document_id,SUM(amount) settled FROM (SELECT company_id,document_id,amount FROM document_settlements UNION ALL SELECT company_id,document_id,amount FROM custody_obligation_payments WHERE reversed_at IS NULL) x GROUP BY company_id,document_id) ds
          ON ds.company_id=o.company_id AND ds.document_id=o.document_id
        WHERE o.company_id=$1
      ) SELECT
        COUNT(*) FILTER (WHERE NOT is_cancelled AND remaining>0 AND due_on<$2)::text overdue,
        COUNT(*) FILTER (WHERE NOT is_cancelled AND remaining>0 AND due_on BETWEEN $2 AND $3)::text upcoming,
        COUNT(*) FILTER (WHERE NOT is_cancelled AND remaining>0 AND verification_status='unconfirmed')::text unconfirmed
      FROM remaining`, [companyId, today, dueThrough]);
      const counts = rows[0] ?? { overdue: '0', upcoming: '0', unconfirmed: '0' };
      alerts.push(
        { key: 'overdue_obligations', class: 'needs_action_now', ownership: ownsAction(capabilities, 'obligation.settlement.create', 'waiting_for_accountant'), count: Number(counts.overdue), destination: 'obligations', parameters: { overdue: '1' } },
        { key: 'upcoming_obligations', class: 'upcoming_due', ownership: 'upcoming', count: Number(counts.upcoming), destination: 'obligations', parameters: { dueFrom: today, dueTo: dueThrough } },
        { key: 'unconfirmed_obligations', class: 'needs_review_completion', ownership: ownsAction(capabilities, 'obligation.confirm', 'waiting_for_team'), count: Number(counts.unconfirmed), destination: 'obligations', parameters: { confirmation: 'unconfirmed' } },
      );
    }

    if (capabilities.includes('document.view')) {
      const { rows } = await this.db.query<{ status: string; count: string }>(
        "SELECT status,COUNT(*)::text count FROM documents WHERE company_id=$1 AND status IN ('uploaded','needs_review','incomplete') GROUP BY status",
        [companyId],
      );
      const counts = new Map(rows.map(row => [row.status, Number(row.count)]));
      for (const status of ['uploaded', 'needs_review', 'incomplete']) {
        const ownership = status === 'incomplete'
          ? ownsAction(capabilities, 'document.edit', 'waiting_for_team')
          : ownsAction(capabilities, 'document.review', 'waiting_for_accountant');
        alerts.push({ key: `documents_${status}`, class: 'needs_review_completion', ownership, count: counts.get(status) ?? 0, destination: 'documents', parameters: { status } });
      }
    }

    if (capabilities.includes('bank.view')) {
      const { rows } = await this.db.query<{ reconciliation_status: string; count: string }>(
        "SELECT reconciliation_status,COUNT(*)::text count FROM bank_transactions WHERE company_id=$1 AND reconciliation_status IN ('unmatched','matched') GROUP BY reconciliation_status",
        [companyId],
      );
      const counts = new Map(rows.map(row => [row.reconciliation_status, Number(row.count)]));
      for (const status of ['unmatched', 'matched']) {
        const capability = status === 'unmatched' ? 'bank.match' : 'bank.reconcile';
        alerts.push({ key: `bank_transactions_${status}`, class: 'needs_review_completion', ownership: ownsAction(capabilities, capability, 'waiting_for_accountant'), count: counts.get(status) ?? 0, destination: 'banks', parameters: { section: 'transactions', reconciliation: status } });
      }
    }

    if (capabilities.includes('bank.reconciliation.settings')) {
      const status = await companyPolicyStatus(this.db, companyId);
      if (!status.active) alerts.push({ key: 'policy_activation_pending', class: 'needs_action_now', ownership: 'current_user', count: Math.max(1, status.issues.length), destination: 'banks', parameters: { section: 'reconciliation' } });
    }

    if (capabilities.includes('payroll.view')) {
      const { rows } = await this.db.query<{ count: string }>("SELECT COUNT(*)::text count FROM payroll_drafts WHERE company_id=$1 AND status='draft'", [companyId]);
      alerts.push({ key: 'payroll_pending_approval', class: 'needs_action_now', ownership: ownsAction(capabilities, 'payroll.approve', 'waiting_for_accountant'), count: Number(rows[0]?.count ?? 0), destination: 'monthlyPayroll', parameters: {} });
    }

    if (capabilities.includes('correction.view')) {
      const { rows } = await this.db.query<{ status: string; count: string }>(
        "SELECT status,COUNT(*)::text count FROM accounting_correction_cases WHERE company_id=$1 AND status IN ('draft','assessed','approved') GROUP BY status", [companyId]);
      const counts = new Map(rows.map(row => [row.status, Number(row.count)]));
      const spec: Array<[string, string, string]> = [['draft', 'correction.assess', 'corrections_pending_assessment'], ['assessed', 'correction.approve', 'corrections_pending_approval'], ['approved', 'correction.post', 'corrections_pending_posting']];
      for (const [status, capability, key] of spec) {
        alerts.push({ key, class: 'needs_review_completion', ownership: ownsAction(capabilities, capability, 'waiting_for_accountant'), count: counts.get(status) ?? 0, destination: 'corrections', parameters: { status } });
      }
    }

    alerts.push(...await followUpAlerts(this.db, companyId, capabilities, today));

    if (capabilities.includes('monthly_close.view')) {
      const periods = await this.endedOpenPeriods(companyId, capabilities, today);
      const blocked = periods.filter(period => !period.ready);
      const ready = periods.filter(period => period.ready);
      alerts.push(
        { key: 'monthly_close_blocked', class: 'needs_action_now', ownership: ownsAction(capabilities, 'monthly_close.close', 'waiting_for_accountant'), count: blocked.length, destination: 'monthlyClose', parameters: {} },
        { key: 'monthly_close_ready', class: 'needs_review_completion', ownership: ownsAction(capabilities, 'monthly_close.close', 'waiting_for_accountant'), count: ready.length, destination: 'monthlyClose', parameters: {} },
      );
    }

    return { as_of: today, alerts };
  }

  /** Open monthly periods whose end date has passed (the operational date, never browser time). External-cut-over months are excluded: they are not closed here. */
  async endedOpenPeriods(companyId: string, capabilities: readonly string[], today: string) {
    // Loaded on demand: the monthly-close router owns the readiness computation, and importing it eagerly would couple every alerts request to it.
    const { MonthlyCloseService } = await import('../monthly-close/monthly-close.router');
    const { periods } = await new MonthlyCloseService(this.db).list(companyId, capabilities, (period) => period.status === 'open' && period.period_end < today) as unknown as { periods: ClosePeriod[] };
    return periods.filter(period => period.status === 'open' && period.period_end < today && !period.external_period);
  }

  /** Affected records behind one alert key: at most 10, same company and capability gate as the count. */
  async items(companyId: string, capabilities: readonly string[], key: string): Promise<AlertItem[] | null> {
    const today = operationalDate();
    const has = (capability: string) => capabilities.includes(capability);
    const limit = ITEM_LIMIT;
    const followUp = await followUpItems(this.db, companyId, capabilities, key, today, limit);
    if (followUp !== undefined) return followUp;
    if (['overdue_obligations', 'unconfirmed_obligations', 'upcoming_obligations'].includes(key)) {
      if (!has('obligation.view')) return null;
      const filter = key === 'overdue_obligations' ? 'remaining>0 AND due_on<$2' : key === 'unconfirmed_obligations' ? "remaining>0 AND verification_status='unconfirmed'" : 'remaining>0 AND due_on BETWEEN $2 AND $3';
      const { rows } = await this.db.query<{ id: string; name: string; due_on: string | null; remaining: string; direction: string; days: number | null }>(`WITH remaining AS (
        SELECT o.id,o.counterparty_id,o.due_on,o.verification_status,o.is_cancelled,o.direction,
          o.original_amount+obligation_adjustment_net(o.id,o.company_id)-COALESCE(CASE WHEN o.source_type='document' THEN ds.settled ELSE os.settled END,0) remaining
        FROM obligations o
        LEFT JOIN (SELECT company_id,obligation_id,SUM(amount) settled FROM obligation_settlements GROUP BY company_id,obligation_id) os ON os.company_id=o.company_id AND os.obligation_id=o.id
        LEFT JOIN (SELECT company_id,document_id,SUM(amount) settled FROM (SELECT company_id,document_id,amount FROM document_settlements UNION ALL SELECT company_id,document_id,amount FROM custody_obligation_payments WHERE reversed_at IS NULL) x GROUP BY company_id,document_id) ds ON ds.company_id=o.company_id AND ds.document_id=o.document_id
        WHERE o.company_id=$1
      ) SELECT r.id,c.name,r.due_on::text,r.remaining::text,r.direction,($2::date-r.due_on) days
        FROM remaining r JOIN counterparties c ON c.id=r.counterparty_id AND c.company_id=$1
        WHERE NOT r.is_cancelled AND ${filter} ORDER BY r.due_on NULLS LAST,r.id LIMIT ${limit}`, key === 'upcoming_obligations' ? [companyId, today, addDays(today, 30)] : [companyId, today]);
      const reason = key === 'overdue_obligations' ? 'obligation_overdue' : key === 'unconfirmed_obligations' ? 'obligation_unconfirmed' : 'obligation_due_soon';
      const action = key === 'unconfirmed_obligations' ? 'confirm_obligation' : 'settle_obligation';
      return rows.map(row => ({ id: row.id, label: row.name, date: row.due_on, amount: row.remaining, reason, action, days: row.days === null ? null : Math.abs(Number(row.days)), destination: 'obligations', parameters: { obligation: row.id } }));
    }
    const docStatus = /^documents_(uploaded|needs_review|incomplete)$/.exec(key)?.[1];
    if (docStatus) {
      if (!has('document.view')) return null;
      const { rows } = await this.db.query<{ id: string; original_filename: string; created_at: string }>('SELECT id,original_filename,created_at::date::text created_at FROM documents WHERE company_id=$1 AND status=$2 ORDER BY created_at,id LIMIT ' + limit, [companyId, docStatus]);
      return rows.map(row => ({ id: row.id, label: row.original_filename, date: row.created_at, amount: null, reason: `document_${docStatus}`, action: docStatus === 'incomplete' ? 'complete_document' : 'review_document', days: null, destination: 'documents', parameters: { status: docStatus } }));
    }
    const bankStatus = /^bank_transactions_(unmatched|matched)$/.exec(key)?.[1];
    if (bankStatus) {
      if (!has('bank.view')) return null;
      const { rows } = await this.db.query<{ id: string; label: string | null; transaction_date: string; amount: string }>("SELECT id,COALESCE(NULLIF(btrim(description),''),bank_reference,'') label,transaction_date::text,amount::text FROM bank_transactions WHERE company_id=$1 AND reconciliation_status=$2 ORDER BY transaction_date,id LIMIT " + limit, [companyId, bankStatus]);
      return rows.map(row => ({ id: row.id, label: row.label ?? '', date: row.transaction_date, amount: row.amount, reason: `bank_${bankStatus}`, action: bankStatus === 'unmatched' ? 'match_transaction' : 'reconcile_transaction', days: null, destination: 'banks', parameters: { section: 'transactions', reconciliation: bankStatus } }));
    }
    if (key === 'policy_activation_pending') {
      if (!has('bank.reconciliation.settings')) return null;
      const status = await companyPolicyStatus(this.db, companyId);
      const item = (id: string, label: string, reason: string, action: string): AlertItem => ({ id, label, date: null, amount: null, reason, action, days: null, destination: 'banks', parameters: { section: 'reconciliation' } });
      const items = status.issues.map(issue => item(`${issue.code}:${issue.bank_account_id ?? ''}`, issue.label ?? '', `policy_${issue.code}`, `policy_${issue.code}`));
      return (items.length > 0 || status.active ? items : [item('activate', '', 'policy_not_activated', 'policy_activate')]).slice(0, limit);
    }
    if (key === 'payroll_pending_approval') {
      if (!has('payroll.view')) return null;
      const { rows } = await this.db.query<{ id: string; period_month: string }>("SELECT id,period_month::text FROM payroll_drafts WHERE company_id=$1 AND status='draft' ORDER BY period_month,id LIMIT " + limit, [companyId]);
      return rows.map(row => ({ id: row.id, label: row.period_month.slice(0, 7), date: row.period_month, amount: null, reason: 'payroll_draft_pending', action: 'approve_payroll', days: null, destination: 'monthlyPayroll', parameters: {} }));
    }
    const correction = /^corrections_pending_(assessment|approval|posting)$/.exec(key)?.[1];
    if (correction) {
      if (!has('correction.view')) return null;
      const status = { assessment: 'draft', approval: 'assessed', posting: 'approved' }[correction]!;
      const { rows } = await this.db.query<{ id: string; title: string; created_at: string }>('SELECT id,title,created_at::date::text created_at FROM accounting_correction_cases WHERE company_id=$1 AND status=$2 ORDER BY created_at,id LIMIT ' + limit, [companyId, status]);
      return rows.map(row => ({ id: row.id, label: row.title, date: row.created_at, amount: null, reason: `correction_${correction}`, action: `correction_${correction}`, days: null, destination: 'corrections', parameters: { status } }));
    }
    if (key === 'monthly_close_blocked' || key === 'monthly_close_ready') {
      if (!has('monthly_close.view')) return null;
      const periods = (await this.endedOpenPeriods(companyId, capabilities, today)).filter(period => period.ready === (key === 'monthly_close_ready')).slice(0, limit);
      return periods.map(period => ({ id: period.id, label: `${period.period_start} → ${period.period_end}`, date: period.period_end, amount: null, reason: key, action: key === 'monthly_close_ready' ? 'close_period' : 'clear_blockers', days: null, destination: 'monthlyClose', parameters: {}, blockers: { ...period.blockers, hidden: period.has_hidden_blockers ? 1 : 0 } as Record<string, number> }));
    }
    return null;
  }
}

function service(res: Response) {
  if (!pool) {
    res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    return null;
  }
  return new HomeAlertsService(pool);
}

homeAlertsRouter.get('/home-alerts/:key/items', requireAuth, requireActiveCompany, route(async (req, res) => {
  const context = getAuthenticatedContext(req)!;
  const value = service(res);
  if (!value || !context.activeCompanyId) return;
  const items = await value.items(context.activeCompanyId, context.capabilities, String(req.params.key));
  if (items === null) { res.status(404).json({ error: 'Alert not found', code: 'ALERT_NOT_FOUND' }); return; }
  res.json({ key: req.params.key, items });
}));

homeAlertsRouter.get('/home-alerts', requireAuth, requireActiveCompany, route(async (req, res) => {
  const context = getAuthenticatedContext(req)!;
  const value = service(res);
  if (value && context.activeCompanyId) res.json(await value.list(context.activeCompanyId, context.capabilities));
}));
