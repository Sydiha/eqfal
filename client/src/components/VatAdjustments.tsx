import { FormEvent, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney } from '../money-format';
import { formatDisplayDate } from '../date-format';
import { ApiError, apiErrorMessage, parseApiError, toApiError } from '../api/apiError';
import { Dialog } from './Dialog';
import { WorkspaceState } from './SharedUI';

const TYPES = ['late_document', 'credit_note', 'debit_note', 'tax_date_correction', 'treatment_correction', 'recoverability_correction', 'amount_correction', 'other'] as const;
/** Signed amount, at most two decimals: the same shape the server accepts. */
const SIGNED = /^-?(0|[1-9]\d*)(\.\d{1,2})?$/;

type Adjustment = {
  id: string; original_vat_period_id: string; adjustment_vat_period_id: string; adjustment_type: (typeof TYPES)[number]; reason: string;
  taxable_amount_delta: string; vat_amount_delta: string; recoverable_vat_amount_delta: string; status: 'draft' | 'reviewed' | 'applied'; version: number;
  tax_date: string; document_type: 'sale' | 'purchase' | 'expense'; original_filename?: string; adjustment_period_status: 'open' | 'closed';
};
type Period = { id: string; period_start: string; period_end: string; status: 'open' | 'closed' };
export type AdjustableDocument = { review_id: string | null; original_filename: string; document_type: 'sale' | 'purchase' | 'expense' };
interface Props {
  periodId: string; periods: Period[]; canReview: boolean; pending: number;
  /** Reviewed document of the selected CLOSED period for which a correction is being prepared (opened from the register). */
  target: AdjustableDocument | null; onTargetDone: () => void; onUnauthorized: () => void; onChanged: () => void;
}

