import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { Vat } from '../components/Vat';
import { fireEvent, render, screen, waitFor, within } from './test-utils';

/** G-04 and G-05 on the VAT page: the difference, its correction entry, and the tax periods the year still needs. */
const blockers = { unapproved_documents: 0, missing_reviews: 0, pending_reviews: 0, vat_recoverability_pending: 0, vat_ledger_mismatches: 1, vat_adjustments_pending: 0, vat_accounts_missing: 0, total: 1 };
const period = { id: 'vat-1', fiscal_year_id: 'fy', period_start: '2026-01-01', period_end: '2026-03-31', status: 'open', ready: false, blockers };
const item = { subject_type: 'document', subject_id: 'd1', label: 'rent.pdf', tax_date: '2026-02-10', first_posted_on: '2026-02-10', status: 'difference', expected_output: '0.00', expected_input: '7.50', posted_output: '0.00', posted_input: '15.00',
  correction_output: '0.00', correction_input: '-7.50', late_document_date: null, correctable: true };
const totals = { reported_output: '0.00', posted_output: '0.00', timing_output: '0.00', unresolved_output: '0.00', reported_input: '7.50', posted_input: '15.00', timing_input: '0.00', unresolved_input: '-7.50', gross_input: '15.00' };
const vatAccount = { id: 'a-vat', code: '1300', name: 'Input VAT', name_ar: 'ضريبة المدخلات', name_en: 'Input VAT' };
const accounts = [
  { ...vatAccount, account_type: 'asset', is_active: true, cash_role: 'non_cash' }, { id: 'a-rent', code: '5100', name: 'Rent', name_ar: 'إيجار', name_en: 'Rent', account_type: 'expense', is_active: true, cash_role: 'non_cash' },
  { id: 'a-bank', code: '1010', name: 'Bank', account_type: 'asset', is_active: true, cash_role: 'bank' }, { id: 'a-re', code: '3200', name: 'Retained earnings', name_en: 'Retained earnings', account_type: 'equity', is_active: true, cash_role: 'non_cash' },
];
const integrity = (over: object = {}) => ({ missing_accounts: [], unresolved: [item], timing: [], totals, checked_items: 3, ...over });
type Setup = { overview?: object; coverage?: object; prior?: object | null; refuse?: { status: number; body: object }; props?: object };

function setup({ overview, coverage = { applicable: true, missing: [], incomplete: [] }, prior = null, refuse, props = {} }: Setup = {}) {
  const calls: Array<{ url: string; method: string; body: any }> = [], onNavigate = vi.fn();
  let refusal = refuse;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url === '/api/vat-periods' && init?.method === 'POST') return json({ id: 'new' }, 201);
    if (url === '/api/vat-periods') return json({ periods: [period] });
    if (url === '/api/fiscal-years') return json({ fiscalYears: [{ id: 'fy', name: 'FY 2026', start_date: '2026-01-01', end_date: '2026-12-31' }] });
    if (url.startsWith('/api/vat-ledger-differences')) return json(overview ?? { applicable: true, integrity: integrity(), corrections: [] });
    if (url.startsWith('/api/vat-period-coverage')) return json(coverage);
    if (url === '/api/accounts') return json({ accounts });
    if (url === '/api/restatements') return json({ restatements: [{ id: 'rs1', title: 'Restated 2025', status: 'approved', fiscal_year_id: 'fy25' }, { id: 'rs2', title: 'Draft', status: 'draft', fiscal_year_id: 'fy25' }] });
    if (url.startsWith('/api/vat-corrections/preview')) return json({ item, vat_lines: [{ account: vatAccount, debit: '0.00', credit: '7.50' }], offset: { debit: '7.50', credit: '0.00' },
      prior_period: prior && { ...prior, material_needs_retained_earnings: url.includes('offset_account_id=a-rent') ? true : null } });
    if (url === '/api/vat-corrections') { if (refusal) { const r = refusal; refusal = undefined; return json(r.body, r.status); } return json({ id: 'c1' }, 201); }
    return json({ period, documents: [] });
  }));
  render(<Vat canView canReview canClose canReopen canViewAccounting canPostCorrection onNavigate={onNavigate} onUnauthorized={vi.fn()} {...props} />);
  return { calls, onNavigate, posted: () => calls.filter((c) => c.url === '/api/vat-corrections') };
}
const openDialog = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Correct rent.pdf' })); const dialog = await screen.findByRole('dialog', { name: 'VAT correction entry' }); return { dialog, offset: await within(dialog).findByRole('combobox', { name: /Account that carried the VAT/ }) }; };
beforeEach(async () => { await i18n.changeLanguage('en'); vi.restoreAllMocks(); });

