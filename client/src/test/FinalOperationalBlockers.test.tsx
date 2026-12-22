import { render as renderBare } from '@testing-library/react';
import { fireEvent, render, screen, waitFor, within } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../i18n';
import i18n from '../i18n';
import en from '../i18n/locales/en';
import ar from '../i18n/locales/ar';
import { MantineProvider } from '@mantine/core';
import { VatReturnPanel } from '../components/VatReturnPanel';
import { VatAdjustments } from '../components/VatAdjustments';
import { BankJournalUncertainties } from '../components/BankJournalUncertainties';
import { CustodyPanel } from '../components/CustodyPanel';
import { Obligations } from '../components/Obligations';
import { classifyBankTransactions, settlementSharing, settlementSiblings } from '../components/obligationSettlementLogic';
import { Accounting } from '../components/Accounting';
import { localizeJournalDescription, sourceTypeLabel } from '../labels/generatedText';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sent = (mock: ReturnType<typeof vi.fn>, url: string) => mock.mock.calls.filter((call) => call[0] === url && (call[1] as RequestInit | undefined)?.method && (call[1] as RequestInit).method !== 'GET').map((call) => JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>);
beforeEach(async () => { await i18n.changeLanguage('en'); vi.restoreAllMocks(); });

describe('VAT return: external filing record', () => {
  const totals = { output_vat: 150, input_vat: 60, recoverable_input_vat: 45, net_vat: 90, final_output_vat: 165, final_recoverable_input_vat: 60, final_net_vat: 105 };
  const base = { id: 'r1', vat_period_id: 'p1', status: 'approved', version: 3, snapshot_json: { totals }, approved_at: '2026-04-02T00:00:00Z', filed_at: null, filing_reference: null, filing_note: null };
  const props = { periodId: 'p1', onUnauthorized: vi.fn(), onChanged: vi.fn() };

  it('requires reference, date and an explicit confirmation before recording a filing', async () => {
    let filed = false;
    const mock = vi.fn(async (url: string) => {
      if (url === '/api/vat-returns/r1/file') { filed = true; return json({}); }
      return json([filed ? { ...base, status: 'filed', version: 4, filed_at: '2026-04-20T00:00:00Z', filing_reference: 'ZX-1', filing_note: 'Filed on 2026-04-18 — Drawer 2' } : base]);
    });
    vi.stubGlobal('fetch', mock);
    render(<VatReturnPanel {...props} canClose />);
    fireEvent.click(await screen.findByRole('button', { name: 'Record external filing' }));
    const dialog = screen.getByRole('dialog');
    // Adjusted output less adjusted input equals the net shown beside them.
    for (const figure of ['165.00', '60.00', '105.00']) expect(within(dialog).getByText(figure)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Filing reference'), { target: { value: ' ZX-1 ' } });
    const date = within(dialog).getByLabelText('Date filed with the authority');
    fireEvent.change(date, { target: { value: '2026-04-18' } }); fireEvent.blur(date);
    fireEvent.change(within(dialog).getByLabelText(/filing receipt kept/), { target: { value: 'Drawer 2' } });
    fireEvent.submit(dialog.querySelector('form')!);
    expect(sent(mock, '/api/vat-returns/r1/file')).toEqual([]);
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.submit(dialog.querySelector('form')!);
    expect(await screen.findByText('Filing recorded')).toBeInTheDocument();
    expect(sent(mock, '/api/vat-returns/r1/file')).toEqual([{ version: 3, filing_reference: 'ZX-1', filing_note: 'Filed on 2026-04-18 — Drawer 2' }]);
    expect(screen.queryByRole('button', { name: 'Record external filing' })).not.toBeInTheDocument();
  });

  it('never prepares, approves or files on its own and hides the actions without vat.close', async () => {
    const mock = vi.fn(async () => json([])); vi.stubGlobal('fetch', mock);
    const { unmount } = render(<VatReturnPanel {...props} canClose={false} />);
    expect(await screen.findByText('Not prepared')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    unmount();
    render(<VatReturnPanel {...props} canClose />);
    expect(await screen.findByRole('button', { name: 'Prepare return' })).toBeInTheDocument();
    expect(mock.mock.calls.every((call) => !(call as unknown[])[1] || !((call as unknown[])[1] as RequestInit).method)).toBe(true);
  });

  it('explains a stale version and reloads', async () => {
    const mock = vi.fn(async (url: string) => (url.endsWith('/approve') ? json({ error: 'VAT return was modified', code: 'VAT_RETURN_VERSION_CONFLICT' }, 409) : json([{ ...base, status: 'draft', snapshot_json: null }])));
    vi.stubGlobal('fetch', mock);
    render(<VatReturnPanel {...props} canClose />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve return figures' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve return figures' }));
    expect(await screen.findByText(/Someone else changed this return/)).toBeInTheDocument();
  });
});

