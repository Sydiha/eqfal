import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// AUD-06 against a real database: every alert key opens to its affected records, counts match the records, other companies never leak in.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('actionable home alerts (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  it('lists the affected record, keeps counts equal to the records, and isolates companies and capabilities', async () => {
    const owner = await h.user('al-own');
    const A = await h.company('alA', owner.id);
    const B = await h.company('alB', owner.id);
    const fyA = await h.fiscalYear(A, 'FYA', '2020-01-01', '2099-12-31');
    await h.fiscalYear(B, 'FYB', '2020-01-01', '2099-12-31');
    const cp = async (co: string, name: string) => (await h.q<{ id: string }>("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,$2,'supplier',$3) RETURNING id", [co, name, owner.id]))[0]!.id;
    const obligation = (co: string, c: string, amount: string, due: string, status: string) => h.q("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,due_on,verification_status,source_type,created_by_user_id) VALUES($1,'payable',$2,$3,'2020-01-01',$4,$5,'manual',$6)", [co, c, amount, due, status, owner.id]);
    const cA = await cp(A, 'Supplier A'), cB = await cp(B, 'Supplier B');
    await obligation(A, cA, '100.00', '2020-02-01', 'confirmed');
    await obligation(A, cA, '200.00', '2020-03-01', 'unconfirmed');
    await obligation(A, cA, '300.00', '2099-01-01', 'confirmed');
    await obligation(B, cB, '999.00', '2020-02-01', 'confirmed');
    const doc = (co: string, status: string, name: string) => h.q("INSERT INTO documents(company_id,uploaded_by_user_id,status,original_filename,mime_type,size_bytes,storage_key,sha256) VALUES($1,$2,$3,$4,'application/pdf',10,$5,$6)", [co, owner.id, status, name, `k/${name}-${h.run}`, name.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a')]);
    await doc(A, 'incomplete', 'a-incomplete.pdf'); await doc(A, 'needs_review', 'a-review.pdf'); await doc(B, 'incomplete', 'b-incomplete.pdf');
    await h.q("INSERT INTO payroll_drafts(company_id,period_month,created_by) VALUES($1,'2020-05-01',$2)", [A, owner.id]);
    await h.q("INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,'2020-01-01','2020-01-31','open')", [A, fyA]);

    await owner.client.login();
    await owner.client.req('POST', '/auth/switch-company', { company_id: A });
    const alerts = (await owner.client.req('GET', '/home-alerts')).json.alerts as Array<{ key: string; count: number }>;
    const count = (key: string) => alerts.find((a) => a.key === key)?.count;
    expect(count('overdue_obligations')).toBe(2);
    expect(count('unconfirmed_obligations')).toBe(1);
    expect(count('documents_incomplete')).toBe(1);
    expect(count('payroll_pending_approval')).toBe(1);
    expect(new Set(alerts.map((a) => a.key)).size).toBe(alerts.length);

    const items = async (key: string) => (await owner.client.req('GET', `/home-alerts/${key}/items`)).json.items as Array<Record<string, any>>;
    const overdue = await items('overdue_obligations');
    expect(overdue.map((i) => i.label)).toEqual(['Supplier A', 'Supplier A']);
    expect(overdue.map((i) => i.amount)).toEqual(['100.00', '200.00']);
    expect(overdue[0]).toMatchObject({ reason: 'obligation_overdue', action: 'settle_obligation', destination: 'obligations' });
    expect(overdue[0]!.days).toBeGreaterThan(1000);
    expect((await items('unconfirmed_obligations')).map((i) => i.amount)).toEqual(['200.00']);
    expect((await items('upcoming_obligations'))).toEqual([]);
    expect((await items('documents_incomplete')).map((i) => i.label)).toEqual(['a-incomplete.pdf']);
    expect((await items('payroll_pending_approval')).map((i) => i.label)).toEqual(['2020-05']);
    // Every key the list returns can be opened, and the record count never exceeds the alert count.
    for (const a of alerts.filter((x) => x.count > 0)) {
      const rows = await items(a.key);
      expect(rows.length, a.key).toBeGreaterThan(0);
      expect(rows.length, a.key).toBeLessThanOrEqual(Math.min(a.count, 10));
      expect(new Set(rows.map((r) => r.id)).size, `${a.key} duplicates`).toBe(rows.length);
    }
    // The ended, open month is reported as a closing item (blocked or ready), exactly once across the two keys.
    const closing = [...(await items('monthly_close_blocked')), ...(await items('monthly_close_ready'))].filter((i) => i.label.startsWith('2020-01-01'));
    expect(closing).toHaveLength(1);
    // Company B's records are invisible under company A, and a member without the capability cannot open them.
    expect(JSON.stringify([overdue, await items('documents_incomplete')])).not.toMatch(/Supplier B|b-incomplete|999\.00/);
    const viewer = await h.user('al-viewer');
    await h.member(A, viewer.id, ['document.view']);
    await viewer.client.login();
    await viewer.client.req('POST', '/auth/switch-company', { company_id: A });
    expect((await viewer.client.req('GET', '/home-alerts/overdue_obligations/items')).status).toBe(404);
    expect((await viewer.client.req('GET', '/home-alerts/payroll_pending_approval/items')).status).toBe(404);
    expect((await viewer.client.req('GET', '/home-alerts/documents_incomplete/items')).json.items.map((i: any) => i.label)).toEqual(['a-incomplete.pdf']);
  });
});
