import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n';
import { ExternalAudit, isExternalAuditorOnly } from '../components/ExternalAudit';
import { canShowNavigationPage } from '../components/navigationVisibility';

vi.mock('../context/CompanyContext', () => ({ useCompany: () => ({ activeCompanyId: 'c1', activeCompany: { name: 'Co' } }) }));
afterEach(() => vi.restoreAllMocks());

describe('external audit UI', () => {
  it('limits navigation and the auditor-only landing to the exact capability', () => {
    expect(canShowNavigationPage('externalAudit', ['external_audit.access'])).toBe(true);
    expect(canShowNavigationPage('externalAudit', ['external_audit.grant.manage'])).toBe(true);
    expect(canShowNavigationPage('externalAudit', ['accounting.view'])).toBe(false);
    expect(isExternalAuditorOnly(['external_audit.access'])).toBe(true);
    expect(isExternalAuditorOnly(['external_audit.access', 'accounting.view'])).toBe(false);
  });
  it.each(['en', 'ar'])('shows the empty state for an auditor with no granted year (%s)', async (lng) => {
    await i18n.changeLanguage(lng);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ years: [] }), { status: 200 })));
    render(<I18nextProvider i18n={i18n}><ExternalAudit capabilities={['external_audit.access']} onUnauthorized={() => {}} /></I18nextProvider>);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(i18n.t('externalAudit.noYears')));
    expect(screen.queryByRole('button', { name: /revoke|إلغاء/ })).toBeNull();
  });
  it('shows the grant administration only to managers', async () => {
    await i18n.changeLanguage('en');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(String(url).includes('options') ? { members: [], fiscal_years: [] } : { grants: [] }), { status: 200 })));
    render(<I18nextProvider i18n={i18n}><ExternalAudit capabilities={['external_audit.grant.manage']} onUnauthorized={() => {}} /></I18nextProvider>);
    expect(await screen.findByText(i18n.t('externalAudit.noGrants'))).toBeInTheDocument();
  });
  it('renders nothing without either capability', () => {
    const { container } = render(<ExternalAudit capabilities={['accounting.view']} onUnauthorized={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});
