import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany, type Reply, type VatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001 Package 1: posting and closing at the same moment. Whoever comes first, a closed month or tax period never holds something its own checks would refuse,
// and nobody gets a server error. Each round uses another month and another delay between the two requests. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const MONTHS = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeDatabase('posting and closing at the same time (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  /** Runs both requests with a small delay on one side, a different one each round, and returns the two replies. */
  const race = async (round: number, close: () => Promise<Reply>, write: () => Promise<Reply>) => {
    const delay = [0, 3, 6, 10, 15, 25][round % 6]!, closeWaits = round % 2 === 0;
    const [closed, written] = await Promise.all([wait(closeWaits ? delay : 0).then(close), wait(closeWaits ? 0 : delay).then(write)]);
    for (const r of [closed, written]) expect([200, 201, 409], JSON.stringify(r.json)).toContain(r.status);
    return { closed: closed.status === 200, written: written.status < 300, codes: [closed.json.code, written.json.code] };
  };
  const seen = { closeFirst: 0, writeFirst: 0 };
  const company = async (label: string) => vatCompany(h, label, { liveFrom: '2024-01-01' });
  /** After the race: a closed month passes its own checks, and an open one closes once the write is settled. */
  const settled = async (co: VatCompany, month: string, result: { closed: boolean; written: boolean }, tidy: () => Promise<unknown>) => {
    seen[result.closed && !result.written ? 'closeFirst' : 'writeFirst']++;
    const state = await co.monthState(`${month}-01`); expect(state.status).toBe(result.closed ? 'closed' : 'open');
    if (result.closed) expect(Object.entries(state.blockers as Record<string, number>).filter(([, count]) => count), month).toEqual([]); else { await tidy(); ok(await co.closeMonth(`${month}-01`), 200); }
  };

  it('a restored payroll run and the month close', async () => {
    const co = await company('cc-pay'); await co.workAs('company_manager'); const employee = await co.payrollSetup('2025-01-01');
    for (const [round, month] of MONTHS.entries()) {
      const run = await co.payrollDraft(`${month}-01`, employee); ok(await co.payrollLifecycle(run, 'cancel'), 200); const id = await co.month(`${month}-01`);
      const result = await race(round, () => co.req('POST', `/monthly-close-periods/${id}/close`, {}), () => co.payrollLifecycle(run, 'restore'));
      expect(result.closed && result.written, 'a run restored into a closed month').toBe(false);
      await settled(co, month, result, async () => { ok(await co.payrollApprove(run), 200); ok(await co.payrollPost(run)); });
    }
  }, 120_000);

  // A draft may be prepared for a closed month (existing rule, `payroll-drafts`), but it is never approved there and the year does not close over it until it is cancelled.
  it('a payroll run prepared in a closed month stops the year until it is cancelled', async () => {
    const co = await company('cc-new'); await co.workAs('finance_manager'); const employee = await co.payrollSetup('2025-01-01');
    ok(await co.closeMonth('2025-01-01'), 200); const run = await co.payrollDraft('2025-01-01', employee);
    expect((await co.payrollApprove(run)).json.code).toBe('PAYROLL_PERIOD_INELIGIBLE'); expect((await co.yearFindings()).blocker('unposted_payroll_runs')).toMatchObject({ count: 1 });
    ok(await co.payrollLifecycle(run, 'cancel'), 200); expect((await co.yearFindings()).blocker('unposted_payroll_runs')).toBeUndefined();
  });

  it('a VAT review changed after posting and the month close', async () => {
    const co = await company('cc-rev');
    for (const [round, month] of MONTHS.entries()) {
      const item = await co.purchase(100, `${month}-10`), id = await co.month(`${month}-01`);
      const edit = async (vat: string) => { const version = (await h.q<{ version: number }>('SELECT version FROM document_vat_reviews WHERE document_id=$1', [item.id]))[0]!.version;
        return co.req('PUT', `/documents/${item.id}/vat-review`, { tax_date: `${month}-10`, treatment: 'standard', taxable_amount: (115 - Number(vat)).toFixed(2), vat_amount: vat, review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: vat, recoverability_reason: null, version }); };
      const result = await race(round, () => co.req('POST', `/monthly-close-periods/${id}/close`, {}), () => edit('10.00'));
      expect(result.closed && result.written, 'a review changed inside a closed month').toBe(false);
      await settled(co, month, result, async () => ok(await edit('15.00'), 200));
    }
  }, 120_000);

  it('a submitted invoice and the month close', async () => {
    const co = await company('cc-inv');
    for (const [round, month] of MONTHS.entries()) {
      const invoice = ok(await co.req('POST', '/invoices', { direction: 'sales', counterparty_id: co.customer, issue_date: `${month}-10`, tax_point_date: `${month}-10`, lines: [{ description: 'Service', quantity: '1', unit_price: '100.00', vat_rate: '15', vat_treatment: 'standard' }] })).invoice;
      const id = await co.month(`${month}-01`), result = await race(round, () => co.req('POST', `/monthly-close-periods/${id}/close`, {}), () => co.req('POST', `/invoices/${invoice.id}/submit`, { version: invoice.version }));
      await settled(co, month, result, async () => { const back = ok(await co.req('POST', `/invoices/${invoice.id}/return`, { version: invoice.version + 1, reason: 'Wrong price' }), 200).invoice; ok(await co.req('POST', `/invoices/${invoice.id}/cancel`, { version: back.version, reason: 'Not issued' }), 200); });
    }
  }, 120_000);

  it('a VAT correction journal and the month close', async () => {
    const co = await company('cc-cor');
    for (const [round, month] of MONTHS.entries()) {
      const item = await co.purchase(100, `${month}-10`), version = (await h.q<{ version: number }>('SELECT version FROM document_vat_reviews WHERE document_id=$1', [item.id]))[0]!.version;
      ok(await co.req('PUT', `/documents/${item.id}/vat-review`, { tax_date: `${month}-10`, treatment: 'standard', taxable_amount: '105.00', vat_amount: '10.00', review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: '10.00', recoverability_reason: null, version }), 200);
      const difference = await co.difference(item.id), id = await co.month(`${month}-01`);
      const result = await race(round, () => co.req('POST', `/monthly-close-periods/${id}/close`, {}), () => co.correct(difference, `${month}-28`, co.a.expense));
      expect(result.written, 'the month cannot close before the correction, so the correction always gets in').toBe(true);
      await settled(co, month, result, async () => undefined);
    }
  }, 120_000);

  it('a VAT review or a posting and the tax period close', async () => {
    const co = await company('cc-vat');
    for (const [round, [start, end]] of ([['2025-01-01', '2025-03-31'], ['2025-04-01', '2025-06-30'], ['2025-07-01', '2025-09-30'], ['2025-10-01', '2025-12-31']] as const).entries()) {
      const item = await co.purchase(100, start), period = ok(await co.vatPeriod(start, end)), version = (await h.q<{ version: number }>('SELECT version FROM document_vat_reviews WHERE document_id=$1', [item.id]))[0]!.version;
      const result = await race(round, () => co.req('POST', `/vat-periods/${period.id}/close`, {}), () => co.req('PUT', `/documents/${item.id}/vat-review`, { tax_date: start, treatment: 'standard', taxable_amount: '105.00', vat_amount: '10.00', review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: '10.00', recoverability_reason: null, version }));
      expect(result.closed && result.written, 'a review changed inside a closed tax period').toBe(false);
      const open = (await co.differences(start, end)).integrity.unresolved; expect(open).toHaveLength(result.written ? 1 : 0);
      if (!result.closed) { ok(await co.correct(open[0], end, co.a.expense)); ok(await co.req('POST', `/vat-periods/${period.id}/close`, {}), 200); }
    }
  }, 120_000);

  it('both orders really happened', () => { expect(seen.closeFirst).toBeGreaterThan(0); expect(seen.writeFirst).toBeGreaterThan(0); });
});
