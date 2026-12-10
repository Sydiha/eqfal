import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// AUD-01/02/03: reversed, malformed and out-of-year report ranges return a stable code and the exact fields (real HTTP + PostgreSQL).
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('report and list validation codes (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let owner: Awaited<ReturnType<Awaited<ReturnType<typeof startHarness>>['user']>>;
  let fy: string; let bank: string;
  beforeAll(async () => {
    h = await startHarness();
    owner = await h.user('rvc-own');
    const id = await h.company('rvc', owner.id);
    await owner.client.login();
    fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    bank = await h.account(id, 'R-BANK', 'asset', 'current_asset');
  });
  afterAll(() => h.close());

  const get = (path: string) => owner.client.req('GET', path);
  const REPORTS = (q: string) => [`/trial-balance?fiscal_year_id=${fy}&${q}`, `/financial-statements/profit-or-loss?fiscal_year_id=${fy}&${q}`, `/financial-statements/cash-flow?fiscal_year_id=${fy}&${q}`];

  it('reports a reversed range on both date fields for every report', async () => {
    for (const path of REPORTS('start_date=2026-06-01&end_date=2026-02-01')) {
      const r = await get(path);
      expect([r.status, r.json.code, r.json.fields], path).toEqual([400, 'DATE_RANGE_INVALID', { start_date: 'DATE_RANGE_INVALID', end_date: 'DATE_RANGE_INVALID' }]);
    }
  });
  it('reports a range that leaves the fiscal year as out-of-year on the offending field', async () => {
    const r = await get(`/trial-balance?fiscal_year_id=${fy}&start_date=2026-02-01&end_date=2027-01-15`);
    expect([r.status, r.json.code, r.json.fields]).toEqual([400, 'REPORT_DATE_OUT_OF_YEAR', { end_date: 'REPORT_DATE_OUT_OF_YEAR' }]);
    const s = await get(`/financial-statements/profit-or-loss?fiscal_year_id=${fy}&start_date=2025-12-01&end_date=2026-02-01`);
    expect([s.status, s.json.code]).toEqual([400, 'REPORT_DATE_OUT_OF_YEAR']);
  });
  it('reports an impossible calendar date by field', async () => {
    const r = await get(`/trial-balance?fiscal_year_id=${fy}&start_date=2026-02-30`);
    expect([r.status, r.json.fields]).toEqual([400, { start_date: 'INVALID_DATE' }]);
  });
  it('names the audit-log filters and the invoice list range', async () => {
    const a = await get('/audit-log?from=2026-05-01&to=2026-01-01');
    expect([a.status, a.json.code, Object.keys(a.json.fields)]).toEqual([400, 'DATE_RANGE_INVALID', ['from', 'to']]);
    const i = await get('/invoices?direction=sales&from=2026-05-01&to=2026-01-01');
    expect([i.status, i.json.code, Object.keys(i.json.fields ?? {})]).toEqual([400, 'INVOICE_VALIDATION', ['from', 'to']]);
  });
  it('gives every other generic 400 a stable code and never leaks internals', async () => {
    const r = await get('/obligations/aging?as_of_date=not-a-date');
    expect([r.status, r.json.code, r.json.fields]).toEqual([400, 'VALIDATION_FAILED', undefined]);
    expect(JSON.stringify(r.json)).not.toMatch(/select|stack|pg_|ECONN/i);
  });
  it('names the exact field for every statement form (position, P&L, equity, cash flow) and keeps ambiguity generic', async () => {
    const pos = (q: string) => get(`/financial-statements/financial-position?fiscal_year_id=${fy}&${q}`);
    const outOfYear = await pos('as_of_date=2027-03-01');
    expect([outOfYear.status, outOfYear.json.code, outOfYear.json.fields]).toEqual([400, 'REPORT_DATE_OUT_OF_YEAR', { as_of_date: 'REPORT_DATE_OUT_OF_YEAR' }]);
    const before = await pos('as_of_date=2025-12-31');
    expect(before.json.fields).toEqual({ as_of_date: 'REPORT_DATE_OUT_OF_YEAR' });
    const bad = await pos('as_of_date=2026-02-30');
    expect([bad.json.code, bad.json.fields]).toEqual(['INVALID_DATE', { as_of_date: 'INVALID_DATE' }]);
    const range = await pos('start_date=2026-01-01');
    expect([range.status, range.json.fields]).toEqual([400, { start_date: 'INVALID_VALUE' }]);
    for (const kind of ['changes-in-equity', 'profit-or-loss', 'cash-flow']) {
      const reversed = await get(`/financial-statements/${kind}?fiscal_year_id=${fy}&start_date=2026-09-01&end_date=2026-03-01`);
      expect([kind, reversed.json.code, reversed.json.fields]).toEqual([kind, 'DATE_RANGE_INVALID', { start_date: 'DATE_RANGE_INVALID', end_date: 'DATE_RANGE_INVALID' }]);
      const startOut = await get(`/financial-statements/${kind}?fiscal_year_id=${fy}&start_date=2025-06-01&end_date=2026-03-01`);
      expect([kind, startOut.json.code, startOut.json.fields]).toEqual([kind, 'REPORT_DATE_OUT_OF_YEAR', { start_date: 'REPORT_DATE_OUT_OF_YEAR' }]);
      const endBad = await get(`/financial-statements/${kind}?fiscal_year_id=${fy}&start_date=2026-01-01&end_date=2026-13-01`);
      expect([kind, endBad.json.fields]).toEqual([kind, { end_date: 'INVALID_DATE' }]);
      const noYear = await get(`/financial-statements/${kind}?start_date=2026-01-01&end_date=2026-03-01`);
      expect([kind, noYear.json.code, noYear.json.fields]).toEqual([kind, 'FISCAL_YEAR_REQUIRED', { fiscal_year_id: 'FISCAL_YEAR_REQUIRED' }]);
    }
    const ledger = await get(`/general-ledger?account_id=${bank}&fiscal_year_id=${fy}&start_date=2026-06-01&end_date=2026-02-01`);
    expect([ledger.json.code, ledger.json.fields]).toEqual(['DATE_RANGE_INVALID', { start_date: 'DATE_RANGE_INVALID', end_date: 'DATE_RANGE_INVALID' }]);
    // Ambiguous: a malformed id on an endpoint with no explicit validation is never blamed on a field the server did not check.
    const generic = await get('/obligations/aging?as_of_date=not-a-date');
    expect(generic.json.fields).toBeUndefined();
  });
  it('a valid in-year range still succeeds', async () => {
    const r = await get(`/trial-balance?fiscal_year_id=${fy}&start_date=2026-02-01&end_date=2026-03-01`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(bank).toBeTruthy();
  });
});
