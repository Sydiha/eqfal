import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001: a month closed before the opening entry of its year (the carry-forward) must be checked again after it. Until then no later month and no year closes.
// Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const CODE = 'MONTHLY_CLOSE_REVALIDATION';

describeDatabase('mandatory revalidation after the carry-forward (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  /** 2024 closed with 1,000 of capital; January, February and March 2025 closed before the carry-forward. */
  const setup = async (label: string, role: 'company_manager' | 'finance_manager' = 'finance_manager') => {
    const co = await vatCompany(h, label, { liveFrom: '2024-01-01', mapVat: true }), prior = await h.fiscalYear(co.id, 'FY2024', '2024-01-01', '2024-12-31');
    const user = await co.workAs(role);
    await co.journal('2024-05-01', [[co.a.custody, '1000.00', '0'], [co.a.capital, '0', '1000.00']]);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [prior]);
    ok(await co.fileVat('2025-01-01', '2025-03-31'), 200); ok(await co.fileVat('2025-04-01', '2025-06-30'), 200);
    for (const m of ['2025-01-01', '2025-02-01', '2025-03-01']) ok(await co.closeMonth(m), 200);
    const reopen = async (first: string) => co.req('POST', `/monthly-close-periods/${await co.month(first)}/reopen`, { reason: 'Needed for the opening entry' });
    const carry = async () => {
      ok(await co.req('POST', `/fiscal-years/${prior}/carryforward`, { retained_earnings_account_id: co.a.retained })); ok(await co.req('POST', `/opening-balances/${co.fy}/submit-review`, {}), 200);
      return co.req('POST', `/opening-balances/${co.fy}/approve`, {});
    };
    const revalidate = async (first: string) => co.req('POST', `/monthly-close-periods/${await co.month(first)}/revalidate`, {});
    return { co, prior, user, reopen, carry, revalidate };
  };

  it.each(['company_manager', 'finance_manager'] as const)('blocks later months and the year until every earlier month is checked again (%s)', async (role) => {
    const { co, reopen, carry, revalidate, user } = await setup(`rv-${role.slice(0, 3)}`, role);
    expect((await co.monthState('2025-02-01')).needs_revalidation).toBe(false);
    expect((await revalidate('2025-02-01')).json.code).toBe(`${CODE}_NOT_NEEDED`);
    ok(await reopen('2025-01-01'), 200); ok(await carry(), 200);
    ok(await co.closeMonth('2025-01-01'), 200);
    expect((await co.monthState('2025-01-01')).needs_revalidation, 'closed after the opening entry').toBe(false);
    for (const m of ['2025-02-01', '2025-03-01']) expect((await co.monthState(m)).needs_revalidation).toBe(true);

    expect((await co.monthState('2025-04-01')).blockers.revalidation).toBe(2);
    expect((await co.closeMonth('2025-04-01')).json.code).toBe('MONTHLY_CLOSE_BLOCKED');
    expect((await co.yearFindings()).blocker('monthly_revalidation_pending')).toMatchObject({ count: 2 });
    expect(ok(await co.req('GET', `/annual-closing/${co.fy}`), 200).domains.monthly_close.summary).toMatchObject({ months_to_revalidate: 2 });

    const closedAt = (await co.monthState('2025-02-01')).updated_at;
    ok(await revalidate('2025-02-01'), 200); expect((await co.monthState('2025-04-01')).blockers.revalidation).toBe(1);
    expect((await revalidate('2025-02-01')).json.code).toBe(`${CODE}_NOT_NEEDED`);
    ok(await revalidate('2025-03-01'), 200); expect((await co.monthState('2025-04-01')).blockers.revalidation).toBeUndefined();
    ok(await co.closeMonth('2025-04-01'), 200); expect((await co.yearFindings()).blocker('monthly_revalidation_pending')).toBeUndefined();
    const checked = await co.monthState('2025-02-01'); expect(checked).toMatchObject({ status: 'closed', updated_at: closedAt }); expect(checked.revalidated_at).toBeTruthy();
    expect(await h.count("SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action='monthly_close.revalidate' AND actor_user_id=$2", [co.id, user.id])).toBe(2);
  });

  it('a month that no longer passes stays blocked; the user reopens it, corrects it and closes it again', async () => {
    const { co, reopen, carry, revalidate } = await setup('rv-fail');
    ok(await reopen('2025-01-01'), 200); ok(await carry(), 200); ok(await co.closeMonth('2025-01-01'), 200);
    const late = await h.q<{ id: string }>("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_date) VALUES($1,$2,'late.pdf','application/pdf',10,'late',$3,'needs_review','2025-02-10') RETURNING id", [co.id, co.owner.id, 'b'.repeat(64)]);
    expect((await revalidate('2025-02-01')).json.code).toBe(`${CODE}_FAILED`);
    expect(await co.monthState('2025-02-01'), 'nothing is reopened on its own').toMatchObject({ status: 'closed', needs_revalidation: true });
    ok(await reopen('2025-02-01'), 200); await h.q("UPDATE documents SET status='rejected' WHERE id=$1", [late[0]!.id]);
    ok(await co.closeMonth('2025-02-01'), 200); expect((await co.monthState('2025-02-01')).needs_revalidation).toBe(false);
    ok(await reopen('2025-03-01'), 200); expect((await revalidate('2025-03-01')).json.code).toBe('MONTHLY_CLOSE_PERIOD_NOT_CLOSED');
    expect((await co.monthState('2025-04-01')).blockers.revalidation).toBeUndefined();
  });

  it('needs the closing permission in the same company, and a closed year is never asked for', async () => {
    const { co, prior, reopen, carry } = await setup('rv-auth');
    ok(await reopen('2025-01-01'), 200); ok(await carry(), 200);
    const id = await co.month('2025-02-01'), url = `/monthly-close-periods/${id}/revalidate`;
    const viewer = await h.user('rv-viewer'); await h.member(co.id, viewer.id, ['monthly_close.view']); await viewer.client.login(); expect((await viewer.client.req('POST', url, {})).status).toBe(403);
    const other = await vatCompany(h, 'rv-other'); expect((await other.req('POST', url, {})).status).toBe(404); expect((await other.req('POST', url, { force: true })).status).toBe(400);
    // Two at once: one is recorded.
    const both = await Promise.all([co.req('POST', url, {}), co.req('POST', url, {})]); expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
    expect(ok(await co.req('GET', `/annual-closing/${co.fy}`), 200).domains.monthly_close.summary).not.toHaveProperty('months_to_revalidate');
    expect((await co.req('POST', `/monthly-close-periods/${await co.month('2025-03-01')}/revalidate`, {})).status).toBe(409);
    expect((await h.q<{ status: string }>('SELECT status FROM fiscal_years WHERE id=$1', [prior]))[0]!.status).toBe('closed');
  });
});
