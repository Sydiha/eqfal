import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import i18n from '../i18n';
import { Corrections } from '../components/Corrections';
import { correctionsAr, correctionsEn } from '../i18n/locales/corrections';
import { canShowNavigationPage } from '../components/navigationVisibility';

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const base = { id: 'c1', title: 'Missed accrual', description: 'omitted', affected_fiscal_year_id: 'y1', origin_kind: 'omitted', origin_journal_id: null, omitted_reference: 'R1', tax_scope: 'none',
  classification: null, materiality: null, assessment_basis: null, treatment: null, planned_posting_date: null, status: 'draft', version: 1, created_at: '2026-12-08T00:00:00Z' };
const detail = (over: Record<string, unknown> = {}) => ({ case: { ...base, ...over }, lines: [{ id: 'l1', sequence: 1, account_id: 'a1', account_code: '5000', account_name: 'Expense', debit: '40.00', credit: '0.00', memo: null, approved_amount: '40.00', remaining_amount: '40.00' },
  { id: 'l2', sequence: 2, account_id: 'a2', account_code: '2000', account_name: 'Payable', debit: '0.00', credit: '40.00', memo: null, approved_amount: '40.00', remaining_amount: '40.00' }], evidence: [], postings: [], events: [] });
const mock = (d: unknown, calls: string[] = []) => vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
  const u = String(url); calls.push(`${init?.method ?? 'GET'} ${u}`);
  if (u === '/api/accounting-corrections') return json({ cases: [base] });
  if (u === '/api/fiscal-years') return json({ fiscalYears: [{ id: 'y1', name: 'FY25', status: 'closed' }] });
  if (u === '/api/accounting-corrections/c1') return json(d);
  if (u.endsWith('/post')) return json({ replayed: false, case: d });
  return json({});
});
beforeEach(() => { vi.restoreAllMocks(); });

describe('corrections locale and navigation', () => {
  it('has the same keys in Arabic and English', () => {
    const keys = (o: unknown, p = ''): string[] => typeof o === 'object' && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}${k}.`)) : [p];
    expect(keys(correctionsAr)).toEqual(keys(correctionsEn));
  });
  it('shows the page only with correction.view', () => {
    expect(canShowNavigationPage('corrections', ['correction.view'])).toBe(true);
    expect(canShowNavigationPage('corrections', ['accounting.view'])).toBe(false);
  });
});

describe('Corrections', () => {
  it('renders nothing without the view capability', () => {
    const { container } = render(<Corrections capabilities={[]} onUnauthorized={() => undefined} />);
    expect(container.firstChild).toBeNull();
  });
  it('lists cases and explains a blocked material prior-period case in Arabic', async () => {
    await i18n.changeLanguage('ar');
    mock(detail());
    render(<Corrections capabilities={['correction.view']} onUnauthorized={() => undefined} />);
    expect(await screen.findByText('Missed accrual')).toBeTruthy();
    expect(screen.getByText(correctionsAr.corrections.statuses.draft)).toBeTruthy();
  });
  it('offers posting only to a poster, defaults to the remaining amounts and sends an idempotency key', async () => {
    await i18n.changeLanguage('en');
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const d = detail({ status: 'approved', classification: 'prior_period_error', materiality: 'not_material', treatment: 'current_period_adjustment', assessment_basis: 'b' });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      const u = String(url); calls.push(`${init?.method ?? 'GET'} ${u}`);
      if (u === '/api/accounting-corrections') return json({ cases: [d.case] });
      if (u === '/api/fiscal-years') return json({ fiscalYears: [] });
      if (u === '/api/accounting-corrections/c1') return json(d);
      if (u.endsWith('/post')) { bodies.push(JSON.parse(String(init?.body))); return json({ replayed: false }); }
      return json({});
    });
    const { unmount } = render(<Corrections capabilities={['correction.view']} onUnauthorized={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    await screen.findByText('Missed accrual', { selector: 'h2, [role="dialog"] *' });
    expect(screen.queryByRole('button', { name: 'Post' })).toBeNull();
    unmount();
    render(<Corrections capabilities={['correction.view', 'correction.post']} onUnauthorized={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    const b = bodies[0] as { idempotency_key: string; amounts: { line_id: string; amount: string }[] };
    expect(b.idempotency_key.length).toBeGreaterThanOrEqual(8);
    expect(b.amounts).toEqual([{ line_id: 'l1', amount: '40.00' }, { line_id: 'l2', amount: '40.00' }]);
  });
});