describe('VAT against the ledger', () => {
  it('lists the difference with its reason and posts exactly the difference the user was shown', async () => {
    const { posted } = setup();
    const card = await screen.findByRole('region', { name: 'VAT against the ledger' });
    expect(within(card).getByText('The posted VAT differs from the reviewed VAT.')).toBeInTheDocument();
    const { dialog, offset } = await openDialog();
    await within(offset).findByRole('option', { name: '5100 — Rent' });
    // VAT and bank accounts are never offered
    expect(within(offset).queryByRole('option', { name: /1300|1010/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Post correction' })).toBeDisabled();
    fireEvent.change(offset, { target: { value: 'a-rent' } });
    const entry = await within(dialog).findByRole('region', { name: 'Correction entry' });
    expect(within(entry).getByText('5100 — Rent')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason for the correction' }), { target: { value: 'Half is recoverable' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Post correction' }));
    await screen.findByText('The correction entry is posted.');
    expect(posted()[0]!.body).toMatchObject({ subject_type: 'document', subject_id: 'd1', offset_account_id: 'a-rent', expected_output: '0.00', expected_input: '-7.50', reason: 'Half is recoverable' });
    expect(posted()[0]!.body).not.toHaveProperty('materiality');
  });

  it('asks for the IAS 8 assessment of a closed year, retained earnings and the approved restatement', async () => {
    const { posted } = setup({ prior: { fiscal_year_id: 'fy25', name: 'FY 2025', required_restatements: [{ fiscal_year_id: 'fy25', name: 'FY 2025', balances: [{ account: accounts[1], debit: '7.50', credit: '0.00' }] }] } });
    const { dialog, offset } = await openDialog();
    await within(offset).findByRole('option', { name: '5100 — Rent' });
    fireEvent.change(offset, { target: { value: 'a-rent' } });
    expect(within(dialog).getByText('The error was posted in FY 2025, which is closed.')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Effect on closed fiscal years' }), { target: { value: 'material' } });
    fireEvent.change(await within(dialog).findByRole('combobox', { name: 'Retained earnings account' }), { target: { value: 'a-re' } });
    const restatement = within(dialog).getByRole('combobox', { name: 'Approved restatement of FY 2025' });
    await within(restatement).findByRole('option', { name: 'Restated 2025' });
    expect(within(restatement).queryByRole('option', { name: 'Draft' })).toBeNull();
    fireEvent.change(restatement, { target: { value: 'rs1' } });
    fireEvent.change(dialog.querySelector('textarea[name="basis"]')!, { target: { value: 'Above 5% of profit' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason for the correction' }), { target: { value: 'Wrong VAT' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Post correction' }));
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0]!.body).toMatchObject({ materiality: 'material', materiality_basis: 'Above 5% of profit', retained_earnings_account_id: 'a-re', restatement_ids: ['rs1'] });
  });

  it('keeps the dialog open with a translated refusal and shows the difference again when it changed', async () => {
    await i18n.changeLanguage('ar');
    const { calls } = setup({ refuse: { status: 409, body: { error: 'raw server text', code: 'VAT_CORRECTION_CHANGED' } } });
    fireEvent.click(await screen.findByRole('button', { name: 'تصحيح rent.pdf' }));
    const dialog = await screen.findByRole('dialog', { name: 'قيد تصحيح الضريبة' }), offset = await within(dialog).findByRole('combobox', { name: /الحساب الذي حُمّلت عليه الضريبة/ });
    await within(offset).findByRole('option', { name: '5100 — إيجار' });
    fireEvent.change(offset, { target: { value: 'a-rent' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'سبب التصحيح' }), { target: { value: 'سبب' } });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'ترحيل التصحيح' })).toBeEnabled());
    const before = calls.filter((c) => c.url.includes('/preview')).length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'ترحيل التصحيح' }));
    expect(await within(dialog).findByText(/تغيّر الفرق منذ عرضه/)).toBeInTheDocument();
    expect(within(dialog).queryByText('raw server text')).toBeNull();
    await waitFor(() => expect(calls.filter((c) => c.url.includes('/preview')).length).toBe(before + 1));
  });

  it('offers no correction without the permission, and none for an item whose own entry is still missing', async () => {
    const waiting = { ...item, subject_id: 'd2', label: 'late.pdf', status: 'not_recognised', correctable: false, first_posted_on: null };
    const { onNavigate } = setup({ overview: { applicable: true, integrity: integrity({ unresolved: [item, waiting] }), corrections: [] }, props: { canPostCorrection: false } });
    expect(await screen.findByText(/An accountant with VAT review/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Correct / })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Post its entry' }));
    expect(onNavigate).toHaveBeenCalledWith('accounting', { accountingTab: 'sources', sourceFrom: '2026-02-10', sourceTo: '2026-02-10' });
  });

  it('shows timing differences apart, and leads to the account mapping while VAT accounts are missing', async () => {
    const { onNavigate } = setup({ overview: { applicable: true, integrity: integrity({ unresolved: [], missing_accounts: ['vat_settlement'], timing: [{ ...item, status: 'timing_difference', label: 'march.pdf', first_posted_on: '2026-04-02' }] }), corrections: [] } });
    const card = await screen.findByRole('region', { name: 'VAT against the ledger' });
    expect(within(card).getByRole('heading', { name: 'Timing differences' })).toBeInTheDocument();
    expect(within(card).getByText('march.pdf')).toBeInTheDocument();
    expect(within(card).getByRole('alert')).toHaveTextContent('VAT settlement');
    fireEvent.click(within(card).getByRole('button', { name: 'Open account mapping' }));
    expect(onNavigate).toHaveBeenCalledWith('invoiceMappings', {});
  });
});

describe('Tax periods of the fiscal year', () => {
  it('creates a missing period, also one that ends in the next year, under the year it starts in', async () => {
    const { calls } = setup({ coverage: { applicable: true, missing: [{ start: '2026-12-01', end: '2027-02-28' }], incomplete: [{ id: 'vat-1', start: '2026-01-01', end: '2026-03-31', status: 'closed', return_status: null }] } });
    const card = await screen.findByRole('region', { name: 'Tax periods of the fiscal year' });
    expect(await within(card).findByText('Return not filed')).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'Create period' }));
    await waitFor(() => expect(calls.find((c) => c.url === '/api/vat-periods' && c.method === 'POST')?.body).toEqual({ fiscal_year_id: 'fy', period_start: '2026-12-01', period_end: '2027-02-28' }));
  });
});
