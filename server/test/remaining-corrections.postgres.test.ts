import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assetFixture } from './helpers/asset-fixture';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, LedgerCompany } from './helpers/ledger-company';
import { reply as ok, vatCompany, VatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-002 final batch (G-08): linked correction of personal payments, payroll, disposals and VAT correction entries. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const REASON = 'Entered on the wrong item';

describeDatabase('linked corrections of the remaining posted sources (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(async () => { await h?.close(); });

  type Any = { id: string; req: VatCompany['req'] };
  const correct = (co: Any, journal: string, extra: Record<string, unknown> = {}) => co.req('POST', `/journals/${journal}/correct-source`, { reason: REASON, ...extra });
  const close = async (co: Any, ...months: string[]) => {
    for (const m of months) await h.q("INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end) SELECT $1,f.id,$2::date,($2::date+interval '1 month - 1 day')::date FROM fiscal_years f WHERE f.company_id=$1 AND $2::date BETWEEN f.start_date AND f.end_date AND NOT EXISTS(SELECT 1 FROM monthly_close_periods p WHERE p.company_id=$1 AND p.period_start=$2::date)", [co.id, `2026-${m}-01`]);
    await h.q("UPDATE monthly_close_periods SET status='closed' WHERE company_id=$1 AND to_char(period_start,'MM')=ANY($2)", [co.id, months]);
  };
  const journalOf = async (co: Any, type: string, source: string) => (await h.q<{ id: string }>('SELECT id FROM journal_entries WHERE company_id=$1 AND source_type=$2 AND source_id=$3', [co.id, type, source]))[0]!.id;
  const balance = async (co: Any, account: string, until = '2099-12-31') => (await h.q<{ x: string }>("SELECT COALESCE(SUM(l.debit-l.credit),0)::numeric(18,2)::text x FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND j.status='posted' AND l.account_id=$2 AND j.accounting_date<=$3", [co.id, account, until]))[0]!.x;
  const frozen = (id: string) => h.q('SELECT j.*,(SELECT json_agg(l ORDER BY l.sequence) FROM journal_lines l WHERE l.journal_entry_id=j.id) lines FROM journal_entries j WHERE j.id=$1', [id]);
  const audited = (co: Any, action: string) => h.count('SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action=$2', [co.id, action]);

  it('personal payment: the reimbursement first, then the payment, in the open month; the document can be entered again', async () => {
    const co = await vatCompany(h, 'rc-pp', { year: 2026, profile: false, mapVat: false });
    const due = await h.account(co.id, 'L-EMP', 'liability', 'current_liability'), employee = await h.user('rc-pp-emp'); await h.member(co.id, employee.id, ['personal_payment.view']);
    const payer = ok(await co.req('POST', '/personal-payments/payers', { display_name: 'Manager M', user_id: employee.id, payable_account_id: due }));
    const document = await co.doc('expense', '500.00', co.y('03-10'));
    const enter = async () => {
      const p = ok(await co.req('POST', '/personal-payments', { payer_id: payer.id, treatment: 'new_expense', payment_date: co.y('03-12'), amount: '500.00', purpose: 'Client lunch', document_id: document, expense_account_id: co.a.expense })).payment;
      ok(await co.req('POST', `/personal-payments/${p.id}/submit`, {}), 200);
      const version = ok(await co.req('GET', `/personal-payments/${p.id}`), 200).payment.version;
      ok(await co.req('POST', `/personal-payments/${p.id}/approve`, { confirm_review: true, version }), 200);
      return p.id as string;
    };
    const payment = await enter(), entry = await journalOf(co, 'personal_payment', payment);
    const line = await co.bankLine(co.y('03-20'), '-500.00');
    ok(await co.req('POST', `/personal-payments/${payment}/reimbursements`, { bank_transaction_id: line }));
    const paid = await journalOf(co, 'personal_payment_reimbursement', (await h.q<{ id: string }>('SELECT id FROM personal_payment_reimbursements WHERE payment_id=$1', [payment]))[0]!.id);
    expect((await correct(co, entry)).json.code).toBe('CORRECTION_HAS_PAYMENTS');
    await close(co, '01', '02', '03');
    const before = [await frozen(entry), await frozen(paid)];
    expect(ok(await correct(co, paid))).toMatchObject({ source_type: 'personal_payment_reimbursement', original_date: co.y('03-20'), reversal_date: co.y('04-01') });
    expect((await h.q<{ s: string }>('SELECT reconciliation_status s FROM bank_transactions WHERE id=$1', [line]))[0]!.s).toBe('unmatched');
    expect(ok(await correct(co, entry))).toMatchObject({ source_type: 'personal_payment', reversal_date: co.y('04-01') });
    expect([await frozen(entry), await frozen(paid)]).toEqual(before);
    for (const a of [due, co.a.expense, co.a.bank]) expect(await balance(co, a)).toBe('0.00');
    const shown = ok(await co.req('GET', `/personal-payments/${payment}`), 200);
    expect(shown.payment.status).toBe('corrected'); expect(shown.history.map((e: any) => e.event_type)).toEqual(expect.arrayContaining(['reimbursement_corrected', 'corrected']));
    expect((await correct(co, entry)).json.code).toBe('CORRECTION_ALREADY_DONE');
    // The closed months still show the payable they showed.
    expect(ok(await co.req('GET', `/personal-payments/payables?as_of=${co.y('03-15')}`), 200)).toBeTruthy();
    // Entered again, and reimbursed from the same bank row although its own month is closed.
    const again = await enter();
    ok(await co.req('POST', `/personal-payments/${again}/reimbursements`, { bank_transaction_id: line }));
    expect(await h.q('SELECT DISTINCT accounting_date::text d FROM journal_entries WHERE company_id=$1 AND source_type IN (\'personal_payment\',\'personal_payment_reimbursement\') AND accounting_date>$2', [co.id, co.y('03-31')])).toEqual([{ d: co.y('04-01') }]);
    expect(await balance(co, co.a.expense)).toBe('500.00'); expect(await balance(co, due)).toBe('0.00'); expect(await balance(co, co.a.bank)).toBe('-500.00');
    expect(await audited(co, 'posted_source.correct')).toBe(2);
  });

  const KEYS = ['earnings_expense', 'employer_contribution_expense', 'net_payroll_liability', 'employee_deduction_liability', 'employer_contribution_liability'];
  const LINE = { salary: '1000.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '100.00', employer_contributions: '50.00' };
  async function payroll(label: string, year = 2026) {
    const co = await vatCompany(h, label, { year }); await co.workAs('finance_manager');
    const accounts: string[] = []; for (const [i, key] of KEYS.entries()) { accounts.push(await h.account(co.id, `P${i}`, i < 2 ? 'expense' : 'liability', i < 2 ? 'operating_expense' : 'current_liability')); await h.q('INSERT INTO payroll_account_mappings(company_id,mapping_key,account_id,created_by,updated_by) VALUES($1,$2,$3,$4,$4)', [co.id, key, accounts[i], co.owner.id]); }
    const employee = (await h.q<{ id: string }>("INSERT INTO employees(company_id,employee_number,display_name,created_by) VALUES($1,'E1','Employee',$2) RETURNING id", [co.id, co.owner.id]))[0]!.id;
    const read = async (month: string) => ok(await co.req('GET', `/payroll/drafts?month=${month}-01`), 200);
    const save = async (month: string, values: Record<string, string> = {}) => { const d = await read(month); return co.req('PUT', `/payroll/drafts/${d.draft.id}/employees/${employee}`, { ...LINE, ...values, version: d.employees[0]?.version ?? 0 }); };
    const open = async (month: string, values: Record<string, string> = {}) => { ok(await co.req('POST', '/payroll/drafts', { month: `${month}-01` })); ok(await save(month, values), 200); return read(month); };
    const finish = async (month: string) => {
      const d = (await read(month)).draft; ok(await co.req('POST', `/payroll/drafts/${d.id}/approve`, { version: d.version }), 200);
      ok(await co.req('POST', `/payroll/drafts/${d.id}/accounting-post`, {})); return { id: d.id as string, journal: await journalOf(co, 'payroll', d.id) };
    };
    const pay = async (journal: string, amount: string, date: string, bank?: string) => {
      const row = bank ?? await co.bankLine(date, `-${amount}`), line = (await h.q<{ id: string }>("SELECT id FROM journal_lines WHERE journal_entry_id=$1 AND memo='net_payroll_liability'", [journal]))[0]!.id;
      const s = ok(await co.req('POST', '/payroll/settlements', { bank_transaction_id: row, liability_line_id: line, amount, idempotency_key: randomUUID() })); return { bank: row, journal: s.allocation.journal_entry_id as string };
    };
    return { co, accounts, employee, read, save, open, finish, pay };
  }

  it('payroll: the payment, then the run, reversed in its own open month and prepared again once', async () => {
    const x = await payroll('rc-pr'), { co } = x; await x.open('2026-03');
    const run = await x.finish('2026-03'), paid = await x.pay(run.journal, '900.00', '2026-03-28');
    expect((await correct(co, run.journal, { replace: true })).json.code).toBe('CORRECTION_HAS_PAYMENTS');
    expect(ok(await correct(co, paid.journal))).toMatchObject({ source_type: 'payroll_settlement', reversal_date: '2026-03-28' });
    const done = ok(await correct(co, run.journal, { replace: true }));
    expect(done).toMatchObject({ source_type: 'payroll', original_date: '2026-03-01', reversal_date: '2026-03-01' });
    for (const a of [...x.accounts, co.a.bank]) expect(await balance(co, a)).toBe('0.00');
    const again = await x.read('2026-03'); expect(again.draft).toMatchObject({ id: done.replacement_payroll_draft_id, status: 'draft', net_payable: '900.00' });
    // The reversed run is history.
    expect((await co.req('POST', `/payroll/drafts/${run.id}/lifecycle`, { action: 'restore', reason: 'bring it back again' })).status).toBe(409);
    expect((await co.req('POST', `/payroll/drafts/${run.id}/accounting-post`, {})).status).toBe(409);
    ok(await x.save('2026-03', { salary: '1200.00' }), 200);
    const second = await x.finish('2026-03'); await x.pay(second.journal, '900.00', '2026-03-28', paid.bank);
    expect(await balance(co, x.accounts[0]!)).toBe('1200.00'); expect(await balance(co, x.accounts[2]!)).toBe('-200.00'); expect(await balance(co, co.a.bank)).toBe('-900.00');
    expect(ok(await co.req('GET', '/payroll/settlements/liabilities'), 200).liabilities.filter((l: any) => l.remaining_amount !== '0.00').map((l: any) => l.remaining_amount).sort()).toEqual(['100.00', '200.00', '50.00']);
  });

  it('payroll: a closed month is never reversed; its difference goes to a later run, and only a non-material one crosses the year', async () => {
    const x = await payroll('rc-pd'), { co } = x; await x.open('2026-03'); const run = await x.finish('2026-03');
    await x.open('2026-04');
    const path = async (month: string) => { const d = await x.read(month); return { url: `/payroll/drafts/${d.draft.id}/employees/${x.employee}/prior-period-differences`, version: d.employees[0].version as number, draft: d.draft.id as string }; };
    const add = async (month: string, body: Record<string, unknown>) => { const p = await path(month); return co.req('POST', p.url, { version: p.version, origin_draft_id: run.id, kind: 'earnings', amount: '100.00', reason: 'Overtime of March was left out', ...body }); };
    // While March is open the run itself is corrected.
    expect((await add('2026-04', {})).json.code).toBe('PAYROLL_DIFFERENCE_REVERSE_RUN');
    await close(co, '01', '02', '03');
    expect((await correct(co, run.journal)).json.code).toBe('CORRECTION_PAYROLL_MONTH_CLOSED');
    expect(ok(await co.req('GET', `/payroll/drafts/${(await path('2026-04')).draft}/prior-period-differences`), 200).origins).toEqual([{ id: run.id, period_month: '2026-03-01', assessment_required: false }]);
    expect((await add('2026-04', { amount: '-1000.01' })).json.code).toBe('PAYROLL_DIFFERENCE_EXCEEDS_RECORDED');
    expect((await add('2026-04', { prior_period_materiality: 'not_material', prior_period_basis: 'small compared with profit' })).json.code).toBe('PAYROLL_DIFFERENCE_ASSESSMENT_NOT_APPLICABLE');
    const after = ok(await add('2026-04', {})); expect(after.draft).toMatchObject({ gross_earnings: '1100.00', net_payable: '1000.00' }); expect(after.employees[0].prior_period_earnings).toBe('100.00');
    expect((await add('2026-04', { amount: '5.00' })).json.code).toBe('PAYROLL_DIFFERENCE_EXISTS');
    ok(await add('2026-04', { kind: 'employer_contributions', amount: '-20.00' }));
    // Saving the line again keeps the differences; removing one restores the line.
    ok(await x.save('2026-04'), 200); expect((await x.read('2026-04')).draft).toMatchObject({ gross_earnings: '1100.00', employer_contributions: '30.00' });
    const listed = ok(await co.req('GET', `/payroll/drafts/${(await path('2026-04')).draft}/prior-period-differences`), 200).differences; expect(listed).toHaveLength(2);
    const p = await path('2026-04'); ok(await co.req('DELETE', `${p.url}/${listed.find((d: any) => d.kind === 'employer_contributions').id}`, { version: p.version }), 200);
    const april = await x.finish('2026-04');
    expect(await h.q('SELECT memo,debit::text,credit::text FROM journal_lines WHERE journal_entry_id=$1 ORDER BY sequence', [april.journal])).toEqual([
      { memo: 'earnings_expense', debit: '1100.00', credit: '0.00' }, { memo: 'employer_contribution_expense', debit: '50.00', credit: '0.00' }, { memo: 'net_payroll_liability', debit: '0.00', credit: '1000.00' },
      { memo: 'employee_deduction_liability', debit: '0.00', credit: '100.00' }, { memo: 'employer_contribution_liability', debit: '0.00', credit: '50.00' }]);
    expect((await co.req('DELETE', `${p.url}/${listed.find((d: any) => d.kind === 'earnings').id}`, { version: p.version })).json.code).toBe('PAYROLL_ALREADY_APPROVED');
    // The run that carries the difference is itself reversed and prepared again, with the difference.
    const redo = ok(await correct(co, april.journal, { replace: true })); expect((await x.read('2026-04')).draft).toMatchObject({ id: redo.replacement_payroll_draft_id, gross_earnings: '1100.00' }); await x.finish('2026-04');

    await h.fiscalYear(co.id, 'FY2027', '2027-01-01', '2027-12-31'); await x.open('2027-01');
    expect((await add('2027-01', {})).json.code).toBe('PAYROLL_DIFFERENCE_ASSESSMENT_REQUIRED');
    expect((await add('2027-01', { prior_period_materiality: 'material', prior_period_basis: 'more than the threshold' })).json.code).toBe('PAYROLL_DIFFERENCE_MATERIAL_RESTATE');
    expect(ok(await add('2027-01', { amount: '-40.00', prior_period_materiality: 'not_material', prior_period_basis: '0.1% of the profit of 2026' })).draft.net_payable).toBe('860.00');
    expect(await audited(co, 'payroll.prior_period_difference.add')).toBe(3);
  });

  async function machine(label: string, options: { vat?: boolean } = {}) {
    const co = await ledgerCompany(h, label, options), fx = assetFixture(h, co); await fx.setup();
    ok(await co.journal('2026-01-01', [[co.a.fa, '1200.00', '0'], [co.a.capital, '0', '1200.00']]), 200);
    return { co, fx, asset: await fx.approved('1200.00') };
  }
  const periods = async (co: LedgerCompany, asset: { id: string }) => ok(await co.req('GET', `/assets/${asset.id}/depreciation`), 200).entries as any[];

  it('disposal: reversed with its depreciation correction, and the asset is depreciated as if it had never left', async () => {
    const { co, fx, asset } = await machine('rc-da'); await fx.depreciate(asset, '2026-06-30');
    const schedule = (await periods(co, asset)).map((e) => [e.period_end, e.depreciation_amount, e.closing_nbv]);
    const disposal = ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-04-30', excess_depreciation_acknowledged: true })); ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    expect(await co.trialBalance()).toMatchObject({ DEP: 80, LOSS: 1120 });
    const entry = await journalOf(co, 'asset_disposal', disposal.id), before = await frozen(entry);
    await close(co, '01', '02', '03', '04');
    const done = ok(await correct(co, entry)); expect(done).toMatchObject({ source_type: 'asset_disposal', reversal_date: '2026-05-01', asset: { status: 'active' } });
    expect(await frozen(entry)).toEqual(before); expect(await co.trialBalance()).toEqual({ FA: 1200, ACCDEP: -120, CAP: -1200, DEP: 120 });
    expect((await periods(co, asset)).map((e) => [e.period_end, e.depreciation_amount, e.closing_nbv])).toEqual(schedule);
    expect(await fx.register()).toMatchObject({ reconciled: true }); expect((await fx.read(asset)).status).toBe('active');
    await fx.depreciate(asset, '2026-07-31');
    ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-07-31' })); ok(await fx.post(asset, { result_account_id: co.a.loss }), 200); expect(await co.trialBalance()).toMatchObject({ DEP: 140, LOSS: 1060 });
  });

  it('disposal: the months closed meanwhile are charged in one entry, a cash disposal stays investing, a closed year is refused', async () => {
    const { co, fx, asset } = await machine('rc-db'); await fx.depreciate(asset, '2026-03-31');
    const cash = await h.account(co.id, 'CASH', 'asset', 'current_asset'); await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [cash]);
    const disposal = ok(await fx.dispose(asset, { disposal_date: '2026-03-31', disposal_proceeds: '700.00', proceeds_cash_account_id: cash })); ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    const entry = await journalOf(co, 'asset_disposal', disposal.id); await close(co, '01', '02', '03', '04', '05');
    const done = ok(await correct(co, entry)); expect(done).toMatchObject({ reversal_date: '2026-06-01', asset: { charged_closed_periods: 2, closed_period_depreciation: '40.00' } });
    expect(await co.trialBalance()).toEqual({ FA: 1200, ACCDEP: -100, CAP: -1200, DEP: 100 }); expect(await fx.register()).toMatchObject({ reconciled: true });
    const investing = async (query: string) => { const s = ok(await co.cashFlow(query), 200); return s.sections?.find((x: any) => x.category === 'investing')?.total ?? JSON.stringify(s).slice(0, 400); };
    expect(await investing('&start_date=2026-01-01&end_date=2026-05-31')).toBe('700.00');
    expect(await investing('')).toBe('0.00');
    await fx.depreciate(asset, '2026-06-30'); expect(await co.trialBalance()).toMatchObject({ DEP: 120 });
    const last = ok(await fx.dispose(asset, { disposal_type: 'scrap_write_off', disposal_date: '2026-06-30' })); ok(await fx.post(asset, { result_account_id: co.a.loss }), 200);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
    expect((await correct(co, await journalOf(co, 'asset_disposal', last.id))).json.code).toBe('CORRECTION_DISPOSAL_YEAR_CLOSED');
  });

  it('depreciation: a life, residual value or start that was wrong from the start is corrected backwards, with evidence; an estimate is not', async () => {
    const { co, fx, asset } = await machine('rc-de'); await fx.depreciate(asset, '2026-04-30');
    const url = `/assets/${asset.id}/cost-corrections`, base = { reason: 'The contract says 24 months', accounting_date: '2026-04-30' };
    const posted = await journalOf(co, 'asset_depreciation', (await periods(co, asset))[0].id);
    expect((await correct(co, posted)).json.code).toBe('CORRECTION_USE_ASSET_CORRECTION');
    expect((await co.req('POST', `${url}/preview`, { new_useful_life_months: 60 })).json.code).toBe('ASSET_COST_CORRECTION_INVALID');
    const view = ok(await co.req('POST', `${url}/preview`, { new_useful_life_months: 24 }), 200);
    expect(view).toMatchObject({ cost_before: '1200.00', cost_after: '1200.00', accumulated_before: '80.00', accumulated_after: '200.00', remaining_periods: 20, estimates: { life_before: 60, life_after: 24 } });
    expect((await co.req('POST', url, { ...base, new_useful_life_months: 24 })).json.code).toBe('ASSET_ESTIMATE_ERROR_EVIDENCE_REQUIRED');
    const evidence = { estimate_error_evidence: 'Supplier contract signed on 2026-01-01' };
    ok(await co.req('POST', url, { ...base, ...evidence, new_useful_life_months: 24 }));
    expect(await co.trialBalance()).toMatchObject({ ACCDEP: -200, DEP: 200 }); expect(await fx.register()).toMatchObject({ reconciled: true });
    await fx.depreciate(asset, '2026-05-31'); expect(await co.trialBalance()).toMatchObject({ DEP: 250 });
    // The start was two months late: the missing closed months come with the correction. Then the residual value, on the corrected schedule.
    const late = await fx.approved('600.00', '2026-01-01', { depreciation_start_date: '2026-03-01', useful_life_months: 6 }); ok(await co.journal('2026-03-01', [[co.a.fa, '600.00', '0'], [co.a.capital, '0', '600.00']]), 200); await close(co, '01', '02');
    await fx.depreciate(late, '2026-04-30'); const other = `/assets/${late.id}/cost-corrections`;
    expect((await co.req('POST', `${other}/preview`, { new_depreciation_start_date: '2025-12-01' })).json.code).toBe('ASSET_COST_CORRECTION_INVALID');
    expect(ok(await co.req('POST', other, { ...base, ...evidence, new_depreciation_start_date: '2026-01-01' }))).toMatchObject({ accumulated_before: '200.00', accumulated_after: '400.00', remaining_periods: 2 });
    expect((await periods(co, late)).map((e) => e.period_end)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30']);
    expect(ok(await co.req('POST', other, { ...base, ...evidence, new_residual_value: '60.00' }))).toMatchObject({ accumulated_before: '400.00', accumulated_after: '360.00', remaining_periods: 2 });
    expect(await fx.register()).toMatchObject({ reconciled: true }); expect(await co.trialBalance()).toMatchObject({ DEP: 610, ACCDEP: -610 });
    // Its disposal and the reversal of it still follow the corrected schedule.
    const d = ok(await fx.dispose(late, { disposal_type: 'scrap_write_off', disposal_date: '2026-04-30' })); ok(await fx.post(late, { result_account_id: co.a.loss }), 200); ok(await correct(co, await journalOf(co, 'asset_disposal', d.id)));
    expect((await periods(co, late)).filter((e) => e.status === 'pending')).toHaveLength(2);
    const opening = await fx.approved('600.00', '2026-03-01', { opening_accumulated_depreciation: '100.00' });
    expect((await co.req('POST', `/assets/${opening.id}/cost-corrections/preview`, { new_useful_life_months: 24 })).json.code).toBe('ASSET_ESTIMATE_ERROR_OPENING_BALANCE');
    expect(ok(await co.req('GET', other), 200).corrections).toHaveLength(2);
  });

  it('VAT correction entry: its reversal brings the difference back, and it is corrected again', async () => {
    const co = await vatCompany(h, 'rc-vat', { year: 2026 }); await co.workAs('finance_manager');
    const document = await co.doc('purchase', '115.00', co.y('02-10')), due = await co.obligation(document, '115.00', co.y('02-10'));
    await h.postedJournal(co.id, co.fy, co.y('02-10'), co.owner.id, [[co.a.expense, '115.00', '0'], [co.a.ap, '0', '115.00']], { source_type: 'obligation', source_id: due });
    ok(await co.review(document, co.y('02-10'), '100.00', '15.00', 'fully_recoverable', '15.00'), 200);
    const left = async () => JSON.stringify((await co.difference(document)) ?? null);
    const initial = await left(); expect(initial).toContain('15.00');
    const send = () => co.req('POST', '/vat-corrections', { subject_type: 'document', subject_id: document, accounting_date: co.y('02-28'), reason: 'late review', offset_account_id: co.a.expense, expected_output: '0.00', expected_input: '15.00' });
    ok(await send()); expect(await balance(co, co.a.vatIn)).toBe('15.00'); expect(await left()).not.toBe(initial);
    const entry = (await h.q<{ id: string }>("SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='vat_correction'", [co.id]))[0]!.id;
    expect(ok(await correct(co, entry))).toMatchObject({ source_type: 'vat_correction', reversal_date: co.y('02-28') });
    expect(await balance(co, co.a.vatIn)).toBe('0.00'); expect(await left()).toBe(initial);
    ok(await send()); expect(await balance(co, co.a.vatIn)).toBe('15.00'); expect(await balance(co, co.a.expense)).toBe('100.00');
  });
});
