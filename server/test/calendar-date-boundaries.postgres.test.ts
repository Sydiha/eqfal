import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operationalDate } from '../src/operational-date';
import { startHarness } from './helpers/http-pg';

/**
 * Accounting dates are calendar days: they must not move with the time zone of Node or PostgreSQL. Operational "today" is the Riyadh day.
 * The database part must pass unchanged in both zones. Known product defect (EQFAL-SELF-VERIFICATION-001, awaiting an Owner-approved fix): with
 * Node in a zone east of UTC, "first day of the open year" fails because editing the lines of a draft checks the day BEFORE its accounting date.
 * Do not change the expectation; it passes in UTC, which is what CI and the current runtime use.
 *   node tools/verify/with-temp-postgres.js --tz UTC -- npm run test -w server -- calendar-date-boundaries
 *   node tools/verify/with-temp-postgres.js --tz Asia/Riyadh -- npm run test -w server -- calendar-date-boundaries
 */
describe('operational date (Riyadh, UTC+3) at calendar boundaries', () => {
  it.each([
    ['month end', '2027-01-31', '2027-02-01'],
    ['quarter end', '2027-03-31', '2027-04-01'],
    ['year end', '2026-12-31', '2027-01-01'],
    ['into a leap day', '2028-02-28', '2028-02-29'],
    ['out of a leap day', '2028-02-29', '2028-03-01'],
    ['28 February of a common year', '2027-02-28', '2027-03-01'],
  ])('%s: the day turns at 21:00 UTC, not at 00:00 UTC', (_label, before, after) => {
    expect(operationalDate(new Date(`${before}T20:59:59.999Z`))).toBe(before);
    expect(operationalDate(new Date(`${before}T21:00:00.000Z`))).toBe(after);
    expect(operationalDate(new Date(`${after}T00:00:00.000Z`))).toBe(after);
  });
});

const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('accounting dates at calendar boundaries (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let owner: Awaited<ReturnType<Awaited<ReturnType<typeof startHarness>>['user']>>;
  let co = ''; let debit = ''; let credit = '';
  const years: Record<string, string> = {};

  beforeAll(async () => {
    h = await startHarness();
    owner = await h.user('caldates');
    await owner.client.login();
    co = await h.company('caldates', owner.id);
    // 2023 is closed. 2024 is an open leap year whose February and first quarter end are closed months.
    years['2023'] = await h.fiscalYear(co, 'FY2023', '2023-01-01', '2023-12-31', 'closed');
    years['2024'] = await h.fiscalYear(co, 'FY2024', '2024-01-01', '2024-12-31');
    for (const [start, end, status] of [['2024-01-01', '2024-01-31', 'open'], ['2024-02-01', '2024-02-29', 'closed'], ['2024-03-01', '2024-03-31', 'closed'], ['2024-04-01', '2024-04-30', 'open']]) {
      await h.q('INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,$3,$4,$5)', [co, years['2024'], start, end, status]);
    }
    debit = await h.account(co, '1000', 'asset');
    credit = await h.account(co, '4000', 'revenue');
  });
  afterAll(() => h.close());

  const createAndPost = async (date: string) => {
    const created = await owner.client.req('POST', '/journals', { fiscal_year_id: years[date.slice(0, 4)], accounting_date: date, description: 'Boundary' });
    if (created.status !== 201) return { created, posted: null };
    const id = (created.json.journal ?? created.json).id as string;
    const lines = await owner.client.req('PUT', `/journals/${id}/lines`, { lines: [{ account_id: debit, debit: '10.00', credit: '0.00', memo: null }, { account_id: credit, debit: '0.00', credit: '10.00', memo: null }] }, { 'if-match': '1' });
    expect(lines.status).toBe(200);
    return { created, posted: await owner.client.req('POST', `/journals/${id}/post`, {}), id };
  };

  it.each([
    ['last day of a closed year', '2023-12-31', 'FISCAL_YEAR_CLOSED'],
    ['first day of a closed month', '2024-02-01', 'ACCOUNTING_PERIOD_CLOSED'],
    ['leap day of a closed month', '2024-02-29', 'ACCOUNTING_PERIOD_CLOSED'],
    ['quarter end in a closed month', '2024-03-31', 'ACCOUNTING_PERIOD_CLOSED'],
  ])('refuses a new journal on the %s (%s)', async (_label, date, code) => {
    const { created } = await createAndPost(date);
    expect([created.status, created.json.code]).toEqual([409, code]);
  });

  it.each([
    ['first day of the open year', '2024-01-01'],
    ['last day before a closed month', '2024-01-31'],
    ['last day of the open year', '2024-12-31'],
  ])('accepts, posts and returns the exact day: %s (%s)', async (_label, date) => {
    const { id, posted } = await createAndPost(date);
    expect(posted!.status).toBe(200);
    expect((await h.q<{ d: string; status: string }>('SELECT accounting_date::text d, status FROM journal_entries WHERE id=$1', [id]))[0]).toEqual({ d: date, status: 'posted' });
    const read = await owner.client.req('GET', `/journals/${id}`);
    expect((read.json.journal ?? read.json).accounting_date).toBe(date);
  });

  it('due dates: overdue starts the day after the due date, across a leap day, a quarter end and a year end', async () => {
    const customer = (await h.q<{ id: string }>("INSERT INTO counterparties(company_id,name,type,is_active,created_by_user_id) VALUES($1,'Customer','customer',true,$2) RETURNING id", [co, owner.id]))[0]!.id;
    for (const due of ['2024-02-29', '2024-03-31', '2024-12-31']) {
      await h.q("INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,due_on,verification_status,source_type,is_cancelled,created_by_user_id) VALUES($1,'receivable',$2,'100.00','2024-01-01',$3,'confirmed','manual',false,$4)", [co, customer, due, owner.id]);
    }
    const overdue = async (asOf: string) => {
      const res = await owner.client.req('GET', `/obligations/aging?as_of_date=${asOf}`);
      expect(res.status).toBe(200);
      return Object.fromEntries(res.json.receivables.items.map((i: { due_on: string; days_overdue: number; bucket: string }) => [i.due_on, `${i.days_overdue}:${i.bucket}`]));
    };
    expect(await overdue('2024-02-29')).toEqual({ '2024-02-29': '0:current', '2024-03-31': '0:current', '2024-12-31': '0:current' });
    expect(await overdue('2024-03-01')).toMatchObject({ '2024-02-29': '1:days_1_30' });
    expect(await overdue('2024-03-31')).toMatchObject({ '2024-02-29': '31:days_31_60', '2024-03-31': '0:current' });
    expect(await overdue('2024-04-01')).toMatchObject({ '2024-03-31': '1:days_1_30' });
    expect(await overdue('2025-01-01')).toEqual({ '2024-02-29': '307:days_over_90', '2024-03-31': '276:days_over_90', '2024-12-31': '1:days_1_30' });
  });
});
