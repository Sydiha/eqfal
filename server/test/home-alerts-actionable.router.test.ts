import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// AUD-06: actionable alerts. Each alert can be opened to its affected records (what, why, what to do), under the same
// company and capability gate as its count, with no duplicate records and bounded size.
const COMPANY = '11111111-1111-4111-8111-111111111111';
const mocks = vi.hoisted(() => ({ context: null as any, pool: null as any }));
vi.mock('../src/db/pool', () => ({ get default() { return mocks.pool; } }));
vi.mock('../src/operational-date', () => ({ operationalDate: () => '2026-09-17' }));
vi.mock('../src/modules/auth/auth.middleware', () => ({
  getAuthenticatedContext: () => mocks.context,
  requireAuth: (_req: Request, res: Response, next: NextFunction) => mocks.context ? next() : res.status(401).end(),
  requireActiveCompany: (_req: Request, res: Response, next: NextFunction) => mocks.context?.activeCompanyId ? next() : res.status(403).end(),
}));

const { homeAlertsRouter } = await import('../src/modules/home-alerts/home-alerts.router');
const app = express();
app.use('/api', homeAlertsRouter);
app.use((_e: unknown, _q: Request, res: Response, _n: NextFunction) => res.status(500).end());

describe('actionable home alerts', () => {
  beforeEach(() => { mocks.context = null; mocks.pool = null; });

  it('adds payroll and correction alerts only for callers who can view them, with ownership from the action capability', async () => {
    const query = vi.fn(async (sql: string, args: unknown[]) => {
      expect(args[0]).toBe(COMPANY);
      if (sql.includes('FROM payroll_drafts')) return { rows: [{ count: '2' }] };
      if (sql.includes('FROM accounting_correction_cases')) return { rows: [{ status: 'draft', count: '1' }, { status: 'assessed', count: '3' }] };
      throw new Error(`unexpected ${sql}`);
    });
    mocks.pool = { query };
    mocks.context = { activeCompanyId: COMPANY, capabilities: ['payroll.view', 'correction.view', 'correction.approve'], user: { id: 'u' } };
    const response = await request(app).get('/api/home-alerts');
    expect(response.status).toBe(200);
    const byKey = Object.fromEntries(response.body.alerts.map((a: any) => [a.key, a]));
    expect(byKey['payroll_pending_approval']).toMatchObject({ count: 2, ownership: 'waiting_for_accountant', destination: 'monthlyPayroll' });
    expect(byKey['corrections_pending_assessment']).toMatchObject({ count: 1, ownership: 'waiting_for_accountant' });
    expect(byKey['corrections_pending_approval']).toMatchObject({ count: 3, ownership: 'current_user', destination: 'corrections' });
    expect(byKey['corrections_pending_posting']).toMatchObject({ count: 0 });
    expect(new Set(response.body.alerts.map((a: any) => a.key)).size).toBe(response.body.alerts.length);
  });

  it('lists the affected overdue obligations with the reason, the days late and the required action', async () => {
    const query = vi.fn(async (sql: string, args: unknown[]) => {
      expect(args).toEqual([COMPANY, '2026-09-17']);
      expect(sql).toContain('LIMIT 10');
      expect(sql).toContain('c.company_id=$1');
      return { rows: [{ id: 'o1', name: 'مورد الإنشاءات', due_on: '2026-09-01', remaining: '1500.00', direction: 'payable', days: -16 }] };
    });
    mocks.pool = { query };
    mocks.context = { activeCompanyId: COMPANY, capabilities: ['obligation.view'], user: { id: 'u' } };
    const response = await request(app).get('/api/home-alerts/overdue_obligations/items');
    expect(response.status).toBe(200);
    expect(response.body.items).toEqual([{ id: 'o1', label: 'مورد الإنشاءات', date: '2026-09-01', amount: '1500.00', reason: 'obligation_overdue', action: 'settle_obligation', days: 16, destination: 'obligations', parameters: { obligation: 'o1' } }]);
  });

  it('lists affected documents and bank transactions, each scoped to the active company', async () => {
    const query = vi.fn(async (sql: string, args: unknown[]) => {
      expect(args[0]).toBe(COMPANY);
      if (sql.includes('FROM documents')) { expect(args[1]).toBe('incomplete'); return { rows: [{ id: 'd1', original_filename: 'invoice-77.pdf', created_at: '2026-09-02' }] }; }
      if (sql.includes('FROM bank_transactions')) { expect(args[1]).toBe('unmatched'); return { rows: [{ id: 'b1', label: 'TRF 5521', transaction_date: '2026-09-10', amount: '-320.50' }] }; }
      throw new Error(sql);
    });
    mocks.pool = { query };
    mocks.context = { activeCompanyId: COMPANY, capabilities: ['document.view', 'bank.view'], user: { id: 'u' } };
    const docs = await request(app).get('/api/home-alerts/documents_incomplete/items');
    expect(docs.body.items[0]).toMatchObject({ id: 'd1', label: 'invoice-77.pdf', reason: 'document_incomplete', action: 'complete_document' });
    const bank = await request(app).get('/api/home-alerts/bank_transactions_unmatched/items');
    expect(bank.body.items[0]).toMatchObject({ id: 'b1', amount: '-320.50', reason: 'bank_unmatched', action: 'match_transaction' });
  });

  it('refuses the records of a module the caller cannot view, and unknown keys, without touching the database', async () => {
    const query = vi.fn();
    mocks.pool = { query };
    mocks.context = { activeCompanyId: COMPANY, capabilities: ['document.view'], user: { id: 'u' } };
    expect((await request(app).get('/api/home-alerts/overdue_obligations/items')).status).toBe(404);
    expect((await request(app).get('/api/home-alerts/payroll_pending_approval/items')).status).toBe(404);
    expect((await request(app).get('/api/home-alerts/not_a_key/items')).status).toBe(404);
    expect(query).not.toHaveBeenCalled();
    mocks.context = null;
    expect((await request(app).get('/api/home-alerts/overdue_obligations/items')).status).toBe(401);
  });

  it('lists payroll drafts and correction cases awaiting a decision', async () => {
    mocks.pool = { query: vi.fn(async (sql: string, args: unknown[]) => {
      if (sql.includes('FROM payroll_drafts')) return { rows: [{ id: 'p1', period_month: '2026-08-01' }] };
      if (sql.includes('FROM accounting_correction_cases')) { expect(args[1]).toBe('assessed'); return { rows: [{ id: 'c1', title: 'Missed accrual', created_at: '2026-09-03' }] }; }
      throw new Error(sql);
    }) };
    mocks.context = { activeCompanyId: COMPANY, capabilities: ['payroll.view', 'correction.view'], user: { id: 'u' } };
    const payroll = await request(app).get('/api/home-alerts/payroll_pending_approval/items');
    expect(payroll.body.items[0]).toMatchObject({ label: '2026-08', reason: 'payroll_draft_pending', action: 'approve_payroll' });
    const correction = await request(app).get('/api/home-alerts/corrections_pending_approval/items');
    expect(correction.body.items[0]).toMatchObject({ label: 'Missed accrual', reason: 'correction_approval', action: 'correction_approval', destination: 'corrections' });
  });
});
