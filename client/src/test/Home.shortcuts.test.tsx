import { fireEvent, render, screen, within } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeShortcuts, MAX_HOME_SHORTCUTS } from '../components/HomeShortcuts';
import i18n from '../i18n';

const ALL = ['document.view', 'obligation.view', 'bank.view', 'payroll.view', 'accounting.view', 'monthly_close.view', 'asset.view', 'vat.view', 'partner.view', 'correction.view'];
const navigate = vi.fn();
const navigateToDestination = vi.fn();
const renderShortcuts = (capabilities: string[], userId = 'user-1') =>
  render(<HomeShortcuts capabilities={capabilities} userId={userId} navigate={navigate} navigateToDestination={navigateToDestination} />);
const shortcutIds = (container: HTMLElement) => [...container.querySelectorAll('[data-shortcut]')].map(el => el.getAttribute('data-shortcut'));

describe('Home quick-access shortcuts', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  it('shows the eight owner-approved defaults and opens existing pages', () => {
    const { container } = renderShortcuts(ALL);
    expect(shortcutIds(container)).toEqual(['sales', 'purchases', 'documents', 'banks', 'obligations', 'monthlyPayroll', 'accounting', 'monthlyClose']);
    fireEvent.click(screen.getByRole('button', { name: 'Banking and Reconciliation' }));
    expect(navigateToDestination).toHaveBeenCalledWith('banks', { section: 'reconciliation' });
    fireEvent.click(screen.getByRole('button', { name: 'Accounting Entries' }));
    expect(navigateToDestination).toHaveBeenCalledWith('accounting', { accountingTab: 'journals' });
    fireEvent.click(container.querySelector('[data-shortcut="monthlyClose"]')!);
    expect(navigate).toHaveBeenCalledWith('monthlyClose');
  });

  it('hides shortcuts to pages the user is not authorized to open', () => {
    const { container } = renderShortcuts(['document.view']);
    expect(shortcutIds(container)).toEqual(['documents']);
  });

  it('persists customization per user and never allows more than eight', () => {
    const first = renderShortcuts(ALL);
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const editor = first.container.querySelector('#home-shortcuts-editor') as HTMLElement;
    const assets = within(editor).getByRole('checkbox', { name: 'Fixed Assets' }) as HTMLInputElement;
    expect(assets.disabled).toBe(true);
    fireEvent.click(within(editor).getByRole('checkbox', { name: 'Documents' }));
    expect(assets.disabled).toBe(false);
    fireEvent.click(assets);
    expect(within(editor).getAllByRole('checkbox').filter(c => (c as HTMLInputElement).checked)).toHaveLength(MAX_HOME_SHORTCUTS);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(shortcutIds(first.container)).toContain('assets');
    expect(shortcutIds(first.container)).not.toContain('documents');
    first.unmount();

    const again = renderShortcuts(ALL);
    expect(shortcutIds(again.container)).toContain('assets');
    again.unmount();
    const otherUser = renderShortcuts(ALL, 'user-2');
    expect(shortcutIds(otherUser.container)).toContain('documents');
    expect(shortcutIds(otherUser.container)).not.toContain('assets');
  });

  it('does not show a stored shortcut after its permission is removed', () => {
    window.localStorage.setItem('eqfal.home.shortcuts.user-1', JSON.stringify(['assets', 'documents']));
    const { container } = renderShortcuts(['document.view']);
    expect(shortcutIds(container)).toEqual(['documents']);
  });
});