describe('VAT adjustments', () => {
  const periods = [{ id: 'p1', period_start: '2026-01-01', period_end: '2026-03-31', status: 'closed' as const }, { id: 'p2', period_start: '2026-04-01', period_end: '2026-06-30', status: 'open' as const }];
  const target = { review_id: 'rev1', original_filename: 'late.pdf', document_type: 'purchase' as const };
  const props = { periodId: 'p1', periods, pending: 0, onTargetDone: vi.fn(), onUnauthorized: vi.fn(), onChanged: vi.fn() };

  it('creates a signed adjustment reported in an open period', async () => {
    const mock = vi.fn(async () => json([])); vi.stubGlobal('fetch', mock);
    render(<VatAdjustments {...props} canReview target={target} />);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/creates no journal/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Taxable amount change'), { target: { value: '-100' } });
    fireEvent.change(within(dialog).getByLabelText('VAT change'), { target: { value: '-15.005' } });
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'Supplier credit' } });
    fireEvent.submit(dialog.querySelector('form')!);
    expect(within(dialog).getByText(/at most two decimals/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('VAT change'), { target: { value: '-15' } });
    fireEvent.change(within(dialog).getByLabelText('Recoverable VAT change'), { target: { value: '-15' } });
    fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() => expect(sent(mock as never, '/api/vat-adjustments')).toEqual([{ adjustment_type: 'amount_correction', reason: 'Supplier credit', taxable_amount_delta: '-100', vat_amount_delta: '-15', recoverable_vat_amount_delta: '-15', document_vat_review_id: 'rev1', original_vat_period_id: 'p1', adjustment_vat_period_id: 'p2' }]));
  });

  it('offers review then apply with the current version, and no actions without vat.review', async () => {
    const row = { id: 'a1', original_vat_period_id: 'p1', adjustment_vat_period_id: 'p2', adjustment_type: 'credit_note', reason: 'x', taxable_amount_delta: '-100.00', vat_amount_delta: '-15.00', recoverable_vat_amount_delta: '0.00', status: 'draft', version: 1, tax_date: '2026-02-01', document_type: 'sale', original_filename: 'sale.pdf', adjustment_period_status: 'open' };
    let current: Record<string, unknown> = row;
    const mock = vi.fn(async (url: string) => { if (url.endsWith('/review')) current = { ...row, status: 'reviewed', version: 2 }; if (url.endsWith('/apply')) current = { ...row, status: 'applied', version: 3 }; return json([current]); });
    vi.stubGlobal('fetch', mock);
    const { unmount } = render(<VatAdjustments {...props} canReview target={null} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Applied')).toBeInTheDocument();
    expect(sent(mock, '/api/vat-adjustments/a1/review')).toEqual([{ version: 1 }]); expect(sent(mock, '/api/vat-adjustments/a1/apply')).toEqual([{ version: 2 }]);
    unmount(); current = row;
    render(<VatAdjustments {...props} canReview={false} target={null} />);
    await screen.findByText('Draft'); expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('Bank journals to resolve', () => {
  const row = { bank_account_id: 'b1', bank_account_name: 'Main bank', journal_line_id: 'l1', journal_entry_id: 'j1', accounting_date: '2026-05-01', reference: null, description: 'Manual entry', debit: '0.00', credit: '50.00' };
  it('stays hidden when nothing is open and records evidence otherwise', async () => {
    let open = true;
    const mock = vi.fn(async (url: string) => { if (url.endsWith('/clear')) { open = false; return json({}, 201); } return json({ uncertainties: open ? [row] : [] }); });
    vi.stubGlobal('fetch', mock);
    render(<BankJournalUncertainties canClear onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Record resolution' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Evidence reference/), { target: { value: 'Statement May' } });
    fireEvent.change(within(dialog).getByLabelText(/What did you check/), { target: { value: 'Fee shown once on the statement' } });
    fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() => expect(screen.queryByText(/Bank journals to resolve/)).not.toBeInTheDocument());
    expect(sent(mock, '/api/accounting/bank-journal-uncertainties/l1/clear')).toEqual([{ bank_account_id: 'b1', evidence_reference: 'Statement May', rationale: 'Fee shown once on the statement' }]);
  });
  it('explains the separation-of-duties refusal and keeps the form open', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/clear') ? json({ code: 'ACCOUNTING_UNCERTAINTY_SELF_REVIEW' }, 409) : json({ uncertainties: [row] }))));
    render(<BankJournalUncertainties canClear onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Record resolution' }));
    fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);
    expect(await within(screen.getByRole('dialog')).findByText(/prepared or posted/)).toBeInTheDocument();
  });
  it('shows a read-only list without the posting permission', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ uncertainties: [row] })));
    render(<BankJournalUncertainties canClear={false} onUnauthorized={vi.fn()} />);
    await screen.findByText('Main bank'); expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('Custody return correction', () => {
  const custody = { custody: { id: 'c1', status: 'open', purpose: 'Site', recipient_user_id: null }, funding_transaction: { transaction_date: '2026-02-01', currency_code: 'SAR' }, funded_amount: '100.00', allocated_amount: '0.00', returned_amount: '40.00', remaining_amount: '60.00', derived_status: 'partially_settled', allocations: [], returns: [{ bank_transaction_id: 't9', amount: '40.00', transaction_date: '2026-02-05', description: 'Refund', bank_reference: null }] };
  it('needs a reason, sends it and localizes a permission refusal', async () => {
    const mock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return json({ error: 'x', code: 'CUSTODY_RETURN_REVERSAL_FORBIDDEN' }, 403);
      if (url === '/api/custodies') return json({ custodies: [custody] });
      if (url === '/api/bank-transactions') return json({ transactions: [] });
      if (url === '/api/custody/recipients') return json({ recipients: [] });
      return json({ mapping: { account_id: 'a', code: '1', name: 'n', valid: true }, can_edit: false, accounts: [], documents: [] });
    });
    vi.stubGlobal('fetch', mock);
    render(<MantineProvider><CustodyPanel canView canManage canClose={false} onUnauthorized={vi.fn()} /></MantineProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Remove return' })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'Wrong transfer' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove return' }));
    expect(await within(dialog).findByText(/permission to reverse journals/)).toBeInTheDocument();
    expect(sent(mock, '/api/custodies/c1/returns/t9')).toEqual([{ reason: 'Wrong transfer' }]);
  });
});

