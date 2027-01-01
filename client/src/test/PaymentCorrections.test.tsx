import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import ar from '../i18n/locales/ar';
import en from '../i18n/locales/en';
import { PAYMENT_CORRECTION_ERROR_CODES } from '../i18n/locales/paymentCorrections';
import { CORRECTABLE_SOURCES, CorrectPostedSource } from '../components/CorrectPostedSource';
import { CounterpartyBalances } from '../components/CounterpartyBalances';
import { InvoiceNotes } from '../components/InvoiceNotes';
import { fireEvent, render, screen, waitFor, within } from './test-utils';

type Call = { url: string; body: Record<string, unknown> };
let calls: Call[];
const stub = (get: Record<string, object>, post: (call: Call) => [object, number] = () => [{}, 201]) => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return new Response(JSON.stringify(get[url] ?? {}), { status: 200 });
    const call = { url, body: JSON.parse(String(init.body)) }; calls.push(call); const [body, status] = post(call); return new Response(JSON.stringify(body), { status });
  }));
};
const ob = (over: object) => ({ id: 'x', direction: 'receivable' as const, counterparty_id: 'c1', counterparty_name: 'Najd Trading', source_type: 'manual', source_note: null, recognized_on: '2026-02-01', remaining_amount: '300.00', is_cancelled: false, verification_status: 'confirmed', ...over });
const all = ['obligation.view', 'obligation.create', 'obligation.confirm', 'obligation.settlement.create', 'obligation.settlement.remove', 'accounting.view', 'accounting.journal.post', 'accounting.journal.reverse', 'bank.view'];
const parties = [{ id: 'c1', name: 'Najd Trading', type: 'customer', is_active: true }, { id: 's1', name: 'Tahliya Supplies', type: 'supplier', is_active: true }];
const account = (id: string, type: string, extra: object = {}) => ({ id, code: id, name: id, name_ar: id, name_en: id, account_type: type, cash_role: 'non_cash', is_active: true, ...extra });
const accounts = [account('2310', 'liability'), account('1310', 'asset'), account('1100', 'asset', { cash_role: 'cash' })];
const base = { '/api/obligation-offsets': { offsets: [{ id: 'f1', counterparty_name: 'Najd Trading', amount: '50.00', offset_date: '2026-03-01', note: null, reversal_date: null }] }, '/api/posted-corrections': { corrections: [{ id: 'k1', source_type: 'obligation_settlement', amount: '75.00', original_date: '2026-01-10', reversal_date: '2026-02-01', reason: 'Wrong party', created_by_name: 'Sara' }] },
  '/api/bank-transactions': { transactions: [{ id: 't1', transaction_date: '2026-03-05', description: 'Transfer', bank_reference: null, amount: '500.00', reconciliation_status: 'unmatched' }, { id: 't2', transaction_date: '2026-03-06', description: 'Done', bank_reference: null, amount: '90.00', reconciliation_status: 'matched' }] }, '/api/accounts': { accounts } };
const show = (obligations: object[], capabilities = all) => { const onChanged = vi.fn(async () => undefined); render(<CounterpartyBalances obligations={obligations as never} counterparties={parties} capabilities={capabilities} onChanged={onChanged} onUnauthorized={vi.fn()} />); return onChanged; };
beforeEach(async () => { await i18n.changeLanguage('en'); vi.restoreAllMocks(); });

