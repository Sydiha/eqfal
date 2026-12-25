import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { OPERATIONAL_TODAY_SQL } from '../src/operational-date';

const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

/** Must pass with Node in UTC and in Asia/Riyadh, and at any hour, including 00:00-03:00 in Riyadh. */
describeDatabase('calendar days and operational today (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let owner: Awaited<ReturnType<Awaited<ReturnType<typeof startHarness>>['user']>>;
  let co = ''; let debit = ''; let credit = '';

  beforeAll(async () => {
    h = await startHarness();
    owner = await h.user('caldays');
    await owner.client.login();
    co = await h.company('caldays', owner.id);
    const old = await h.fiscalYear(co, 'FY2024', '2024-01-01', '2024-12-31');
    await h.q("INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,'2024-01-01','2024-01-31','closed'),($1,$2,'2024-02-01','2024-02-29','open')", [co, old]);
    debit = await h.account(co, '1000', 'asset');
    credit = await h.account(co, '4000', 'revenue');
  });
  afterAll(() => h.close());

  const lines = () => [{ account_id: debit, debit: '10.00', credit: '0.00', memo: null }, { account_id: credit, debit: '0.00', credit: '10.00', memo: null }];
  const yearFor = async (date: string) => {
    const found = (await h.q<{ id: string }>('SELECT id FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [co, date]))[0];
    return found?.id ?? h.fiscalYear(co, `FY${date.slice(0, 4)}`, `${date.slice(0, 4)}-01-01`, `${date.slice(0, 4)}-12-31`);
  };
  const draft = async (date: string) => {
    const res = await owner.client.req('POST', '/journals', { fiscal_year_id: await yearFor(date), accounting_date: date, description: 'Calendar day' });
    expect(res.status).toBe(201);
    return (res.json.journal ?? res.json).id as string;
  };
  const setLines = (id: string) => owner.client.req('PUT', `/journals/${id}/lines`, { lines: lines() }, { 'if-match': '1' });

  it('a draft on the first day of an open month after a closed one can be edited and deleted', async () => {
    const id = await draft('2024-02-01');
    expect((await setLines(id)).status).toBe(200);
    expect((await owner.client.req('DELETE', `/journals/${id}`)).status).toBe(200);
  });

  it('a draft on the first day of a month closed afterwards can be neither edited nor deleted', async () => {
    const id = await draft('2024-02-01');
    await h.q("UPDATE monthly_close_periods SET status=CASE WHEN period_start='2024-02-01' THEN 'closed' ELSE 'open' END WHERE company_id=$1", [co]);
    expect((await setLines(id)).status).toBe(409);
    expect((await owner.client.req('DELETE', `/journals/${id}`)).status).toBe(409);
  });

  it('a journal dated today in Riyadh posts and one dated tomorrow is refused as future', async () => {
    const [{ today, tomorrow }] = await h.q<{ today: string; tomorrow: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today, (${OPERATIONAL_TODAY_SQL}+1)::text tomorrow`) as [{ today: string; tomorrow: string }];
    const now = await draft(today);
    expect((await setLines(now)).status).toBe(200);
    expect((await owner.client.req('POST', `/journals/${now}/post`, {})).status).toBe(200);
    const later = await draft(tomorrow);
    expect((await setLines(later)).status).toBe(200);
    const refused = await owner.client.req('POST', `/journals/${later}/post`, {});
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.json)).toMatch(/future/i);
  });
});
