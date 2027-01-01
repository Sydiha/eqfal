import { FormEvent, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DirectionProvider, MantineProvider, useDirection } from '@mantine/core';
import './i18n';
import './App.css';
import { apiErrorMessage, toApiError } from './api/apiError';
import './shared-ui.css';
import './login.css';
import { CompanyProvider, useCompany } from './context/CompanyContext';
import { useAuth, type AuthSession } from './context/AuthContext';
import type { TFunction } from 'i18next';
import { DateContextProvider } from './context/DateContext';
import { HomeAlertsProvider } from './components/homeAlerts';

import { FiscalYears } from './components/FiscalYears';
import { Documents } from './components/Documents';
import { BankingWorkspace } from './components/BankingWorkspace';
import { AppShell, Page } from './components/AppShell';
import { EqfalBrandLockup } from './components/EqfalBrand';
import { Home } from './components/Home';
import { Partners } from './components/Partners';
import { RelatedParties } from './components/RelatedParties';
import { GroupAccounting } from './components/GroupAccounting';
import { ExternalAudit, isExternalAuditorOnly } from './components/ExternalAudit';
import { Corrections } from './components/Corrections';
import { Obligations } from './components/Obligations';
import { MonthlyClose } from './components/MonthlyClose';
import { Vat } from './components/Vat';
import { Accounting } from './components/Accounting';
import { Sales } from './components/Sales';
import { Purchases } from './components/Purchases';
import { InvoiceAccountMappings } from './components/InvoiceAccountMappings';
import { FixedAssetsModule } from './components/FixedAssetsModule';
import { CompanyAccountingProfile } from './components/CompanyAccountingProfile';
import { SourceAuthority } from './components/SourceAuthority';
import { HistoricalRecords } from './components/HistoricalRecords';
import { AccessAdministration } from './components/AccessAdministration';
import { CompaniesManagement } from './components/CompaniesManagement';
import { AuditLog } from './components/AuditLog';
import { CompanyChangedGuard, IdleGuard, MfaChallenge, RequiredMfaEnrollment } from './components/SessionGuards';
import { AccountSettings, RequiredPasswordChange } from './components/AccountSettings';
import { OpeningBalanceReview } from './components/OpeningBalanceReview';
import { PeriodicAdjustments } from './components/PeriodicAdjustments';
import { AnnualClosing } from './components/AnnualClosing';
import { MonthlyPayroll } from './components/MonthlyPayroll';
import { EmployeeCostCenter } from './components/EmployeeCostCenter';
import { eqfalTheme } from './theme';
import { clearContextualQueryState, navigateToQueryState, readQueryParameter, writeQueryParameters } from './navigation/queryState';
import { roleDisplayName } from './labels/displayLabels';
import { installLocalizedFieldValidation } from './forms/localizedFieldValidation';
import { NAVIGATION_PAGES } from './components/navigationVisibility';

type DocumentEntryType = 'purchase' | 'expense' | 'sale';
type DocumentEntryContext = {
  documentType?: DocumentEntryType;
  documentId?: string;
  returnPage: 'purchases' | 'sales';
  returnSearch?: string;
  counterpartyType: 'supplier' | 'customer';
};

function pageFromUrl(): Page {
  return (readQueryParameter('page', { allowedValues: NAVIGATION_PAGES }) as Page | null) ?? 'home';
}

function LanguageButton({ className = '' }: { className?: string }) {
  const { t, i18n } = useTranslation();
  return <button className={className} onClick={() => void i18n.changeLanguage(i18n.language === 'ar' ? 'en' : 'ar')}>{t('app.switchLanguage')}</button>;
}

export function MantineDirectionSync() {
  const { i18n } = useTranslation();
  const { setDirection } = useDirection();
  const direction = i18n.language === 'ar' ? 'rtl' : 'ltr';

  useEffect(() => {
    setDirection(direction);
    document.documentElement.dir = direction;
    document.documentElement.lang = i18n.language;
  }, [direction, i18n.language, setDirection]);

  return null;
}

function LoginBrand() {
  const { t } = useTranslation();
  return <div className="login-brand" aria-hidden="true"><EqfalBrandLockup subtitle={t('app.subtitle')} /></div>;
}

