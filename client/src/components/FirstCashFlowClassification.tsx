import { FormEvent, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiErrorMessage, parseApiError, toApiError } from '../api/apiError';
import { formatMoney } from '../money-format';
import { AccountResponse, CashFlowCategory, localizedAccountName } from './accounting-contracts';
import { Dialog } from './Dialog';
import { WorkspaceState } from './SharedUI';
import './FirstCashFlowClassification.css';

type State = { available: boolean; blockers: Array<{ code: string; count: number }> };
type Preview = {
  issues: Array<{ code: string; fiscal_years: Array<{ id: string; name: string }> }>;
  fiscal_years: Array<{ fiscal_year_id: string; name: string; before: State; after: State }>;
  evidence: Array<{ journal_id: string; accounting_date: string; description: string; reference: string | null; amount: string; other_accounts: Array<{ code: string; name: string; name_ar: string | null; name_en: string | null; amount: string }> }>;
};
export type ClassifiableAccount = Pick<AccountResponse, 'id' | 'code' | 'name' | 'name_ar' | 'name_en'>;
const CHOICES: CashFlowCategory[] = ['operating', 'investing', 'financing'];

/** One decision, taken from the entries themselves: the effect on every closed year is shown before it is approved, and nothing is saved until then. */
export function FirstCashFlowClassification({ account, onDone, onClose, onUnauthorized }: { account: ClassifiableAccount; onDone: () => void; onClose: () => void; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(), a = (key: string, values?: Record<string, unknown>) => t(`assetAccounting.${key}`, values ?? {});
  const [category, setCategory] = useState<CashFlowCategory | ''>(''), [preview, setPreview] = useState<Preview | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const send = async (body: object) => {
    const response = await fetch(`/api/accounts/${account.id}/first-cash-flow-classification`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (response.status === 401) onUnauthorized();
    if (!response.ok) throw await parseApiError(response);
    return response.json();
  };
  const fail = (reason: unknown) => setError(apiErrorMessage(toApiError(reason), t) ?? a('errors.UNKNOWN'));
  useEffect(() => {
    let live = true; setError('');
    send({ cash_flow_category: category || null, confirm: false }).then((body) => { if (live) setPreview(body as Preview); }).catch((x) => { if (live) fail(x); });
    return () => { live = false; };
  }, [category]); // eslint-disable-line react-hooks/exhaustive-deps
  const approve = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const reason = String(new FormData(e.currentTarget).get('reason') ?? '').trim();
    setBusy(true); setError('');
    send({ cash_flow_category: category, confirm: true, reason }).then(onDone).catch((x) => { fail(x); setBusy(false); });
  };
  const state = (x: State) => (x.available ? a('firstAvailable') : a('firstBlocked', { count: x.blockers.reduce((sum, b) => sum + b.count, 0) }));
  const name = (x: { name: string; name_ar?: string | null; name_en?: string | null }) => localizedAccountName(x as AccountResponse, i18n.language);
  return <Dialog title={a('firstTitle', { account: `${account.code} ${name(account)}` })} size="wide" busy={busy} onClose={onClose}><form className="first-cf" onSubmit={approve}>
    <p>{a('firstIntro')}</p><p><strong>{a('firstOnce')}</strong></p>
    {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
    <label>{a('firstActivity')}<select value={category} disabled={busy} required onChange={(e) => setCategory(e.target.value as CashFlowCategory | '')}><option value="">{a('choose')}</option>{CHOICES.map((x) => <option key={x} value={x}>{t(`accountMapping.cashFlow.${x}`)}</option>)}</select></label>
    {!preview && !error && <WorkspaceState>{t('common.loading')}</WorkspaceState>}
    {preview && <>
      {preview.issues.map((x) => <WorkspaceState key={x.code} tone="error">{a(`errors.${x.code}`)} ({x.fiscal_years.map((y) => y.name).join('، ')})</WorkspaceState>)}
      <h3>{a('firstEvidence')}</h3>
      <div className="first-cf__table" role="region" aria-label={a('firstEvidence')} tabIndex={0}><table><thead><tr><th>{a('firstDate')}</th><th>{a('firstDescription')}</th><th>{a('firstAmount')}</th><th>{a('firstOthers')}</th></tr></thead>
        <tbody>{preview.evidence.map((x) => <tr key={x.journal_id}><td><bdi dir="ltr">{x.accounting_date}</bdi></td><td>{x.description}{x.reference ? <> (<bdi>{x.reference}</bdi>)</> : null}</td><td><bdi dir="ltr">{formatMoney(x.amount)}</bdi></td>
          <td>{x.other_accounts.map((o, i) => <div key={i}>{o.code} {name(o)} <bdi dir="ltr">{formatMoney(o.amount)}</bdi></div>)}</td></tr>)}</tbody></table></div>
      {preview.fiscal_years.length > 0 && <><h3>{a('firstEffect')}</h3>
      <div className="first-cf__table"><table><thead><tr><th>{a('year')}</th><th>{a('firstBefore')}</th><th>{a('firstAfter')}</th></tr></thead>
        <tbody>{preview.fiscal_years.map((x) => <tr key={x.fiscal_year_id}><td>{x.name}</td><td>{state(x.before)}</td><td>{state(x.after)}</td></tr>)}</tbody></table></div></>}
      <label>{a('firstReason')}<textarea name="reason" required maxLength={2000} /></label>
    </>}
    <div className="modal-actions"><button disabled={busy || !category || !preview || preview.issues.length > 0}>{a('firstConfirm')}</button><button type="button" onClick={onClose} disabled={busy}>{t('common.cancel')}</button></div>
  </form></Dialog>;
}
