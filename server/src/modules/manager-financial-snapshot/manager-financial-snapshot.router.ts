import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { Pool } from 'pg';
import pool from '../../db/pool';
import { operationalDate } from '../../operational-date';
import { getAuthenticatedContext, requireActiveCompany, requireAuth } from '../auth/auth.middleware';
import { DOCUMENT_LINKED_TO_APPROVED_INVOICE } from '../vat/vat-invoice';

export const managerFinancialSnapshotRouter = Router();

type Metric = { state: 'available'; amount: string } | { state: 'hidden' };
type BankAccountMetric = {
  id: string;
  display_name: string;
  currency_code: string;
  balance: { state: 'available'; amount: string } | { state: 'unavailable' };
};

const route = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next: NextFunction) => void handler(req, res).catch(next);

const monthBounds = (date: string) => {
  const [year, month] = date.split('-').map(Number);
  const start = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
  const next = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return { start, next };
};

export type SnapshotPeriodScope = { periodId?: string; fiscalYearId?: string; month?: string };

export class SnapshotPeriodNotFoundError extends Error {}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ManagerFinancialSnapshotService {
  constructor(private db: Pool) {}

  // Boundaries come from the company's own monthly_close_periods (one period) or fiscal_years (whole year / one calendar month).
  private async resolveRange(companyId: string, scope: SnapshotPeriodScope) {
    const { rows } = scope.periodId
      ? await this.db.query<{ start: string; next: string }>(`SELECT period_start::text start,(period_end+1)::text next
          FROM monthly_close_periods WHERE company_id=$1 AND id=$2`, [companyId, scope.periodId])
      : scope.month
        ? await this.db.query<{ start: string; next: string }>(`SELECT GREATEST(start_date,$3::date)::text start,
            LEAST(end_date+1,($3::date+interval '1 month')::date)::text next
            FROM fiscal_years WHERE company_id=$1 AND id=$2
              AND start_date < ($3::date+interval '1 month')::date AND end_date >= $3::date`, [companyId, scope.fiscalYearId, `${scope.month}-01`])
        : await this.db.query<{ start: string | null; next: string | null }>(`SELECT start_date::text start,(end_date+1)::text next
            FROM fiscal_years WHERE company_id=$1 AND id=$2`, [companyId, scope.fiscalYearId]);
    const row = rows[0];
    if (!row?.start || !row.next) throw new SnapshotPeriodNotFoundError();
    return { start: row.start, next: row.next };
  }

