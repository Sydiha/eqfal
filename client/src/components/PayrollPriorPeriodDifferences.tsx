import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseApiError, screenErrorMessage, toApiError } from '../api/apiError';
import { formatMoney, normalizeMoneyInput } from '../money-format';
import { Dialog } from './Dialog';
import { payrollMonthLabel } from './payroll-month';
import { SectionCard, WorkspaceState } from './SharedUI';

type Kind = 'earnings' | 'employer_contributions';
type Difference = { id: string; employee_id: string; employee_number: string; display_name: string; origin_month: string; kind: Kind; amount: string; reason: string; prior_period_materiality: string | null; prior_period_basis: string | null };
type Origin = { id: string; period_month: string; assessment_required: boolean };
type Line = { employee_id: string; employee_number: string; display_name: string; version: number };
const json = { 'content-type': 'application/json' };

/**
 * G-08: differences of posted payroll months that can no longer be reversed, carried by the run in preparation. The server decides which months qualify, and
 * asks for the written IAS 8 assessment when the month belongs to an earlier fiscal year.
 */
export function PayrollPriorPeriodDifferences({ draft, lines, canEdit, onChanged, onUnauthorized }: { draft: { id: string; version: number }; lines: Line[]; canEdit: boolean; onChanged: () => Promise<unknown> | void; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(), d = (key: string, values?: Record<string, unknown>) => t(`payrollDifference.${key}`, values ?? {});
  const [rows, setRows] = useState<Difference[]>([]), [origins, setOrigins] = useState<Origin[]>([]), [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false), [removing, setRemoving] = useState<Difference | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [origin, setOrigin] = useState('');
  const seq = useRef(0), month = (value: string) => payrollMonthLabel(value.slice(0, 7), i18n.language);
  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const response = await fetch(`/api/payroll/drafts/${draft.id}/prior-period-differences`, { credentials: 'same-origin' });
      if (n !== seq.current) return;
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) throw new Error();
      const body = await response.json() as { differences?: Difference[]; origins?: Origin[] };
      if (n === seq.current) { setRows(body.differences ?? []); setOrigins(body.origins ?? []); setFailed(false); }
    } catch { if (n === seq.current) setFailed(true); }
  }, [draft.id, onUnauthorized]);
  useEffect(() => { void load(); return () => { seq.current++; }; }, [load, draft.version]);

  const change = async (employeeId: string, path: string, method: 'POST' | 'DELETE', body: Record<string, unknown>) => {
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/payroll/drafts/${draft.id}/employees/${employeeId}/prior-period-differences${path}`, { method, credentials: 'same-origin', headers: json, body: JSON.stringify({ version: lines.find((x) => x.employee_id === employeeId)?.version ?? 0, ...body }) });
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) throw await parseApiError(response);
      setAdding(false); setRemoving(null); setOrigin('');
      await onChanged();
    } catch (failure) { setError(screenErrorMessage(toApiError(failure), t, d('error'))); } finally { setBusy(false); }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = new FormData(event.currentTarget), text = (name: string) => String(form.get(name) ?? '').trim();
    const amount = normalizeMoneyInput(text('amount'), { maxWholeDigits: 16, allowZero: false }); if (amount === null) { setError(d('amountInvalid')); return; }
    void change(text('employee'), '', 'POST', { origin_draft_id: text('origin'), kind: text('kind'), amount: text('effect') === 'decrease' ? `-${amount}` : amount, reason: text('reason'),
      ...(assess ? { prior_period_materiality: text('materiality'), prior_period_basis: text('basis') } : {}) });
  };
  const assess = origins.find((x) => x.id === origin)?.assessment_required === true;
  if (failed) return <SectionCard><WorkspaceState tone="error">{d('loadError')}</WorkspaceState></SectionCard>;
  if (!rows.length && !(canEdit && origins.length)) return null;
  const close = () => { setAdding(false); setRemoving(null); setError(''); setOrigin(''); };
  return <SectionCard><div className="payroll-section-head"><h3>{d('title')}</h3>{canEdit && origins.length > 0 && <button type="button" disabled={busy || !lines.length} onClick={() => { setError(''); setAdding(true); }}>{d('add')}</button>}</div>
    <p className="payroll-status-note">{d('help')}</p>
    {!rows.length ? <WorkspaceState kind="empty">{d(lines.length ? 'none' : 'noLines')}</WorkspaceState> : <ul className="payroll-differences">{rows.map((x) => <li key={x.id}>
      <div><strong><bdi>{x.employee_number} · {x.display_name}</bdi></strong><span>{month(x.origin_month)} · {d(x.kind)}</span><span><bdi dir="auto">{x.reason}</bdi></span>{x.prior_period_materiality && <small>{d(x.prior_period_materiality)}: <bdi dir="auto">{x.prior_period_basis}</bdi></small>}</div>
      <bdi className="fin-amount payroll-amount" dir="ltr"><span>{formatMoney(x.amount, '0.00')}</span><span>SAR</span></bdi>
      {canEdit && <button type="button" disabled={busy} onClick={() => { setError(''); setRemoving(x); }}>{d('remove')}</button>}</li>)}</ul>}
    {adding && <Dialog title={d('addTitle')} size="wide" busy={busy} onClose={close}><form className="form-grid payroll-difference-form" onSubmit={submit}>
      <label><span>{d('employee')}</span><select name="employee" required defaultValue=""><option value="">{d('choose')}</option>{lines.map((x) => <option key={x.employee_id} value={x.employee_id}>{x.employee_number} · {x.display_name}</option>)}</select></label>
      <label><span>{d('month')}</span><select name="origin" required value={origin} onChange={(e) => setOrigin(e.target.value)}><option value="">{d('choose')}</option>{origins.map((x) => <option key={x.id} value={x.id}>{month(x.period_month)}</option>)}</select></label>
      <label><span>{d('kind')}</span><select name="kind" defaultValue="earnings"><option value="earnings">{d('earnings')}</option><option value="employer_contributions">{d('employer_contributions')}</option></select></label>
      <label><span>{d('effect')}</span><select name="effect" defaultValue="increase"><option value="increase">{d('increase')}</option><option value="decrease">{d('decrease')}</option></select></label>
      <label><span>{d('amount')}</span><input name="amount" required inputMode="decimal" dir="ltr" /></label>
      <label className="payroll-difference-wide"><span>{d('reason')}</span><textarea name="reason" required minLength={10} maxLength={1000} rows={2} /></label>
      {assess && <><p role="note" className="payroll-notice is-warn payroll-difference-wide">{d('otherYear')}</p>
        <label><span>{d('materiality')}</span><select name="materiality" required defaultValue=""><option value="">{d('choose')}</option><option value="not_material">{d('not_material')}</option><option value="material">{d('material')}</option></select></label>
        <label className="payroll-difference-wide"><span>{d('basis')}</span><textarea name="basis" required minLength={10} maxLength={2000} rows={2} /></label></>}
      {error && <p role="alert" className="form-validation-error payroll-difference-wide">{error}</p>}
      <div className="modal-actions payroll-difference-wide"><button type="button" disabled={busy} onClick={close}>{t('common.cancel')}</button><button className="primary" disabled={busy}>{d('save')}</button></div></form></Dialog>}
    {removing && <Dialog title={d('removeTitle')} busy={busy} onClose={close}><p>{d('removeBody', { name: removing.display_name, month: month(removing.origin_month) })}</p>{error && <p role="alert" className="form-validation-error">{error}</p>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={close}>{t('common.cancel')}</button><button type="button" className="primary" disabled={busy} onClick={() => void change(removing.employee_id, `/${removing.id}`, 'DELETE', {})}>{d('remove')}</button></div></Dialog>}
  </SectionCard>;
}
