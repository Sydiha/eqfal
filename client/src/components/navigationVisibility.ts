export type NavigationPage =
  | 'home'
  | 'fiscalYears'
  | 'monthlyClose'
  | 'annualClosing'
  | 'vat'
  | 'documents'
  | 'banks'
  | 'partners'
  | 'relatedParties'
  | 'groupAccounting'
  | 'employeeCosts'
  | 'monthlyPayroll'
  | 'obligations'
  | 'accounting'
  | 'openingBalances'
  | 'periodicAdjustments'
  | 'sales'
  | 'purchases'
  | 'invoiceMappings'
  | 'assets'
  | 'companyProfile'
  | 'access'
  | 'externalAudit'
  | 'companies'
  | 'sourceAuthority'
  | 'historicalRecords'
  | 'corrections'
  | 'auditLog'
  | 'account';

export const NAVIGATION_PAGES: readonly NavigationPage[] = [
  'home', 'fiscalYears', 'monthlyClose', 'annualClosing', 'vat', 'documents',
  'banks', 'partners', 'relatedParties', 'groupAccounting', 'employeeCosts', 'monthlyPayroll', 'obligations', 'accounting', 'openingBalances',
  'periodicAdjustments', 'sales', 'purchases', 'invoiceMappings', 'assets',
  'companyProfile', 'access', 'externalAudit', 'companies', 'sourceAuthority', 'historicalRecords', 'corrections',
  'auditLog', 'account',
];

const has = (capabilities: readonly string[], capability: string) => capabilities.includes(capability);

export function canShowNavigationPage(page: NavigationPage, capabilities: readonly string[]): boolean {
  switch (page) {
    case 'home':
    case 'account':
      return true;
    case 'sales':
      // Invoice access is independent of the legacy document/obligation access.
      return (has(capabilities, 'document.view') && has(capabilities, 'obligation.view')) || has(capabilities, 'invoice.view') || has(capabilities, 'invoice.create');
    case 'purchases':
      // Invoice access is independent of the legacy document/obligation access.
      return (has(capabilities, 'document.view') && has(capabilities, 'obligation.view')) || has(capabilities, 'invoice.view') || has(capabilities, 'invoice.create');
    case 'invoiceMappings':
      // Managing alone never shows the page: the page and its entry need the view capability.
      return has(capabilities, 'invoice.mapping.view');
    case 'documents':
      return has(capabilities, 'document.view');
    case 'banks':
      return has(capabilities, 'bank.view');
    case 'obligations':
      return has(capabilities, 'obligation.view');
    case 'assets':
      return has(capabilities, 'asset.view');
    case 'partners':
      return has(capabilities, 'partner.view');
    case 'corrections':
      return has(capabilities, 'correction.view');
    case 'groupAccounting':
      // Group access itself is explicit group membership (checked by the server); the page only needs a company with ledger access.
      return has(capabilities, 'accounting.view');
    case 'relatedParties':
      return has(capabilities, 'related_party.view');
    case 'monthlyPayroll':
      return has(capabilities, 'payroll.view');
    case 'employeeCosts':
      return has(capabilities, 'employee.view') && (has(capabilities, 'employee_cost.view') || has(capabilities, 'employee.manage'));
    case 'accounting':
      return has(capabilities, 'accounting.view');
    case 'annualClosing':
      return has(capabilities, 'annual_close.view');
    case 'openingBalances':
      return has(capabilities, 'opening_balance.view');
    case 'periodicAdjustments':
      return has(capabilities, 'periodic_adjustment.view');
    case 'vat':
      return has(capabilities, 'vat.view');
    case 'monthlyClose':
      return has(capabilities, 'monthly_close.view');
    case 'fiscalYears':
      return has(capabilities, 'fiscal_year.view');
    case 'access':
      return has(capabilities, 'access.view');
    case 'externalAudit':
      return has(capabilities, 'external_audit.access') || has(capabilities, 'external_audit.grant.manage');
    case 'sourceAuthority':
      return has(capabilities, 'source_authority.view');
    case 'historicalRecords':
      return has(capabilities, 'historical.view');
    case 'companies':
      return has(capabilities, 'company.view');
    case 'auditLog':
      return has(capabilities, 'audit.view');
    case 'companyProfile':
      return has(capabilities, 'company_accounting_profile.view');
  }
}
