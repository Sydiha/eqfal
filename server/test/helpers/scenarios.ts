import { randomUUID } from 'crypto';
import { assetFixture } from './asset-fixture';
import { agree } from './detect';
import { halalas, sar } from './expected-books';
import type { startHarness } from './http-pg';
import type { LedgerCompany } from './ledger-company';
import { acceptAllIncomplete } from './ob-exceptions';
import { reply as ok, vatCompany, type VatCompany } from './vat-company';

/**
 * End-to-end accounting scenarios that other checks run again under pressure (duplicate requests, another company, a read-only user).
 * Every figure of a checkpoint was worked out by hand from the operations above it and is written as a literal; the arithmetic is in the comment next to it.
 * To add one: write the operations with `co`, return its checkpoints, and add it to SCENARIOS.
 */
type Harness = Awaited<ReturnType<typeof startHarness>>;
export interface Checkpoint {
  at: string; fiscalYear: string;
  /** Debit minus credit per account code since the start of the fiscal year. Accounts that are not named must be zero. */
  balances: Record<string, string>;
  profit: string; totalAssets: string; receivable: string; payable: string;
}
type Client = Parameters<VatCompany['as']>[0];
/** Called once the company exists, with the signed-in client that will do the work: it may put another client in its place (`co.as`). */
export type Prepare = (co: VatCompany, client: Client) => void;
export interface Scenario { name: string; run(h: Harness, label: string, prepare?: Prepare): Promise<{ co: VatCompany; checkpoints: Checkpoint[] }> }

/** Reads the real reports and compares them with the hand-computed checkpoint. */
export async function verifyCheckpoint(co: VatCompany, c: Checkpoint): Promise<void> {
  const year = `fiscal_year_id=${c.fiscalYear}`, read = async (url: string) => ok(await co.req('GET', url), 200);
  const rows = (await read(`/trial-balance?${year}&end_date=${c.at}`)).accounts as Array<{ code: string; debit_balance: string; credit_balance: string }>;
  const actual = Object.fromEntries(rows.map((r) => [r.code, sar(halalas(r.debit_balance) - halalas(r.credit_balance))] as const).filter(([, v]) => v !== '0.00').sort());
  agree(`trial balance at ${c.at}, debit minus credit per account`, Object.fromEntries(Object.entries(c.balances).sort(([a], [b]) => (a < b ? -1 : 1))), actual);
  agree(`income statement to ${c.at}, profit`, c.profit, sar(halalas((await read(`/financial-statements/profit-or-loss?${year}&end_date=${c.at}`)).profit_or_loss)));
  const position = await read(`/financial-statements/financial-position?${year}&as_of_date=${c.at}`);
  agree(`financial position at ${c.at}`, { assets: c.totalAssets, balanced: true }, { assets: sar(halalas(position.total_assets)), balanced: position.accounting_equation.balanced });
  const register = await read(`/subledger-reconciliation?as_of_date=${c.at}`), aging = await read(`/obligations/aging?as_of_date=${c.at}`);
  for (const [side, expected, list] of [['receivable', c.receivable, aging.receivables], ['payable', c.payable, aging.payables]] as const)
    agree(`${side} at ${c.at}: ledger, register and aging`, [expected, expected, expected], [register[side].ledger_balance, register[side].register_balance, list.total_outstanding].map((v) => sar(halalas(v))));
}

const settle = async (co: VatCompany, document: string, bankRow: string, amount: string, date: string, kind: 'collect' | 'pay') => {
  const { a, req } = co; ok(await req('POST', `/bank-transactions/${bankRow}/match`, { document_id: document }));
  const s = ok(await req('POST', `/documents/${document}/settlements`, { bank_transaction_id: bankRow, amount }));
  return co.journal(date, kind === 'collect' ? [[a.bank, amount, '0'], [a.ar, '0', amount]] : [[a.ap, amount, '0'], [a.bank, '0', amount]], { source_type: 'document_settlement', source_id: (s.settlement ?? s).id });
};

