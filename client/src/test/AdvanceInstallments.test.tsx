import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../i18n';
import { DeductionPolicies } from '../components/advance-installments/DeductionPolicies';
import { AdvanceInstallmentPlans } from '../components/advance-installments/AdvanceInstallmentPlans';
import { PayrollInstallmentProposals } from '../components/advance-installments/PayrollInstallmentProposals';
import { MonthlyPayroll } from '../components/MonthlyPayroll';
import { advanceInstallmentsAr, advanceInstallmentsEn } from '../i18n/locales/advanceInstallments';

// ADVANCE-PLAN-01 / PR-D: UI flows, permission states, localization, stale proposals and
// confirmation gates. Every test records requests to prove no financial write happens implicitly.
type Req = { url: string; method: string; body: any };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
function mockApi(routes: (r: Req) => Response | undefined) {
  const requests: Req[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    const r = { url: String(input), method: options?.method ?? 'GET', body: options?.body ? JSON.parse(String(options.body)) : null };
    requests.push(r);
    return routes(r) ?? json({});
  }));
  return requests;
}
const writes = (requests: Req[]) => requests.filter(r => r.method !== 'GET');

beforeEach(async () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-15T09:00:00Z')); await i18n.changeLanguage('en'); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const policy = (over: Record<string, unknown> = {}) => ({ id: 'p1', jurisdiction_code: 'SA', wage_base: 'basic', advance_recovery_max_pct: '25.00', total_deductions_max_pct: null, effective_from: '2026-01-01', legal_basis_reference: 'Company policy HR-12', status: 'approved', created_by: 'u2', created_at: '2026-01-01T00:00:00Z', approved_by: 'u3', approved_at: '2026-01-02T00:00:00Z', retired_by: null, retired_at: null, retire_reason: null, row_version: '101', ...over });

describe('deduction policies', () => {
  it('is hidden without payroll view and makes no request', () => {
    const requests = mockApi(() => undefined);
    const { container } = render(<DeductionPolicies capabilities={[]} onUnauthorized={vi.fn()} />);
    expect(container).toBeEmptyDOMElement(); expect(requests).toHaveLength(0);
  });

  it('shows the in-force version, the company-approved disclaimer and no actions for viewers', async () => {
    mockApi(r => r.url === '/api/payroll/deduction-policies' ? json({ policies: [policy()] }) : undefined);
    render(<DeductionPolicies capabilities={['payroll.view']} onUnauthorized={vi.fn()} />);
    expect(await screen.findByText(/advance recovery up to 25.00% of basic salary/)).toBeInTheDocument();
    expect(screen.getByText(/does not certify that they comply with labor law/)).toBeInTheDocument();
    expect(screen.getByText('Company policy HR-12')).toBeInTheDocument();
    for (const name of [/New policy draft/, /Approve/, /Retire/, /Edit draft/]) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('validates and creates a draft with the exact API fields', async () => {
    const requests = mockApi(r => r.url === '/api/payroll/deduction-policies' && r.method === 'GET' ? json({ policies: [] }) : r.method === 'POST' ? json({ policy: policy({ status: 'draft' }) }, 201) : undefined);
    render(<DeductionPolicies capabilities={['payroll.view', 'payroll.deduction_policy.manage']} onUnauthorized={vi.fn()} />);
    expect(await screen.findByText(/No approved policy/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New policy draft' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Advance recovery limit (%)'), { target: { value: '120' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    expect(await within(dialog).findByText(/Enter a percentage above 0 and up to 100/)).toBeInTheDocument();
    expect(writes(requests)).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText('Advance recovery limit (%)'), { target: { value: '20' } });
    fireEvent.change(within(dialog).getByLabelText('Legal or internal reference'), { target: { value: 'Labor law art. 92 (company reading)' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(writes(requests)).toHaveLength(1));
    expect(writes(requests)[0]).toEqual({ url: '/api/payroll/deduction-policies', method: 'POST', body: { jurisdiction_code: 'SA', wage_base: 'basic', advance_recovery_max_pct: '20', effective_from: '2026-11-01', legal_basis_reference: 'Labor law art. 92 (company reading)' } });
  });

  it('approves only after a confirmation that repeats the terms and warns about independent approval', async () => {
    const draft = policy({ id: 'p2', status: 'draft', created_by: 'me', approved_by: null, approved_at: null, effective_from: '2026-12-01', row_version: '7' });
    const requests = mockApi(r => r.url === '/api/payroll/deduction-policies' ? json({ policies: [draft] }) : r.url.endsWith('/approve') ? json({ policy: { ...draft, status: 'approved' } }) : undefined);
    render(<DeductionPolicies capabilities={['payroll.view', 'payroll.deduction_policy.approve']} currentUserId="me" onUnauthorized={vi.fn()} />);
    expect(await screen.findByText(/Another user must approve it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(writes(requests)).toHaveLength(0);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/cannot be edited/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve version' }));
    await waitFor(() => expect(writes(requests)).toEqual([{ url: '/api/payroll/deduction-policies/p2/approve', method: 'POST', body: { row_version: '7' } }]));
  });

  it('shows the server self-approval refusal as an actionable message', async () => {
    const draft = policy({ id: 'p2', status: 'draft', created_by: 'me' });
    mockApi(r => r.url === '/api/payroll/deduction-policies' ? json({ policies: [draft] }) : r.url.endsWith('/approve') ? json({ code: 'PAYROLL_DEDUCTION_POLICY_SELF_APPROVAL' }, 403) : undefined);
    render(<DeductionPolicies capabilities={['payroll.view', 'payroll.deduction_policy.approve']} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve version' }));
    expect(await within(screen.getByRole('dialog')).findByText('A different user must approve this policy version.')).toBeInTheDocument();
  });

  it('renders in Arabic', async () => {
    mockApi(r => r.url === '/api/payroll/deduction-policies' ? json({ policies: [policy()] }) : undefined);
    await i18n.changeLanguage('ar');
    render(<DeductionPolicies capabilities={['payroll.view']} onUnauthorized={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'سياسات الاستقطاع' })).toBeInTheDocument();
    expect(screen.getByText(/لا يشهد بأنها متوافقة مع نظام العمل/)).toBeInTheDocument();
    expect(screen.getByText(/من الراتب الأساسي/)).toBeInTheDocument();
  });
});

const plan = (over: Record<string, unknown> = {}) => ({ id: 'pl1', advance_id: 'a1', employee_id: 'e1', method: 'fixed', fixed_amount: '500.00', percentage: null, first_month: '2026-11-01', agreement_date: '2026-10-20', agreement_reference: 'Signed form 44', agreement_document_id: null, supersedes_plan_id: null, status: 'approved', created_by: 'u2', created_at: '2026-10-20T00:00:00Z', approved_by: 'u3', approved_at: '2026-10-21T00:00:00Z', ended_by: null, ended_at: null, end_reason: null, row_version: '55', ...over });
const advance = { id: 'a1', status: 'issued', amount: '3000.00', issue_date: '2026-10-10', label: 'E1 · Employee' };

describe('installment plans in the advance detail', () => {
  it('shows plan details read-only without manage or approve permission', async () => {
    mockApi(r => r.url === '/api/employee-salary-advances/a1/installment-plans' ? json({ advance_id: 'a1', outstanding_amount: '2500.00', plans: [plan()], installments: [] }) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee.view', 'employee_salary_advance.view']} onUnauthorized={vi.fn()} />);
    expect(await screen.findByText('Signed form 44')).toBeInTheDocument();
    for (const name of ['Create installment plan', 'Schedule months', 'Defer a month', 'Reschedule', 'Cancel plan']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('edits a draft plan in place with PATCH instead of cancelling and recreating it', async () => {
    const requests = mockApi(r => r.url.endsWith('/installment-plans') && r.method === 'GET' ? json({ advance_id: 'a1', outstanding_amount: '3000.00', plans: [plan({ status: 'draft', row_version: '77' })], installments: [] }) : r.method === 'PATCH' ? json({ plan: plan({ status: 'draft' }) }) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.manage']} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit draft' }));
    const dialog = screen.getByRole('dialog');
    expect((within(dialog).getByLabelText('Monthly amount (SAR)') as HTMLInputElement).value).toBe('500.00');
    fireEvent.change(within(dialog).getByLabelText('Monthly amount (SAR)'), { target: { value: '450.00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review before saving' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(writes(requests)).toHaveLength(1));
    const w = writes(requests)[0]!;
    expect([w.method, w.url]).toEqual(['PATCH', '/api/employee-salary-advance-installment-plans/pl1']);
    expect(w.body).toMatchObject({ row_version: '77', method: 'fixed', fixed_amount: '450.00' });
    expect(w.body.idempotency_key).toBeUndefined();
  });

  it('marks an already recovered month and offers no deferral for it', async () => {
    mockApi(r => r.url.endsWith('/installment-plans') ? json({ advance_id: 'a1', outstanding_amount: '2500.00', plans: [plan()], installments: [
      { id: 'i1', plan_id: 'pl1', due_month: '2026-11-01', status: 'due', agreed_amount: '500.00', proposed_amount: null, policy_cap_amount: null, reason: null, recovery_status: 'posted', recovery_amount: '500.00' },
      { id: 'i2', plan_id: 'pl1', due_month: '2026-12-01', status: 'due', agreed_amount: '500.00', proposed_amount: null, policy_cap_amount: null, reason: null, recovery_status: null, recovery_amount: null }] }) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.manage']} onUnauthorized={vi.fn()} />);
    expect(await screen.findByText(/Recovered \(posted payroll\)/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Defer this month' })).toHaveLength(1);
  });

  it('creates a plan only after reviewing changes and warnings', async () => {
    const requests = mockApi(r => r.url.endsWith('/installment-plans') && r.method === 'GET' ? json({ advance_id: 'a1', outstanding_amount: '3000.00', plans: [], installments: [] }) : r.method === 'POST' ? json({ plan: plan({ status: 'draft' }), replayed: false }, 201) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.manage']} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create installment plan' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText('Percentage of the wage base'));
    fireEvent.change(within(dialog).getByLabelText('Percentage (%)'), { target: { value: '15' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review before saving' }));
    expect(within(dialog).getByText(/cannot be approved/)).toBeInTheDocument();
    expect(within(dialog).getByText(/payroll will propose only up to the limit/)).toBeInTheDocument();
    expect(writes(requests)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(writes(requests)).toHaveLength(1));
    const body = writes(requests)[0]!.body;
    expect(body).toMatchObject({ method: 'percentage', percentage: '15', first_month: '2026-11-01' });
    expect(body.fixed_amount).toBeUndefined();
    expect(body.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('warns before rescheduling over deferred months and sends supersedes_plan_id', async () => {
    const requests = mockApi(r => r.url.endsWith('/installment-plans') && r.method === 'GET' ? json({ advance_id: 'a1', outstanding_amount: '2000.00', plans: [plan()], installments: [{ id: 'i1', plan_id: 'pl1', due_month: '2027-01-01', status: 'deferred', agreed_amount: '500.00', reason: 'Family emergency month', wage_base_amount: null, policy_id: null, policy_cap_amount: null, net_available_amount: null, proposed_amount: null, limited_by: null }] }) : r.method === 'POST' ? json({ plan: plan({ id: 'pl2', status: 'draft' }), replayed: false }, 201) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.manage']} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reschedule' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Monthly amount (SAR)'), { target: { value: '400' } });
    fireEvent.change(within(dialog).getByLabelText('Employee agreement date'), { target: { value: '2026-11-10' } });
    fireEvent.change(within(dialog).getByLabelText('Agreement reference'), { target: { value: 'Addendum 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review before saving' }));
    expect(within(dialog).getByText(/current plan is replaced from December 2026/)).toBeInTheDocument();
    expect(within(dialog).getByText(/stay deferred: January 2027/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(writes(requests)).toHaveLength(1));
    expect(writes(requests)[0]!.body).toMatchObject({ supersedes_plan_id: 'pl1', fixed_amount: '400', agreement_date: '2026-11-10', agreement_reference: 'Addendum 2', first_month: '2026-12-01' });
  });

  it('requires a preview and an explicit acknowledgement before scheduling resets deferred months', async () => {
    const requests = mockApi(r => r.url.endsWith('/installment-plans') ? json({ advance_id: 'a1', outstanding_amount: '2000.00', plans: [plan()], installments: [] })
      : r.url.includes('/schedule-preview') ? json({ warnings: ['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET'], reset_deferred_months: ['2026-12-01'], would_create_months: ['2027-01-01'], would_adopt_months: ['2026-12-01'], deferred_months_kept: [], skipped_locked_months: [] })
        : r.url.endsWith('/schedule') ? json({ warnings: ['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET'], reset_deferred_months: ['2026-12-01'], created_months: ['2027-01-01'], adopted_months: ['2026-12-01'], skipped_locked_months: [], estimated_due_months_for_fixed: 4, installments: [] }) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.manage']} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule months' }));
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Confirm schedule' });
    expect(confirm).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByText(/will become due again: December 2026/)).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(writes(requests)).toHaveLength(0);
    fireEvent.click(within(dialog).getByLabelText(/I understand these deferred months will become due/));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(writes(requests)).toHaveLength(1));
    expect(writes(requests)[0]!.url).toBe('/api/employee-salary-advance-installment-plans/pl1/schedule');
    expect(writes(requests)[0]!.body).toMatchObject({ acknowledge_deferred_reset_months: ['2026-12-01'] });
    expect(await screen.findByText(/These deferred months were reset to due: December 2026/)).toBeInTheDocument();
  });

  it('defers a month only with a reason and explains why a selected recovery blocks it', async () => {
    const requests = mockApi(r => r.url.endsWith('/installment-plans') ? json({ advance_id: 'a1', outstanding_amount: '2000.00', plans: [plan()], installments: [] }) : r.url.endsWith('/defer') ? json({ code: 'ADVANCE_INSTALLMENT_RECOVERY_SELECTED' }, 409) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.manage']} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Defer a month' }));
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Defer month' });
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText(/next month is not doubled/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'Employee medical leave' } });
    fireEvent.click(confirm);
    expect(await within(dialog).findByText(/Remove it in Monthly Payroll first/)).toBeInTheDocument();
    expect(writes(requests)[0]!.body).toEqual({ due_month: '2026-11-01', reason: 'Employee medical leave' });
  });

  it('hides cancelling an approved plan from managers without approval permission', async () => {
    mockApi(r => r.url.endsWith('/installment-plans') ? json({ advance_id: 'a1', outstanding_amount: '2000.00', plans: [plan()], installments: [] }) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.manage']} onUnauthorized={vi.fn()} />);
    expect(await screen.findByText(/needs the installment approval permission/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel plan' })).toBeNull();
  });

  it('flags incomplete agreement evidence and self-created drafts before approval', async () => {
    mockApi(r => r.url.endsWith('/installment-plans') ? json({ advance_id: 'a1', outstanding_amount: '2000.00', plans: [plan({ status: 'draft', agreement_date: null, agreement_reference: null, created_by: 'me' })], installments: [] }) : undefined);
    render(<AdvanceInstallmentPlans advance={advance} capabilities={['employee_salary_advance.installment.approve']} currentUserId="me" onUnauthorized={vi.fn()} />);
    expect(await screen.findByText(/Approval needs the agreement date/)).toBeInTheDocument();
    expect(screen.getByText(/Another user must approve it/)).toBeInTheDocument();
    expect(screen.getAllByText('Missing').length).toBe(2);
  });
});

const row = (over: Record<string, unknown> = {}) => ({ installment_id: 'i1', employee_id: 'e1', advance_id: 'a1', plan_id: 'pl1', method: 'fixed', plan_status: 'approved', due_month: '2026-11-01', status: 'due', reason: null, issue_date: '2026-10-10', wage_base_amount: '5000.00', agreed_amount: '500.00', policy_id: 'p1', policy_cap_amount: '1250.00', net_available_amount: '300.00', proposed_amount: '300.00', limited_by: 'net', shortfall_amount: '200.00', recovery_id: 'r1', recovery_origin: 'installment', recovery_amount: '300.00', recovery_status: 'selected', reviewed_by: null, reviewed_at: null, review_required: true, stale: false, stale_reasons: [], ...over });
const draftRef = { id: 'd1', status: 'draft', version: 3 };
const lines = [{ employee_id: 'e1', employee_number: 'E1', display_name: 'Employee', version: 4 }];
const selectCaps = ['payroll.view', 'payroll.employee_advance_recovery.view', 'payroll.employee_advance_recovery.select'];

describe('payroll installment proposals', () => {
  it('shows agreed, proposed, policy limit, net available and shortfall, and reviews explicitly', async () => {
    const onChanged = vi.fn();
    const requests = mockApi(r => r.url === '/api/payroll/drafts/d1/advance-installments' ? json({ period_month: '2026-11-01', installments: [row()], review_required: true, refresh_required: false }) : r.url.endsWith('/confirm') ? json({ reviewed: ['r1'] }) : undefined);
    render(<PayrollInstallmentProposals draft={draftRef} lines={lines} capabilities={selectCaps} onUnauthorized={vi.fn()} onChanged={onChanged} />);
    expect(await screen.findByText(/Payroll approval is blocked until they are reviewed/)).toBeInTheDocument();
    for (const label of ['Agreed', 'Proposed', 'Policy limit', 'Net available', 'Shortfall']) expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByText(/Limited by available net pay/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review and confirm' }));
    expect(writes(requests)).toHaveLength(0);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/does not reserve or post anything/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm review' }));
    await waitFor(() => expect(writes(requests)).toEqual([{ url: '/api/payroll/drafts/d1/employees/e1/advance-recoveries/confirm', method: 'POST', body: { recovery_ids: ['r1'], version: 4 } }]));
    expect(onChanged).toHaveBeenCalled();
  });

  it('explains stale reasons with the corrective action and blocks review until refresh', async () => {
    mockApi(r => r.url.endsWith('/advance-installments') ? json({ period_month: '2026-11-01', installments: [row({ stale: true, stale_reasons: ['NET_AVAILABLE_CHANGED', 'POLICY_CHANGED'] }), row({ installment_id: 'i2', advance_id: 'a2', recovery_id: 'r2' })], review_required: true, refresh_required: true }) : undefined);
    render(<PayrollInstallmentProposals draft={draftRef} lines={lines} capabilities={selectCaps} onUnauthorized={vi.fn()} onChanged={vi.fn()} />);
    expect(await screen.findByText(/Some proposals are out of date/)).toBeInTheDocument();
    expect(screen.getByText("The employee's available net pay changed.")).toBeInTheDocument();
    expect(screen.getByText('A different deduction policy is now in force.')).toBeInTheDocument();
    expect(screen.getByText(/press Refresh proposals for this employee/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review and confirm' })).toBeDisabled();
    expect(screen.getByText('Refresh the out-of-date proposals before reviewing.')).toBeInTheDocument();
  });

  it('refreshes only after a confirmation that lists released proposals and keeps manual and reserved recoveries', async () => {
    const requests = mockApi(r => r.url.endsWith('/advance-installments') ? json({ period_month: '2026-11-01', installments: [row({ reviewed_by: 'u9', review_required: false, stale: true, stale_reasons: ['WAGE_BASE_CHANGED'] }), row({ installment_id: 'i3', advance_id: 'a3', recovery_id: 'r3', recovery_origin: 'manual', review_required: false }), row({ installment_id: 'i4', advance_id: 'a4', recovery_id: 'r4', recovery_status: 'reserved', review_required: false })], review_required: false, refresh_required: true })
      : r.url.endsWith('/propose') ? json({ period_month: '2026-11-01', outcomes: [{ advance_id: 'a1', installment_id: 'i1', due_month: '2026-11-01', status: 'proposed', proposed_amount: '250.00', balance_amount: '1800.00', limited_by: 'net' }], warnings: [], released: [{ id: 'r1', advance_id: 'a1', amount: '300.00', reviewed: true }], policy_id: 'p1' }) : undefined);
    render(<PayrollInstallmentProposals draft={draftRef} lines={lines} capabilities={selectCaps} onUnauthorized={vi.fn()} onChanged={vi.fn()} />);
    expect(await screen.findByText(/Proposals never replace it/)).toBeInTheDocument();
    expect(screen.getByText(/Reserved recoveries are not changed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh proposals' }));
    expect(writes(requests)).toHaveLength(0);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
    expect(within(dialog).getByText(/Their review will be lost/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Manual selections and reserved recoveries are kept unchanged/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Release and recalculate' }));
    await waitFor(() => expect(writes(requests)).toEqual([{ url: '/api/payroll/drafts/d1/employees/e1/advance-installments/propose', method: 'POST', body: { refresh: true, version: 4 } }]));
    expect(await screen.findByText(/1 earlier proposal\(s\) released, 1 new proposal\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/Proposed 250.00 SAR/)).toBeInTheDocument();
  });

  it('shows proposals read-only without the selection permission or once payroll is approved', async () => {
    mockApi(r => r.url.endsWith('/advance-installments') ? json({ period_month: '2026-11-01', installments: [row()], review_required: true, refresh_required: false }) : undefined);
    const view = render(<PayrollInstallmentProposals draft={draftRef} lines={lines} capabilities={['payroll.view', 'payroll.employee_advance_recovery.view']} onUnauthorized={vi.fn()} onChanged={vi.fn()} />);
    expect(await screen.findByText(/needs the recovery selection permission/)).toBeInTheDocument();
    for (const name of ['Calculate proposals', 'Refresh proposals', 'Review and confirm']) expect(screen.queryByRole('button', { name })).toBeNull();
    view.unmount();
    render(<PayrollInstallmentProposals draft={{ ...draftRef, status: 'approved' }} lines={lines} capabilities={selectCaps} onUnauthorized={vi.fn()} onChanged={vi.fn()} />);
    expect(await screen.findByText(/shown read-only/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review and confirm' })).toBeNull();
  });

  it('renders proposal states in Arabic', async () => {
    mockApi(r => r.url.endsWith('/advance-installments') ? json({ period_month: '2026-11-01', installments: [row({ stale: true, stale_reasons: ['POLICY_CAP_CHANGED'] })], review_required: true, refresh_required: true }) : undefined);
    await act(async () => { await i18n.changeLanguage('ar'); });
    render(<PayrollInstallmentProposals draft={draftRef} lines={lines} capabilities={selectCaps} onUnauthorized={vi.fn()} onChanged={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'مقترحات أقساط السلف' })).toBeInTheDocument();
    expect(screen.getByText('تغيّر حد السياسة.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'تحديث المقترحات' })).toBeInTheDocument();
  });
});

describe('monthly payroll keeps installment proposals unless the user confirms', () => {
  const line = { id: 'line1', employee_id: 'e1', employee_number: 'E1', display_name: 'Employee', version: 1, salary: '1000.00', allowances: '0.00', legacy_allowances: '0.00', housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00', gross_earnings: '1000.00', net_payable: '700.00', recovery_total: '300.00' };
  const draft = { id: 'd1', period_month: '2026-11-01', currency_code: 'SAR', version: 1, status: 'draft', approved_at: null, approved_by_email: null, gross_earnings: '1000.00', employee_deductions: '0.00', employer_contributions: '0.00', net_payable: '700.00' };
  const caps = ['payroll.view', 'payroll.edit', 'payroll.employee_advance_recovery.view', 'payroll.employee_advance_recovery.select'];
  const setup = (putRecoveries: (body: any) => Response) => { let version = 1; return mockApi(r => {
    if (r.url === '/api/payroll/drafts?month=2026-11-01') return json({ draft, employees: [{ ...line, version }], available_employees: [{ id: 'e1', employee_number: 'E1', display_name: 'Employee', is_active: true }] });
    if (r.url === '/api/payroll/drafts/d1/employees/e1/advance-recoveries' && r.method === 'GET') return json({ advances: [{ advance_id: 'a1', original_amount: '3000.00', issue_date: '2026-10-10', description: 'Advance', recovered_amount: '0.00', reversed_amount: '0.00', recognized_balance: '0.00', reserved_balance: '0.00', available_balance: '3000.00', current_recovery_id: 'r1', current_amount: '300.00', current_status: 'selected', reservation_expires_at: null }] });
    if (r.url === '/api/payroll/drafts/d1/employees/e1' && r.method === 'PUT') { version = 2; return json({ draft, employees: [{ ...line, version }], available_employees: [] }); }
    if (r.url === '/api/payroll/drafts/d1/employees/e1/advance-recoveries' && r.method === 'PUT') return putRecoveries(r.body);
    if (r.url === '/api/payroll/drafts/d1/advance-installments') return json({ period_month: '2026-11-01', installments: [], review_required: false, refresh_required: false });
    return undefined;
  }); };

  it('does not resend an unchanged recovery selection when saving the payroll line', async () => {
    const requests = setup(() => json({}));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]!);
    expect(await screen.findByDisplayValue('300.00')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Overtime'), { target: { value: '10.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(requests.some(r => r.url === '/api/payroll/drafts/d1/employees/e1' && r.method === 'PUT')).toBe(true));
    expect(requests.some(r => r.url.endsWith('/advance-recoveries') && r.method === 'PUT')).toBe(false);
  });

  it('asks before replacing automatic proposals and keeps them when the user declines', async () => {
    const requests = setup(() => json({ code: 'PAYROLL_RECOVERY_PROPOSAL_REPLACE_CONFIRM_REQUIRED', details: { proposals: [{ id: 'r1', advance_id: 'a1', amount: '300.00', reviewed: true }] } }, 409));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]!);
    fireEvent.change(await screen.findByDisplayValue('300.00'), { target: { value: '100.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    const dialog = await screen.findByRole('dialog', { name: 'Replace automatic installment proposals?' });
    expect(within(dialog).getByText(/reviewed/)).toBeInTheDocument();
    const puts = () => requests.filter(r => r.url.endsWith('/advance-recoveries') && r.method === 'PUT');
    expect(puts()).toHaveLength(1);
    expect(puts()[0]!.body.confirm_replace_proposals).toBeUndefined();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep proposals' }));
    expect(await screen.findByText(/Automatic installment proposals were kept/)).toBeInTheDocument();
    expect(puts()).toHaveLength(1);
  });

  it('replaces proposals only after explicit confirmation', async () => {
    const requests = setup(body => body.confirm_replace_proposals ? json({ recoveries: body.recoveries }) : json({ code: 'PAYROLL_RECOVERY_PROPOSAL_REPLACE_CONFIRM_REQUIRED', details: { proposals: [{ id: 'r1', advance_id: 'a1', amount: '300.00', reviewed: false }] } }, 409));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]!);
    fireEvent.change(await screen.findByDisplayValue('300.00'), { target: { value: '100.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    const dialog = await screen.findByRole('dialog', { name: 'Replace automatic installment proposals?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace with my amounts' }));
    await waitFor(() => expect(requests.filter(r => r.url.endsWith('/advance-recoveries') && r.method === 'PUT')).toHaveLength(2));
    expect(requests.filter(r => r.url.endsWith('/advance-recoveries') && r.method === 'PUT')[1]!.body).toEqual({ recoveries: [{ advance_id: 'a1', amount: '100.00' }], version: 2, confirm_replace_proposals: true });
  });

  const linePuts = (requests: Req[]) => requests.filter(r => r.url === '/api/payroll/drafts/d1/employees/e1' && r.method === 'PUT');
  const recoveryPuts = (requests: Req[]) => requests.filter(r => r.url.endsWith('/advance-recoveries') && r.method === 'PUT');
  const saveWithRecovery = async (value: string) => {
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]!);
    fireEvent.change(await screen.findByDisplayValue('300.00'), { target: { value } });
    fireEvent.change(screen.getByLabelText('Overtime'), { target: { value: '10.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
  };

  it('reports a partial save: payroll line saved, recovery not saved, with a safe retry action', async () => {
    const requests = setup(() => json({ code: 'PAYROLL_DEDUCTION_LIMIT_EXCEEDED' }, 409));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    await saveWithRecovery('900.00');
    const banner = await screen.findByTestId('payroll-partial-save');
    expect(within(banner).getByText('Payroll line saved. Recovery amounts were not saved.')).toBeInTheDocument();
    expect(within(banner).getByText(/the saved payroll line is not sent again/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/exceeds the approved policy limit/);
    expect(screen.getByLabelText('Overtime')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Retry recovery amounts' })).toBeEnabled();
    expect(linePuts(requests)).toHaveLength(1);
    expect(recoveryPuts(requests)).toHaveLength(1);
  });

  it('retries only the recovery amounts with the saved line version and never resubmits the payroll line', async () => {
    let attempt = 0;
    const requests = setup(body => (++attempt === 1 ? json({ code: 'PAYROLL_DEDUCTION_LIMIT_EXCEEDED' }, 409) : json({ recoveries: body.recoveries })));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    await saveWithRecovery('900.00');
    await screen.findByTestId('payroll-partial-save');
    fireEvent.change(screen.getByDisplayValue('900.00'), { target: { value: '250.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry recovery amounts' }));
    await waitFor(() => expect(recoveryPuts(requests)).toHaveLength(2));
    expect(recoveryPuts(requests)[1]!.body).toEqual({ recoveries: [{ advance_id: 'a1', amount: '250.00' }], version: 2 });
    expect(linePuts(requests)).toHaveLength(1);
    await waitFor(() => expect(screen.queryByTestId('payroll-partial-save')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the proposal replacement confirmation during a recovery retry', async () => {
    let attempt = 0;
    const requests = setup(body => (++attempt === 1 ? json({ code: 'PAYROLL_CONFLICT' }, 409) : body.confirm_replace_proposals ? json({ recoveries: body.recoveries }) : json({ code: 'PAYROLL_RECOVERY_PROPOSAL_REPLACE_CONFIRM_REQUIRED', details: { proposals: [{ id: 'r1', advance_id: 'a1', amount: '300.00', reviewed: false }] } }, 409)));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    await saveWithRecovery('100.00');
    await screen.findByTestId('payroll-partial-save');
    fireEvent.click(screen.getByRole('button', { name: 'Retry recovery amounts' }));
    const dialog = await screen.findByRole('dialog', { name: 'Replace automatic installment proposals?' });
    expect(recoveryPuts(requests).map(r => r.body.confirm_replace_proposals)).toEqual([undefined, undefined]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace with my amounts' }));
    await waitFor(() => expect(recoveryPuts(requests)).toHaveLength(3));
    expect(recoveryPuts(requests)[2]!.body).toEqual({ recoveries: [{ advance_id: 'a1', amount: '100.00' }], version: 2, confirm_replace_proposals: true });
    expect(linePuts(requests)).toHaveLength(1);
  });

  it('closing after a partial save sends nothing and states what was and was not saved', async () => {
    const requests = setup(() => json({ code: 'PAYROLL_DEDUCTION_LIMIT_EXCEEDED' }, 409));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    await saveWithRecovery('900.00');
    await screen.findByTestId('payroll-partial-save');
    const before = writes(requests).length;
    fireEvent.click(screen.getByRole('button', { name: 'Close without saving recovery' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByText('Payroll line saved. Recovery amounts were not saved; the previous recovery selection is unchanged.')).toBeInTheDocument();
    expect(writes(requests)).toHaveLength(before);
  });

  it('shows the partial-save state in Arabic', async () => {
    setup(() => json({ code: 'PAYROLL_DEDUCTION_LIMIT_EXCEEDED' }, 409));
    render(<MonthlyPayroll companyId="company-1" capabilities={caps} onUnauthorized={vi.fn()} />);
    await saveWithRecovery('900.00');
    await screen.findByTestId('payroll-partial-save');
    await act(async () => { await i18n.changeLanguage('ar'); });
    expect(screen.getByText('حُفظ سطر المسير. لم تُحفظ مبالغ الاسترداد.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'إعادة محاولة حفظ الاسترداد' })).toBeInTheDocument();
  });

  it('explains unreviewed and stale proposal approval refusals', async () => {
    mockApi(r => r.url === '/api/payroll/drafts?month=2026-11-01' ? json({ draft, employees: [line], available_employees: [] }) : r.url.endsWith('/approve') ? json({ code: 'PAYROLL_RECOVERY_PROPOSAL_STALE' }, 409) : undefined);
    render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view', 'payroll.approve']} onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve payroll' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve payroll' }));
    expect(await screen.findByText(/Some proposals are out of date. Refresh them, then review again./)).toBeInTheDocument();
  });
});

describe('localization parity', () => {
  it('has the same keys in Arabic and English', () => {
    const keys = (o: object, p = ''): string[] => Object.entries(o).flatMap(([k, v]) => typeof v === 'object' && v !== null ? keys(v, `${p}${k}.`) : [`${p}${k}`]).sort();
    expect(keys(advanceInstallmentsAr)).toEqual(keys(advanceInstallmentsEn));
    const placeholders = (s: string) => (s.match(/{{\w+}}/g) ?? []).sort().join();
    const flat = (o: any, p = ''): [string, string][] => Object.entries(o).flatMap(([k, v]) => typeof v === 'object' ? flat(v, `${p}${k}.`) : [[`${p}${k}`, v as string]]);
    const ar = new Map(flat(advanceInstallmentsAr));
    for (const [k, v] of flat(advanceInstallmentsEn)) expect([k, placeholders(ar.get(k)!)]).toEqual([k, placeholders(v)]);
  });
});