function LoginLanguageSwitch() {
  const { t, i18n } = useTranslation();
  const ar = i18n.language === 'ar';
  return <button type="button" className="login-lang" onClick={() => void i18n.changeLanguage(ar ? 'en' : 'ar')}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/></svg>
    <span aria-hidden="true" className={ar ? '' : 'on'} lang="en">English</span>
    <span aria-hidden="true" className={ar ? 'on' : ''} lang="ar">العربية</span>
    <span className="sr-only">{t('app.switchLanguage')}</span>
  </button>;
}

function LoginForm() {
  const { t } = useTranslation();
  const { login, signedOutIdle } = useAuth();
  const [submitting, setSubmitting] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [failureMessage, setFailureMessage] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setSubmitting(true); setInvalid(false); setFailureMessage(null);
    const data = new FormData(event.currentTarget);
    try { if (!await login(String(data.get('email')), String(data.get('password')))) { setInvalid(true); setFailureMessage(t('errors.INVALID_CREDENTIALS')); } }
    catch (reason) { setInvalid(true); setFailureMessage(apiErrorMessage(toApiError(reason), t) ?? t('auth.invalid')); } finally { setSubmitting(false); }
  };
  return <main className="login-shell">
    <svg className="login-bg" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      <path className="bg-wave" d="M0 0H760C640 120 420 250 0 250Z"/>
      <path className="bg-navy" d="M1600 0H1230L1090 900H1600Z"/>
      <path className="bg-navy2" d="M1600 520L1330 900H1600Z"/>
      <path className="bg-gold" d="M1600 330L1470 600"/>
      <g className="bg-net"><path d="M0 700L80 735L135 870L300 835L430 800M80 735L300 835M135 870L0 900M1450 40L1500 110L1620 200M1500 110L1560 20"/></g>
      <g className="bg-dots"><circle cx="80" cy="735" r="7"/><circle cx="135" cy="870" r="7"/><circle cx="300" cy="835" r="6"/><circle cx="1500" cy="110" r="6"/><circle cx="1560" cy="195" r="5"/></g>
    </svg>
    <div className="login-language"><LoginLanguageSwitch /></div>
    <section className="login-layout" aria-labelledby="login-title">
      <div className="login-card">
        <div className="login-card-header">
          <LoginBrand />
          <h2 id="login-title" className="sr-only">{t('auth.login')}</h2>
        </div>
        <form className="login-form" onSubmit={submit}>
          <label className="login-field"><span className="sr-only">{t('auth.email')}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>
            <input name="email" type="email" placeholder={t('auth.email')} autoComplete="username" required aria-invalid={invalid || undefined}/></label>
          <label className="login-field"><span className="sr-only">{t('auth.password')}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>
            <input name="password" type={showPassword ? 'text' : 'password'} placeholder={t('auth.password')} autoComplete="current-password" required aria-invalid={invalid || undefined}/>
            <button type="button" className="login-eye" aria-pressed={showPassword} aria-label={t(showPassword ? 'auth.hidePassword' : 'auth.showPassword')} onClick={() => setShowPassword(v => !v)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>{showPassword && <path d="M4 20 20 4"/>}</svg>
            </button></label>
          {signedOutIdle && !invalid && <p role="status">{t('accessSecurity.idleSignedOut')}</p>}
          {invalid && <p role="alert" className="login-error">{failureMessage ?? t('auth.invalid')}</p>}
          <button className="primary login-submit" disabled={submitting}>{t('auth.login')}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5M15 12H3M14 4h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5"/></svg></button>
        </form>
      </div>
      <aside className="login-identity">
        <span className="login-rule" aria-hidden="true"/>
        <p className="login-kicker">{t('auth.hero.kicker')}</p>
        <h1>{t('auth.hero.title')}</h1>
        <ul className="login-points">
          <li><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20v-6M12 20V8M19 20V4"/></svg>{t('auth.hero.clarity')}</li>
          <li><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5ZM3 13l9 5 9-5"/></svg>{t('auth.hero.integrated')}</li>
          <li><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6Z"/><path d="m9 12 2 2 4-4"/></svg>{t('auth.hero.secure')}</li>
        </ul>
      </aside>
    </section>
  </main>;
}

