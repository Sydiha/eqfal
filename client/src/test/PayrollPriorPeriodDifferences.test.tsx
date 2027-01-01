import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PayrollPriorPeriodDifferences } from '../components/PayrollPriorPeriodDifferences';
import i18n from '../i18n';
import ar from '../i18n/locales/ar';
import en from '../i18n/locales/en';
import { PAYROLL_DIFFERENCE_ERROR_CODES } from '../i18n/locales/payrollDifferences';
import { fireEvent, render, screen, waitFor, within } from './test-utils';

const lines = [{ employee_id: 'e1', employee_number: '001', display_name: 'Ali', version: 4 }];
const origins = [{ id: 'o2', period_month: '2026-10-01', assessment_required: false }, { id: 'o1', period_month: '2025-12-01', assessment_required: true }];
const row = { id: 'f1', employee_id: 'e1', employee_number: '001', display_name: 'Ali', origin_month: '2025-12-01', kind: 'earnings', amount: '-50.00', reason: 'Overtime was paid twice', prior_period_materiality: 'not_material', prior_period_basis: 'Below 1% of profit' };
type Call = { url: string; method: string; body: Record<string, unknown> };
let calls: Call[];
const stub = (list: object, reply: () => [object, number] = () => [{}, 201]) => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (!init?.method) return new Response(JSON.stringify(list), { status: 200 });
    calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) }); const [body, status] = reply(); return new Response(JSON.stringify(body), { status });
  }));
};
const show = (canEdit = true) => { const onChanged = vi.fn(); const view = render(<PayrollPriorPeriodDifferences draft={{ id: 'd1', version: 1 }} lines={lines} canEdit={canEdit} onChanged={onChanged} onUnauthorized={vi.fn()} />); return { onChanged, ...view }; };
beforeEach(async () => { await i18n.changeLanguage('en'); });

describe('Differences of earlier payroll months', () => {
  it('asks for the IAS 8 assessment only for a month of an earlier fiscal year, and sends a signed amount', async () => {
    stub({ differences: [], origins }); const { onChanged } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a difference' }));
    const dialog = within(screen.getByRole('dialog')), set = (label: string | RegExp, value: string) => fireEvent.change(dialog.getByLabelText(label), { target: { value } });
    set('Employee', 'e1'); set('Month of the difference', 'o2'); expect(dialog.queryByLabelText('Assessment')).toBeNull();
    set('Month of the difference', 'o1'); expect(dialog.getByRole('note')).toHaveTextContent('IAS 8');
    set('Effect', 'decrease'); set('Amount', '50'); set(/^Reason/, 'Overtime was paid twice'); set('Assessment', 'not_material'); set(/^Basis/, 'Below 1% of profit');
    fireEvent.click(dialog.getByRole('button', { name: 'Add to this run' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls).toEqual([{ url: '/api/payroll/drafts/d1/employees/e1/prior-period-differences', method: 'POST', body: { version: 4, origin_draft_id: 'o1', kind: 'earnings', amount: '-50.00', reason: 'Overtime was paid twice', prior_period_materiality: 'not_material', prior_period_basis: 'Below 1% of profit' } }]);
  });
  it('explains a refusal in Arabic and keeps the entry open', async () => {
    await i18n.changeLanguage('ar'); stub({ differences: [], origins }, () => [{ error: 'x', code: 'PAYROLL_DIFFERENCE_MATERIAL_RESTATE' }, 409]); const { onChanged } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'تسجيل فرق' }));
    const dialog = within(screen.getByRole('dialog')); fireEvent.change(dialog.getByLabelText('المبلغ'), { target: { value: '10' } }); fireEvent.submit(dialog.getByLabelText('المبلغ').closest('form')!);
    expect(await dialog.findByRole('alert')).toHaveTextContent('أعد عرض السنة السابقة'); expect(onChanged).not.toHaveBeenCalled();
  });
  it('lists and removes a difference, hides actions without permission, and stays hidden when nothing applies', async () => {
    stub({ differences: [row], origins: [] }); const { onChanged, unmount } = show();
    expect(await screen.findByText('-50.00')).toBeInTheDocument(); expect(screen.getByText('Below 1% of profit')).toBeInTheDocument(); expect(screen.queryByRole('button', { name: 'Record a difference' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' })); fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled()); expect(calls[0]).toEqual({ url: '/api/payroll/drafts/d1/employees/e1/prior-period-differences/f1', method: 'DELETE', body: { version: 4 } });
    unmount(); const readOnly = show(false); await screen.findByText('-50.00'); expect(screen.queryByRole('button')).toBeNull(); readOnly.unmount();
    stub({ differences: [], origins: [] }); const empty = show(); await waitFor(() => expect(fetch).toHaveBeenCalled()); expect(empty.container).toBeEmptyDOMElement();
  });
  it('has every server refusal in both languages', () => {
    for (const code of PAYROLL_DIFFERENCE_ERROR_CODES) for (const l of [en, ar]) expect((l.errors as Record<string, unknown>)[code], code).toBeTruthy();
  });
});
