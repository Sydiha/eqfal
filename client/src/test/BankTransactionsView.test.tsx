import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../i18n';
import i18n from '../i18n';
import { BankTransactionsView } from '../components/BankTransactionsView';

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/?page=banks&section=transactions');
});

const transactions = [
  {id:'tx-old',transaction_date:'2026-08-01',description:'Vendor payment بيان',bank_reference:'BANK-NEG',amount:'-350.00',running_balance:'12500.00',currency_code:'SAR',reconciliation_status:'unmatched'},
  {id:'tx-new',transaction_date:'2026-08-20',description:'Customer receipt',bank_reference:'BANK-POS',amount:'1150.00',running_balance:null,currency_code:'SAR',reconciliation_status:'matched'},
  {id:'tx-mid',transaction_date:'2026-08-16',description:'Monthly fee',bank_reference:null,amount:'-20.00',running_balance:'13650.00',currency_code:'SAR',reconciliation_status:'reconciled'},
] as const;

function renderTransactions(data: readonly object[] = transactions) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ transactions: data }), { status: 200 })));
  return render(<MantineProvider><BankTransactionsView canView canMatch canReconcile onUnauthorized={vi.fn()}/></MantineProvider>);
}

describe('BankTransactionsView', () => {
  it('shows document identity and linked obligation integrity context in the match dialog', async () => {
    const transaction={id:'11111111-1111-4111-8111-111111111111',transaction_date:'2026-08-16',description:'Customer receipt',bank_reference:null,amount:'1150.00',running_balance:null,currency_code:'SAR',reconciliation_status:'unmatched'};
    const candidate={id:'doc-a',status:'approved',document_type:'sale',counterparty_name:'Customer A with a complete counterparty name',document_date:'2026-08-01',reference_number:'SALE-A',total_amount:'1234567890.00',original_filename:'same.pdf',linked_obligation:{id:'obligation-a',direction:'receivable',counterparty:'Customer A',original_amount:'1150.00',settled_amount:'150.00',remaining_amount:'1000.00',state:'partial'}};
    const fetchMock=vi.fn(async(url:string,init?:RequestInit)=>new Response(JSON.stringify(init?.method==='POST'?{}:url.includes('match-candidates')?{transaction,match:null,documents:[candidate]}:{transactions:[transaction]}),{status:200}));vi.stubGlobal('fetch',fetchMock);
    render(<MantineProvider><BankTransactionsView canView canMatch canReconcile onUnauthorized={vi.fn()}/></MantineProvider>);
    fireEvent.click(await screen.findByRole('button',{name:'Match'}));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Sale')).toBeInTheDocument();expect(screen.getByText('Customer A with a complete counterparty name')).toBeInTheDocument();expect(screen.getByText('1,234,567,890.00')).toBeInTheDocument();expect(screen.getByText('Partly settled')).toBeInTheDocument();expect(screen.getByText(/Remaining amount:/)).toHaveTextContent('1,000.00');expect(screen.getByText('SALE-A')).toBeInTheDocument();
    expect(screen.getByText('SALE-A').closest('bdi')).toHaveAttribute('dir','auto');

    fireEvent.change(screen.getByRole('textbox',{name:'Search documents'}),{target:{value:'SALE-A'}});
    fireEvent.click(screen.getByRole('button',{name:'Search'}));
    await waitFor(()=>expect(fetchMock).toHaveBeenCalledWith(`/api/bank-transactions/${transaction.id}/match-candidates?search=SALE-A`,undefined));

    const confirm=screen.getByRole('button',{name:'Confirm match'});
    expect(confirm).toBeDisabled();
    const documentRow=screen.getByRole('button',{name:/Sale.*Customer A with a complete counterparty name.*1,234,567,890\.00/s});
    expect(documentRow).toHaveAttribute('aria-pressed','false');
    fireEvent.click(documentRow);
    expect(documentRow).toHaveAttribute('aria-pressed','true');
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(()=>expect(fetchMock).toHaveBeenCalledWith(`/api/bank-transactions/${transaction.id}/match`,expect.objectContaining({method:'POST',body:JSON.stringify({document_id:'doc-a'})})));
  });
  it.each(['en', 'ar'] as const)('isolates mixed Arabic filenames left-to-right in reconciliation candidates for %s', async (language) => {
    await i18n.changeLanguage(language);
    const transaction={id:'11111111-1111-4111-8111-111111111111',transaction_date:'2026-08-16',description:'Customer receipt',bank_reference:null,amount:'1150.00',running_balance:null,currency_code:'SAR',reconciliation_status:'unmatched'};
    const filename='كشف-حساب-(Q4)-أكتوبر_2026.xlsx';
    const candidate={id:'doc-ar',status:'approved',document_type:'sale',counterparty_name:'عميل تجريبي',document_date:'2026-08-01',reference_number:null,total_amount:'125.00',original_filename:filename,linked_obligation:null};
    vi.stubGlobal('fetch',vi.fn(async(url:string)=>new Response(JSON.stringify(url.includes('match-candidates')?{transaction,match:{document_id:candidate.id},documents:[candidate]}:{transactions:[transaction]}),{status:200})));
    render(<MantineProvider><BankTransactionsView canView canMatch canReconcile onUnauthorized={vi.fn()}/></MantineProvider>);
    fireEvent.click(await screen.findByRole('button',{name:i18n.t('banks.match')}));
    const rendered=await screen.findAllByText(filename);
    expect(rendered).toHaveLength(2);
    expect(rendered.every(name=>name.closest('bdi')?.getAttribute('dir')==='ltr')).toBe(true);
  });
  it('uses a selected row and detail pane while keeping bank metadata secondary', async () => {
    const transaction = {
      id: '11111111-1111-4111-8111-111111111111',
      transaction_date: '2026-08-16T00:00:00.000Z',
      description: 'Vendor payment with mixed بيان عربي',
      bank_reference: 'BANK-REF-001',
      amount: '-350.00',
      running_balance: '12500.00',
      currency_code: 'SAR',
      reconciliation_status: 'unmatched',
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ transactions: [transaction] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<MantineProvider><BankTransactionsView canView canMatch canReconcile onUnauthorized={vi.fn()}/></MantineProvider>);

    const description = await screen.findByText('Vendor payment with mixed بيان عربي');
    expect(screen.getByText('2026/08/16')).toBeInTheDocument();
    expect(screen.getByText('-350.00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Match' })).toBeInTheDocument();
    expect(screen.getByText('BANK-REF-001')).toBeInTheDocument();
    expect(screen.queryByText('12500.00 SAR')).not.toBeInTheDocument();
    const row = description.closest('article');
    expect(row).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(row!);
    expect(row).toHaveAttribute('aria-selected', 'true');
    const detail = screen.getByRole('complementary', { name: 'Details' });
    expect(within(detail).getByText('12500.00 SAR')).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(row?.querySelector('.bank-transaction-details')).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/bank-transactions', { credentials: 'same-origin' }));
  });

  it('shows an existing obligation settlement without changing unmatched reconciliation status', async () => {
    const transaction = {
      id: '11111111-1111-4111-8111-111111111111', transaction_date: '2026-08-16',
      description: 'Supplier payment', bank_reference: 'UAT-PAY-23-001', amount: '-23.00',
      running_balance: null, currency_code: 'SAR', reconciliation_status: 'unmatched',
      obligation_settlement: { id: 'settlement-1', direction: 'payable', counterparty: 'R9 UAT TEST SUPPLIER', amount: '23.00', journal_status: 'posted' },
    };
    renderTransactions([transaction]);
    const rowDescription = await screen.findByText('Supplier payment');
    fireEvent.click(rowDescription.closest('article')!);
    const detail = screen.getByRole('complementary', { name: 'Details' });
    expect(within(detail).getByText('Unmatched')).toBeInTheDocument();
    expect(within(detail).getByText('Payment recorded against obligation')).toBeInTheDocument();
    expect(within(detail).getByText('R9 UAT TEST SUPPLIER')).toBeInTheDocument();
    expect(within(detail).getByText('23.00 SAR')).toBeInTheDocument();
    expect(within(detail).getByText(/Settlement journal status: Posted/)).toBeInTheDocument();
    expect(within(detail).getByText('Bank statement reconciliation is still outstanding.')).toBeInTheDocument();
  });

  it('localizes settlement messaging in Arabic and keeps the amount left-to-right', async () => {
    await i18n.changeLanguage('ar');
    const transaction = {
      id: '11111111-1111-4111-8111-111111111111', transaction_date: '2026-08-16',
      description: 'دفعة مورد', bank_reference: 'UAT-PAY-23-001', amount: '-23.00',
      running_balance: null, currency_code: 'SAR', reconciliation_status: 'unmatched',
      obligation_settlement: { id: 'settlement-1', direction: 'payable', counterparty: 'R9 UAT TEST SUPPLIER', amount: '23.00', journal_status: 'posted' },
    };
    renderTransactions([transaction]);
    fireEvent.click((await screen.findByText('دفعة مورد')).closest('article')!);
    const detail = screen.getByRole('complementary', { name: 'التفاصيل' });
    expect(within(detail).getByText('تم تسجيل دفعة على الالتزام')).toBeInTheDocument();
    expect(within(detail).getByText('مطابقة الحركة مع كشف البنك ما زالت معلّقة.')).toBeInTheDocument();
    expect(within(detail).getByText('23.00 SAR')).toHaveAttribute('dir', 'ltr');
  });

  it('suppresses the unresolved manual warning when an obligation settlement is linked', async () => {
    const transaction = {
      id: '11111111-1111-4111-8111-111111111111', transaction_date: '2026-08-16',
      description: 'Manual supplier payment', bank_reference: null, amount: '-23.00',
      running_balance: null, currency_code: 'SAR', reconciliation_status: 'unmatched',
      source_kind: 'manual', manual_category: 'supplier_payment',
      obligation_settlement: { id: 'settlement-1', direction: 'payable', counterparty: 'R9 UAT TEST SUPPLIER', amount: '23.00', journal_status: 'posted' },
    };
    renderTransactions([transaction]);
    fireEvent.click((await screen.findByText('Manual supplier payment')).closest('article')!);
    const detail = screen.getByRole('complementary', { name: 'Details' });
    expect(within(detail).getByText('Payment recorded against obligation')).toBeInTheDocument();
    expect(within(detail).queryByText('Unresolved for closing until linked to a document or obligation.')).not.toBeInTheDocument();
  });

  it('searches description, reference, amount, and running balance with trimmed multilingual text', async () => {
    renderTransactions();
    const search = await screen.findByRole('searchbox', { name: 'Search transactions' });
    fireEvent.change(search, { target: { value: '  بيان  ' } });
    await waitFor(() => expect(screen.getByText('Vendor payment بيان')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('Customer receipt')).not.toBeInTheDocument());
    fireEvent.change(search, { target: { value: 'bank-pos' } });
    await waitFor(() => expect(screen.getByText('Customer receipt')).toBeInTheDocument());
    fireEvent.change(search, { target: { value: '13650' } });
    await waitFor(() => expect(screen.getByText('Monthly fee')).toBeInTheDocument());
  });

  it('applies reconciliation, inclusive dates, signed amount ranges, and combined filters', async () => {
    renderTransactions();
    await screen.findByText('Customer receipt');
    fireEvent.change(screen.getByRole('combobox', { name: 'Reconciliation status' }), { target: { value: 'unmatched' } });
    await waitFor(() => expect(screen.getByText('Vendor payment بيان')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-08-01' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-08-01' } });
    fireEvent.change(screen.getByLabelText('Minimum amount'), { target: { value: '-350' } });
    fireEvent.change(screen.getByLabelText('Maximum amount'), { target: { value: '-350' } });
    await waitFor(() => expect(screen.getByText('Vendor payment بيان')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('status', { name: '' })).toHaveTextContent('1 results'));
  });

  it('filters transactions using grouped decimal amount bounds exactly', async () => {
    renderTransactions();
    await screen.findByText('Customer receipt');
    fireEvent.change(screen.getByLabelText('Minimum amount'), { target: { value: '1,150.00' } });
    fireEvent.change(screen.getByLabelText('Maximum amount'), { target: { value: '1,150' } });
    await waitFor(() => expect(screen.getByText('Customer receipt')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('Vendor payment بيان')).not.toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Minimum amount'), { target: { value: '1,15' } });
    await waitFor(() => expect(screen.getByText('Customer receipt')).toBeInTheDocument()); // malformed bounds are ignored, rather than changing rows through Number coercion
  });

  it('initializes safely from URL, restores history, clears only discovery state, and reports zero results', async () => {
    window.history.replaceState(null, '', '/?page=banks&section=transactions&search=receipt&reconciliation=bad&from=not-a-date&amountMin=nope&safe=keep');
    renderTransactions();
    expect(await screen.findByText('Customer receipt')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Reconciliation status' })).toHaveValue('');
    expect(screen.getByLabelText('From date')).toHaveValue('');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search transactions' }), { target: { value: 'missing' } });
    await waitFor(() => expect(screen.getByText('0 results')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('No transactions match the filters.').closest('[data-state]')).toHaveAttribute('data-state', 'no-results'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    expect(window.location.search).toContain('page=banks');
    expect(window.location.search).toContain('section=transactions');
    expect(window.location.search).toContain('safe=keep');
    expect(window.location.search).not.toContain('search=');
    act(() => { window.history.pushState(null, '', '/?page=banks&section=transactions&reconciliation=reconciled'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await waitFor(() => expect(screen.getByText('Monthly fee')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('Customer receipt')).not.toBeInTheDocument());
  });

  it('distinguishes genuine empty data and preserves deterministic date-descending stable ordering', async () => {
    const { unmount } = renderTransactions([]);
    expect((await screen.findByText('No bank transactions')).closest('[data-state]')).toHaveAttribute('data-state', 'empty');
    unmount();
    renderTransactions([transactions[0], { ...transactions[2], id: 'same-a', transaction_date: '2026-08-20', description: 'Stable first' }, { ...transactions[2], id: 'same-b', transaction_date: '2026-08-20', description: 'Stable second' }, transactions[1]]);
    const rows = await screen.findAllByRole('article');
    expect(rows.map(row => within(row).getByText(/Customer receipt|Stable first|Stable second|Vendor payment/).textContent)).toEqual(['Stable first', 'Stable second', 'Customer receipt', 'Vendor payment بيان']);
  });

  it('keeps the match dialog operational while the list is filtered and returns to that filter', async () => {
    const transaction = transactions[0];
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(url.includes('match-candidates') ? { transaction, match: null, documents: [] } : { transactions }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<MantineProvider><BankTransactionsView canView canMatch canReconcile onUnauthorized={vi.fn()}/></MantineProvider>);
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search transactions' }), { target: { value: 'BANK-NEG' } });
    fireEvent.click(screen.getByRole('button', { name: 'Match' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search transactions' })).toHaveValue('BANK-NEG');
    expect(screen.getByText('Vendor payment بيان')).toBeInTheDocument();
  });

  it('never renders the word undefined when currency_code is missing or null',async()=>{
    const base={transaction_date:'2026-08-01',description:'Row',bank_reference:null,amount:'-350.00',running_balance:'12500.00',reconciliation_status:'unmatched'};
    renderTransactions([{...base,id:'a',description:'Missing cur'},{...base,id:'b',description:'Null cur',currency_code:null},{...base,id:'c',description:'USD cur',currency_code:'USD'}]);
    await screen.findByText('Missing cur');
    expect(document.body.textContent).not.toMatch(/undefined|null/);
    expect(screen.getAllByText(/350\.00/).length).toBeGreaterThan(0);
    expect(document.body.textContent).toMatch(/350\.00 USD/);
  });
});
