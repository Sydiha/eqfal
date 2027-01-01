import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor, within } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { BankTransactionsView } from '../components/BankTransactionsView';
import { Documents } from '../components/Documents';
import { Obligations } from '../components/Obligations';
import * as download from '../export/downloadExport';
import type { ExportDocument } from '../export/downloadExport';

const json = (body: unknown) => new Response(JSON.stringify(body));
const day = (n: number) => `2026-0${1 + Math.floor(n / 28)}-${String(1 + (n % 28)).padStart(2, '0')}`;
beforeEach(async () => { await i18n.changeLanguage('en'); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('screens that read one page at a time (G-23)', () => {
  it('exports every filtered bank transaction, not only the page on screen', async () => {
    const transactions = Array.from({ length: 25 }, (_, n) => ({ id: `t${n}`, transaction_date: day(n), description: `Row ${n}`, bank_reference: null, amount: '1.00', running_balance: null, currency_code: 'SAR', reconciliation_status: n < 23 ? 'unmatched' : 'matched' }));
    vi.stubGlobal('fetch', vi.fn(async () => json({ transactions })));
    const saved: ExportDocument[] = [];
    vi.spyOn(download, 'downloadCsv').mockImplementation((doc) => { saved.push(doc); });
    window.history.replaceState(null, '', '/?reconciliation=unmatched');
    render(<MantineProvider><BankTransactionsView canView canMatch canReconcile onUnauthorized={vi.fn()} /></MantineProvider>);
    expect(await screen.findByText('Showing 10 of 23 transactions')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    const text = JSON.stringify(saved[0]!.rows);
    for (let n = 0; n < 23; n += 1) expect(text).toContain(`"Row ${n}"`);
    expect(text).not.toContain('"Row 24"');
  });

  it('keeps the open document open on another page, and closes it when a filter leaves it out', async () => {
    const documents = Array.from({ length: 15 }, (_, n) => ({ id: `d${n}`, original_filename: `file-${n}.pdf`, mime_type: 'application/pdf', size_bytes: 1, status: n === 14 ? 'approved' : 'uploaded', review_note: null, reviewed_at: null, created_at: '2026-01-01', document_type: 'sale', counterparty_id: null, counterparty_name: null, document_date: day(n), reference_number: null, total_amount: '1.00', intake_note: null }));
    vi.stubGlobal('fetch', vi.fn(async () => json({ documents, counterparties: [] })));
    render(<Documents canEdit={false} canSubmit={false} canView canUpload={false} canReview={false} canApprove={false} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'file-14.pdf' }));
    expect(screen.getByRole('complementary', { name: 'file-14.pdf' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    expect(await screen.findByRole('button', { name: 'file-0.pdf' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'file-14.pdf' })).toBeNull();
    expect(screen.getByRole('complementary', { name: 'file-14.pdf' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'uploaded' } });
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'file-14.pdf' })).toBeNull());
  });

  it('settles a payment against every obligation of the party, also those on other pages', async () => {
    const obligations = Array.from({ length: 60 }, (_, n) => ({ id: `o${n}`, direction: 'payable', counterparty_id: 'c1', counterparty_name: `Party ${n}`, source_type: 'manual', original_amount: '10.00', settled_amount: '0.00', remaining_amount: '10.00', recognized_on: '2026-01-01', due_on: null, verification_status: 'confirmed', state: 'open', is_overdue: false, is_cancelled: false, document_id: null, source_note: null, version: 1,
      settlement_history: n === 59 ? [{ id: 's', bank_transaction_id: 'used', amount: '10.00' }] : [] }));
    const transactions = ['used', 'free'].map((id) => ({ id, transaction_date: '2026-02-01', description: `Payment ${id}`, bank_reference: null, amount: '-10.00', reconciliation_status: 'unmatched' }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => json(url.includes('counterparties') ? { counterparties: [] } : url.includes('bank-transactions') ? { transactions } : { obligations, eligible_documents: [] })));
    render(<Obligations canView canCreateSettlement onUnauthorized={vi.fn()} />);
    expect(await screen.findByText('60 obligations')).toBeInTheDocument();
    expect(screen.queryByRole('cell', { name: /^Party 59/ })).toBeNull();
    fireEvent.click(within(screen.getByRole('cell', { name: /^Party 0/ }).closest('tr')!).getByRole('button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Add settlement' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('option', { name: /Payment free/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /Payment used/ })).toBeNull();
  });
});
