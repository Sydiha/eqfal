import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n';
import { ExternalAudit, isExternalAuditorOnly } from '../components/ExternalAudit';
import { canShowNavigationPage } from '../components/navigationVisibility';

const exported: any[] = [];
vi.mock('../export/downloadExport', async (orig) => ({ ...(await orig<any>()), downloadCsv: (d: any) => { exported.push(d); } }));
vi.mock('../context/CompanyContext', () => ({ useCompany: () => ({ activeCompanyId: 'c1', activeCompany: { name: 'Co' } }), useOptionalCompany: () => ({ activeCompanyId: 'c1', activeCompany: { name: 'Co' } }) }));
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

const acct = { id: 'a1', code: '1000', name: 'Bank', name_ar: 'البنك', name_en: 'Bank', account_type: 'asset' };
const mkPkg = (over: Record<string, unknown> = {}, glNext: number | null = null) => ({
  meta: { company: { name: 'Co', name_ar: null }, fiscal_year: { id: 'f1', name: 'FY25', start_date: '2025-01-01', end_date: '2025-12-31', status: 'closed', expires_at: null }, reporting_period: { start_date: '2025-01-01', end_date: '2025-12-31' }, generated_at: '2026-01-01T00:00:00Z', package_state: 'draft', fiscal_year_closed: true, drift: false,
    fingerprint: { version: null }, limitations: ['LIVE_DATA_NOT_IMMUTABLE_SNAPSHOT'], excluded_sections: [], package_complete: glNext === null, page_token: 'a'.repeat(64), unavailable_sections: [], incomplete_sections: glNext === null ? [] : ['general_ledger'], ...over },
  reconciliation: { checks: [] },
  sections: [
    { key: 'trial_balance', source: 's', status: 'available', completeness: 'complete', detail_level: 'full', data: { accounts: [{ account_id: 'a1', code: '1000', name: 'Bank', name_ar: null, name_en: null, debit_movement: '100.00', credit_movement: '0.00', debit_balance: '100.00', credit_balance: '0.00' }] } },
    { key: 'general_ledger', source: 's', status: 'available', completeness: glNext === null ? 'complete' : 'incomplete', detail_level: 'full', data: { accounts: [{ account_id: 'a1', code: '1000', ledger: { account: acct, activity: [{ accounting_date: '2025-02-01', journal_id: 'j1', reference: 'JV-1', description: 'Posted sale', debit: '100.00', credit: '0.00', running_balance: '100.00' }] } }], accounts_with_activity: 2, truncated: glNext !== null, next_offset: glNext } },
    { key: 'statement_of_financial_position', source: 's', status: 'available', completeness: 'complete', detail_level: 'full', data: { statement: 'financial_position', sections: [{ category: 'current_asset', accounts: [{ account_id: 'a1', code: '1000', name: 'Bank', amount: '100.00' }], total: '100.00' }], current_period_earnings: '0.00', accounting_equation: { balanced: true } } },
    { key: 'profit_or_loss', source: 's', status: 'unavailable', completeness: 'unknown', detail_level: 'full', data: null, reason_code: 'FINANCIAL_STATEMENT_UNMAPPED' },
    { key: 'supporting_documents', source: 's', status: 'available', completeness: 'complete', detail_level: 'full', data: { documents: [], truncated: false, next_offset: null, exceptions: { documents_not_approved: [], documents_not_approved_count: 0, manual_obligations_without_document: 0 } } },
  ] });
const stubApi = (pkg: any, extra: (url: string) => any = () => undefined) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  const u = String(url); const x = extra(u); if (x) return x;
  if (u.endsWith('/years')) return new Response(JSON.stringify({ years: [{ id: 'f1', name: 'FY25', start_date: '2025-01-01', end_date: '2025-12-31', status: 'closed', expires_at: null }] }), { status: 200 });
  return new Response(JSON.stringify(pkg), { status: 200 });
}));
const mount = () => render(<I18nextProvider i18n={i18n}><ExternalAudit capabilities={['external_audit.access']} onUnauthorized={() => {}} /></I18nextProvider>);
const openPackage = async () => { fireEvent.click(await screen.findByRole('button', { name: i18n.t('externalAudit.view') })); await screen.findByText(i18n.t('externalAudit.limitationsTitle')); };

