import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOptionalCompany } from '../context/CompanyContext';
import './IndependentScopeNote.css';

export type IndependentScopePage = 'documents' | 'auditLog' | 'historicalRecords' | 'partners' | 'bonuses'
  | 'sales' | 'purchases' | 'bankTransactions' | 'bankImport' | 'bankAccounts' | 'bankSettlements' | 'bankCustody' | 'bankReconciliation' | 'fixedAssets' | 'annualClosing' | 'vat' | 'corrections' | 'sourceAuthority';

/**
 * Wave 02 / B4: states the real data scope of pages that are independent of the global period filter.
 * Display only: shows the active company (from CompanyContext) and that the header period/fiscal year is not applied.
 * The page tree is keyed by company, so this note and the page state are rebuilt on company switching.
 */
export function IndependentScopeNote({ page }: { page: IndependentScopePage }) {
  const { t } = useTranslation();
  const company = useOptionalCompany()?.activeCompany?.name ?? '';
  const [expanded, setExpanded] = useState(false);
  const textId = useId();
  return <div className="independent-scope" role="note" data-testid={`independent-scope-${page}`} data-expanded={expanded ? 'true' : 'false'}>
    <strong>{t('independentScope.label')}</strong>
    {company && <bdi data-testid="independent-scope-company">{company}</bdi>}
    <span id={textId} className="independent-scope__text">{t(`independentScope.${page}`)}</span>
    <button type="button" className="independent-scope__toggle" aria-expanded={expanded} aria-controls={textId} onClick={() => setExpanded(v => !v)}>{t(expanded ? 'independentScope.less' : 'independentScope.more')}</button>
  </div>;
}
