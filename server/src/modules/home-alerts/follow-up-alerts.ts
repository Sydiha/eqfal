import type { Pool } from 'pg';
import { loadVatCoverage } from '../vat/vat-period-coverage';
import type { AlertItem, HomeAlert } from './home-alerts.router';

/**
 * G-24: work that waits without an alert until now. The count and the records of each alert come from the same query. No statutory deadline is stated or computed: EQFAL shows
 * that a period or a year has ended and what is still missing.
 */
interface FollowUp {
  key: string; view: string; act: string; class: HomeAlert['class']; destination: HomeAlert['destination']; parameters: Record<string, string>;
  /** Column names: id, label, date, amount, reason. */
  records: (db: Pool, companyId: string, today: string, limit: number | null) => Promise<{ total: number; rows: FollowUpRow[] }>;
  action: (reason: string) => string;
}
interface FollowUpRow { id: string; label: string; date: string | null; amount: string | null; reason: string }

const sql = (text: string, usesToday = false): FollowUp['records'] => async (db, companyId, today, limit) => {
  const rows = (await db.query<FollowUpRow & { total: string }>(`/* follow-up */ SELECT x.*,COUNT(*) OVER()::text total FROM (${text}) x ORDER BY x.date NULLS LAST,x.id LIMIT ${limit ?? 1}`,
    usesToday ? [companyId, today] : [companyId])).rows;
  return { total: Number(rows[0]?.total ?? 0), rows };
};
const submittedInvoices = (direction: 'sales' | 'purchase') => sql(`SELECT i.id,c.name label,i.issue_date::text "date",i.total_amount::text amount,'invoice_submitted' reason
  FROM invoices i JOIN counterparties c ON c.id=i.counterparty_id AND c.company_id=i.company_id WHERE i.company_id=$1 AND i.status='submitted' AND i.direction='${direction}'`);

/** Ended VAT periods of the open fiscal years that do not exist yet, are open, or have no filed return: the same coverage that the year close requires. */
const vatPeriods: FollowUp['records'] = async (db, companyId, today, limit) => {
  const years = (await db.query<{ start: string; end: string }>(
    `/* follow-up */ SELECT start_date::text "start",LEAST(end_date,$2::date-1)::text "end" FROM fiscal_years WHERE company_id=$1 AND status='open' AND start_date<$2::date ORDER BY start_date`, [companyId, today])).rows;
  const rows = new Map<string, FollowUpRow>();
  for (const year of years) {
    const coverage = await loadVatCoverage(db, companyId, year.start, year.end);
    for (const p of coverage?.missing ?? []) if (p.end < today) rows.set(p.start, { id: `${p.start}:${p.end}`, label: `${p.start} → ${p.end}`, date: p.end, amount: null, reason: 'vat_period_missing' });
    for (const p of coverage?.incomplete ?? []) if (p.end < today) rows.set(p.start, { id: p.id, label: `${p.start} → ${p.end}`, date: p.end, amount: null, reason: p.status === 'open' ? 'vat_period_open' : 'vat_return_not_filed' });
  }
  const sorted = [...rows.values()].sort((a, b) => a.date!.localeCompare(b.date!));
  return { total: sorted.length, rows: limit === null ? [] : sorted.slice(0, limit) };
};

export const FOLLOW_UPS: readonly FollowUp[] = [
  { key: 'sales_invoices_pending_approval', view: 'invoice.view', act: 'invoice.approve', class: 'needs_action_now', destination: 'sales', parameters: { salesInvStatus: 'submitted' }, records: submittedInvoices('sales'), action: () => 'approve_invoice' },
  { key: 'purchase_invoices_pending_approval', view: 'invoice.view', act: 'invoice.approve', class: 'needs_action_now', destination: 'purchases', parameters: { purchaseInvStatus: 'submitted' }, records: submittedInvoices('purchase'), action: () => 'approve_invoice' },
  { key: 'payroll_unposted', view: 'payroll.view', act: 'payroll.accounting.post', class: 'needs_action_now', destination: 'monthlyPayroll', parameters: {}, action: () => 'post_payroll',
    records: sql(`SELECT d.id,to_char(d.period_month,'YYYY-MM') label,d.period_month::text "date",NULL::text amount,'payroll_not_posted' reason FROM payroll_drafts d WHERE d.company_id=$1 AND d.status='approved'
      AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.company_id=d.company_id AND j.source_type='payroll' AND j.source_id=d.id AND j.status='posted')`) },
  { key: 'vat_periods_incomplete', view: 'vat.view', act: 'vat.close', class: 'needs_action_now', destination: 'vat', parameters: {}, records: vatPeriods, action: (reason) => reason },
  { key: 'zakat_tax_pending', view: 'tax_workpaper.view', act: 'tax_workpaper.edit', class: 'needs_action_now', destination: 'annualClosing', parameters: {}, action: () => 'complete_tax_workpaper',
    records: sql(`SELECT f.id,f.name label,f.end_date::text "date",NULL::text amount,'tax_workpaper_not_approved' reason FROM fiscal_years f WHERE f.company_id=$1 AND f.status='open' AND f.end_date<$2::date
      AND NOT EXISTS (SELECT 1 FROM tax_working_papers w WHERE w.company_id=f.company_id AND w.fiscal_year_id=f.id AND w.workflow_status='approved')`, true) },
  { key: 'custody_open_balance', view: 'custody.view', act: 'custody.manage', class: 'needs_review_completion', destination: 'banks', parameters: { section: 'custody' }, action: () => 'settle_custody',
    records: sql(`SELECT a.id,COALESCE(NULLIF(btrim(u.display_name),''),u.email) label,b.first::text "date",b.balance::numeric(18,2)::text amount,'custody_balance' reason
      FROM custody_advances a JOIN users u ON u.id=COALESCE(a.recipient_user_id,a.holder_user_id) CROSS JOIN LATERAL (SELECT SUM(e.delta) balance,MIN(e.on_date) first FROM custody_balance_events(a.id,a.company_id) e) b
      WHERE a.company_id=$1 AND a.status='open' AND b.balance>0`) },
];

export async function followUpAlerts(db: Pool, companyId: string, capabilities: readonly string[], today: string): Promise<HomeAlert[]> {
  const alerts: HomeAlert[] = [];
  for (const f of FOLLOW_UPS) if (capabilities.includes(f.view)) alerts.push({ key: f.key, class: f.class, ownership: capabilities.includes(f.act) ? 'current_user' : 'waiting_for_accountant',
    count: (await f.records(db, companyId, today, null)).total, destination: f.destination, parameters: f.parameters });
  return alerts;
}

/** Undefined = not one of these alerts; null = the caller cannot view its module. */
export async function followUpItems(db: Pool, companyId: string, capabilities: readonly string[], key: string, today: string, limit: number): Promise<AlertItem[] | null | undefined> {
  const f = FOLLOW_UPS.find((x) => x.key === key);
  if (!f) return undefined;
  if (!capabilities.includes(f.view)) return null;
  return (await f.records(db, companyId, today, limit)).rows.map(({ id, label, date, amount, reason }) => ({ id, label, date, amount, reason, action: f.action(reason), days: null, destination: f.destination, parameters: f.parameters }));
}