  async get(companyId: string, capabilities: readonly string[], scope: SnapshotPeriodScope = {}) {
    const asOf = operationalDate();
    const { start, next } = scope.periodId || scope.fiscalYearId
      ? await this.resolveRange(companyId, scope)
      : monthBounds(asOf);
    let bankAccounts: BankAccountMetric[] | null = null;
    let receivables: Metric = { state: 'hidden' };
    let payables: Metric = { state: 'hidden' };
    let sales: Metric = { state: 'hidden' };
    let purchasesExpenses: Metric = { state: 'hidden' };

    if (capabilities.includes('bank.view')) {
      const { rows } = await this.db.query<{ id: string; display_name: string; currency_code: string; running_balance: string | null }>(`SELECT a.id,a.display_name,a.currency_code,b.running_balance::text
        FROM bank_accounts a
        LEFT JOIN LATERAL (
          SELECT t.running_balance
          FROM bank_transactions t
          WHERE t.company_id=a.company_id AND t.bank_account_id=a.id AND t.running_balance IS NOT NULL
          ORDER BY t.transaction_date DESC,t.source_row_number DESC,t.created_at DESC,t.id DESC
          LIMIT 1
        ) b ON TRUE
        WHERE a.company_id=$1
        ORDER BY a.display_name,a.id`, [companyId]);
      bankAccounts = rows.map(account => ({
        id: account.id,
        display_name: account.display_name,
        currency_code: account.currency_code,
        balance: account.running_balance === null
          ? { state: 'unavailable' }
          : { state: 'available', amount: account.running_balance },
      }));
    }

    if (capabilities.includes('obligation.view')) {
      const { rows } = await this.db.query<{ direction: 'receivable' | 'payable'; amount: string }>(`WITH remaining AS (
          SELECT o.direction,GREATEST(o.original_amount+obligation_adjustment_net(o.id,o.company_id)-COALESCE(CASE WHEN o.source_type='document' THEN ds.settled ELSE os.settled END,0),0) amount
          FROM obligations o
          LEFT JOIN (SELECT company_id,obligation_id,SUM(amount) settled FROM obligation_settlements GROUP BY company_id,obligation_id) os
            ON os.company_id=o.company_id AND os.obligation_id=o.id
          LEFT JOIN (SELECT company_id,document_id,SUM(amount) settled FROM (SELECT company_id,document_id,amount FROM document_settlements UNION ALL SELECT company_id,document_id,amount FROM custody_obligation_payments WHERE reversed_at IS NULL) x GROUP BY company_id,document_id) ds
            ON ds.company_id=o.company_id AND ds.document_id=o.document_id
          WHERE o.company_id=$1 AND NOT o.is_cancelled AND o.verification_status='confirmed'
        )
        SELECT direction,COALESCE(SUM(amount),0)::text amount FROM remaining GROUP BY direction`, [companyId]);
      const amounts = new Map(rows.map(row => [row.direction, row.amount]));
      receivables = { state: 'available', amount: amounts.get('receivable') ?? '0' };
      payables = { state: 'available', amount: amounts.get('payable') ?? '0' };
    }

    // Approved documents and invoices, VAT included. Invoices count on their issue date, less credit notes and plus debit notes on the note date.
    // A document linked to an approved invoice or note is only its evidence, so the amount is counted once, from the invoice.
    if (capabilities.includes('document.view') && capabilities.includes('obligation.view')) {
      const { rows } = await this.db.query<{ sales: string; purchases_expenses: string }>(`WITH amounts AS (
          SELECT CASE WHEN d.document_type='sale' THEN 'sales' ELSE 'purchase' END direction,d.total_amount
          FROM documents d
          WHERE d.company_id=$1 AND d.status='approved' AND d.document_date >= $2 AND d.document_date < $3
            AND d.document_type IN ('sale','purchase','expense') AND NOT ${DOCUMENT_LINKED_TO_APPROVED_INVOICE}
          UNION ALL
          SELECT i.direction,i.total_amount FROM invoices i
          WHERE i.company_id=$1 AND i.status='approved' AND i.issue_date >= $2 AND i.issue_date < $3
          UNION ALL
          SELECT n.direction,CASE WHEN n.adjustment_type='credit' THEN -n.total_amount ELSE n.total_amount END
          FROM invoice_adjustments n JOIN invoices i ON i.id=n.original_invoice_id AND i.company_id=n.company_id AND i.status='approved'
          WHERE n.company_id=$1 AND n.status='approved' AND n.adjustment_date >= $2 AND n.adjustment_date < $3
        )
        SELECT COALESCE(SUM(total_amount) FILTER (WHERE direction='sales'),0)::text sales,
          COALESCE(SUM(total_amount) FILTER (WHERE direction='purchase'),0)::text purchases_expenses
        FROM amounts`, [companyId, start, next]);
      sales = { state: 'available', amount: rows[0]?.sales ?? '0' };
      purchasesExpenses = { state: 'available', amount: rows[0]?.purchases_expenses ?? '0' };
    }

    return {
      as_of: asOf,
      month: { start, end_exclusive: next },
      metrics: {
        bank_balances: bankAccounts === null ? { state: 'hidden' as const } : { state: 'available' as const, accounts: bankAccounts },
        amounts_to_collect: receivables,
        amounts_to_pay: payables,
        current_month_sales: sales,
        current_month_purchases_expenses: purchasesExpenses,
      },
    };
  }
}

function service(res: Response) {
  if (!pool) {
    res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    return null;
  }
  return new ManagerFinancialSnapshotService(pool);
}

managerFinancialSnapshotRouter.get('/manager-financial-snapshot', requireAuth, requireActiveCompany, route(async (req, res) => {
  const context = getAuthenticatedContext(req)!;
  const value = service(res);
  const periodId = typeof req.query.period_id === 'string' ? req.query.period_id : undefined;
  const fiscalYearId = typeof req.query.fiscal_year_id === 'string' ? req.query.fiscal_year_id : undefined;
  const month = typeof req.query.month === 'string' ? req.query.month : undefined;
  if ((periodId && !UUID_RE.test(periodId)) || (fiscalYearId && !UUID_RE.test(fiscalYearId)) || (month && (!MONTH_RE.test(month) || !fiscalYearId))) {
    res.status(400).json({ error: 'Invalid period' });
    return;
  }
  if (!value || !context.activeCompanyId) return;
  try {
    res.json(await value.get(context.activeCompanyId, context.capabilities, periodId ? { periodId } : { fiscalYearId, month }));
  } catch (error) {
    if (error instanceof SnapshotPeriodNotFoundError) res.status(404).json({ error: 'Period not found' });
    else throw error;
  }
}));