describe('Correction of a posted entry', () => {
  it('asks for a reason, offers a new record only for a recognition, and names the reversal date', async () => {
    stub({}, () => [{ reversal_date: '2026-04-01' }, 201]); const done = vi.fn();
    render(<CorrectPostedSource journalId="j1" sourceType="obligation" onCorrected={done} onUnauthorized={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Correct this entry' }));
    const confirm = screen.getByRole('button', { name: 'Post the reversal' }); expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.change(screen.getByLabelText('Reason'), { target: { value: ' Wrong amount ' } }); fireEvent.click(confirm);
    expect(await screen.findByRole('status')).toHaveTextContent('2026-04-01');
    expect(calls).toEqual([{ url: '/api/journals/j1/correct-source', body: { reason: 'Wrong amount', replace: false } }]);
    expect(done).not.toHaveBeenCalled(); fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' }).at(-1)!); expect(done).toHaveBeenCalledOnce();
  });
  it('explains a refusal in the language of the screen', async () => {
    await i18n.changeLanguage('ar'); stub({}, () => [{ error: 'x', code: 'CORRECTION_HAS_PAYMENTS' }, 409]);
    render(<CorrectPostedSource journalId="j1" sourceType="document_settlement" onCorrected={vi.fn()} onUnauthorized={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'تصحيح هذا القيد' })); expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.change(screen.getByLabelText('السبب'), { target: { value: 'خطأ' } }); fireEvent.click(screen.getByRole('button', { name: 'ترحيل القيد العكسي' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('توجد دفعات مرتبطة'); expect(calls[0]!.body).toEqual({ reason: 'خطأ' });
  });
  it('reverses a payroll run with a longer reason, explains it, and may prepare the month again', async () => {
    stub({}, () => [{ reversal_date: '2026-04-30' }, 201]);
    render(<CorrectPostedSource journalId="j1" sourceType="payroll" onCorrected={vi.fn()} onUnauthorized={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Correct this entry' })); expect(screen.getByText(/record the difference in a later run/)).toBeInTheDocument();
    const reason = screen.getByLabelText('Reason (at least 10 characters)'), confirm = screen.getByRole('button', { name: 'Post the reversal' });
    fireEvent.change(reason, { target: { value: 'Too short' } }); expect(confirm).toBeDisabled();
    fireEvent.change(reason, { target: { value: 'Wrong overtime' } }); expect(screen.getByRole('checkbox', { name: /Prepare the month again/ })).toBeChecked(); fireEvent.click(confirm);
    await screen.findByRole('status'); expect(calls[0]!.body).toEqual({ reason: 'Wrong overtime', replace: true });
  });
  it('covers the remaining posted sources, and leaves invoices and depreciation to their own corrections', () => {
    for (const source of CORRECTABLE_SOURCES) for (const l of [en, ar]) expect((l.paymentCorrections as Record<string, string>)[`source_${source}`], source).toBeTruthy();
    for (const source of ['personal_payment', 'personal_payment_reimbursement', 'payroll', 'payroll_settlement', 'asset_disposal', 'vat_correction']) expect(CORRECTABLE_SOURCES).toContain(source);
    for (const source of ['invoice', 'asset_depreciation']) expect(CORRECTABLE_SOURCES).not.toContain(source);
  });
  it('has every server refusal in both languages', () => {
    for (const code of PAYMENT_CORRECTION_ERROR_CODES) for (const l of [en, ar]) expect((l.errors as Record<string, unknown>)[code], code).toBeTruthy();
  });
});

describe('Advances and offsets', () => {
  it('pays open balances first and records the rest as an advance on a suitable account', async () => {
    stub(base); const changed = show([ob({ id: 'o1', source_note: 'January service' })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Record an advance' }));
    const dialog = within(await screen.findByRole('dialog')); await dialog.findByRole('option', { name: /Transfer/ }); expect(dialog.queryByRole('option', { name: /Done/ })).toBeNull();
    fireEvent.change(dialog.getByLabelText('Bank transaction'), { target: { value: 't1' } });
    expect(dialog.queryByRole('option', { name: 'Tahliya Supplies' })).toBeNull();
    fireEvent.change(dialog.getByLabelText('Party'), { target: { value: 'c1' } });
    fireEvent.change(dialog.getByLabelText(/January service/), { target: { value: '300.01' } }); expect(dialog.getByRole('button', { name: 'Post the advance' })).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/January service/), { target: { value: '300' } }); expect(dialog.getByText('200.00')).toBeInTheDocument();
    const choice = dialog.getByLabelText('Customer advances account (liability)'); expect(within(choice).getAllByRole('option').map((x) => (x as HTMLOptionElement).value)).toEqual(['', '2310']);
    fireEvent.change(choice, { target: { value: '2310' } }); fireEvent.click(dialog.getByRole('checkbox')); fireEvent.click(dialog.getByRole('button', { name: 'Post the advance' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(calls[0]).toEqual({ url: '/api/obligation-advances', body: { bank_transaction_id: 't1', counterparty_id: 'c1', amount: '200.00', balance_account_id: '2310', note: null, not_consideration: true, allocations: [{ obligation_id: 'o1', amount: '300.00' }] } });
  });
  it('applies a balance to the opposite open balance of the same party, never to its own cash side', async () => {
    stub(base); show([ob({ id: 'cash', source_type: 'advance' }), ob({ id: 'bal', source_type: 'advance', direction: 'payable', remaining_amount: '200.00', advance_of_obligation_id: 'cash' }), ob({ id: 'inv', source_note: 'Invoice 7', remaining_amount: '120.00' }), ob({ id: 'other', counterparty_id: 'c9', source_note: 'Other party' })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Apply to a balance' }));
    const dialog = within(screen.getByRole('dialog')); expect(dialog.getAllByRole('option')).toHaveLength(1); expect(dialog.getByRole('option')).toHaveTextContent('Invoice 7');
    expect(dialog.getByLabelText('Amount')).toHaveValue('120.00'); fireEvent.click(dialog.getByRole('button', { name: 'Post the offset' }));
    await waitFor(() => expect(calls).toHaveLength(1)); expect(calls[0]).toMatchObject({ url: '/api/obligation-offsets', body: { payable_obligation_id: 'bal', receivable_obligation_id: 'inv', amount: '120.00' } });
  });
  it('reverses an offset with a reason, shows the history, and hides actions without permission', async () => {
    stub(base); const view = show([]);
    expect(await screen.findByText('Payment of an obligation')).toBeInTheDocument(); expect(screen.getByText('Wrong party')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reverse' })); const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Reason'), { target: { value: 'Wrong invoice' } }); fireEvent.click(dialog.getByRole('button', { name: 'Reverse' }));
    await waitFor(() => expect(view).toHaveBeenCalled()); expect(calls).toEqual([{ url: '/api/obligation-offsets/f1/reverse', body: { reason: 'Wrong invoice' } }]);
  });
  it('is read-only for a user who only sees obligations', async () => {
    stub(base); show([ob({ id: 'bal', source_type: 'credit_note', direction: 'payable' })], ['obligation.view']);
    expect(await screen.findByText('Posted')).toBeInTheDocument(); expect(screen.queryAllByRole('button')).toHaveLength(0); expect(screen.queryByText('Corrections of posted entries')).toBeNull();
  });
});

it('a credit note above the open amount asks for the account of the balance, then approves with it', async () => {
  const note = { id: 'n1', adjustment_type: 'credit', status: 'draft', adjustment_date: '2026-03-20', external_number: 'CN-7', reason: 'Returned', subtotal_amount: '100.00', vat_amount: '15.00', total_amount: '115.00', version: 1, journal_id: null, journal_status: null };
  stub({ '/api/invoices/i1/adjustments': { adjustments: [note] }, '/api/accounts': { accounts } }, ({ body }) => body.credit_account_id ? [{}, 200] : [{ code: 'INVOICE_ADJUSTMENT_CREDIT_ACCOUNT_REQUIRED', details: { excess_amount: '65.00', account_type: 'liability' } }, 409]);
  const changed = vi.fn(); render(<InvoiceNotes invoiceId="i1" purchase={false} currency="SAR" canAdjust canApprove onChanged={changed} onUnauthorized={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Approve note' }));
  const group = within(await screen.findByRole('group', { name: 'Account of the customer credit' })); expect(group.getByText(/65\.00 more/)).toBeInTheDocument();
  fireEvent.change(group.getByLabelText('Account of the customer credit'), { target: { value: '2310' } }); fireEvent.click(group.getByRole('button', { name: 'Approve note' }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce()); expect(calls.map((c) => c.body)).toEqual([{ version: 1 }, { version: 1, credit_account_id: '2310' }]);
});
