import { vi } from 'vitest';
// Regression (CI flake): on a slow runner React's passive effects run late. Delay the scheduler (before React loads) to reproduce that deterministically.
// A late effect from the first render must not discard an edit draft the user just started.
vi.hoisted(() => { (globalThis as { setImmediate: unknown }).setImmediate = (fn: () => void) => setTimeout(fn, 40); });
import { fireEvent, render, screen, within } from '@testing-library/react';
import { it, expect } from 'vitest';
import i18n from '../i18n';
import { Accounting } from '../components/Accounting';
const bank = { id: '00000000-0000-4000-8000-000000000001', code: '1000', name: 'Bank', account_type: 'asset', parent_account_id: null, is_active: true, is_used: true };
it('keeps edit mode when passive effects of the first render run late', async () => {
  await i18n.changeLanguage('ar'); window.history.replaceState(null, '', '/?page=accounting');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/accounts') return new Response(JSON.stringify({ accounts: [bank] }));
    if (url.startsWith('/api/account-classifications')) return new Response(JSON.stringify({ accounts: [] }));
    if (url === '/api/fiscal-years') return new Response(JSON.stringify({ fiscalYears: [] }));
    if (url === '/api/journals') return new Response(JSON.stringify({ journals: [] }));
    return new Response(JSON.stringify({ sources: [] }));
  }));
  render(<Accounting canView canCreateChart canEditChart canCreateJournal={false} canEditJournal={false} canPost={false} onUnauthorized={vi.fn()} />);
  await screen.findAllByText('Bank');
  const panel = screen.getByRole('complementary');
  const form = panel.querySelector('form')!;
  fireEvent.click(within(panel).getByRole('button', { name: 'تعديل' }));
  expect(form).toHaveAttribute('data-mode', 'edit');
});