/** January to March 2025: sales, purchases, a partial collection, a payment entered on the wrong invoice and corrected after its month closed, a reversed manual entry, a filed VAT return. */
const tradingQuarter: Scenario = {
  name: 'a trading quarter with a payment corrected after the month closed',
  async run(h, label, prepare) {
    const co = await vatCompany(h, label, { liveFrom: '2024-01-01' }), { a, req } = co, user = await co.workAs('finance_manager'); prepare?.(co, user.client);
    const purchase = async (net: string, vat: string, total: string, date: string) => {
      const id = await co.doc('purchase', total, date); ok(await co.review(id, date, net, vat, 'fully_recoverable', vat), 200);
      await co.recognise(id, total, date, [[a.expense, net, '0'], [a.vatIn, vat, '0'], [a.ap, '0', total]]); return id;
    };
    const sale = async (net: string, vat: string, total: string, date: string) => {
      const id = await co.doc('sale', total, date); ok(await co.review(id, date, net, vat), 200);
      await co.recognise(id, total, date, [[a.ar, total, '0'], [a.revenue, '0', net], [a.vatOut, '0', vat]], 'receivable'); return id;
    };
    const big = await sale('20000.00', '3000.00', '23000.00', '2025-01-10'), first = await purchase('4000.00', '600.00', '4600.00', '2025-01-15');
    await settle(co, big, await co.bankLine('2025-01-25', '11500.00'), '11500.00', '2025-01-25', 'collect'); ok(await co.closeMonth('2025-01-01'), 200);
    const second = await purchase('1000.01', '150.00', '1150.01', '2025-02-05'), row = await co.bankLine('2025-02-10', '-1150.01');
    const wrong = await settle(co, first, row, '1150.01', '2025-02-10', 'pay'); ok(await co.closeMonth('2025-02-01'), 200);
    // February is closed, so the correction and the payment on the right invoice both take 1 March.
    agree('date of the correction', '2025-03-01', ok(await req('POST', `/journals/${wrong}/correct-source`, { reason: 'Paid invoice 2, entered on invoice 1' })).reversal_date);
    ok(await req('DELETE', `/bank-transactions/${row}/match`), 200); await settle(co, second, row, '1150.01', '2025-03-01', 'pay');
    await sale('333.33', '50.00', '383.33', '2025-03-12');
    const manual = await co.journal('2025-03-18', [[a.expense, '500.00', '0'], [a.capital, '0', '500.00']]); ok(await req('POST', `/journals/${manual}/reverse`, { accounting_date: '2025-03-20', reason: 'Entered twice' }));
    // Output 3,000.00 + 50.00; input 600.00 + 150.00.
    const filed = ok(await co.fileVat('2025-01-01', '2025-03-31'), 200).snapshot_json.totals;
    agree('filed VAT return of the quarter', { output: 3050, input: 750, net: 2300 }, { output: filed.final_output_vat, input: filed.final_recoverable_input_vat, net: filed.final_net_vat });
    ok(await co.closeMonth('2025-03-01'), 200);
    return { co, checkpoints: [
      // The day of the collection itself: 23,000.00 - 11,500.00 is already received.
      { at: '2025-01-25', fiscalYear: co.fy, balances: { BANK: '11500.00', AR: '11500.00', AP: '-4600.00', VATIN: '600.00', VATOUT: '-3000.00', REV: '-20000.00', EXP: '4000.00' }, profit: '16000.00', totalAssets: '23600.00', receivable: '11500.00', payable: '4600.00' },
      // Bank 11,500.00 - 1,150.01. Payables 4,600.00 + 1,150.01 - 1,150.01 (the payment stands on the wrong invoice, the total is the same).
      { at: '2025-02-28', fiscalYear: co.fy, balances: { BANK: '10349.99', AR: '11500.00', AP: '-4600.00', VATIN: '750.00', VATOUT: '-3000.00', REV: '-20000.00', EXP: '5000.01' }, profit: '14999.99', totalAssets: '22599.99', receivable: '11500.00', payable: '4600.00' },
      // + sale of 333.33 and its VAT of 50.00. The correction and the reversed manual entry add nothing.
      { at: '2025-03-31', fiscalYear: co.fy, balances: { BANK: '10349.99', AR: '11883.33', AP: '-4600.00', VATIN: '750.00', VATOUT: '-3050.00', REV: '-20333.33', EXP: '5000.01' }, profit: '15333.32', totalAssets: '22983.32', receivable: '11883.33', payable: '4600.00' },
    ] };
  },
};