describe('One bank transaction for several obligations', () => {
  const ob = (id: string, remaining: string, over: Record<string, unknown> = {}) => ({ id, direction: 'payable', counterparty_id: 'c1', counterparty_name: 'Gulf', source_type: 'manual', original_amount: remaining, settled_amount: '0.00', remaining_amount: remaining, recognized_on: '2026-03-01', due_on: null, verification_status: 'confirmed', state: 'open', is_overdue: false, is_cancelled: false, document_id: null, source_note: `Bill ${id}`, version: 1, settlement_history: [] as Array<{ id: string; bank_transaction_id: string; amount: string }>, ...over });
  const tx = (id: string, amount: string) => ({ id, transaction_date: '2026-03-10', description: id, bank_reference: null, amount, reconciliation_status: 'unmatched' });

  it('classifies only transactions the same party can absorb in full', () => {
    const list = [ob('o1', '100.00'), ob('o2', '50.00'), ob('o3', '500.00', { counterparty_id: 'other' }), ob('o4', '9.00', { direction: 'receivable' }), ob('o5', '20.00', { settlement_history: [{ id: 's', bank_transaction_id: 'part', amount: '30.00' }] })];
    expect(settlementSiblings(list[0]!, list).map((o) => o.id)).toEqual(['o2', 'o5']);
    const result = classifyBankTransactions([tx('fits', '-100.00'), tx('shared', '-150.00'), tx('toobig', '-170.01'), tx('part', '-130.00'), tx('in', '150.00')], { direction: 'payable', remainingAmount: '100.00', usedTransactionIds: new Set(['part']), sharing: settlementSharing(list[0]!, list) });
    expect(result.eligible.map((x) => x.id)).toEqual(['fits']);
    expect(result.shared.map((x) => [x.transaction.id, x.available])).toEqual([['shared', '150.00'], ['part', '100.00']]);
    expect(result.ineligible.map((x) => [x.transaction.id, x.reason])).toEqual([['toobig', 'exceedsOutstanding'], ['in', 'wrongDirection']]);
  });

  it('posts one atomic allocation only when nothing is left to allocate', async () => {
    const id1 = '11111111-1111-4111-8111-111111111111', id2 = '22222222-2222-4222-8222-222222222222';
    window.history.replaceState(null, '', `/?page=obligations&obligationId=${id1}&settle=1`);
    const mock = vi.fn(async (url: string) => {
      if (url === '/api/obligations') return json({ obligations: [ob(id1, '100.00'), ob(id2, '80.00')], eligible_documents: [], summary: { open_receivables: '0', open_payables: '180.00', unconfirmed_receivables: '0', unconfirmed_payables: '0', unconfirmed_count: 0, partially_settled_count: 0, overdue_count: 0 } });
      if (url === '/api/counterparties') return json({ counterparties: [{ id: 'c1', name: 'Gulf', type: 'supplier', is_active: true, version: 1 }] });
      if (url === '/api/bank-transactions') return json({ transactions: [tx('t1', '-150.00')] });
      return json({ settlements: [] }, 201);
    });
    vi.stubGlobal('fetch', mock);
    render(<Obligations canView canCreateSettlement onUnauthorized={vi.fn()} />);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 't1' } });
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(within(dialog).getAllByRole('checkbox')[1]!);
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent(mock, '/api/obligations/bank-settlements')).toEqual([{ bank_transaction_id: 't1', allocations: [{ obligation_id: id1, amount: '100.00' }, { obligation_id: id2, amount: '50.00' }], note: null }]));
  });
});

