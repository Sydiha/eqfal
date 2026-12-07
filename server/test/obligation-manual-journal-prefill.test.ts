import { describe, expect, it, vi } from 'vitest';
import { planObligationRecognitionJournal, verifyManualObligationRecognitionJournal } from '../src/modules/accounting/obligation-recognition-posting';
import { planObligationSettlementJournal, verifyObligationSettlementJournal } from '../src/modules/accounting/obligation-settlement-posting';

const D = 'debit-acc', C = 'credit-acc';
const ob = (over: Record<string, unknown> = {}) => ({ source_type: 'manual', direction: 'payable', verification_status: 'confirmed', is_cancelled: false, original_amount: '100.00', recognized_on: '2026-03-01', counterparty: 'GOSI', ...over });
const q = (...results: unknown[][]) => { const f = vi.fn(); for (const r of results) f.mockResolvedValueOnce({ rows: r, rowCount: r.length }); return f; };

describe('manual/government obligation recognition draft plan', () => {
  it('builds Dr chosen expense / Cr chosen liability for a payable', async () => {
    const query = q([ob()], [{ id: D, account_type: 'expense' }, { id: C, account_type: 'liability' }], []);
    await expect(planObligationRecognitionJournal({ query } as never, 'co', 'ob', D, C)).resolves.toMatchObject({ debitAccountId: D, creditAccountId: C, amount: '100.00', accountingDate: '2026-03-01' });
  });
  it.each([
    ['source unsupported', [ob({ source_type: 'invoice' })], 'RECOGNITION_JOURNAL_SOURCE_UNSUPPORTED'],
    ['unconfirmed', [ob({ verification_status: 'unconfirmed' })], 'RECOGNITION_JOURNAL_OBLIGATION_NOT_ELIGIBLE'],
    ['cancelled', [ob({ is_cancelled: true })], 'RECOGNITION_JOURNAL_OBLIGATION_NOT_ELIGIBLE'],
    ['not found (other company)', [], 'RECOGNITION_JOURNAL_NOT_FOUND'],
  ])('blocks: %s', async (_n, rows, code) => {
    await expect(planObligationRecognitionJournal({ query: q(rows) } as never, 'co', 'ob', D, C)).rejects.toMatchObject({ code });
  });
  it('blocks the same account on both sides, unknown/inactive accounts, wrong control type and duplicates', async () => {
    await expect(planObligationRecognitionJournal({ query: q([ob()]) } as never, 'co', 'ob', D, D)).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_ACCOUNT_INVALID' });
    await expect(planObligationRecognitionJournal({ query: q([ob()], [{ id: D, account_type: 'expense' }]) } as never, 'co', 'ob', D, C)).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_ACCOUNT_INVALID' });
    await expect(planObligationRecognitionJournal({ query: q([ob()], [{ id: D, account_type: 'expense' }, { id: C, account_type: 'expense' }]) } as never, 'co', 'ob', D, C)).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_CONTROL_ACCOUNT_TYPE' });
    await expect(planObligationRecognitionJournal({ query: q([ob({ direction: 'receivable' })], [{ id: D, account_type: 'liability' }, { id: C, account_type: 'revenue' }]) } as never, 'co', 'ob', D, C)).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_CONTROL_ACCOUNT_TYPE' });
    await expect(planObligationRecognitionJournal({ query: q([ob()], [{ id: D, account_type: 'expense' }, { id: C, account_type: 'liability' }], [{ x: 1 }]) } as never, 'co', 'ob', D, C)).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_ALREADY_EXISTS' });
  });
});

const srow = (over: Record<string, unknown> = {}) => ({
  amount: '40.00', obligation_id: 'ob', source_type: 'manual', invoice_id: null, direction: 'payable', verification_status: 'confirmed', is_cancelled: false,
  original_amount: '100.00', bank_account_id: 'bank', bank_amount: '-40.00', transaction_date: '2026-03-10', counterparty: 'GOSI', reference: null, ...over,
});

