import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import i18n from '../i18n';

describe('legacy selectedPeriodId state', () => {
  beforeEach(async () => { await i18n.changeLanguage('en'); vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: { id: 'u1', email: 'user@example.com' }, allowedCompanies: [{ id: 'co-1', name: 'Company One', name_ar: null }], activeCompanyId: 'co-1', capabilities: ['fiscal_year.view', 'document.view'] }), { status: 200 }))); });
  it('removes the obsolete unscoped localStorage key without migrating it into the scoped keys', async () => {
    window.localStorage.setItem('selectedPeriodId', 'legacy-period');
    render(<AuthProvider><App/></AuthProvider>);
    expect(await screen.findByRole('heading', { name: 'Financial overview' })).toBeInTheDocument();
    expect(window.localStorage.getItem('selectedPeriodId')).toBeNull();
    const scoped = Object.keys(window.localStorage).filter(key => key.startsWith('eqfal_selectedPeriodId_'));
    for (const key of scoped) expect(window.localStorage.getItem(key)).not.toBe('legacy-period');
  });
});