describe('Bank transaction named on a manual journal line', () => {
  const journal = { id: '22222222-2222-4222-8222-222222222222', fiscal_year_id: 'fy', accounting_date: '2025-04-20', description: 'VAT payment', reference: null, entry_type: 'standard', status: 'draft', version: 4 };
  const line = (id: string, account_id: string, debit: string, credit: string, sequence: number) => ({ id, company_id: 'c', journal_entry_id: journal.id, account_id, debit, credit, memo: null, sequence });
  const open = async (rows: unknown[], over: Record<string, unknown> = {}) => {
    window.history.replaceState(null, '', '/?page=accounting');
    const mock = vi.fn(async (url: string) => {
      if (url === '/api/accounts') return json({ accounts: [{ id: 'vat', code: '2200', name: 'Output VAT', account_type: 'liability', parent_account_id: null, is_active: true }, { id: 'bank', code: '1010', name: 'Bank', account_type: 'asset', parent_account_id: null, is_active: true }] });
      if (url === '/api/fiscal-years') return json({ fiscalYears: [{ id: 'fy', name: '2025', start_date: '2025-01-01', end_date: '2025-12-31' }] });
      if (url === '/api/journals') return json({ journals: [{ ...journal, ...over }] });
      if (url === '/api/accounting/operational-sources') return json({ sources: [] });
      if (url === '/api/bank-ledger-links') return json([{ bank_account_id: 'b1', account_id: 'bank', valid_from: '2025-01-01', valid_to: null }]);
      if (url === '/api/bank-classifications?from=2025-04-20&to=2025-04-20') return json({ transactions: rows });
      if (url === `/api/journals/${journal.id}/lines`) return json({ lines: [] });
      if (url === `/api/journals/${journal.id}`) return json({ ...journal, ...over, lines: [line('l1', 'vat', '3450.00', '0.00', 1), line('l2', 'bank', '0.00', '3450.00', 2)] });
      return json({}, 404);
    });
    vi.stubGlobal('fetch', mock);
    renderBare(<Accounting canView canCreateChart={false} canEditChart={false} canCreateJournal canEditJournal canPost onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Journals' }));
    fireEvent.click(await screen.findByRole('button', { name: /VAT payment/ }));
    return mock;
  };
  const row = (id: string, amount: string, more = {}) => ({ id, bank_account_id: 'b1', transaction_date: '2025-04-20', amount, description: id, unresolved: true, ...more });

  it('offers only open rows of the same bank account and direction, and saves the link', async () => {
    const mock = await open([row('pay', '-3450.00'), row('receipt', '3450.00'), row('used', '-3450.00', { unresolved: false }), row('other', '-3450.00', { bank_account_id: 'b2' })]);
    const select = await screen.findByLabelText('Matching bank transaction');
    expect(screen.getAllByLabelText('Matching bank transaction')).toHaveLength(1);
    expect(within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'pay']);
    fireEvent.change(select, { target: { value: 'pay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent(mock, `/api/journals/${journal.id}/lines`)).toHaveLength(1));
    expect(sent(mock, `/api/journals/${journal.id}/lines`)[0]!['lines']).toEqual([
      { account_id: 'vat', debit: '3450.00', credit: '0.00', memo: null },
      { account_id: 'bank', bank_transaction_id: 'pay', debit: '0.00', credit: '3450.00', memo: null }]);
  });

  it('is not offered on journals generated from a source', async () => {
    const mock = await open([row('pay', '-3450.00')], { source_type: 'obligation_settlement' });
    await screen.findByRole('button', { name: 'Post journal' });
    expect(screen.queryByLabelText('Matching bank transaction')).not.toBeInTheDocument();
    expect(mock.mock.calls.some(([url]) => url === '/api/bank-ledger-links')).toBe(false);
  });
});

describe('Wording', () => {
  it('names operational source types in Arabic', () => {
    expect(sourceTypeLabel('obligation_settlement', 'ar')).toBe('تسوية ذمة');
    expect(sourceTypeLabel('obligation_settlement', 'en')).toBe('Obligation settlement');
  });
  it('has the monthly close message and the new error texts in both languages', () => {
    const codes = ['VAT_PERIOD_RETURN_APPROVED', 'VAT_RETURN_PERIOD_NOT_CLOSED', 'VAT_RETURN_EXISTS', 'VAT_RETURN_STATE_CONFLICT', 'VAT_RETURN_VERSION_CONFLICT', 'VAT_ADJUSTMENT_PERIOD_CLOSED', 'VAT_ADJUSTMENT_ORIGINAL_NOT_CLOSED', 'VAT_ADJUSTMENT_VERSION_CONFLICT', 'VAT_ADJUSTMENT_STATE_CONFLICT', 'VAT_ADJUSTMENT_RECOVERABLE_BOUNDS', 'VAT_ADJUSTMENT_REVIEW_REQUIRED', 'VAT_ADJUSTMENT_SALE_RECOVERABLE', 'ACCOUNTING_UNCERTAINTY_INVALID', 'ACCOUNTING_UNCERTAINTY_NOT_OPEN', 'ACCOUNTING_UNCERTAINTY_SELF_REVIEW', 'ACCOUNTING_UNCERTAINTY_CONFLICT', 'OBLIGATION_SETTLEMENT_COUNTERPARTY_MISMATCH'];
    for (const locale of [en, ar] as unknown as Array<{ monthlyClose: Record<string, unknown>; errors: Record<string, unknown> }>) {
      expect(typeof locale.monthlyClose.selectSpecificPeriod).toBe('string');
      for (const code of codes) expect(typeof locale.errors[code], code).toBe('string');
    }
  });
  it('localizes the remaining generated journal descriptions, including nested reversals', () => {
    expect(localizeJournalDescription('Asset depreciation: Van', 'ar')).toContain('إهلاك أصل');
    expect(localizeJournalDescription('Reversal of journal: Custody return: Site', 'ar')).toMatch(/^عكس قيد: .*مرتجع عهدة/);
    expect(localizeJournalDescription('Document settlement: x', 'en')).toBe('Document settlement: x');
  });
});
