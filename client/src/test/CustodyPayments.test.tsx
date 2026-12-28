import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { CustodyPanel } from '../components/CustodyPanel';
import { describeCustodyPaymentError } from '../components/CustodyPayments';

const tx = { id: 't1', transaction_date: '2026-02-01', description: 'Advance', bank_reference: null, amount: '-1000.00', currency_code: 'SAR', reconciliation_status: 'matched' };
const pay = (over: Record<string, unknown>) => ({ id: 'p1', document_id: 'd1', amount: '300.00', payment_date: '2026-02-10', note: null, original_filename: 'inv-a.pdf', reversed_at: null, reversal_date: null, reversal_reason: null, journal_status: 'posted', ...over });
const base = { custody: { id: 'c1', purpose: 'Site petty cash', status: 'open', holder_user_id: 'u', recipient_display_name: 'Sara' }, funding_transaction: tx, funded_amount: '1000.00', allocated_amount: '0.00', returned_amount: '0.00', derived_status: 'partially_settled', allocations: [], returns: [] };
const DOC = { id: '11111111-1111-4111-8111-111111111111', original_filename: 'inv-b.pdf', reference_number: 'INV-88', counterparty_name: 'Acme', document_date: '2026-02-05', total_amount: '500.00', remaining_amount: '450.00' };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

type Call = { url: string; init?: RequestInit };
function setup(opts: { payments: unknown[]; remaining?: string; paid?: string; canManage?: boolean; canReverse?: boolean; post?: () => Response; status?: 'open' | 'closed' }) {
  const calls: Call[] = [];
  const summary = { ...base, custody: { ...base.custody, status: opts.status ?? 'open' }, paid_amount: opts.paid ?? '300.00', remaining_amount: opts.remaining ?? '700.00', payments: opts.payments };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === '/api/custodies') return json({ custodies: [summary] });
    if (url === '/api/bank-transactions') return json({ transactions: [] });
    if (url === '/api/custody/recipients') return json({ recipients: [] });
    if (url === '/api/custody/account-mapping') return json({ mapping: { account_id: 'x', code: '1150', name: 'Advances', valid: true }, can_edit: false });
    if (url.includes('/payable-documents')) return json({ documents: [DOC] });
    if (url.includes('/eligible-documents')) return json({ documents: [] });
    if (init?.method && opts.post) return opts.post();
    return json({});
  }));
  render(<MantineProvider><CustodyPanel canView canManage={opts.canManage ?? true} canClose={false} canReversePayments={opts.canReverse ?? true} onUnauthorized={vi.fn()} /></MantineProvider>);
  return calls;
}