/** Corrections to a closed VAT period. They are reported in a later OPEN period; the closed period and its return never change. */
export function VatAdjustments({ periodId, periods, canReview, pending, target, onTargetDone, onUnauthorized, onChanged }: Props) {
  const { t, i18n } = useTranslation();
  const [rows, setRows] = useState<Adjustment[]>([]);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<Adjustment | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ticket = useRef(0);

  const request = async (url: string, init?: RequestInit) => {
    const response = await fetch(url, { credentials: 'same-origin', ...init });
    if (response.status === 401) onUnauthorized();
    if (!response.ok) throw await parseApiError(response);
    return response.json() as Promise<unknown>;
  };
  const load = async () => {
    const mine = ++ticket.current;
    try {
      const next = await request('/api/vat-adjustments');
      if (mine !== ticket.current) return;
      setRows(Array.isArray(next) ? next as Adjustment[] : []); setFailed(false);
    } catch { if (mine === ticket.current) setFailed(true); }
  };
  useEffect(() => { void load(); return () => { ticket.current++; }; /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [periodId]);

  const range = (id: string) => { const p = periods.find((x) => x.id === id); return p ? `${formatDisplayDate(p.period_start, i18n.language)} — ${formatDisplayDate(p.period_end, i18n.language)}` : '—'; };
  const visible = rows.filter((row) => row.adjustment_vat_period_id === periodId || row.original_vat_period_id === periodId);
  const openPeriods = periods.filter((p) => p.status === 'open' && p.id !== periodId);
  const closeForm = () => { setError(null); setEditing(null); onTargetDone(); };

  const run = async (url: string, method: string, body: unknown) => {
    setBusy(true); setError(null);
    try {
      await request(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      setEditing(null); onTargetDone(); await load(); onChanged();
    } catch (reason) {
      setError(apiErrorMessage(toApiError(reason), t) ?? t('vat.actionError'));
      if (reason instanceof ApiError && reason.status === 409) await load();
    } finally { setBusy(false); }
  };
  const form = editing ?? target;
  const isSale = form?.document_type === 'sale';
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? '').trim() || '0';
    const amounts = { taxable_amount_delta: value('taxable_amount_delta'), vat_amount_delta: value('vat_amount_delta'), recoverable_vat_amount_delta: isSale ? '0' : value('recoverable_vat_amount_delta') };
    if (Object.values(amounts).some((v) => !SIGNED.test(v))) { setError(t('vat.adjustment.amountFormat')); return; }
    if (Object.values(amounts).every((v) => Number(v) === 0)) { setError(t('vat.adjustment.amountRequired')); return; }
    const body = { adjustment_type: data.get('adjustment_type'), reason: String(data.get('reason') ?? '').trim(), ...amounts };
    if (editing) void run(`/api/vat-adjustments/${editing.id}`, 'PATCH', { ...body, version: editing.version });
    else if (target?.review_id) void run('/api/vat-adjustments', 'POST', { ...body, document_vat_review_id: target.review_id, original_vat_period_id: periodId, adjustment_vat_period_id: data.get('adjustment_vat_period_id') });
  };

  return <>
    {(failed || visible.length > 0 || pending > 0) && <section id="vat-adjustments" tabIndex={-1} className="vat-card vat-register vat-adjustments" aria-label={t('vat.adjustment.title')}>
      <div className="vat-register__heading"><h3>{t('vat.adjustment.title')}</h3></div>
      <p className="vat-return__help">{t('vat.adjustment.help')}</p>
      {!form && error && <WorkspaceState tone="error">{error}</WorkspaceState>}
      {failed ? <WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{t('common.retry')}</button>}>{t('vat.adjustment.loadError')}</WorkspaceState>
        : <div className="vat-table-wrap"><table><thead><tr><th>{t('vat.document')}</th><th>{t('vat.adjustment.type')}</th><th>{t('vat.adjustment.original')}</th><th>{t('vat.adjustment.reportedIn')}</th><th>{t('vat.adjustment.taxableDelta')}</th><th>{t('vat.adjustment.vatDelta')}</th><th>{t('vat.adjustment.recoverableDelta')}</th><th>{t('vat.adjustment.statusLabel')}</th><th>{t('vat.actions')}</th></tr></thead>
          <tbody>{visible.map((row) => <tr key={row.id}>
            <td><bdi dir="auto">{row.original_filename ?? '—'}</bdi><small className="vat-adjustments__reason"><bdi dir="auto">{row.reason}</bdi></small></td>
            <td>{t(`vat.adjustment.types.${row.adjustment_type}`)}</td><td>{range(row.original_vat_period_id)}</td><td>{range(row.adjustment_vat_period_id)}</td>
            {([row.taxable_amount_delta, row.vat_amount_delta, row.recoverable_vat_amount_delta]).map((v, i) => <td key={i}><bdi dir="ltr">{formatMoney(v)}</bdi></td>)}
            <td><span className={`vat-badge vat-badge--${row.status === 'applied' ? 'ok' : 'warn'}`}>{t(`vat.adjustment.status.${row.status}`)}</span></td>
            <td>{canReview && row.adjustment_period_status === 'open' && <div className="vat-readiness__actions">
              {row.status === 'draft' && <><button type="button" className="vat-ghost" disabled={busy} onClick={() => { setError(null); setEditing(row); }}>{t('vat.adjustment.edit')}</button><button type="button" className="vat-ghost" disabled={busy} onClick={() => void run(`/api/vat-adjustments/${row.id}/review`, 'POST', { version: row.version })}>{t('vat.adjustment.review')}</button></>}
              {row.status === 'reviewed' && <button type="button" className="vat-ghost" disabled={busy} onClick={() => void run(`/api/vat-adjustments/${row.id}/apply`, 'POST', { version: row.version })}>{t('vat.adjustment.apply')}</button>}
            </div>}</td>
          </tr>)}</tbody></table></div>}
    </section>}
    {form && canReview && <Dialog title={t(editing ? 'vat.adjustment.edit' : 'vat.adjustment.create')} busy={busy} onClose={closeForm}><form className="form-grid" onSubmit={save}>
      <p><strong><bdi dir="auto">{form.original_filename}</bdi></strong></p>
      <p>{t('vat.adjustment.ledgerNote')}</p>
      {!editing && (openPeriods.length === 0 ? <WorkspaceState>{t('vat.adjustment.noOpenPeriod')}</WorkspaceState> : <label>{t('vat.adjustment.reportedIn')}<select name="adjustment_vat_period_id" required>{openPeriods.map((p) => <option key={p.id} value={p.id}>{range(p.id)}</option>)}</select></label>)}
      <label>{t('vat.adjustment.type')}<select name="adjustment_type" defaultValue={editing?.adjustment_type ?? 'amount_correction'}>{TYPES.map((type) => <option key={type} value={type}>{t(`vat.adjustment.types.${type}`)}</option>)}</select></label>
      <label>{t('vat.adjustment.taxableDelta')}<input name="taxable_amount_delta" inputMode="text" dir="ltr" defaultValue={editing?.taxable_amount_delta ?? ''} placeholder="-100.00" /></label>
      <label>{t('vat.adjustment.vatDelta')}<input name="vat_amount_delta" inputMode="text" dir="ltr" defaultValue={editing?.vat_amount_delta ?? ''} placeholder="-15.00" /></label>
      {!isSale && <label>{t('vat.adjustment.recoverableDelta')}<input name="recoverable_vat_amount_delta" inputMode="text" dir="ltr" defaultValue={editing?.recoverable_vat_amount_delta ?? ''} placeholder="-15.00" /></label>}
      <small>{t('vat.adjustment.signHint')}</small>
      <label>{t('vat.reason')}<textarea name="reason" required maxLength={500} defaultValue={editing?.reason ?? ''} /></label>
      {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
      <div className="modal-actions"><button type="button" onClick={closeForm}>{t('common.cancel')}</button><button className="primary" disabled={busy || (!editing && openPeriods.length === 0)}>{t('common.save')}</button></div>
    </form></Dialog>}
  </>;
}
