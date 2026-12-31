import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { SubledgerReconciliation } from '../components/SubledgerReconciliation';
import { fireEvent, render, screen, waitFor, within } from './test-utils';

const explained = { manual_entries: '50.00', unposted_recognitions: '0.00', unposted_settlements: '0.00', unexplained: '0.00' };
const account = { id: 'a', code: '1200', name: 'Trade receivables', name_ar: 'عملاء', name_en: 'Trade receivables' };
const side = (over: object = {}) => ({ ledger_balance: '1150.00', register_balance: '1100.00', difference: '50.00',
  accounts: [{ account, ledger_balance: '1150.00', register_balance: '1100.00', difference: '50.00', explained, items: [{ type: 'manual_entry', id: 'l1', date: '2026-05-02', label: 'Manual fix', amount: '50.00' }], items_total: 1 }], ...over });
const report = (receivable: object) => ({ as_of_date: '2026-12-31', receivable, payable: { ledger_balance: '0.00', register_balance: '0.00', difference: '0.00', accounts: [] } });
const stub = (body: object, status = 200) => { const f = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status })); vi.stubGlobal('fetch', f); return f; };
beforeEach(async () => { await i18n.changeLanguage('en'); vi.restoreAllMocks(); });

describe('Receivables and payables against the ledger', () => {
  it('shows a difference with what explains it, and says that closing with it is not readiness for real accounting', async () => {
    const f = stub(report(side()));
    render(<SubledgerReconciliation onUnauthorized={vi.fn()} />);
    const receivable = await screen.findByRole('region', { name: 'Receivables' });
    expect(within(receivable).getByText('Difference 50.00')).toBeInTheDocument();
    expect(within(receivable).getByText('Manual entry on the account')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('closing with it does not mean the books are ready');
    // No known payable account: nothing was compared, so the side is not called matched.
    const payable = within(screen.getByRole('region', { name: 'Payables' })); expect(payable.getByText(/no known control account/)).toBeInTheDocument(); expect(payable.queryByText('Matched')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() => expect(f).toHaveBeenLastCalledWith('/api/subledger-reconciliation?as_of_date=2026-12-31', expect.anything()));
  });
  it('compares on the end of the year being closed and shows no warning when the books agree', async () => {
    await i18n.changeLanguage('ar');
    const f = stub(report(side({ ledger_balance: '1100.00', difference: '0.00', accounts: [{ account, ledger_balance: '1100.00', register_balance: '1100.00', difference: '0.00', explained: { ...explained, manual_entries: '0.00' }, items: [], items_total: 0 }] })));
    render(<SubledgerReconciliation asOf="2026-12-31" onUnauthorized={vi.fn()} />);
    expect(await screen.findAllByText('مطابق')).toHaveLength(1);
    expect(f).toHaveBeenCalledWith('/api/subledger-reconciliation?as_of_date=2026-12-31', expect.anything());
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByRole('button', { name: 'مطابقة' })).toBeNull();
  });
});