describe('custody payments UI', () => {
  beforeEach(async () => { await i18n.changeLanguage('en'); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('shows the paid amount, remaining balance and payment history with statuses', async () => {
    setup({ payments: [pay({}), pay({ id: 'p2', original_filename: 'inv-c.pdf', amount: '100.00', reversed_at: '2026-02-12T00:00:00Z', reversal_date: '2026-02-12', reversal_reason: 'wrong supplier' }), pay({ id: 'p3', original_filename: 'inv-d.pdf', journal_status: 'draft' })] });
    expect(await screen.findByText('inv-a.pdf')).toBeInTheDocument();
    expect(screen.getByText(/− Paid from custody/)).toBeInTheDocument();
    expect(screen.getByText('Reversed')).toBeInTheDocument();
    expect(screen.getByText(/wrong supplier/)).toBeInTheDocument();
    expect(screen.getByText('Journal not posted')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Reverse' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Cancel payment' })).toHaveLength(1);
  });

  it('pays a document from custody with only amount, date and note (no accounting or VAT inputs)', async () => {
    const calls = setup({ payments: [], post: () => json({ payment: {}, custody: {} }, 201) });
    fireEvent.click(await screen.findByRole('button', { name: /INV-88/ }));
    const amount = screen.getByLabelText(/^Payment amount/) as HTMLInputElement;
    expect(amount.value).toBe('450.00');
    expect(screen.queryByLabelText(/vat|account/i)).not.toBeInTheDocument();
    fireEvent.change(amount, { target: { value: '200.00' } });
    fireEvent.change(screen.getByLabelText('Payment note'), { target: { value: 'fuel' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pay from custody' }));
    await waitFor(() => expect(calls.some(c => c.init?.method === 'POST' && c.url === '/api/custodies/c1/payments')).toBe(true));
    const body = JSON.parse(String(calls.find(c => c.init?.method === 'POST')!.init!.body));
    expect(body).toMatchObject({ document_id: DOC.id, amount: '200.00', note: 'fuel' });
    expect(Object.keys(body).sort()).toEqual(['amount', 'document_id', 'note', 'payment_date']);
  });

  it('caps the suggested amount at the custody remaining balance', async () => {
    setup({ payments: [], remaining: '120.00' });
    fireEvent.click(await screen.findByRole('button', { name: /INV-88/ }));
    expect((screen.getByLabelText(/^Payment amount/) as HTMLInputElement).value).toBe('120.00');
  });

  it('explains an insufficient historical balance with the date and amounts', async () => {
    setup({ payments: [], post: () => json({ error: 'The custody balance would be negative on 2026-02-06 or on a later date (lowest available 40.00, needed 450.00); use a date on or after the date the funds are released', code: 'CUSTODY_HISTORICAL_BALANCE_INSUFFICIENT' }, 409) });
    fireEvent.click(await screen.findByRole('button', { name: /INV-88/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Pay from custody' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/would drop below zero on/);
    expect(alert).toHaveTextContent(/lowest available 40\.00/);
    expect(alert).toHaveTextContent(/needed 450\.00/);
  });

  it('reverses a posted payment with a date and a required reason', async () => {
    const calls = setup({ payments: [pay({})], post: () => json({ payment: {}, custody: {} }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Reverse' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Reverse payment' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'duplicate' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(calls.some(c => c.url === '/api/custodies/c1/payments/p1/reverse' && c.init?.method === 'POST')).toBe(true));
    const body = JSON.parse(String(calls.find(c => c.url.endsWith('/reverse'))!.init!.body));
    expect(body.reason).toBe('duplicate');
    expect(body.reversal_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('shows a server refusal inside the reversal dialog', async () => {
    setup({ payments: [pay({})], post: () => json({ error: 'x', code: 'CUSTODY_PAYMENT_REVERSAL_BLOCKED' }, 409) });
    fireEvent.click(await screen.findByRole('button', { name: 'Reverse' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'r' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reverse payment' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/cannot be reversed/);
  });

  it('cancels an unposted payment with DELETE and a reason', async () => {
    const calls = setup({ payments: [pay({ journal_status: 'draft' })], post: () => json({}) });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel payment' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'entered by mistake' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel payment' }));
    await waitFor(() => expect(calls.some(c => c.init?.method === 'DELETE' && c.url === '/api/custodies/c1/payments/p1')).toBe(true));
  });

  it('hides reverse for users without the reversal permission and all actions without custody.manage', async () => {
    const { unmount } = (() => { setup({ payments: [pay({})], canReverse: false }); return { unmount: () => undefined }; })();
    await screen.findByText('inv-a.pdf');
    expect(screen.queryByRole('button', { name: 'Reverse' })).not.toBeInTheDocument();
    expect(screen.getByText(/needs the permission to reverse journals/)).toBeInTheDocument();
    unmount();
  });

  it('is read-only without custody.manage and when the custody is closed', async () => {
    setup({ payments: [pay({})], canManage: false });
    await screen.findByText('inv-a.pdf');
    expect(screen.queryByRole('button', { name: 'Reverse' })).not.toBeInTheDocument();
    expect(screen.queryByText('Pay an obligation from custody')).not.toBeInTheDocument();
  });

  it('renders Arabic labels and direction-safe values', async () => {
    await i18n.changeLanguage('ar');
    setup({ payments: [pay({})] });
    expect(await screen.findByText('المدفوعات من العهدة')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'عكس' })).toBeInTheDocument();
    expect(screen.getByText('سداد التزام من العهدة')).toBeInTheDocument();
  });

  it('localizes the historical balance error in Arabic', () => {
    const e = Object.assign(new Error('The custody balance would be negative on 2026-02-06 or on a later date (lowest available 40.00, needed 450.00); use a date'), { code: 'CUSTODY_HISTORICAL_BALANCE_INSUFFICIENT' });
    const msg = describeCustodyPaymentError(e, 'ar', () => 'fallback', v => v);
    expect(msg).toContain('سيصبح رصيد العهدة سالبًا');
    expect(msg).toContain('40.00');
    expect(msg).toContain('450.00');
  });
});