describe('external audit package export and consistency (client)', () => {
  it('shows a safe, actionable Arabic and English reason for unavailable statements (never a raw code)', async () => {
    const pkg = mkPkg(); pkg.sections.push({ key: 'cash_flow', source: 's', status: 'unavailable', completeness: 'unknown', detail_level: 'full', data: null, reason_code: 'CASH_FLOW_CLASSIFICATION_BLOCKED' } as any, { key: 'changes_in_equity', source: 's', status: 'unavailable', completeness: 'unknown', detail_level: 'full', data: null, reason_code: 'ERROR' } as any);
    for (const lang of ['en', 'ar']) {
      await i18n.changeLanguage(lang); stubApi(pkg); const { unmount } = mount(); await openPackage();
      expect((await screen.findAllByText(i18n.t('externalAudit.reasons.CASH_FLOW_CLASSIFICATION_BLOCKED'))).length).toBeGreaterThan(0);
      expect(screen.getAllByText(i18n.t('externalAudit.reasons.SECTION_UNAVAILABLE')).length).toBeGreaterThan(0); // unknown code falls back to the generic safe text
      expect(screen.queryByText('CASH_FLOW_CLASSIFICATION_BLOCKED')).toBeNull(); expect(screen.queryByText('ERROR')).toBeNull();
      unmount();
    }
    expect(i18n.t('externalAudit.reasons.CASH_FLOW_CLASSIFICATION_BLOCKED', { lng: 'ar' })).toMatch(/[\u0600-\u06FF]/);
  });
  it('exports the detailed trial balance, statements and general ledger and lists unavailable reports instead of dropping them', async () => {
    await i18n.changeLanguage('en'); exported.length = 0; stubApi(mkPkg()); mount(); await openPackage();
    fireEvent.click(await screen.findByRole('button', { name: 'Export CSV' }));
    const text = JSON.stringify(exported[0].rows);
    expect(text).toContain('1000 — Bank'); expect(text).toContain('Posted sale'); // ledger line
    expect(text).toContain(i18n.t('accounting.tabs.financialPosition')); expect(text).toContain('current_asset'.length ? i18n.t('accounting.statements.categories.current_asset') : '');
    expect(text).toContain(i18n.t('externalAudit.reasons.SECTION_UNAVAILABLE')); // the unavailable P&L is named with a safe message, not omitted; raw codes never reach the reader
    expect(text).toContain(i18n.t('externalAudit.sectionsTitle'));
  });
  it('loads every remaining ledger page before the export is enabled and never calls a partial package complete', async () => {
    await i18n.changeLanguage('en'); exported.length = 0;
    const calls: string[] = [];
    stubApi(mkPkg({}, 1), (u) => { calls.push(u); if (u.includes('/ledger?offset=1')) return new Response(JSON.stringify({ accounts: [{ account_id: 'a2', code: '4000', ledger: { account: { ...acct, id: 'a2', code: '4000', name: 'Sales', name_en: 'Sales', name_ar: 'مبيعات' }, activity: [] } }], accounts_with_activity: 2, offset: 1, next_offset: null, truncated: false }), { status: 200 }); });
    mount(); await openPackage();
    await waitFor(() => expect(calls.some((u) => u.includes(`/ledger?offset=1&limit=400&token=${'a'.repeat(64)}`))).toBe(true));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' })); expect(JSON.stringify(exported[0].rows)).toContain('4000 — Sales');
  });
  it('keeps the warning and a disabled-free partial state visible when the package stays incomplete', async () => {
    await i18n.changeLanguage('en'); stubApi(mkPkg({ package_complete: false, unavailable_sections: ['profit_or_loss'] })); mount(); await openPackage();
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('externalAudit.incompletePackage'));
  });
  it('drops the loaded package when the grant is revoked (re-check on return to the tab) and says nothing about downloaded files', async () => {
    await i18n.changeLanguage('en'); let revoked = false;
    stubApi(mkPkg(), (u) => u.endsWith('/years') && revoked ? new Response(JSON.stringify({ years: [] }), { status: 200 }) : undefined);
    mount(); await openPackage(); expect(screen.getByText(i18n.t('externalAudit.reconTitle'))).toBeInTheDocument();
    revoked = true; await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.queryByText(i18n.t('externalAudit.reconTitle'))).toBeNull());
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('externalAudit.errors.EXTERNAL_AUDIT_NOT_GRANTED'));
  });
  it('clears the package and shows the access error when the server refuses with 403', async () => {
    await i18n.changeLanguage('ar'); stubApi({ code: 'EXTERNAL_AUDIT_NOT_GRANTED' }, (u) => u.includes('/package') ? new Response(JSON.stringify({ code: 'EXTERNAL_AUDIT_NOT_GRANTED' }), { status: 403 }) : undefined);
    mount(); fireEvent.click(await screen.findByRole('button', { name: i18n.t('externalAudit.view') }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('externalAudit.errors.EXTERNAL_AUDIT_NOT_GRANTED')));
    expect(screen.queryByText(i18n.t('externalAudit.reconTitle'))).toBeNull();
  });
});

describe('paged consistency (client)', () => {
  it('disables the export and flags the package when a later page reports the data changed', async () => {
    await i18n.changeLanguage('en'); exported.length = 0;
    stubApi(mkPkg({}, 1), (u) => u.includes('/ledger?') ? new Response(JSON.stringify({ code: 'EXTERNAL_AUDIT_SOURCE_CHANGED' }), { status: 409 }) : undefined);
    mount(); await openPackage();
    expect(await screen.findByText(i18n.t('externalAudit.changedDuringLoad'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    expect(screen.getByRole('button', { name: i18n.t('externalAudit.reload') })).toBeInTheDocument();
    expect(screen.queryByText(i18n.t('externalAudit.incompletePackage'))).toBeNull();
  });
  it('keeps the package incomplete when a document problem exists only on a later page', async () => {
    await i18n.changeLanguage('en');
    const pkg: any = mkPkg(); const ev = pkg.sections.find((x: any) => x.key === 'supporting_documents');
    ev.completeness = 'incomplete'; ev.data = { documents: [{ id: 'd1', original_filename: 'ok.pdf', document_date: '2025-01-01', status: 'approved', sha256: 'x' }], truncated: true, next_offset: 1, exceptions: { documents_not_approved: [{ document_id: 'd2', status: 'needs_review', filename: 'later.pdf' }], documents_not_approved_count: 1, manual_obligations_without_document: 0 } };
    stubApi(pkg, (u) => u.includes('/documents?') ? new Response(JSON.stringify({ documents: [{ id: 'd2', original_filename: 'later.pdf', document_date: '2025-02-01', status: 'needs_review', sha256: 'y' }], next_offset: null, truncated: false }), { status: 200 }) : undefined);
    mount(); await openPackage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('externalAudit.incompletePackage'));
    expect(screen.getByText(`${i18n.t('externalAudit.notApproved')}: 1`)).toBeInTheDocument();
  });
});