/** 2025: opening balances, a machine with depreciation, payroll and its payment, a custody, an invoice with a credit note; twelve closed months, four VAT returns, the closed year and its carry-forward. */
const fullYear: Scenario = {
  name: 'a full year closed and carried forward',
  async run(h, label, prepare) {
    const co = await vatCompany(h, label), { a, req } = co, user = await co.workAs('company_manager'); prepare?.(co, user.client);
    const next = await h.fiscalYear(co.id, 'FY2026', '2026-01-01', '2026-12-31'), accdep = await co.account('ACCDEP', 'asset', 'non_current_asset'), dep = await co.account('DEP', 'expense', 'operating_expense');
    const employee = await co.payrollSetup('2025-01-01');
    await h.q(`UPDATE accounts SET cash_flow_category=CASE WHEN id=ANY($2::uuid[]) THEN 'investing' WHEN id=ANY($3::uuid[]) THEN 'financing' ELSE 'operating' END WHERE company_id=$1`, [co.id, [a.equipment, accdep], [a.capital, a.retained]]);
    const fx = assetFixture(h, { ...co, h, a: { ...a, accdep, dep, fa: a.equipment }, document: co.doc, bankTx: co.bankLine, journal: co.tryJournal } as unknown as LedgerCompany); await fx.setup();
    for (const item of [{ category: 'bank', account_id: a.bank, bank_account_id: co.bank, balance_side: 'debit' }, { category: 'equity', account_id: a.capital, balance_side: 'credit' }]) ok(await req('POST', `/opening-balances/${co.fy}/items`, { ...item, amount: '100000.00', source_type: 'internal_ledger', source_reference: 'OB', confidence: 'high' }));
    ok(await req('POST', `/opening-balances/${co.fy}/submit-review`, {}), 200); await acceptAllIncomplete({ req }, co.fy); ok(await req('POST', `/opening-balances/${co.fy}/approve`, {}), 200);

    // Salary of January 4,000.00, paid in February.
    const run = await co.payrollDraft('2025-01-01', employee, '4000.00'); ok(await co.payrollApprove(run), 200); ok(await co.payrollPost(run));
    const owed = (await h.q<{ id: string }>("SELECT l.id FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND j.source_type='payroll' AND l.memo='net_payroll_liability'", [co.id]))[0]!.id;
    ok(await req('POST', '/payroll/settlements', { bank_transaction_id: await co.bankLine('2025-02-03', '-4000.00'), liability_line_id: owed, amount: '4000.00', idempotency_key: randomUUID() }));
    // Machine 12,000.00 + 1,800.00 VAT, unpaid, 60 months from February: 200.00 a month.
    const machine = await fx.purchase('2025-02-01', '13800.00'); await machine.review('1800.00', '1800.00');
    const asset = ok(await req('POST', `/assets/${ok(await fx.fromDocument(machine.document, '12000.00', '2025-02-01')).id}/approve`, {}), 200); ok(await machine.recognise('12000.00', '1800.00'), 200); await fx.depreciate(asset, '2025-12-31');
    // Custody of 2,000.00: 500.00 + 75.00 VAT spent, 1,000.00 returned.
    const matchOf = async (tx: string) => (await h.q<{ id: string }>('SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1', [tx]))[0]!.id, out = await co.bankLine('2025-03-01', '-2000.00');
    const custody = ok(await req('POST', '/custodies', { bank_transaction_id: out, purpose: 'site', recipient_user_id: co.holder.id })).custody.id as string;
    await co.journal('2025-03-01', [[a.custody, '2000.00', '0'], [a.bank, '0', '2000.00']], { source_type: 'custody_funding', source_id: await matchOf(out) });
    const spent = await co.doc('expense', '575.00', '2025-03-10'); ok(await co.review(spent, '2025-03-10', '500.00', '75.00', 'fully_recoverable', '75.00'), 200);
    const allocation = ok(await req('POST', `/custodies/${custody}/documents`, { document_id: spent, amount: '575.00' })).allocations.find((x: { document_id: string }) => x.document_id === spent).id;
    await co.journal('2025-03-10', [[a.expense, '500.00', '0'], [a.vatIn, '75.00', '0'], [a.custody, '0', '575.00']], { source_type: 'custody_allocation', source_id: allocation });
    const back = await co.bankLine('2025-03-20', '1000.00'); ok(await req('POST', `/custodies/${custody}/returns`, { bank_transaction_id: back }));
    await co.journal('2025-03-20', [[a.bank, '1000.00', '0'], [a.custody, '0', '1000.00']], { source_type: 'custody_return', source_id: await matchOf(back) });
    // Invoice 1,000.00 + 150.00, credit note 200.00 + 30.00 in the same quarter.
    for (const [key, account] of [['receivable', a.ar], ['payable', a.ap], ['sales_revenue', a.revenue], ['purchase_expense', a.expense]] as const) ok(await co.map(key, account), 200);
    const draft = ok(await req('POST', '/invoices', { direction: 'sales', counterparty_id: co.customer, issue_date: '2025-04-05', tax_point_date: '2025-04-05', lines: [{ description: 'Goods', quantity: '2', unit_price: '500.00', vat_rate: '15', vat_treatment: 'standard' }] })).invoice;
    const sent = ok(await req('POST', `/invoices/${draft.id}/submit`, { version: draft.version }), 200).invoice; ok(await req('POST', `/journals/${ok(await req('POST', `/invoices/${draft.id}/approve`, { version: sent.version }), 200).journal_id}/post`, {}), 200);
    const second = ok(await co.vatPeriod('2025-04-01', '2025-06-30')).id as string; // a credit note needs the tax period of its date
    const credit = ok(await req('POST', `/invoices/${draft.id}/adjustments`, { adjustment_type: 'credit', external_number: 'CN-1', adjustment_date: '2025-04-20', reason: 'return', lines: [{ description: 'Goods', vat_treatment: 'standard', vat_rate: '15', net_amount: '200.00' }] })).adjustment;
    ok(await req('POST', `/journals/${ok(await req('POST', `/invoice-adjustments/${credit.id}/approve`, { version: credit.version }), 200).journal_id}/post`, {}), 200);

    for (const [quarter, [from, to]] of [['2025-01-01', '2025-03-31'], ['2025-04-01', '2025-06-30'], ['2025-07-01', '2025-09-30'], ['2025-10-01', '2025-12-31']].entries()) {
      if (quarter !== 1) ok(await co.fileVat(from!, to!), 200);
      else {
        ok(await req('POST', `/vat-periods/${second}/close`, {}), 200); const filing = ok(await req('POST', '/vat-returns', { vat_period_id: second }));
        const approved = ok(await req('POST', `/vat-returns/${filing.id}/approve`, { version: filing.version }), 200); ok(await req('POST', `/vat-returns/${filing.id}/file`, { version: approved.version, filing_reference: 'REF-1' }), 200);
      }
      for (const month of [1, 2, 3]) ok(await co.closeMonth(`2025-${String(quarter * 3 + month).padStart(2, '0')}-01`), 200);
    }
    ok(await req('POST', `/tax-working-papers/${co.fy}`, {}));
    for (const step of ['reconcile', 'submit-review', 'review', 'approve']) ok(await req('POST', `/tax-working-papers/${co.fy}/${step}`, { version: ok(await req('GET', `/tax-working-papers/${co.fy}`), 200).workpaper.version }), 200);
    ok(await req('POST', `/annual-closing/${co.fy}/package`, {})); ok(await req('POST', `/fiscal-years/${co.fy}/close`, { reason: 'annual close' }), 200);
    ok(await req('POST', `/fiscal-years/${co.fy}/carryforward`, { retained_earnings_account_id: a.retained })); ok(await req('POST', `/opening-balances/${next}/submit-review`, {}), 200); await acceptAllIncomplete({ req }, next); ok(await req('POST', `/opening-balances/${next}/approve`, {}), 200);
    // Bank 100,000 - 4,000 - 2,000 + 1,000. Input VAT 1,800 + 75. Output VAT 150 - 30. Depreciation 11 x 200. Loss: 800 - 500 - 4,000 - 2,200.
    const kept = { BANK: '95000.00', CUST: '425.00', AR: '920.00', VATIN: '1875.00', EQUIP: '12000.00', ACCDEP: '-2200.00', AP: '-13800.00', VATOUT: '-120.00', CAP: '-100000.00' };
    const common = { totalAssets: '108020.00', receivable: '920.00', payable: '13800.00' };
    return { co, checkpoints: [
      { at: '2025-12-31', fiscalYear: co.fy, balances: { ...kept, REV: '-800.00', EXP: '500.00', PR1: '4000.00', DEP: '2200.00' }, profit: '-5900.00', ...common },
      { at: '2026-01-31', fiscalYear: next, balances: { ...kept, RE: '5900.00' }, profit: '0.00', ...common },
    ] };
  },
};

export const SCENARIOS: Scenario[] = [tradingQuarter, fullYear];
