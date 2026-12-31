import { createHash } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { assetFixture } from './helpers/asset-fixture';
import type { LedgerCompany } from './helpers/ledger-company';
import { acceptAllIncomplete } from './helpers/ob-exceptions';
import { reply as ok, vatCompany } from './helpers/vat-company';

/**
 * EQFAL-REMEDIATION-001, acceptance of Package 1: one VAT-registered company works a whole year and the first months of the next one, once with the company manager alone and
 * once with the finance manager alone. Every step goes through the real API. Direct SQL is used only for what the harness has no API for: company, users, chart of accounts,
 * accounting profile, employee, asset category policy, bank lines and documents (uploads).
 * Expected figures are written out by hand below. The year is 2025; ACCEPTANCE_YEAR runs another one (2026 with the clock at 2027). Requires a disposable DATABASE_URL.
 */
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const YEAR = Number(process.env['ACCEPTANCE_YEAR'] ?? 2025), NEXT = YEAR + 1;
const d = (md: string) => `${YEAR}-${md}`, n = (md: string) => `${NEXT}-${md}`;
const first = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}-01`;
const last = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);

describeDatabase(`Package 1 acceptance: year ${YEAR} and the first months of ${NEXT} (PostgreSQL)`, () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  it.each(['company_manager', 'finance_manager'] as const)('%s closes the year, carries it forward and revalidates', async (role) => {
    const co = await vatCompany(h, `acc-${role.slice(0, 3)}`, { year: YEAR }), { a } = co, user = await co.workAs(role), { req } = co;
    const next = await h.fiscalYear(co.id, `FY${NEXT}`, n('01-01'), n('12-31'));
    const extra = { accdep: await co.account('ACCDEP', 'asset', 'non_current_asset'), dep: await co.account('DEP', 'expense', 'operating_expense'), gain: await co.account('GAIN', 'revenue', 'other_income'), zakat: await co.account('ZAKAT', 'expense', 'other_expense') };
    const employee = await co.payrollSetup(d('01-01')), payroll = co.payrollAccounts;
    await h.q(`UPDATE accounts SET cash_flow_category=CASE WHEN id=ANY($2::uuid[]) THEN 'investing' WHEN id=ANY($3::uuid[]) THEN 'financing' ELSE 'operating' END WHERE company_id=$1`, [co.id, [a.equipment, extra.accdep], [a.capital, a.retained]]);
    const fx = assetFixture(h, { ...co, h, a: { ...a, ...extra, fa: a.equipment }, document: co.doc, bankTx: co.bankLine, journal: co.tryJournal } as unknown as LedgerCompany); await fx.setup();
    const code = async (r: Promise<{ status: number; json: any }>) => (await r).json.code;

    // ---- opening balance of the first year, and bank reconciliation enforced from its first day ----
    for (const item of [{ category: 'bank', account_id: a.bank, bank_account_id: co.bank, balance_side: 'debit' }, { category: 'equity', account_id: a.capital, balance_side: 'credit' }]) ok(await req('POST', `/opening-balances/${co.fy}/items`, { ...item, amount: '100000.00', source_type: 'internal_ledger', source_reference: 'OB', confidence: 'high' }));
    ok(await req('POST', `/opening-balances/${co.fy}/submit-review`, {}), 200);
    expect([200, 201]).toContain((await acceptAllIncomplete({ req }, co.fy)).status);
    ok(await req('POST', `/opening-balances/${co.fy}/approve`, {}), 200);
    const settings = ok(await req('GET', '/bank-reconciliation/settings'), 200); ok(await req('PUT', '/bank-reconciliation/settings', { mode: 'enforce', enforce_from: d('01-31'), version: settings.version ?? 0 }), 200);

    let balance = 100000;
    const line = async (date: string, amount: number) => { balance = Math.round((balance + amount) * 100) / 100; return co.bankLine(date, amount.toFixed(2)); };
    let printed = 100000;
    const statement = async (year: number, month: number) => {
      const s = ok(await req('POST', '/bank-statements', { bank_account_id: co.bank, statement_ref: `S-${year}-${month}`, period_start: first(year, month), period_end: last(year, month), opening_balance: printed.toFixed(2), closing_balance: balance.toFixed(2) }));
      ok(await req('POST', `/bank-statements/${(s.statement ?? s).id}/confirm`, { version: (s.statement ?? s).version }), 200); printed = balance;
    };
    /** Pays or collects a document through the bank, with its own entry. */
    const settle = async (item: { id: string; total: string }, date: string, kind: 'collect' | 'pay') => {
      const amount = Number(item.total), tx = await line(date, kind === 'collect' ? amount : -amount);
      ok(await req('POST', `/bank-transactions/${tx}/match`, { document_id: item.id })); const s = ok(await req('POST', `/documents/${item.id}/settlements`, { bank_transaction_id: tx, amount: item.total }));
      await co.journal(date, kind === 'collect' ? [[a.bank, item.total, '0'], [a.ar, '0', item.total]] : [[a.ap, item.total, '0'], [a.bank, '0', item.total]], { source_type: 'document_settlement', source_id: s.id ?? s.settlement.id });
    };
    const runPayroll = async (year: number, month: number) => { const run = await co.payrollDraft(first(year, month), employee); ok(await co.payrollApprove(run), 200); ok(await co.payrollPost(run)); };
    const close = async (year: number, month: number) => { const r = await co.closeMonth(first(year, month)); expect(r.status, `${year}-${month}: ${JSON.stringify((await co.monthState(first(year, month))).blockers)}`).toBe(200); };
    const blockers = async (date: string) => (await co.monthState(date)).blockers;

    // ---- January: sale 20,000 + 3,000 collected; purchase 4,000 + 600 ----
    const s1 = await co.sale(20000, d('01-10')), p1 = await co.purchase(4000, d('01-15')); await settle(s1, d('01-25'), 'collect');
    expect((await blockers(d('01-01')))['bank_reconciliation'], 'no confirmed statement').toBe(1); expect((await co.closeMonth(d('01-01'))).status).toBe(409);
    await statement(YEAR, 1);
    // An approved run that is not posted blocks the month; posting it clears the block.
    const january = await co.payrollDraft(d('01-01'), employee); ok(await co.payrollApprove(january), 200); expect((await blockers(d('01-01'))).payroll).toBe(1); ok(await co.payrollPost(january));
    await close(YEAR, 1);

    // ---- February: machine 12,000 + 1,800; expense 1,000 + 150 with 90 recoverable; supplier paid ----
    const machine = await fx.purchase(d('02-01'), '13800.00'); await machine.review('1800.00', '1800.00');
    const asset = ok(await req('POST', `/assets/${ok(await fx.fromDocument(machine.document, '12000.00', d('02-01'))).id}/approve`, {}), 200); ok(await machine.recognise('12000.00', '1800.00'), 200);
    const partial = await co.doc('expense', '1150.00', d('02-12')); ok(await co.review(partial, d('02-12'), '1000.00', '150.00', 'partially_recoverable', '90.00'), 200);
    await co.recognise(partial, '1150.00', d('02-12'), [[a.expense, '1060.00', '0'], [a.vatIn, '90.00', '0'], [a.ap, '0', '1150.00']]);
    await settle(p1, d('02-20'), 'pay'); await fx.depreciate(asset, d('02-28')); await runPayroll(YEAR, 2); await statement(YEAR, 2); await close(YEAR, 2);

    // ---- March: a review amended after posting blocks the month and the tax period until its correction journal; a March supply invoiced and posted in April is a timing difference ----
    const wrong = await co.purchase(200, d('03-10'));
    const version = (await h.q<{ version: number }>('SELECT version FROM document_vat_reviews WHERE document_id=$1', [wrong.id]))[0]!.version;
    ok(await req('PUT', `/documents/${wrong.id}/vat-review`, { tax_date: d('03-10'), treatment: 'standard', taxable_amount: '210.00', vat_amount: '20.00', review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: '20.00', recoverability_reason: null, version }), 200);
    const late = await co.doc('purchase', '575.00', d('04-02')); ok(await co.review(late, d('03-28'), '500.00', '75.00', 'fully_recoverable', '75.00'), 200);
    await co.recognise(late, '575.00', d('04-02'), [[a.expense, '500.00', '0'], [a.vatIn, '75.00', '0'], [a.ap, '0', '575.00']]);
    await fx.depreciate(asset, d('03-31')); await runPayroll(YEAR, 3); await statement(YEAR, 3);
    expect((await blockers(d('03-01'))).vat).toBe(1); expect(await code(co.closeMonth(d('03-01')))).toBe('MONTHLY_CLOSE_BLOCKED');
    const q1 = ok(await co.vatPeriod(d('01-01'), d('03-31'))); expect(await code(req('POST', `/vat-periods/${q1.id}/close`, {}))).toBe('VAT_PERIOD_HAS_BLOCKERS');
    const item = await co.difference(wrong.id, d('01-01'), d('03-31')); expect(item).toMatchObject({ correction_input: '-10.00' });
    ok(await co.correct(item, d('03-31'), a.expense));
    expect((await co.differences(d('01-01'), d('03-31'))).integrity.unresolved).toEqual([]);
    expect((await co.monthState(d('03-01'))).warnings).toMatchObject({ vat_timing_difference: 1 });
    ok(await req('POST', `/vat-periods/${q1.id}/close`, {}), 200);
    const file = async (period: string) => { const r = ok(await req('POST', '/vat-returns', { vat_period_id: period })), done = ok(await req('POST', `/vat-returns/${r.id}/approve`, { version: r.version }), 200); return ok(await req('POST', `/vat-returns/${r.id}/file`, { version: done.version, filing_reference: 'F-1' }), 200); };
    const return1 = await file(q1.id); await close(YEAR, 3);
    // Output 3,000; input 600 + 1,800 + 90 + 20 + 75 = 2,585; payable 415.
    expect(return1.snapshot_json.totals).toMatchObject({ final_output_vat: 3000, final_recoverable_input_vat: 2585, final_net_vat: 415 });

    // ---- second quarter: VAT paid; an adjustment of the first return; the machine is sold for 11,500 + 1,725 ----
    await co.journal(d('04-05'), [[a.vatOut, '3000.00', '0'], [a.vatIn, '0', '2585.00'], [a.vatPay, '0', '415.00']]);
    await co.journal(d('04-20'), [[a.vatPay, '415.00', '0'], [a.bank, '0', '415.00', null, await line(d('04-20'), -415)]]);
    // The adjustment enters the open tax period while its first month is still open, and its entry follows it.
    const q2 = ok(await co.vatPeriod(d('04-01'), d('06-30'))), review1 = (await h.q<{ id: string }>('SELECT id FROM document_vat_reviews WHERE document_id=$1', [p1.id]))[0]!.id;
    const adjustment = ok(await req('POST', '/vat-adjustments', { document_vat_review_id: review1, original_vat_period_id: q1.id, adjustment_vat_period_id: q2.id, adjustment_type: 'amount_correction', reason: 'Supplier note', taxable_amount_delta: '100.00', vat_amount_delta: '15.00', recoverable_vat_amount_delta: '15.00' }));
    const checked = ok(await req('POST', `/vat-adjustments/${adjustment.id}/review`, { version: adjustment.version }), 200); ok(await req('POST', `/vat-adjustments/${adjustment.id}/apply`, { version: checked.version }), 200);
    const owed = await co.difference(p1.id, d('04-01'), d('06-30')); expect(owed).toMatchObject({ correction_input: '15.00' }); ok(await co.correct(owed, d('04-30'), a.expense));
    await runPayroll(YEAR, 4); await fx.depreciate(asset, d('04-30')); await statement(YEAR, 4); await close(YEAR, 4);
    await runPayroll(YEAR, 5); await fx.depreciate(asset, d('05-31')); await statement(YEAR, 5); await close(YEAR, 5);
    const sold = await fx.sale(d('06-15'), '11500.00', '1725.00'); ok(await sold.recognise(), 200);
    ok(await fx.dispose(asset, { disposal_type: 'sale', disposal_date: d('06-15'), disposal_proceeds: '11500.00', source_sale_document_id: sold.document })); ok(await fx.post(asset, { result_account_id: extra.gain }), 200);
    ok(await req('POST', `/vat-periods/${q2.id}/close`, {}), 200); const return2 = await file(q2.id); expect(return2.snapshot_json.totals).toMatchObject({ final_output_vat: 1725, final_recoverable_input_vat: 15, final_net_vat: 1710 });
    await runPayroll(YEAR, 6); await statement(YEAR, 6); await close(YEAR, 6);

    // ---- third quarter: one sale; the disposal is collected ----
    await co.journal(d('07-05'), [[a.vatOut, '1725.00', '0'], [a.vatIn, '0', '15.00'], [a.vatPay, '0', '1710.00']]);
    await co.journal(d('07-20'), [[a.vatPay, '1710.00', '0'], [a.bank, '0', '1710.00', null, await line(d('07-20'), -1710)]]);
    await settle({ id: sold.document, total: '13225.00' }, d('07-25'), 'collect'); await co.sale(2000, d('08-15'));
    ok(await co.fileVat(d('07-01'), d('09-30')), 200);
    for (const month of [7, 8, 9]) { await runPayroll(YEAR, month); await statement(YEAR, month); await close(YEAR, month); }

    // ---- fourth quarter: a cancelled run does not block, a restored one does; a submitted invoice blocks until it is withdrawn ----
    await co.journal(d('10-05'), [[a.vatOut, '300.00', '0'], [a.vatPay, '0', '300.00']]); await runPayroll(YEAR, 10); await co.sale(5000, d('10-10')); await statement(YEAR, 10); await close(YEAR, 10);
    const november = await co.payrollDraft(d('11-01'), employee); ok(await co.payrollLifecycle(november, 'cancel'), 200); await statement(YEAR, 11); expect((await blockers(d('11-01'))).payroll).toBeUndefined();
    ok(await co.payrollLifecycle(november, 'restore'), 200); expect((await blockers(d('11-01'))).payroll).toBe(1); ok(await co.payrollApprove(november), 200); ok(await co.payrollPost(november)); await close(YEAR, 11);
    await runPayroll(YEAR, 12); await statement(YEAR, 12);
    const invoice = ok(await req('POST', '/invoices', { direction: 'sales', counterparty_id: co.customer, issue_date: d('12-10'), tax_point_date: d('12-10'), lines: [{ description: 'Service', quantity: '1', unit_price: '100.00', vat_rate: '15', vat_treatment: 'standard' }] })).invoice;
    const sent = ok(await req('POST', `/invoices/${invoice.id}/submit`, { version: invoice.version }), 200).invoice; expect((await blockers(d('12-01'))).documents).toBeGreaterThan(0);
    const back = ok(await req('POST', `/invoices/${invoice.id}/return`, { version: sent.version, reason: 'Wrong price' }), 200).invoice; ok(await req('POST', `/invoices/${invoice.id}/cancel`, { version: back.version, reason: 'Not issued' }), 200);
    await close(YEAR, 12);

    // ---- the year: the fourth tax period is missing, then filed; the tax paper is approved ----
    const findings = await co.yearFindings(); expect(findings.blocker('vat_periods_missing')).toMatchObject({ count: 1 }); expect(findings.warning('payable_subledger_difference')).toBeUndefined(); expect(findings.warning('receivable_subledger_difference')).toBeUndefined();
    ok(await co.fileVat(d('10-01'), d('12-31')), 200);
    ok(await req('POST', `/tax-working-papers/${co.fy}`, {})); const paper = async () => ok(await req('GET', `/tax-working-papers/${co.fy}`), 200).workpaper.version as number;
    for (const step of ['reconcile', 'submit-review', 'review', 'approve']) ok(await req('POST', `/tax-working-papers/${co.fy}/${step}`, { version: await paper() }), 200);
    const annual = ok(await req('GET', `/annual-closing/${co.fy}`), 200); expect(Object.entries(annual.domains as Record<string, { blocker_count: number }>).filter(([, domain]) => domain.blocker_count).map(([name]) => name)).toEqual([]);

    // Hand figures. Profit: sales 20,000 + 2,000 + 5,000; gain 300 (11,500 - (12,000 - 4 x 200)); expenses 4,000 + 1,060 + 200 + 10 + 500 - 15; depreciation 800; payroll 12 x 4,000.
    const profit = 27000 + 300 - 5755 - 800 - 48000;
    const q = `fiscal_year_id=${co.fy}`, statements = async () => { const get = async (name: string) => ok(await req('GET', `/financial-statements/${name}?${q}`), 200); return { pl: await get('profit-or-loss'), fp: await get('financial-position'), ce: await get('changes-in-equity'), cf: await get('cash-flow') }; };
    const before = await statements();
    expect(before.pl.profit_or_loss).toBe(profit.toFixed(2)); expect(before.fp.accounting_equation.balanced).toBe(true); expect(before.ce).toMatchObject({ closing_equity: (100000 + profit).toFixed(2), reconciliation: { difference: '0.00' } });
    // Bank: 100,000 + 23,000 - 4,600 - 415 - 1,710 + 13,225. Investing: the machine is still unpaid, so only its sale without VAT.
    expect(balance).toBe(129500); expect(before.cf).toMatchObject({ closing_cash_and_cash_equivalents: '129500.00', reconciliation: { balanced: true } });
    const registers = ok(await req('GET', `/subledger-reconciliation?as_of_date=${d('12-31')}`), 200); expect(registers).toMatchObject({ receivable: { ledger_balance: '8050.00', difference: '0.00' }, payable: { ledger_balance: '15755.00', difference: '0.00' } });
    expect(ok(await req('GET', '/asset-ledger-reconciliation'), 200)).toMatchObject({ reconciled: true });

    ok(await req('POST', `/annual-closing/${co.fy}/package`, {})); ok(await req('POST', `/fiscal-years/${co.fy}/close`, { reason: 'annual close' }), 200);
    ok(await req('POST', `/annual-closing/${co.fy}/package/finalize`, { version: ok(await req('GET', `/annual-closing/${co.fy}/package`), 200).package.version }), 200);
    const frozen = async () => createHash('sha256').update(JSON.stringify([
      await h.q('SELECT to_jsonb(j) r FROM journal_entries j WHERE j.company_id=$1 AND j.fiscal_year_id=$2 ORDER BY j.id', [co.id, co.fy]), await h.q('SELECT to_jsonb(l) r FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND j.fiscal_year_id=$2 ORDER BY l.id', [co.id, co.fy]),
      await h.q('SELECT to_jsonb(p) r FROM annual_closing_packages p WHERE p.company_id=$1 ORDER BY p.id', [co.id]), await h.q('SELECT to_jsonb(m) r FROM monthly_close_periods m WHERE m.company_id=$1 AND m.fiscal_year_id=$2 ORDER BY m.id', [co.id, co.fy]), await h.q('SELECT to_jsonb(v) r FROM vat_returns v JOIN vat_periods p ON p.id=v.vat_period_id WHERE v.company_id=$1 AND p.fiscal_year_id=$2 ORDER BY v.id', [co.id, co.fy]), await statements()])).digest('hex');
    const closedYear = await frozen();

    // ---- next year: January and February are closed before the carry-forward ----
    await co.journal(n('01-05'), [[a.vatOut, '750.00', '0'], [a.vatPay, '0', '750.00']]);
    const s2 = await co.sale(1000, n('01-12')); await settle(s2, n('01-28'), 'collect'); await runPayroll(NEXT, 1); await statement(NEXT, 1); await close(NEXT, 1);
    await co.purchase(400, n('02-10')); await runPayroll(NEXT, 2); await statement(NEXT, 2); await close(NEXT, 2);
    const carry = () => req('POST', `/fiscal-years/${co.fy}/carryforward`, { retained_earnings_account_id: a.retained });
    expect(await code(carry()), 'January is closed').toBe('ACCOUNTING_PERIOD_CLOSED');
    ok(await req('POST', `/monthly-close-periods/${await co.month(n('01-01'))}/reopen`, { reason: 'Opening entry of the year' }), 200);
    ok(await carry()); ok(await req('POST', `/opening-balances/${next}/submit-review`, {}), 200); ok(await req('POST', `/opening-balances/${next}/approve`, {}), 200);
    // The bank balance counts the closed year once (G-01), and January is checked again by closing it.
    expect(ok(await req('GET', `/bank-reconciliation/preview?bank_account_id=${co.bank}&period_end=${n('01-31')}`), 200).accounts[0]).toMatchObject({ gl_balance: '130650.00', difference: '0.00', reconciled: true });
    await close(NEXT, 1);
    await runPayroll(NEXT, 3); await statement(NEXT, 3);
    expect(await blockers(n('03-01'))).toMatchObject({ revalidation: 1 }); expect(await code(co.closeMonth(n('03-01')))).toBe('MONTHLY_CLOSE_BLOCKED');
    ok(await req('POST', `/monthly-close-periods/${await co.month(n('02-01'))}/revalidate`, {}), 200); await close(NEXT, 3);
    expect(ok(await req('GET', `/subledger-reconciliation?as_of_date=${n('01-31')}`), 200)).toMatchObject({ receivable: { ledger_balance: '8050.00', difference: '0.00' }, payable: { ledger_balance: '15755.00', difference: '0.00' } });
    const opening = ok(await req('GET', `/financial-statements/financial-position?fiscal_year_id=${next}`), 200); expect(opening.accounting_equation.balanced).toBe(true);
    expect(await frozen(), 'the closed year, its returns and its package did not change').toBe(closedYear);

    // Every write was done by the one user of the role.
    expect((await h.q('SELECT DISTINCT posted_by FROM journal_entries WHERE company_id=$1 AND status=$2', [co.id, 'posted']))).toEqual([{ posted_by: user.id }]);
  }, 240_000);
});
