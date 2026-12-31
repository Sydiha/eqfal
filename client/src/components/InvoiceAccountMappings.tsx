import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiErrorMessage, parseApiError } from '../api/apiError';
import { Dialog } from './Dialog';
import { PageHeader, SectionCard, StatusBadge, WorkspacePage, WorkspaceState } from './SharedUI';
import { localizedAccountName } from './accounting-contracts';
import './InvoiceAccountMappings.css';

type Account = { id: string; code: string; name: string; name_ar: string | null; name_en?: string | null };
type Mapping = {
  key: string; section: 'sales' | 'purchases' | 'vat'; required_account_type: string; status: 'configured' | 'missing' | 'invalid';
  account: (Account & { is_active: boolean; account_type: string }) | null; eligible_accounts: Account[];
};
const SECTIONS = ['sales', 'purchases', 'vat'] as const;
const isVatKey = (key: string) => key === 'vat_output' || key === 'vat_input' || key === 'vat_settlement';
// Display order only: rows that block approvals come first. The server still decides every status.
const STATUS_ORDER: Record<Mapping['status'], number> = { missing: 0, invalid: 1, configured: 2 };
const STATUS_BADGE: Record<Mapping['status'], string> = { missing: 'incomplete', invalid: 'rejected', configured: 'approved' };

/**
 * Invoice account mappings. Accounts are always chosen explicitly by a person: nothing here proposes or pre-selects an account from codes or names.
 * The server enforces invoice.mapping.view / invoice.mapping.manage, the active company, account status and account type on every call.
 * Changing a mapping affects future approvals only; approved invoices and journals keep the accounts they were created with.
 * Only one save/clear runs at a time: each response carries the whole updated list, so concurrent writes could show stale rows.
 */
