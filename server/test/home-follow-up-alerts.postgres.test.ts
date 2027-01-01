import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { followUpAlerts, followUpItems } from '../src/modules/home-alerts/follow-up-alerts';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, ok, type LedgerCompany } from './helpers/ledger-company';
import { fundCustodyFixture } from './helpers/custody-fixture';

// G-24: VAT, Zakat, custody, payroll and invoices that wait are visible on the home screen, and leave it when the work is done.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const ALL = ['invoice.view', 'invoice.approve', 'payroll.view', 'payroll.accounting.post', 'vat.view', 'vat.close', 'tax_workpaper.view', 'tax_workpaper.edit', 'custody.view', 'custody.manage'];

describeDatabase('follow-up alerts on the home screen (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>, co: LedgerCompany, other: LedgerCompany;
  const count = async (key: string, today = '2027-01-10', company = co.id) => (await followUpAlerts(h.db, company, ALL, today)).find((a) => a.key === key)?.count;
  const items = async (key: string, today = '2027-01-10') => (await followUpItems(h.db, co.id, ALL, key, today, 10))!;
  beforeAll(async () => {
    h = await startHarness();
    co = await ledgerCompany(h, 'fu', { vat: true }); other = await ledgerCompany(h, 'fu-other');
  });
  afterAll(() => h.close());

  it('counts submitted invoices by direction, not drafts', async () => {
    const invoice = (direction: string, party: string, status: string) => h.q("INSERT INTO invoices(company_id,direction,status,counterparty_id,issue_date,subtotal_amount,vat_amount,total_amount,created_by_user_id) VALUES($1,$2,$3,$4,'2026-05-01',100,15,115,$5)", [co.id, direction, status, party, co.owner.id]);
    await invoice('sales', co.customer, 'draft'); await invoice('sales', co.customer, 'submitted'); await invoice('purchase', co.supplier, 'submitted'); await invoice('purchase', co.supplier, 'submitted');
    expect(await count('sales_invoices_pending_approval')).toBe(1);
    expect(await count('purchase_invoices_pending_approval')).toBe(2);
    expect(await items('sales_invoices_pending_approval')).toEqual([expect.objectContaining({ label: 'Customer', date: '2026-05-01', amount: '115.00', action: 'approve_invoice', destination: 'sales' })]);
  });

  it('shows an approved payroll month until its journal is posted', async () => {
    const draft = (await h.q<{ id: string }>("INSERT INTO payroll_drafts(company_id,period_month,created_by,status,approved_by,approved_at) VALUES($1,'2026-03-01',$2,'approved',$2,NOW()) RETURNING id", [co.id, co.owner.id]))[0]!.id;
    expect(await items('payroll_unposted')).toEqual([expect.objectContaining({ id: draft, label: '2026-03', reason: 'payroll_not_posted' })]);
    const client = await h.db.connect();
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL session_replication_role='replica'");
      await client.query("INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,status,source_type,source_id,created_by,posted_by,posted_at) VALUES($1,$2,'2026-03-31','payroll','posted','payroll',$3,$4,$4,NOW())", [co.id, co.fy, draft, co.owner.id]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    expect(await count('payroll_unposted')).toBe(0);
  });

  it('names each ended VAT period that is missing, open or without a filed return', async () => {
    expect(await count('vat_periods_incomplete', '2026-02-15')).toBe(0); // no quarter has ended yet
    expect((await items('vat_periods_incomplete', '2026-07-01')).map((i) => [i.date, i.reason])).toEqual([['2026-03-31', 'vat_period_missing'], ['2026-06-30', 'vat_period_missing']]);
    const period = ok(await co.req('POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' }));
    expect((await items('vat_periods_incomplete', '2026-07-01'))[0]).toMatchObject({ id: (period.period ?? period).id, reason: 'vat_period_open' });
    expect(await count('vat_periods_incomplete', '2027-01-10', other.id), 'a company outside VAT').toBe(0);
  });

  it('asks for the Zakat and tax working paper only after the year has ended, until it is approved', async () => {
    expect(await count('zakat_tax_pending', '2026-12-31')).toBe(0);
    expect(await items('zakat_tax_pending')).toEqual([expect.objectContaining({ id: co.fy, label: 'FY26', destination: 'annualClosing' })]);
  });

  it('shows the balance of each open custody', async () => {
    const custody = (await h.q<{ id: string }>('INSERT INTO custody_advances(company_id,holder_user_id,created_by_user_id) VALUES($1,$2,$2) RETURNING id', [co.id, co.owner.id]))[0]!.id;
    expect(await count('custody_open_balance')).toBe(0);
    await fundCustodyFixture(h.q as never, co.id, custody, co.owner.id, '2026-04-01', '500.00');
    expect(await items('custody_open_balance')).toEqual([expect.objectContaining({ id: custody, amount: '500.00', date: '2026-04-01', action: 'settle_custody' })]);
  });

  it('hides every alert from a member who cannot view its module, and never shows another company', async () => {
    expect(await followUpAlerts(h.db, co.id, [], '2027-01-10')).toEqual([]);
    expect(await followUpItems(h.db, co.id, [], 'custody_open_balance', '2027-01-10', 10)).toBeNull();
    expect(await followUpItems(h.db, co.id, ALL, 'overdue_obligations', '2027-01-10', 10)).toBeUndefined();
    expect((await followUpAlerts(h.db, co.id, ['custody.view'], '2027-01-10')).map((a) => [a.key, a.ownership])).toEqual([['custody_open_balance', 'waiting_for_accountant']]);
    for (const a of await followUpAlerts(h.db, other.id, ALL, '2027-01-10')) expect(a.count, a.key).toBe(a.key === 'zakat_tax_pending' ? 1 : 0);
  });

  it('serves the same alerts and records over HTTP', async () => {
    const alerts = ok(await co.req('GET', '/home-alerts'), 200).alerts as Array<{ key: string; count: number }>;
    expect(alerts.find((a) => a.key === 'custody_open_balance')?.count).toBe(1);
    expect(ok(await co.req('GET', '/home-alerts/custody_open_balance/items'), 200).items).toHaveLength(1);
  });
});