/** Header role: System Admin, else the active company's membership role (default role names localized). Display only. */
export function headerRoleLabel(session: AuthSession, t: TFunction): string {
  if (session.user.isSystemAdmin) return t('systemAdmin.systemAdmin');
  const name = session.activeRole?.name;
  if (!name) return t('home.noRole');
  return roleDisplayName(name, t);
}

function AuthenticatedShell() {
  const { logout, switchCompany, session, handleUnauthorized } = useAuth();
  const { t } = useTranslation();
  const [page, setPageState] = useState<Page>(pageFromUrl);
  const [documentEntry, setDocumentEntry] = useState<DocumentEntryContext | null>(null);
  useEffect(() => {
    const handleHistoryNavigation = () => { setDocumentEntry(null); setPageState(pageFromUrl()); };
    window.addEventListener('popstate', handleHistoryNavigation);
    return () => window.removeEventListener('popstate', handleHistoryNavigation);
  }, []);
  useEffect(() => { try { localStorage.removeItem('selectedPeriodId'); } catch { /* ignore */ } }, []);
  const navigate = (next: Page) => {
    setDocumentEntry(null);
    setPageState(next);
    clearContextualQueryState('replace');
    writeQueryParameters({ page: next === 'home' ? null : next });
  };
  const navigateToDiscovery = (next: Page, parameters: Record<string, string>) => {
    setDocumentEntry(null);
    navigateToQueryState({ page: next === 'home' ? null : next, ...parameters });
    setPageState(next);
  };
  const returnFromDocumentEntry = (entry: DocumentEntryContext) => {
    setDocumentEntry(null);
    setPageState(entry.returnPage);
    const search = entry.returnSearch && readQueryParameter('page', {}, entry.returnSearch) === entry.returnPage
      ? entry.returnSearch
      : `?page=${entry.returnPage}`;
    window.history.replaceState(null, '', `${window.location.pathname}${search}`);
  };
  const handleSwitch = async (id: string) => { setDocumentEntry(null); clearContextualQueryState(); return switchCompany(id); };
  return <HomeAlertsProvider capabilities={session!.capabilities} companyId={session!.activeCompanyId || ''} onUnauthorized={handleUnauthorized}><AppShell page={page} setPage={navigate} navigateToDestination={navigateToDiscovery} capabilities={session!.capabilities} isSystemAdmin={session!.user.isSystemAdmin === true} email={session!.user.email} displayName={session!.user.displayName ?? null} roleLabel={headerRoleLabel(session!, t)} onSwitch={handleSwitch} onLogout={logout}><CompanyContentForPage page={page} setPage={navigate} navigateToDiscovery={navigateToDiscovery} documentEntry={documentEntry} returnFromDocumentEntry={returnFromDocumentEntry}/></AppShell></HomeAlertsProvider>;
}