export function InvoiceAccountMappings({ canView, canManage, onUnauthorized }: { canView: boolean; canManage: boolean; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation();
  const [rows, setRows] = useState<Mapping[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [choice, setChoice] = useState<Record<string, string>>({});
  // Said by a person for a VAT account that never carried VAT; what was posted on it then stops counting as recognised VAT.
  const [mistaken, setMistaken] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<{ key: string; method: 'PUT' | 'DELETE' } | null>(null);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [confirmClear, setConfirmClear] = useState<Mapping | null>(null);
  const accountName = (a: Account) => localizedAccountName(a, i18n.language);
  const optionLabel = (a: Account) => `${a.code} — ${accountName(a)}`;
  const accountLabel = (account: Account) => <span className="invoice-mappings__account-label"><bdi className="invoice-mappings__code">{account.code}</bdi> — <bdi>{accountName(account)}</bdi></span>;
  const keyName = (key: string) => key === 'vat_settlement' ? t('vatMapping.settlement') : t(`invoiceMappings.keys.${key}`);
  const sectionName = (section: Mapping['section']) => section === 'vat' ? t('vatMapping.section') : t(`invoiceMappings.sections.${section}`);
  const typeName = (type: string) => t(`invoiceMappings.types.${type}`, { defaultValue: type });

  const errorText = (status: number) => status === 403 ? t('invoiceMappings.forbidden') : status === 400 ? t('invoiceMappings.invalid') : t('invoiceMappings.error');

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const response = await fetch('/api/invoice-account-mappings', { credentials: 'same-origin' });
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) { setLoadError(true); return; }
      setRows(((await response.json()) as { mappings: Mapping[] }).mappings);
    } catch { setLoadError(true); }
  }, [onUnauthorized]);
  useEffect(() => { if (canView) void load(); }, [canView, load]);

  const send = async (row: Mapping, method: 'PUT' | 'DELETE') => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy({ key: row.key, method }); setNotice(null);
    try {
      const response = await fetch(`/api/invoice-account-mappings/${row.key}`, {
        method, credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        ...(method === 'PUT' ? { body: JSON.stringify({ account_id: choice[row.key], ...(row.account && isVatKey(row.key) && mistaken[row.key] ? { former_account_mapped_by_mistake: true } : {}) }) } : {}),
      });
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) { setNotice({ tone: 'error', text: apiErrorMessage(await parseApiError(response), t) ?? errorText(response.status) }); return; }
      setRows(((await response.json()) as { mappings: Mapping[] }).mappings);
      setChoice((c) => { const { [row.key]: _drop, ...rest } = c; return rest; });
      setMistaken((c) => ({ ...c, [row.key]: false }));
      setNotice({ tone: 'success', text: t(method === 'PUT' ? 'invoiceMappings.saved' : 'invoiceMappings.cleared', { name: keyName(row.key) }) });
    } catch { setNotice({ tone: 'error', text: t('invoiceMappings.error') }); }
    finally { busyRef.current = false; setBusy(null); setConfirmClear(null); }
  };

  if (!canView) return <WorkspacePage labelledBy="invoice-mappings-title"><WorkspaceState tone="error">{t('invoiceMappings.forbidden')}</WorkspaceState></WorkspacePage>;
  // The VAT settlement account serves VAT closing and payment, not invoices, so it is reported in its own section only.
  const needed = (rows ?? []).filter((r) => r.section !== 'vat');
  const list = (status: Mapping['status']) => needed.filter((r) => r.status === status).map((r) => keyName(r.key)).join(t('invoiceMappings.listSeparator'));
  const missing = list('missing'), invalid = list('invalid');
  const incomplete = needed.filter((r) => r.status !== 'configured').length;

  const reason = (row: Mapping) => {
    if (row.status === 'missing') return t(row.key === 'vat_settlement' ? 'vatMapping.settlementMissing' : 'invoiceMappings.reasonMissing');
    if (row.status !== 'invalid' || !row.account) return null;
    return !row.account.is_active ? t('invoiceMappings.reasonInactive')
      : t('invoiceMappings.reasonType', { actual: typeName(row.account.account_type), required: typeName(row.required_account_type) });
  };

  const optionsFor = (row: Mapping) => row.eligible_accounts.filter((a) => a.id !== row.account?.id);
  const selectedFor = (row: Mapping) => optionsFor(row).find((a) => a.id === (choice[row.key] ?? '')) ?? null;

  const actions = (row: Mapping) => {
    const name = keyName(row.key);
    const options = optionsFor(row);
    const selected = selectedFor(row);
    const selectedId = selected?.id ?? '';
    const rowBusy = busy?.key === row.key;
    const locked = busy !== null;
    const hintId = `mapping-save-hint-${row.key}`;
    return <div className="invoice-mappings__actions">
      {options.length === 0
        ? <p className={`invoice-mappings__note${row.status === 'configured' ? '' : ' is-warning'}`} data-testid={`mapping-no-eligible-${row.key}`}>
          {row.status === 'configured' ? t('invoiceMappings.noAlternative', { type: typeName(row.required_account_type) }) : t('invoiceMappings.noEligible', { type: typeName(row.required_account_type) })}</p>
        : <select className="invoice-mappings__select" aria-label={t('invoiceMappings.chooseFor', { name })} value={selectedId} onChange={(e) => setChoice({ ...choice, [row.key]: e.target.value })} disabled={locked}>
          <option value="">{t('invoiceMappings.chooseAccount')}</option>
          {options.map((a) => <option key={a.id} value={a.id}>{optionLabel(a)}</option>)}
        </select>}
      {selected && !rowBusy && <span className="badge invoice-mappings__unsaved" data-testid={`mapping-unsaved-${row.key}`}>{t('invoiceMappings.unsaved')}</span>}
      {selected && <div className="invoice-mappings__compare" data-testid={`mapping-compare-${row.key}`}>
        {row.account && <><div><span className="invoice-mappings__compare-label">{t('invoiceMappings.from')}</span>{accountLabel(row.account)}</div><span className="invoice-mappings__arrow" aria-hidden="true">→</span></>}
        <div><span className="invoice-mappings__compare-label">{t('invoiceMappings.to')}</span>{accountLabel(selected)}{!row.account && <small>{t('invoiceMappings.firstTime')}</small>}</div>
      </div>}
      {selected && row.account && isVatKey(row.key) && <div className="invoice-mappings__mistake"><label><input type="checkbox" checked={mistaken[row.key] ?? false} disabled={locked} onChange={(e) => setMistaken({ ...mistaken, [row.key]: e.target.checked })} /> <span>{t('vatMapping.mistake')}</span></label><small>{t('vatMapping.mistakeHint')}</small></div>}
      <div className="invoice-mappings__buttons">
        {row.account && <button type="button" className="invoice-mappings__clear" aria-label={t('invoiceMappings.clearFor', { name })} disabled={locked} onClick={() => setConfirmClear(row)}>
          {rowBusy && busy.method === 'DELETE' ? <><span className="invoice-mappings__spinner" aria-hidden="true" />{t('invoiceMappings.clearing')}</> : t('invoiceMappings.clear')}</button>}
        {options.length > 0 && <button type="button" className="primary invoice-mappings__save" aria-label={t('invoiceMappings.saveFor', { name })} disabled={!selected || locked} aria-describedby={options.length > 0 && !selected && !locked ? hintId : undefined} onClick={() => void send(row, 'PUT')}>
          {rowBusy && busy.method === 'PUT' ? <><span className="invoice-mappings__spinner" aria-hidden="true" />{t('invoiceMappings.saving')}</> : t('invoiceMappings.save')}</button>}
        {options.length > 0 && !selected && !locked && <small id={hintId} className="invoice-mappings__save-hint">{t('invoiceMappings.saveDisabledHint')}</small>}
      </div>
    </div>;
  };

  return <WorkspacePage labelledBy="invoice-mappings-title" className="invoice-mappings">
    <PageHeader titleId="invoice-mappings-title" title={t('invoiceMappings.title')} description={t('invoiceMappings.intro')} />
    {loadError && <WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{t('invoiceMappings.retry')}</button>}>{t('invoiceMappings.error')}</WorkspaceState>}
    {!loadError && rows === null && <WorkspaceState>{t('invoiceMappings.loading')}</WorkspaceState>}
    {rows && (incomplete > 0
      ? <div role="status" className="invoice-mappings__summary is-warning" data-testid="mapping-incomplete"><strong className="invoice-mappings__summary-title">{t('invoiceMappings.incomplete', { count: incomplete })}</strong>
        {missing && <p className="invoice-mappings__summary-line">{t('invoiceMappings.missingKeys', { keys: missing })}</p>}{invalid && <p className="invoice-mappings__summary-line">{t('invoiceMappings.invalidKeys', { keys: invalid })}</p>}</div>
      : <div role="status" className="invoice-mappings__summary" data-testid="mapping-complete">{t('invoiceMappings.allConfigured')}</div>)}
    {rows && !canManage && <p className="invoice-mappings__summary" data-testid="mapping-readonly">{t('invoiceMappings.readOnly')}</p>}
    {busy && <p role="status" className="invoice-mappings__summary" data-testid="mapping-busy">{t(busy.method === 'PUT' ? 'invoiceMappings.savingNotice' : 'invoiceMappings.clearingNotice')}</p>}
    {notice && <p role={notice.tone === 'error' ? 'alert' : 'status'} className={`invoice-mappings__summary ${notice.tone === 'error' ? 'is-error' : 'is-success'}`} data-testid="mapping-notice">{notice.text}</p>}
    {rows && SECTIONS.filter((section) => rows.some((r) => r.section === section)).map((section) => <SectionCard key={section} className="invoice-mappings__section">
      {(() => { const sectionRows = rows.filter((r) => r.section === section); const open = sectionRows.filter((r) => r.status !== 'configured').length;
          return <div className="invoice-mappings__section-head"><h3 id={`invoice-mappings-${section}`}>{sectionName(section)}</h3>
            <span className="invoice-mappings__section-meta" data-testid={`mapping-section-meta-${section}`}>{t('invoiceMappings.sectionCount', { count: sectionRows.length })}</span>
            <StatusBadge status={open > 0 ? 'incomplete' : 'approved'}>{open > 0 ? t('invoiceMappings.sectionIncomplete', { count: open }) : t('invoiceMappings.sectionComplete')}</StatusBadge></div>; })()}
      <ul className="invoice-mappings__rows" aria-labelledby={`invoice-mappings-${section}`}>
        {rows.filter((r) => r.section === section).sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]).map((row) => {
          const why = reason(row);
          return <li key={row.key} className={`invoice-mappings__row is-${row.status}${canManage && selectedFor(row) ? ' is-modified' : ''}`} data-testid={`mapping-${row.key}`} aria-busy={busy?.key === row.key || undefined}>
            <div className="invoice-mappings__role">
              <strong className="invoice-mappings__role-name">{keyName(row.key)}</strong>
              <span className="invoice-mappings__muted invoice-mappings__role-type">{t('invoiceMappings.requiredType')}: {typeName(row.required_account_type)}</span>
              <StatusBadge status={STATUS_BADGE[row.status]}>{t(`invoiceMappings.statuses.${row.status}`)}</StatusBadge>
            </div>
            <div className="invoice-mappings__current">
              <span className="invoice-mappings__muted">{t('invoiceMappings.current')}</span>
              {row.account ? <>
                {accountLabel(row.account)}
                <span className="invoice-mappings__facts">
                  <span className="badge">{t('invoiceMappings.actualType')}: {typeName(row.account.account_type)}</span>
                  <span className={`badge ${row.account.is_active ? 'approved' : 'rejected'}`}>{t(row.account.is_active ? 'invoiceMappings.active' : 'invoiceMappings.inactive')}</span>
                </span>
              </> : <span className="invoice-mappings__muted">{t('invoiceMappings.noAccount')}</span>}
              {why && <p className="invoice-mappings__reason">{why}</p>}
            </div>
            {canManage && actions(row)}
          </li>;
        })}
      </ul>
    </SectionCard>)}
    {confirmClear && <Dialog className="invoice-mappings-dialog" title={t('invoiceMappings.confirmClearTitle')} busy={busy !== null} onClose={() => setConfirmClear(null)}>
      <p>{t('invoiceMappings.confirmClearBody', { name: keyName(confirmClear.key) })}</p>
      {confirmClear.account && <p className="invoice-mappings-dialog__current">{t('invoiceMappings.current')}: {accountLabel(confirmClear.account)}</p>}
      <div className="modal-actions"><button type="button" onClick={() => setConfirmClear(null)} disabled={busy !== null}>{t('common.cancel')}</button>
        <button type="button" className="primary" onClick={() => void send(confirmClear, 'DELETE')} disabled={busy !== null}>{t('invoiceMappings.confirmClear')}</button></div>
    </Dialog>}
  </WorkspacePage>;
}