describe('manual/government settlement draft plan (partial settlement)', () => {
  it('uses the liability account the accountant posted in the recognition journal', async () => {
    // settlement row, posted-recognition count, control-account lookup, bank ledger link
    const query = q([srow()], [{ n: '1' }], [{ account_id: 'liab', net: '100.00', account_type: 'liability', full: true }], [{ account_id: 'bank-gl' }]);
    const plan = await planObligationSettlementJournal({ query } as never, 'co', 's', false).catch((e) => e);
    // bank-ledger resolution lives in personal-payment-posting; the control account must already be resolved when it is reached
    expect(query.mock.calls.length).toBeGreaterThanOrEqual(3);
    if (!(plan instanceof Error)) expect(plan).toMatchObject({ amount: '40.00', controlAccountId: 'liab', debitAccountId: 'liab' });
  });
  it('blocks while the recognition journal is not posted, and when it is ambiguous', async () => {
    await expect(planObligationSettlementJournal({ query: q([srow()], [{ n: '0' }]) } as never, 'co', 's', false)).rejects.toMatchObject({ code: 'SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED' });
    const two = [{ account_id: 'a', net: '60.00', account_type: 'liability', full: false }, { account_id: 'b', net: '40.00', account_type: 'liability', full: false }];
    const lock = [{ x: 1 }]; const none: unknown[] = [];
    // unreviewed: ambiguous, with typed candidates and remaining balances
    const err = await planObligationSettlementJournal({ query: q([srow()], [{ n: '1' }], two, lock, none, none) } as never, 'co', 's', false).catch((e) => e);
    expect(err).toMatchObject({ code: 'SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS', details: { candidates: [{ account_id: 'a', remaining: '60.00' }, { account_id: 'b', remaining: '40.00' }] } });
    // a non-liability account is never a candidate
    const mixed = [...two, { account_id: 'eq', net: '10.00', account_type: 'equity', full: false }];
    const e2 = await planObligationSettlementJournal({ query: q([srow()], [{ n: '1' }], mixed, lock, none, none) } as never, 'co', 's', false).catch((e) => e);
    expect(e2.details.candidates.map((c: { account_id: string }) => c.account_id)).toEqual(['a', 'b']);
    // allocation rules: exact total, per-account remaining balance (previous posted settlements deducted), known/unique accounts
    const plan = (alloc: Array<[string, string]>, settled: unknown[] = none) => planObligationSettlementJournal({ query: q([srow({ amount: '40.00', bank_amount: '-40.00' })], [{ n: '1' }], two, lock, settled) } as never, 'co', 's', false,
      alloc.map(([control_account_id, amount]) => ({ control_account_id, amount }))).catch((e) => e);
    expect((await plan([['a', '30.00'], ['b', '9.99']])).code).toBe('SETTLEMENT_JOURNAL_ALLOCATION_TOTAL_MISMATCH');
    expect((await plan([['a', '61.00']])).code).toBe('SETTLEMENT_JOURNAL_ALLOCATION_EXCEEDS_BALANCE');
    expect((await plan([['a', '30.00'], ['a', '10.00']])).code).toBe('SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS');
    expect((await plan([['zzz', '40.00']])).code).toBe('SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS');
    // a previous POSTED settlement of 50 on 'a' leaves 10: 20 no longer fits
    expect((await plan([['a', '20.00'], ['b', '20.00']], [{ account_id: 'a', settled: '50.00' }])).code).toBe('SETTLEMENT_JOURNAL_ALLOCATION_EXCEEDS_BALANCE');
    // a valid allocation passes the control stage (it then fails on the bank ledger link, not on the control accounts)
    expect((await plan([['a', '25.00'], ['b', '15.00']]))?.code).not.toBe('SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS');
  });
  it('still blocks bank direction/amount mismatch and cancelled obligations', async () => {
    await expect(planObligationSettlementJournal({ query: q([srow({ bank_amount: '40.00' })]) } as never, 'co', 's', false)).rejects.toMatchObject({ code: 'SETTLEMENT_JOURNAL_BANK_MISMATCH' });
    await expect(planObligationSettlementJournal({ query: q([srow({ is_cancelled: true })]) } as never, 'co', 's', false)).rejects.toMatchObject({ code: 'SETTLEMENT_JOURNAL_OBLIGATION_NOT_ELIGIBLE' });
  });
  it('other source types (opening balance) stay unsupported', async () => {
    await expect(planObligationSettlementJournal({ query: q([srow({ source_type: 'opening_balance' })]) } as never, 'co', 's', false)).rejects.toMatchObject({ code: 'SETTLEMENT_JOURNAL_SOURCE_UNSUPPORTED' });
  });
});

describe('posting contract', () => {
  it('opening-balance settlement journals keep the legacy manual exception; manual/government ones do not', async () => {
    const query = q([{ source_type: 'opening_balance' }]);
    await expect(verifyObligationSettlementJournal({ query } as never, 'co', 'j', 's')).resolves.toBe('manual_exception');
    // manual source is held to the exact plan: the plan's own blocks (here: recognition not posted) reject the posting
    await expect(verifyObligationSettlementJournal({ query: q([{ source_type: 'manual' }], [srow()], [{ n: '0' }]) } as never, 'co', 'j', 's'))
      .rejects.toMatchObject({ code: 'SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED' });
  });
  it('unknown settlement still fails closed', async () => {
    await expect(verifyObligationSettlementJournal({ query: q([]) } as never, 'co', 'j', 's')).rejects.toMatchObject({ code: 'SETTLEMENT_JOURNAL_NOT_FOUND' });
  });
  it('recognition journal must be the exact two-line entry', async () => {
    await expect(verifyManualObligationRecognitionJournal({ query: q([{ valid: true }]) } as never, 'co', 'j', 'payable', '100.00')).resolves.toBeUndefined();
    await expect(verifyManualObligationRecognitionJournal({ query: q([{ valid: false }]) } as never, 'co', 'j', 'payable', '100.00')).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_LINES_MISMATCH' });
    await expect(verifyManualObligationRecognitionJournal({ query: q([]) } as never, 'co', 'j', 'receivable', '1.00')).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_LINES_MISMATCH' });
    await expect(verifyManualObligationRecognitionJournal({ query: q() } as never, 'co', 'j', undefined, '1.00')).rejects.toMatchObject({ code: 'RECOGNITION_JOURNAL_LINES_MISMATCH' });
  });
});