function CompanyContentForPage({ page, setPage, navigateToDiscovery, documentEntry, returnFromDocumentEntry }: { page: Page; setPage: (page: Page) => void; navigateToDiscovery: (page: Page, parameters: Record<string, string>) => void; documentEntry: DocumentEntryContext | null; returnFromDocumentEntry: (entry: DocumentEntryContext) => void }) {
  const { t } = useTranslation(); const { companyKey, activeCompanyId, activeCompany } = useCompany(); const { session, handleUnauthorized, refreshSession } = useAuth();
  if (page === 'account') return <AccountSettings/>;
  if (!activeCompanyId) return <section className="panel"><p role="status" className="shared-state">{t('company.none')}</p></section>;
  if (activeCompanyId !== session?.activeCompanyId) return <section className="panel"><p role="status" className="shared-state">{t('company.switching')}</p></section>;
  const c = session.capabilities;
  // Contextual links from the invoice workspace; only pages the workspace itself links to are accepted.
  const navigateFromInvoice = (target: string, parameters: Record<string, string>) => { if (target === 'invoiceMappings' || target === 'obligations' || target === 'accounting' || target === 'vat') navigateToDiscovery(target, parameters); };
  return <div key={companyKey}>
    {(page === 'home' || page === 'externalAudit') && isExternalAuditorOnly(c) && <ExternalAudit capabilities={c} onUnauthorized={handleUnauthorized}/>}
    {page === 'externalAudit' && !isExternalAuditorOnly(c) && <ExternalAudit capabilities={c} onUnauthorized={handleUnauthorized}/>}
    {page === 'home' && !isExternalAuditorOnly(c) && <Home capabilities={c} navigate={setPage} navigateToDiscovery={navigateToDiscovery} onUnauthorized={handleUnauthorized} userId={session.user.id}/>}
    {page === 'fiscalYears' && <FiscalYears canView={c.includes('fiscal_year.view')} canCreate={c.includes('fiscal_year.create')} canEdit={c.includes('fiscal_year.edit')} canClose={c.includes('fiscal_year.close')} canCarryforward={c.includes('fiscal_year.carryforward.prepare')&&c.includes('accounting.view')&&c.includes('opening_balance.view')} onUnauthorized={handleUnauthorized}/>}
    {page === 'documents' && <Documents canCapitalise={c.includes('asset.create')} onCapitalise={(id)=>navigateToDiscovery('assets',{assetDocument:id})} canView={c.includes('document.view')} canUpload={c.includes('document.upload')} canEdit={c.includes('document.edit')} canSubmit={c.includes('document.submit')} canReview={c.includes('document.review')} canApprove={c.includes('document.approve')} canDelete={c.includes('document.delete')} canManageCounterparties={Boolean(documentEntry)&&c.includes('counterparty.create')} entryDocumentType={documentEntry?.documentType} entryDocumentId={documentEntry?.documentId} entryReturnPage={documentEntry?.returnPage} entryCounterpartyType={documentEntry?.counterpartyType} onEntryComplete={documentEntry?()=>returnFromDocumentEntry(documentEntry):undefined} onEntryCancel={documentEntry?()=>returnFromDocumentEntry(documentEntry):undefined} onUnauthorized={handleUnauthorized}/>}
    {page === 'banks' && <BankingWorkspace
      capabilities={c}
      canView={c.includes('bank.view')}
      canImport={c.includes('bank.import')}
      canDeleteImport={c.includes('bank.import.delete')}
      canManage={c.includes('bank.account.manage')}
      canMatch={c.includes('bank.match')}
      canReconcile={c.includes('bank.reconcile')}
      canCreateManual={c.includes('bank.transaction.manual')}
      canSettle={c.includes('payment.settle')}
      canViewCustody={c.includes('custody.view')}
      canManageCustody={c.includes('custody.manage')}
      canCloseCustody={c.includes('custody.close')}
      canManageStatements={c.includes('bank.statement.manage')}
      canConfirmStatements={c.includes('bank.statement.confirm')}
      canManageReconciliationSettings={c.includes('bank.reconciliation.settings')}
      onUnauthorized={handleUnauthorized}
    />}
    {page === 'partners' && <Partners canView={c.includes('partner.view')} canCreatePartner={c.includes('partner.create')} canEditPartner={c.includes('partner.edit')} canDisablePartner={c.includes('partner.disable')} canDeletePartner={c.includes('partner.delete')} canCreateOwnership={c.includes('partner.ownership.create')} canEditOwnership={c.includes('partner.ownership.edit')} canConfirmOwnership={c.includes('partner.ownership.confirm')} companyName={activeCompany?.name} capabilities={c} onUnauthorized={handleUnauthorized}/>}
    {page === 'corrections' && <Corrections capabilities={c} onUnauthorized={handleUnauthorized}/>}
    {page === 'groupAccounting' && <GroupAccounting onUnauthorized={handleUnauthorized}/>}
    {page === 'relatedParties' && <RelatedParties capabilities={c} onUnauthorized={handleUnauthorized}/>}
    {page === 'monthlyPayroll' && <MonthlyPayroll capabilities={c} onUnauthorized={handleUnauthorized} companyId={activeCompanyId} currentUserId={session.user.id}/>}
    {page === 'employeeCosts' && <EmployeeCostCenter capabilities={c} onUnauthorized={handleUnauthorized} currentUserId={session.user.id}/>}
    {page === 'historicalRecords' && <HistoricalRecords canManage={c.includes('historical.manage')} canApprove={c.includes('historical.approve')} onUnauthorized={handleUnauthorized}/>}
    {page === 'sourceAuthority' && <SourceAuthority canManage={c.includes('source_authority.manage')} canActivate={c.includes('source_authority.activate')} canManageSupplements={c.includes('source_authority.supplement_manage')} canApproveSupplements={c.includes('source_authority.supplement_approve')} onUnauthorized={handleUnauthorized}/>}
    {page === 'access' && <AccessAdministration capabilities={c} onAccessChanged={refreshSession} currentUserId={session.user.id} isSystemAdmin={session.user.isSystemAdmin === true} companyName={activeCompany?.name ?? ''} onUnauthorized={handleUnauthorized}/>}
    {page === 'companies' && <CompaniesManagement capabilities={c} onUnauthorized={handleUnauthorized} onChanged={refreshSession}/>}
    {page === 'auditLog' && <AuditLog canView={c.includes('audit.view')} onUnauthorized={handleUnauthorized}/>}
    {page === 'companyProfile' && <CompanyAccountingProfile canView={c.includes('company_accounting_profile.view')} canCreate={c.includes('company_accounting_profile.create')} canEdit={c.includes('company_accounting_profile.edit')} canSubmit={c.includes('company_accounting_profile.submit')} canReview={c.includes('company_accounting_profile.review')} canApprove={c.includes('company_accounting_profile.approve')} canCorrect={c.includes('company_accounting_profile.correct')} onUnauthorized={handleUnauthorized}/>}
    {page === 'obligations' && <Obligations canView={c.includes('obligation.view')} canCreateObligation={c.includes('obligation.create')} canEditObligation={c.includes('obligation.edit')} canConfirm={c.includes('obligation.confirm')} canCancelObligation={c.includes('obligation.cancel')} canCreateSettlement={c.includes('obligation.settlement.create')} canRemoveSettlement={c.includes('obligation.settlement.remove')} canCreateCounterparty={c.includes('counterparty.create')} canEditCounterparty={c.includes('counterparty.edit')} canDisableCounterparty={c.includes('counterparty.disable')} canDeleteCounterparty={c.includes('counterparty.delete')} onUnauthorized={handleUnauthorized} capabilities={c} onReturnToInvoice={(target, parameters) => navigateToDiscovery(target as Page, parameters)}/>}
    {page === 'sales' && <Sales invoices={{canView:c.includes('invoice.view'),canCreate:c.includes('invoice.create'),canEdit:c.includes('invoice.edit'),canSubmit:c.includes('invoice.submit'),canCancel:c.includes('invoice.cancel'),canDelete:c.includes('invoice.delete'),canAdjust:c.includes('invoice.adjust'),canRecurring:c.includes('invoice.recurring'),canAdjustApprove:c.includes('invoice.adjust_approve'),canAdjustVoid:c.includes('invoice.adjust_void'),canApprove:c.includes('invoice.approve'),canPostJournal:c.includes('accounting.journal.post'),canViewMappings:c.includes('invoice.mapping.view'),canViewAccounting:c.includes('accounting.view'),canViewObligations:c.includes('obligation.view'),canCreateSettlement:c.includes('obligation.settlement.create'),canViewVat:c.includes('vat.view'),canViewDocuments:c.includes('document.view'),currentUserId:session.user.id}} onNavigate={navigateFromInvoice} onUnauthorized={handleUnauthorized}/>}
    {page === 'invoiceMappings' && <InvoiceAccountMappings canView={c.includes('invoice.mapping.view')} canManage={c.includes('invoice.mapping.view') && c.includes('invoice.mapping.manage')} onUnauthorized={handleUnauthorized}/>}
    {page === 'purchases' && <Purchases invoices={{canView:c.includes('invoice.view'),canCreate:c.includes('invoice.create'),canEdit:c.includes('invoice.edit'),canSubmit:c.includes('invoice.submit'),canCancel:c.includes('invoice.cancel'),canDelete:c.includes('invoice.delete'),canAdjust:c.includes('invoice.adjust'),canRecurring:c.includes('invoice.recurring'),canAdjustApprove:c.includes('invoice.adjust_approve'),canAdjustVoid:c.includes('invoice.adjust_void'),canApprove:c.includes('invoice.approve'),canPostJournal:c.includes('accounting.journal.post'),canViewMappings:c.includes('invoice.mapping.view'),canViewAccounting:c.includes('accounting.view'),canViewObligations:c.includes('obligation.view'),canCreateSettlement:c.includes('obligation.settlement.create'),canViewVat:c.includes('vat.view'),canViewDocuments:c.includes('document.view'),currentUserId:session.user.id}} onNavigate={navigateFromInvoice} onUnauthorized={handleUnauthorized}/>}
    {page === 'monthlyClose' && <MonthlyClose canView={c.includes('monthly_close.view')} canViewFiscalYears={c.includes('fiscal_year.view')} canCreate={c.includes('monthly_close.create')} canClose={c.includes('monthly_close.close')} canReopen={c.includes('monthly_close.reopen')} viewCapabilities={{documents:c.includes('document.view'),obligations:c.includes('obligation.view'),bank:c.includes('bank.view'),vat:c.includes('vat.view'),accounting:c.includes('accounting.view'),assets:c.includes('asset.view'),openingBalances:c.includes('opening_balance.view'),periodicAdjustments:c.includes('periodic_adjustment.view'),payroll:c.includes('payroll.view')}} onNavigate={navigateToDiscovery} onUnauthorized={handleUnauthorized}/>}
    {page === 'vat' && <Vat canView={c.includes('vat.view')} canReview={c.includes('vat.review')} canClose={c.includes('vat.close')} canReopen={c.includes('vat.reopen')} canViewDocuments={c.includes('document.view')} canViewAccounting={c.includes('accounting.view')} canPostCorrection={c.includes('accounting.journal.post')&&c.includes('accounting.view')} onNavigate={navigateToDiscovery} onUnauthorized={handleUnauthorized}/>}
    {page === 'accounting' && <Accounting canView={c.includes('accounting.view')} canCreateChart={c.includes('accounting.chart.create')} canEditChart={c.includes('accounting.chart.edit')} canCreateJournal={c.includes('accounting.journal.create')} canEditJournal={c.includes('accounting.journal.edit')} canPost={c.includes('accounting.journal.post')} {...{canDeleteJournal:c.includes('accounting.journal.delete'),canReverseJournal:c.includes('accounting.journal.reverse'),canCloseYear:c.includes('fiscal_year.close')}} onUnauthorized={handleUnauthorized}/>}
    {page === 'openingBalances' && <OpeningBalanceReview canView={c.includes('opening_balance.view')} canCreate={c.includes('opening_balance.item.create')} canEdit={c.includes('opening_balance.item.edit')} canDelete={c.includes('opening_balance.item.delete')} canSubmit={c.includes('opening_balance.submit')} canReview={c.includes('opening_balance.review')} canApprove={c.includes('opening_balance.approve')} canAcceptException={c.includes('opening_balance.exception.accept')} canVerifyCash={c.includes('opening_balance.evidence.verify')} canViewDocument={c.includes('document.view')} userId={session?.user.id??null} onUnauthorized={handleUnauthorized}/>}
    {page === 'periodicAdjustments' && <PeriodicAdjustments canView={c.includes('periodic_adjustment.view')} canCreate={c.includes('periodic_adjustment.create')} canEdit={c.includes('periodic_adjustment.edit')} canSubmit={c.includes('periodic_adjustment.submit')} canReview={c.includes('periodic_adjustment.review')} canApprove={c.includes('periodic_adjustment.approve')} canPost={c.includes('periodic_adjustment.post')} canDelete={c.includes('periodic_adjustment.delete')} onUnauthorized={handleUnauthorized}/>}
    {page === 'annualClosing' && <AnnualClosing canView={c.includes('annual_close.view')} canViewPackage={c.includes('annual_close.package.view')} canCreatePackage={c.includes('annual_close.package.create')} canCreatePackageSnapshot={c.includes('annual_close.package.snapshot.create')} canFinalizePackage={c.includes('annual_close.package.finalize')} canHandoffPackage={c.includes('annual_close.package.handoff')} canReviewPackage={c.includes('annual_close.package.review')} canApprovePackage={c.includes('annual_close.package.approve')} canViewWorkpaper={c.includes('tax_workpaper.view')} canCreateWorkpaper={c.includes('tax_workpaper.create')} canEditWorkpaper={c.includes('tax_workpaper.edit')} canCreateWorkpaperAdjustment={c.includes('tax_workpaper.adjustment.create')} canEditWorkpaperAdjustment={c.includes('tax_workpaper.adjustment.edit')} canDeleteWorkpaperAdjustment={c.includes('tax_workpaper.adjustment.delete')} canSubmitWorkpaper={c.includes('tax_workpaper.submit')} canReview={c.includes('tax_workpaper.review')} canApprove={c.includes('tax_workpaper.approve')} canViewWht={c.includes('wht_review.view')} canManageMonthlyPolicy={c.includes('fiscal_year.view')&&c.includes('fiscal_year.monthly_close_policy.manage')} canCreateWht={c.includes('wht_review.create')} canEditWht={c.includes('wht_review.edit')} canSubmitWht={c.includes('wht_review.submit')} canReviewWht={c.includes('wht_review.review')} zakatOwnership={{create:c.includes('partner.ownership.create'),confirm:c.includes('partner.ownership.confirm'),edit:c.includes('partner.ownership.edit')}} canViewDocuments={c.includes('document.view')} onNavigate={next=>navigateToDiscovery(next,{})} canNavigate={{monthlyClose:c.includes('monthly_close.view'),accounting:c.includes('accounting.view'),vat:c.includes('vat.view'),banks:c.includes('bank.view'),documents:c.includes('document.view'),obligations:c.includes('obligation.view'),partners:c.includes('partner.view'),assets:c.includes('asset.view'),periodicAdjustments:c.includes('periodic_adjustment.view'),openingBalances:c.includes('opening_balance.view'),monthlyPayroll:c.includes('payroll.view')}} canViewSubledger={c.includes('obligation.view')&&c.includes('accounting.view')} onUnauthorized={handleUnauthorized}/>}
    {page === 'assets' && <FixedAssetsModule capabilities={c} canView={c.includes('asset.view')} canCreate={c.includes('asset.create')} canEdit={c.includes('asset.edit')} canCancel={c.includes('asset.cancel')} canManagePolicy={c.includes('asset.policy.manage')} canApprove={c.includes('asset.approve')} canDispose={c.includes('asset.dispose')} canCreateEstimate={c.includes('asset.estimate_change.create')} canReviewEstimate={c.includes('asset.estimate_change.review')} canApproveEstimate={c.includes('asset.estimate_change.approve')} onUnauthorized={handleUnauthorized}/>}
  </div>;
}

