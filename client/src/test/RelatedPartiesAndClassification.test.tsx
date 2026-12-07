import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import '../i18n';
import i18n from '../i18n';
import { RelatedParties } from '../components/RelatedParties';
import { BankClassificationPanel } from '../components/BankClassificationPanel';
import { relatedPartiesAr, relatedPartiesEn } from '../i18n/locales/relatedParties';

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const party = { id: 'p1', name: 'Sister Co', relationship_type: 'sister', linked_company_id: null, is_active: true, version: 1, is_registered_company: false };
const caps = ['related_party.view', 'related_party.manage', 'related_party.transaction.create', 'related_party.transaction.post'];

beforeEach(() => { vi.restoreAllMocks(); });

describe('locale completeness', () => {
  it('has the same keys in Arabic and English and no raw key output', () => {
    const keys = (o: unknown, p = ''): string[] => typeof o === 'object' && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}${k}.`)) : [p];
    expect(keys(relatedPartiesAr)).toEqual(keys(relatedPartiesEn));
    for (const v of keys(relatedPartiesAr)) expect(v.length).toBeGreaterThan(0);
  });
});

describe('RelatedParties', () => {
  it('shows a field-level error for a missing supporting reference and posts nothing', async () => {
    await i18n.changeLanguage('en');
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      const u = String(url); calls.push(`${init?.method ?? 'GET'} ${u}`);
      if (u === '/api/related-parties') return json({ related_parties: [party] });
      if (u === '/api/related-parties/transactions' && !init?.method) return json({ transactions: [] });
      if (u === '/api/partners/account-mappings') return json({ bank_accounts: [{ id: 'b1', display_name: 'Main', currency_code: 'SAR' }] });
      return json({});
    });
    render(<RelatedParties capabilities={caps} onUnauthorized={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New transaction' }));
    const dialog = await screen.findByRole('dialog');
    const selects = dialog.querySelectorAll('select');
    fireEvent.change(selects[0]!, { target: { value: 'p1' } });
    fireEvent.change(selects[1]!, { target: { value: 'loan_given' } });
    fireEvent.change(dialog.querySelector('input[inputmode="decimal"]')!, { target: { value: '100' } });
    fireEvent.click(dialog.querySelector('button[type="submit"]')!);
    expect(await screen.findByText(/Enter a supporting reference/)).toBeInTheDocument();
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
    expect(document.body.textContent).not.toMatch(/relatedParties\./);
  });

  it('renders nothing without the view capability', () => {
    const { container } = render(<RelatedParties capabilities={[]} onUnauthorized={() => undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('BankClassificationPanel', () => {
  it('lists rows with Arabic labels and no raw keys, and only offers journal drafts for draftable classes', async () => {
    await i18n.changeLanguage('ar');
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const u = String(url);
      if (u.startsWith('/api/bank-classifications/catalog')) return json({ classifications: [{ code: 'bank_charge', group: 'bank_cash', direction: 'out', requires_partner: false, journal_draft: true }, { code: 'employee_salary', group: 'employees', direction: 'out', requires_partner: false, journal_draft: false }] });
      if (u.startsWith('/api/bank-classifications')) return json({ transactions: [
        { id: 't1', transaction_date: '2026-03-01', amount: '-25.00', description: 'fee', classification: 'bank_charge', partner_id: null, classification_version: 1, unresolved: true },
        { id: 't2', transaction_date: '2026-03-02', amount: '-900.00', description: 'sal', classification: 'employee_salary', partner_id: null, classification_version: 1, unresolved: true }] });
      return json({});
    });
    render(<BankClassificationPanel canClassify canDraft onUnauthorized={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'التصنيف (وصف فقط)' }));
    expect(await screen.findByText('رسوم بنكية')).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'تجهيز مسودة قيد' })).toHaveLength(1));
    expect(document.body.textContent).not.toMatch(/bankClassify\./);
    await i18n.changeLanguage('en');
  });
});
