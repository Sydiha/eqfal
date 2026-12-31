import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001 / G-05: every VAT-registered day of a fiscal year is covered by one closed tax period with a filed return, also when the period crosses the year end.
// Before migration 152 a year closed without any VAT period, and a partial or crossing period could not be created. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('VAT period coverage (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  const coverage = async (co: Awaited<ReturnType<typeof vatCompany>>, fy = co.fy) => ok(await co.req('GET', `/vat-period-coverage?fiscal_year_id=${fy}`), 200);
  /** Approved profiles are immutable, so a test states the registration it needs from the start (`profile: false` in the fixture). */
  const profile = (co: Awaited<ReturnType<typeof vatCompany>>, version: number, status: string, from: string, to: string | null, vat: { from?: string; until?: string } = {}) => h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,effective_to,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency,vat_deregistered_from)
    VALUES($1,$2,'approved','IFRS','SAR','SAR','2024-01-01',$3,'zakat_applicable','saudi_gcc_only','not_currently_applicable','no',$4,$5,$6,$6,NOW(),$7,$8,$9,$10)`, [co.id, version, status, from, to, co.owner.id, ...(status === 'not_registered' ? [null, null, null, null] : ['300000000000003', vat.from ?? from, 'quarterly', vat.until ?? null])]);
  const dates = (periods: Array<{ start: string; end: string }>) => periods.map((p) => `${p.start}..${p.end}`);

  it('a year without its VAT periods does not close, and closing all of them clears the blocker', async () => {
    const co = await vatCompany(h, 'cov-full');
    expect(dates((await coverage(co)).missing)).toEqual(['2025-01-01..2025-03-31', '2025-04-01..2025-06-30', '2025-07-01..2025-09-30', '2025-10-01..2025-12-31']);
    expect((await co.yearFindings()).blocker('vat_periods_missing')).toMatchObject({ count: 4, detail: expect.stringContaining('2025-01-01..2025-03-31') });
    for (const [start, end] of [['01-01', '03-31'], ['04-01', '06-30'], ['07-01', '09-30']]) ok(await co.fileVat(co.y(start!), co.y(end!)), 200);
    const last = ok(await co.vatPeriod('2025-10-01', '2025-12-31'));
    expect(await co.yearFindings().then((f) => [f.blocker('vat_periods_missing'), f.blocker('vat_incomplete')?.count])).toEqual([undefined, 1]);
    ok(await co.req('POST', `/vat-periods/${last.id}/close`, {}), 200);
    expect((await co.yearFindings()).blocker('vat_incomplete')?.count, 'closed without a filed return').toBe(1);
    const created = ok(await co.req('POST', '/vat-returns', { vat_period_id: last.id })), approved = ok(await co.req('POST', `/vat-returns/${created.id}/approve`, { version: created.version }), 200);
    ok(await co.req('POST', `/vat-returns/${created.id}/file`, { version: approved.version, filing_reference: 'R4' }), 200);
    expect((await co.yearFindings()).codes.filter((code) => code.startsWith('vat_'))).toEqual([]);
  });

  it('the first period starts on the registration date and the last one ends the day before deregistration', async () => {
    const co = await vatCompany(h, 'cov-reg', { profile: false }); await profile(co, 1, 'deregistered', '2025-01-01', null, { from: '2025-05-15', until: '2025-11-10' });
    expect(dates((await coverage(co)).missing)).toEqual(['2025-05-15..2025-06-30', '2025-07-01..2025-09-30', '2025-10-01..2025-11-09']);
    expect((await co.vatPeriod('2025-04-01', '2025-06-30')).status, 'before registration').toBe(409);
    expect((await co.vatPeriod('2025-05-15', '2025-05-31')).status, 'part of the first quarter').toBe(409);
    ok(await co.fileVat('2025-05-15', '2025-06-30'), 200);
    expect((await co.vatPeriod('2025-10-01', '2025-12-31')).status, 'after deregistration').toBe(409);
    ok(await co.fileVat('2025-07-01', '2025-09-30'), 200); ok(await co.fileVat('2025-10-01', '2025-11-09'), 200);
    expect((await co.yearFindings()).codes.filter((code) => code.startsWith('vat_'))).toEqual([]);
  });

  it('a month in which the registration starts closes on its registered days', async () => {
    const co = await vatCompany(h, 'cov-month', { profile: false });
    await profile(co, 1, 'not_registered', '2024-01-01', '2025-05-14'); await profile(co, 2, 'registered', '2025-05-15', null);
    const month = async (m: string, last: string) => ok(await co.req('POST', '/monthly-close-periods', { fiscal_year_id: co.fy, period_start: `2025-${m}-01`, period_end: `2025-${m}-${last}` })).id as string;
    const april = await month('04', '30'), may = await month('05', '31');
    ok(await co.req('POST', `/monthly-close-periods/${april}/close`, {}), 200);
    // An unreviewed purchase on a registered day blocks May; its review and entry clear it. Before the fix, May itself could never close (no single profile covers it).
    const d = await co.doc('purchase', '1150.00', '2025-05-20');
    expect((await co.req('POST', `/monthly-close-periods/${may}/close`, {})).json.code).toBe('MONTHLY_CLOSE_BLOCKED');
    ok(await co.review(d, '2025-05-20', '1000.00', '150.00', 'fully_recoverable', '150.00'), 200);
    await co.recognise(d, '1150.00', '2025-05-20', [[co.a.expense, '1000.00', '0'], [co.a.vatIn, '150.00', '0'], [co.a.ap, '0', '1150.00']]);
    ok(await co.req('POST', `/monthly-close-periods/${may}/close`, {}), 200);
  });

  it('a tax period that crosses the fiscal year end is one period, required by both years', async () => {
    const co = await vatCompany(h, 'cov-cross', { profile: false }); await profile(co, 1, 'registered', '2023-01-01', null);
    // Fiscal years from 1 February: the quarter January to March belongs to two years.
    await h.q("UPDATE fiscal_years SET start_date='2024-02-01',end_date='2025-01-31',name='FY24' WHERE id=$1", [co.fy]);
    const fy25 = await h.fiscalYear(co.id, 'FY25', '2025-02-01', '2026-01-31');
    // The books start on 1 February 2024, so EQFAL covers its own part of that first quarter; nothing is waived.
    expect(dates((await coverage(co)).missing)).toEqual(['2024-02-01..2024-03-31', '2024-04-01..2024-06-30', '2024-07-01..2024-09-30', '2024-10-01..2024-12-31', '2025-01-01..2025-03-31']);
    for (const [start, end] of [['2024-02-01', '2024-03-31'], ['2024-04-01', '2024-06-30'], ['2024-07-01', '2024-09-30'], ['2024-10-01', '2024-12-31']]) ok(await co.fileVat(start!, end!), 200);
    expect((await co.yearFindings()).blocker('vat_periods_missing')).toMatchObject({ count: 1, detail: '2025-01-01..2025-03-31' });
    expect((await co.vatPeriod('2025-01-01', '2025-01-31')).status, 'the quarter cannot be cut at the year end').toBe(409);
    const crossing = ok(await co.vatPeriod('2025-01-01', '2025-03-31'));
    const open = await co.yearFindings(); expect(open.blocker('vat_incomplete')).toMatchObject({ count: 1, detail: '2025-01-01..2025-03-31' }); expect(open.warning('vat_boundary_review')).toBeUndefined();
    expect((await co.yearFindings(fy25)).blocker('vat_incomplete')).toMatchObject({ count: 1, detail: '2025-01-01..2025-03-31' });
    ok(await co.req('POST', `/vat-periods/${crossing.id}/close`, {}), 200);
    const created = ok(await co.req('POST', '/vat-returns', { vat_period_id: crossing.id })), approved = ok(await co.req('POST', `/vat-returns/${created.id}/approve`, { version: created.version }), 200);
    ok(await co.req('POST', `/vat-returns/${created.id}/file`, { version: approved.version, filing_reference: 'X' }), 200);
    expect((await co.yearFindings()).codes.filter((code) => code.startsWith('vat_'))).toEqual([]);
    expect((await co.yearFindings(fy25)).blocker('vat_incomplete')).toBeUndefined();
  });

  it('a return is not prepared while the ledger differs, and the correction journal clears it', async () => {
    const co = await vatCompany(h, 'cov-return');
    const sold = await co.sale(1000, '2025-02-10');
    const period = ok(await co.vatPeriod('2025-01-01', '2025-03-31')); ok(await co.req('POST', `/vat-periods/${period.id}/close`, {}), 200);
    // An entry left by an older version: 30 of output VAT posted on the document's account without a source.
    const stray = await h.postedJournal(co.id, co.fy, '2025-02-15', co.owner.id, [[co.a.revenue, '30.00', '0'], [co.a.vatOut, '0', '30.00']]);
    expect(await co.req('POST', '/vat-returns', { vat_period_id: period.id })).toMatchObject({ status: 409, json: { code: 'VAT_RETURN_LEDGER_DIFFERENCE' } });
    const item = await co.difference(stray); expect(item).toMatchObject({ subject_type: 'journal', status: 'untraced', correction_output: '-30.00' });
    ok(await co.correct(item, '2025-04-05', co.a.revenue));
    const created = ok(await co.req('POST', '/vat-returns', { vat_period_id: period.id }));
    expect(created.id).toBeTruthy(); expect(sold.total).toBe('1150.00');
  });

  it('coverage is refused without permission and for another company', async () => {
    const co = await vatCompany(h, 'cov-iso'), other = await vatCompany(h, 'cov-iso2');
    expect((await other.req('GET', `/vat-period-coverage?fiscal_year_id=${co.fy}`)).status).toBe(404);
    const viewer = await h.user('cov-viewer'); await h.member(co.id, viewer.id, ['accounting.view']); await viewer.client.login();
    expect((await viewer.client.req('GET', `/vat-period-coverage?fiscal_year_id=${co.fy}`)).status).toBe(403);
    expect((await co.req('GET', '/vat-period-coverage?fiscal_year_id=x')).status).toBe(400);
  });
});