function AppContent() {
  const { t, i18n } = useTranslation();
  const { loading, session } = useAuth();
  const isRtl = i18n.language === 'ar';
  const companies = useMemo(() => (session?.allowedCompanies ?? []).map(company => ({ id: company.id, name: isRtl && company.name_ar ? company.name_ar : company.name })), [session?.allowedCompanies, isRtl]);
  if (loading) return <main className="login-shell login-loading"><LoginBrand /><LanguageButton className="login-loading-language"/><h1>{t('app.title')}</h1><p role="status">{t('app.loading')}</p></main>;
  if (!session) return <LoginForm/>;
  const companyId = session.activeCompanyId || '';
  if (session.user.mfaPending) return <MfaChallenge/>;
  if (session.user.mustChangePassword) return <RequiredPasswordChange/>;
  if (session.user.mfaEnrollmentRequired) return <RequiredMfaEnrollment/>;
  return <CompanyProvider allowedCompanies={companies} initialCompanyId={session.activeCompanyId}><DateContextProvider companyId={companyId}><AuthenticatedShell/><IdleGuard/><CompanyChangedGuard companyId={companyId} companyName={companies.find(company => company.id === companyId)?.name ?? ''}/></DateContextProvider></CompanyProvider>;
}

export default function App() {
  const { i18n } = useTranslation();
  const direction = i18n.language === 'ar' ? 'rtl' : 'ltr';
  useEffect(() => installLocalizedFieldValidation(), []);
  return <DirectionProvider initialDirection={direction}><MantineDirectionSync /><MantineProvider theme={eqfalTheme} defaultColorScheme="light"><AppContent /></MantineProvider></DirectionProvider>;
}
