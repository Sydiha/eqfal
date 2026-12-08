import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n from '../i18n';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EmployeeBonusBankReversal } from '../components/EmployeeBonusBankReversal';

const options = {
  payments: [{ id: 'pay', kind: 'bank', amount: '1000.00', paid_on: '2026-03-16', reversed_amount: '600.00', reversible_amount: '400.00' }],
  bank_transactions: [{ id: 'bank', transaction_date: '2026-03-20', amount: '400.00', bank_reference: 'REFUND-1', description: null }],
};
beforeEach(async () => { await i18n.changeLanguage('en'); });
afterEach(() => vi.unstubAllGlobals());

async function openForm() {
  fireEvent.click(screen.getByText('Reverse a bonus payment through a bank refund'));
  fireEvent.click(screen.getByRole('button', { name: 'Load payments and refund rows' }));
  await screen.findByLabelText('Payment to reverse');
}

it('posts the reversal through the existing endpoint, reusing the request key after a failure', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(options), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'BONUS_REFUND_INELIGIBLE' }), { status: 409 }))
    .mockResolvedValueOnce(new Response('{"journal_id":"j"}', { status: 201 }));
  vi.stubGlobal('fetch', fetch);
  const onSaved = vi.fn();
  render(<EmployeeBonusBankReversal bonusId="bonus" onSaved={onSaved} onUnauthorized={vi.fn()} />);
  await openForm();
  fireEvent.change(screen.getByLabelText('Payment to reverse'), { target: { value: 'pay' } });
  fireEvent.change(screen.getByLabelText('Incoming bank refund'), { target: { value: 'bank' } });
  expect((screen.getByLabelText('Reversal amount (SAR)') as HTMLInputElement).value).toBe('400.00');
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Employee returned the bonus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Post reversal' }));
  await screen.findByText(/bank row is not eligible/);
  fireEvent.click(screen.getByRole('button', { name: 'Post reversal' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(fetch.mock.calls[0]![0]).toBe('/api/employee-bonuses/bonus/reversal-options');
  expect(fetch.mock.calls[2]![0]).toBe('/api/employee-bonuses/bonus/bank-reversals');
  expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual(JSON.parse(fetch.mock.calls[1]![1].body));
  expect(JSON.parse(fetch.mock.calls[2]![1].body)).toMatchObject({ payment_id: 'pay', bank_transaction_id: 'bank', amount: '400.00' });
});

it('shows field-specific errors before sending anything', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(options), { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  render(<EmployeeBonusBankReversal bonusId="bonus" onSaved={vi.fn()} onUnauthorized={vi.fn()} />);
  await openForm();
  fireEvent.click(screen.getByRole('button', { name: 'Post reversal' }));
  expect(await screen.findByText('Select the payment to reverse.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Payment to reverse'), { target: { value: 'pay' } });
  fireEvent.change(screen.getByLabelText('Incoming bank refund'), { target: { value: 'bank' } });
  fireEvent.change(screen.getByLabelText('Reversal amount (SAR)'), { target: { value: '500.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Post reversal' }));
  expect(await screen.findByText('The amount exceeds what is still reversible on this payment.')).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
});
