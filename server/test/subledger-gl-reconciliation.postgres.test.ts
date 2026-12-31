import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001 / G-07: receivables and payables register against the ledger, per control account, with what explains the difference. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('receivables and payables against the ledger (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  it('agrees when every item is posted, and names every reason when it does not', async () => {
    const co = await vatCompany(h, 'sl-a'), { a } = co; await co.workAs('finance_manager');
    const load = async (date = '2025-12-31') => ok(await co.req('GET', `/subledger-reconciliation?as_of_date=${date}`), 200);
    const bought = await co.purchase(1000, '2025-02-10'), sold = await co.sale(2000, '2025-03-05');
    let r = await load();
    expect(r.payable).toMatchObject({ ledger_balance: '1150.00', register_balance: '1150.00', difference: '0.00' }); expect(r.receivable).toMatchObject({ ledger_balance: '2300.00', register_balance: '2300.00', difference: '0.00' });
    expect((await load('2025-02-28')).receivable).toMatchObject({ ledger_balance: '0.00', register_balance: '0.00' });
    expect((await co.yearFindings()).warning('payable_subledger_difference')).toBeUndefined();

    // A settlement without its entry: the register falls, the ledger does not.
    const line = await co.bankLine('2025-04-01', '-400.00');
    ok(await co.req('POST', `/bank-transactions/${line}/match`, { document_id: bought.id }));
    ok(await co.req('POST', `/documents/${bought.id}/settlements`, { bank_transaction_id: line, amount: '400.00' }));
    r = await load();
    expect(r.payable).toMatchObject({ ledger_balance: '1150.00', register_balance: '750.00', difference: '400.00' });
    expect(r.payable.accounts[0]).toMatchObject({ account: { code: 'AP' }, explained: { manual_entries: '0.00', unposted_recognitions: '0.00', unposted_settlements: '400.00', unexplained: '0.00' }, items_total: 1 });

    // A manual entry on the control account, and a confirmed item without an entry.
    await co.journal('2025-05-01', [[a.expense, '70.00', '0'], [a.ap, '0', '70.00']]);
    const extra = await co.doc('purchase', '115.00', '2025-05-10'); await co.review(extra, '2025-05-10', '100.00', '15.00', 'fully_recoverable', '15.00'); await co.obligation(extra, '115.00', '2025-05-10');
    r = await load();
    expect(r.payable.accounts[0].explained).toEqual({ manual_entries: '70.00', unposted_recognitions: '-115.00', unposted_settlements: '400.00', unexplained: '0.00' });
    expect(r.payable.accounts[0].items.map((i: { type: string }) => i.type).sort()).toEqual(['manual_entry', 'unposted_recognition', 'unposted_settlement']);

    // The difference is a visible notice at year close, never a blocker.
    const findings = await co.yearFindings(); expect(findings.warning('payable_subledger_difference')).toBeTruthy(); expect(findings.codes).not.toContain('payable_subledger_difference'); expect(findings.warning('receivable_subledger_difference')).toBeUndefined();
    expect(sold.total).toBe('2300.00');
  });

  it('needs both permissions, reads one company only and refuses a wrong date', async () => {
    const co = await vatCompany(h, 'sl-b'); await co.purchase(1000, '2025-02-10');
    const other = await vatCompany(h, 'sl-c'); expect(ok(await other.req('GET', '/subledger-reconciliation?as_of_date=2025-12-31'), 200).payable).toMatchObject({ ledger_balance: '0.00', register_balance: '0.00', accounts: [] });
    for (const caps of [['obligation.view'], ['accounting.view']]) { const u = await h.user(`sl-${caps[0]!.slice(0, 3)}`); await h.member(co.id, u.id, caps); await u.client.login(); expect((await u.client.req('GET', '/subledger-reconciliation')).status).toBe(403); }
    const both = await h.user('sl-both'); await h.member(co.id, both.id, ['obligation.view', 'accounting.view']); await both.client.login();
    expect(ok(await both.client.req('GET', '/subledger-reconciliation?as_of_date=2025-12-31'), 200).payable.register_balance).toBe('1150.00');
    expect((await co.req('GET', '/subledger-reconciliation?as_of_date=2025-02-30')).status).toBe(400);
  });
});
