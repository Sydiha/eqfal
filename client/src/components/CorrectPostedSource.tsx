import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseApiError, screenErrorMessage, toApiError } from '../api/apiError';
import { Dialog } from './Dialog';
import './PaymentCorrections.css';

/** Entries that the server corrects by a linked reversal. Invoices use credit or debit notes, and depreciation the correction of the asset. */
export const CORRECTABLE_SOURCES: readonly string[] = ['obligation', 'obligation_settlement', 'document_settlement', 'custody_allocation', 'custody_funding', 'personal_payment', 'personal_payment_reimbursement', 'payroll', 'payroll_settlement', 'asset_disposal', 'vat_correction'];
interface Props { journalId: string; sourceType: string; onCorrected: () => void | Promise<void>; onUnauthorized: () => void }

/** G-08: correct a posted payment or recognition. The posted entry never changes; the server chooses the open date, posts the reversal and releases the source. */
export function CorrectPostedSource({ journalId, sourceType, onCorrected, onUnauthorized }: Props) {
  const { t } = useTranslation(), p = (key: string, values?: Record<string, unknown>) => t(`paymentCorrections.${key}`, values ?? {});
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [reason, setReason] = useState(''), [replace, setReplace] = useState(true), [done, setDone] = useState<string | null>(null);
  // A recognition is registered again and a payroll month prepared again on request; the other sources are entered again by the user.
  const again = sourceType === 'obligation' ? 'replace' : sourceType === 'payroll' ? 'replacePayroll' : null, minimum = sourceType === 'payroll' ? 10 : 1;
  const guidance = ({ payroll: 'bodyPayroll', asset_disposal: 'bodyDisposal', vat_correction: 'bodyVat' } as Record<string, string>)[sourceType];
  const run = async () => {
    setBusy(true); setError(null);
    try {
      const response = await fetch(`/api/journals/${journalId}/correct-source`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: reason.trim(), ...(again ? { replace } : {}) }) });
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) throw await parseApiError(response);
      setDone((await response.json() as { reversal_date: string }).reversal_date);
    } catch (failure) { setError(screenErrorMessage(toApiError(failure), t, p('error'))); } finally { setBusy(false); }
  };
  const close = () => { setOpen(false); if (done) void onCorrected(); };
  return <>
    <button type="button" className="ac-tab__ghost" onClick={() => { setError(null); setOpen(true); }}>{p('correct')}</button>
    {open && <Dialog title={p('correctTitle')} busy={busy} onClose={close}><div className="form-grid">
      {done ? <><p role="status">{p('corrected', { date: done })}</p><div className="modal-actions"><button type="button" className="primary" onClick={close}>{t('common.close')}</button></div></> : <>
        <p>{p('correctBody')}</p>{guidance && <p>{p(guidance)}</p>}
        {again && <label className="pc-check"><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> <span>{p(again)}</span></label>}
        <label><span>{p(minimum > 1 ? 'reasonPayroll' : 'reason')}</span><textarea value={reason} maxLength={500} rows={3} onChange={(e) => setReason(e.target.value)} /></label>
        {error && <p role="alert" className="error">{error}</p>}
        <div className="modal-actions"><button type="button" disabled={busy} onClick={close}>{t('common.cancel')}</button><button type="button" className="primary" disabled={busy || reason.trim().length < minimum} onClick={() => void run()}>{p('confirmCorrect')}</button></div></>}
    </div></Dialog>}
  </>;
}
