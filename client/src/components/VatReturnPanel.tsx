import { FormEvent, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney } from '../money-format';
import { formatDisplayDate } from '../date-format';
import { ApiError, apiErrorMessage, parseApiError, toApiError } from '../api/apiError';
import { DateInput } from './DateInput';
import { Dialog } from './Dialog';
import { WorkspaceState } from './SharedUI';

type Totals = { output_vat: number; recoverable_input_vat?: number; input_vat: number; net_vat: number; final_output_vat?: number; final_recoverable_input_vat?: number; final_net_vat?: number };
type VatReturn = {
  id: string; vat_period_id: string; status: 'draft' | 'approved' | 'filed'; version: number;
  snapshot_json: { totals?: Totals } | null; approved_at: string | null; filed_at: string | null; filing_reference: string | null; filing_note: string | null;
};
interface Props { periodId: string; canClose: boolean; onUnauthorized: () => void; onChanged: () => void }

/**
 * VAT return of a CLOSED period: prepare, approve (freezes the figures) and then record that the return was filed outside EQFAL.
 * Nothing here files with the authority and nothing is marked as filed without the user's explicit statement and reference.
 */
export function VatReturnPanel({ periodId, canClose, onUnauthorized, onChanged }: Props) {
  const { t, i18n } = useTranslation();
  const [item, setItem] = useState<VatReturn | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [dialog, setDialog] = useState<'approve' | 'file' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filedOn, setFiledOn] = useState('');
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
      const rows = await request('/api/vat-returns');
      if (mine !== ticket.current) return;
      setItem(Array.isArray(rows) ? (rows as VatReturn[]).find((row) => row.vat_period_id === periodId) ?? null : null);
      setState('ready');
    } catch { if (mine === ticket.current) setState('failed'); }
  };
  useEffect(() => {
    setItem(null); setState('loading'); setError(null); setDialog(null);
    void load();
    return () => { ticket.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodId]);

  const run = async (url: string, body: unknown) => {
    setBusy(true); setError(null);
    try {
      await request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      setDialog(null); await load(); onChanged();
    } catch (reason) {
      setError(apiErrorMessage(toApiError(reason), t) ?? t('vat.actionError'));
      if (reason instanceof ApiError && reason.status === 409) await load();
    } finally { setBusy(false); }
  };
  const open = (next: 'approve' | 'file') => { setError(null); setFiledOn(''); setDialog(next); };
  const file = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!item || !filedOn) return;
    const data = new FormData(event.currentTarget);
    const reference = String(data.get('filing_reference') ?? '').trim(), note = String(data.get('filing_note') ?? '').trim();
    if (!reference || data.get('confirmed') !== 'on') return;
    // The record keeps when the user says it was filed; filed_at stays the moment it was recorded here.
    void run(`/api/vat-returns/${item.id}/file`, { version: item.version, filing_reference: reference, filing_note: `${t('vat.return.filedOnNote', { date: filedOn })}${note ? ` — ${note}` : ''}` });
  };

  const totals = item?.snapshot_json?.totals;
  // Final figures include the adjustments reported in this period, so output less input always equals the net.
  const facts = totals && <dl className="vat-return__facts">
    <div><dt>{t('vat.outputVat')}</dt><dd><bdi dir="ltr">{formatMoney(totals.final_output_vat ?? totals.output_vat)}</bdi></dd></div>
    <div><dt>{t('vat.return.recoverableInput')}</dt><dd><bdi dir="ltr">{formatMoney(totals.final_recoverable_input_vat ?? totals.recoverable_input_vat ?? totals.input_vat)}</bdi></dd></div>
    <div><dt>{t('vat.return.net')}</dt><dd><bdi dir="ltr">{formatMoney(totals.final_net_vat ?? totals.net_vat)}</bdi></dd></div>
  </dl>;
  const status = item?.status ?? 'none';

  return <section className="vat-card vat-return" aria-label={t('vat.return.title')}>
    <div className="vat-return__head"><h3>{t('vat.return.title')}</h3>{state === 'ready' && <span className={`vat-badge vat-badge--${status === 'filed' ? 'ok' : 'warn'}`}>{t(`vat.return.status.${status}`)}</span>}</div>
    {state === 'failed' ? <WorkspaceState tone="error" action={<button type="button" onClick={() => { setState('loading'); void load(); }}>{t('common.retry')}</button>}>{t('vat.return.loadError')}</WorkspaceState> : state === 'ready' && <>
      <p className="vat-return__help">{t(`vat.return.help.${status}`)}</p>
      {facts}
      {item?.status === 'filed' && <dl className="vat-return__facts">
        <div><dt>{t('vat.return.reference')}</dt><dd><bdi dir="auto">{item.filing_reference}</bdi></dd></div>
        <div><dt>{t('vat.return.recordedAt')}</dt><dd>{item.filed_at ? formatDisplayDate(item.filed_at.slice(0, 10), i18n.language) : '—'}</dd></div>
        {item.filing_note && <div><dt>{t('vat.note')}</dt><dd><bdi dir="auto">{item.filing_note}</bdi></dd></div>}
      </dl>}
      {!dialog && error && <WorkspaceState tone="error">{error}</WorkspaceState>}
      {canClose && <div className="vat-readiness__actions">
        {!item && <button type="button" className="vat-primary" disabled={busy} onClick={() => void run('/api/vat-returns', { vat_period_id: periodId })}>{t('vat.return.create')}</button>}
        {item?.status === 'draft' && <button type="button" className="vat-primary" disabled={busy} onClick={() => open('approve')}>{t('vat.return.approve')}</button>}
        {item?.status === 'approved' && <button type="button" className="vat-primary" disabled={busy} onClick={() => open('file')}>{t('vat.return.record')}</button>}
      </div>}
    </>}
    {dialog === 'approve' && item && <Dialog title={t('vat.return.approve')} busy={busy} onClose={() => setDialog(null)}>
      <p>{t('vat.return.approveWarning')}</p>
      {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
      <div className="modal-actions"><button type="button" onClick={() => setDialog(null)}>{t('common.cancel')}</button><button type="button" className="primary" disabled={busy} onClick={() => void run(`/api/vat-returns/${item.id}/approve`, { version: item.version })}>{t('vat.return.approve')}</button></div>
    </Dialog>}
    {dialog === 'file' && item && <Dialog title={t('vat.return.record')} busy={busy} onClose={() => setDialog(null)}>
      <form className="form-grid" onSubmit={file}>
        <p>{t('vat.return.recordHelp')}</p>
        {facts}
        <label>{t('vat.return.reference')}<input name="filing_reference" required maxLength={200} dir="auto" /></label>
        <label>{t('vat.return.filedOn')}<DateInput required value={filedOn} onChange={setFiledOn} /></label>
        <label>{t('vat.return.noteLabel')}<textarea name="filing_note" maxLength={300} /></label>
        <label className="vat-return__confirm"><input type="checkbox" name="confirmed" required /><span>{t('vat.return.confirm')}</span></label>
        {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
        <div className="modal-actions"><button type="button" onClick={() => setDialog(null)}>{t('common.cancel')}</button><button className="primary" disabled={busy}>{t('vat.return.record')}</button></div>
      </form>
    </Dialog>}
  </section>;
}
