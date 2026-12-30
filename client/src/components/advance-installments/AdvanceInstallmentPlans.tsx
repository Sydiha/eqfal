import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../Dialog';
import { formatMoney } from '../../money-format';
import { payrollMonthLabel } from '../payroll-month';
import { AUTH_ERROR, InstallmentPlan, PlansResponse, SchedulePreview, addMonths, apiRequest, currentMonth, errorCode, errorKey, newKey, toMonthDate, validMoney, validMonth, validPct, validUuid } from './api';
import './AdvanceInstallments.css';
import { formatDisplayDate } from '../../date-format';
import { DateInput } from '../DateInput';

type AdvanceRef = { id: string; status: string; amount: string; issue_date: string; label: string };
type PlanForm = { method: 'fixed' | 'percentage'; fixed_amount: string; percentage: string; first_month: string; agreement_date: string; agreement_reference: string; agreement_document_id: string };
type Dialogs =
  | { kind: 'plan'; supersedes: InstallmentPlan | null; editing?: InstallmentPlan; step: 'edit' | 'review' }
  | { kind: 'approve'; plan: InstallmentPlan }
  | { kind: 'cancel'; plan: InstallmentPlan }
  | { kind: 'schedule'; plan: InstallmentPlan }
  | { kind: 'defer'; plan: InstallmentPlan; month: string };
type Result = { messages: string[]; warnings: string[] };

const MAX_SCHEDULE_MONTHS = 60;
const monthsBetween = (from: string, to: string) => { const [fy, fm] = from.split('-').map(Number) as [number, number]; const [ty, tm] = to.split('-').map(Number) as [number, number]; return (ty - fy) * 12 + (tm - fm); };

/**
 * ADVANCE-PLAN-01 / PR-D: installment plans of one salary advance, shown inside the existing
 * advance detail. Plans are scheduling intent only; money moves through payroll recovery.
 */
export function AdvanceInstallmentPlans({ advance, capabilities, onUnauthorized, currentUserId }: { advance: AdvanceRef; capabilities: string[]; onUnauthorized: () => void; currentUserId?: string }) {
  const { t, i18n } = useTranslation(); const l = (k: string, o?: Record<string, unknown>) => t(`installmentPlan.${k}`, o);
  const canManage = capabilities.includes('employee_salary_advance.installment.manage'), canApprove = capabilities.includes('employee_salary_advance.installment.approve');
  const [data, setData] = useState<PlansResponse | null>(null), [loading, setLoading] = useState(true), [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [result, setResult] = useState<Result | null>(null);
  const [dialog, setDialog] = useState<Dialogs | null>(null), [form, setForm] = useState<PlanForm | null>(null), [formError, setFormError] = useState('');
  const [reason, setReason] = useState(''), [through, setThrough] = useState(''), [preview, setPreview] = useState<SchedulePreview | null>(null), [ackReset, setAckReset] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const pending = useRef(false), idempotencyKey = useRef<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(false);
    try { setData(await apiRequest<PlansResponse>(`/api/employee-salary-advances/${advance.id}/installment-plans`, onUnauthorized)); }
    catch (e) { if (errorCode(e) !== AUTH_ERROR) setLoadError(true); }
    finally { setLoading(false); }
  }, [advance.id, onUnauthorized]);
  useEffect(() => { setResult(null); setError(''); setDialog(null); void load(); }, [load]);

  const run = async (fn: () => Promise<Result>) => {
    if (pending.current) return false; pending.current = true; setBusy(true); setError('');
    try { setResult(await fn()); await load(); return true; }
    catch (e) { if (errorCode(e) !== AUTH_ERROR) setError(t(errorKey(e))); if (/CONFLICT|RETRY/.test(errorCode(e))) await load(); return false; }
    finally { pending.current = false; setBusy(false); }
  };
  const close = () => { if (!busy) { setDialog(null); setError(''); } };

  const ar = i18n.language.startsWith('ar');
  const money = (v: string | null | undefined) => v == null ? '—' : <bdi className="payroll-amount" dir="ltr">{formatMoney(v, '0.00')} SAR</bdi>;
  const month = (v: string) => payrollMonthLabel(v, i18n.language);
  const months = (list: string[]) => list.map(month).join(ar ? '، ' : ', ');
  const dateText = (v: string | null) => formatDisplayDate(v, ar ? 'ar' : 'en');
  const terms = (p: Pick<InstallmentPlan, 'method' | 'fixed_amount' | 'percentage'>) => p.method === 'fixed' ? <>{l('fixedTerms')} {money(p.fixed_amount)}</> : <>{l('percentageTerms')} <bdi dir="ltr">{p.percentage}%</bdi></>;

  const plans = data?.plans ?? [], active = plans.find(p => p.status === 'approved') ?? null, drafts = plans.filter(p => p.status === 'draft');
  const history = plans.filter(p => p.status === 'superseded' || p.status === 'cancelled');
  const installments = data?.installments ?? [];
  const issued = advance.status === 'issued';
  const sumBy = (list: typeof installments, st: string) => list.filter(i => i.recovery_status === st).reduce((a, i) => a + Math.round(Number(i.recovery_amount ?? 0) * 100), 0) / 100;

  // ── Plan create / reschedule ──
  const openPlan = (supersedes: InstallmentPlan | null, editing?: InstallmentPlan) => {
    const issueMonth = advance.issue_date.slice(0, 7), next = currentMonth() > issueMonth ? currentMonth() : issueMonth;
    // Reschedule default: the first month not yet handled by payroll (after the last recovered/reserved month), never before this month.
    const handled = installments.filter(i => i.recovery_status === 'posted' || i.recovery_status === 'reserved').map(i => i.due_month.slice(0, 7)).sort().pop();
    const afterHandled = handled ? addMonths(handled, 1) : null;
    const rescheduleFirst = [addMonths(currentMonth(), 1), afterHandled ?? ''].sort().pop() as string;
    const src = editing ?? supersedes;
    setForm({ method: src?.method ?? 'fixed', fixed_amount: src?.fixed_amount ?? '', percentage: src?.percentage ?? '', first_month: editing ? editing.first_month.slice(0, 7) : supersedes ? rescheduleFirst : next,
      agreement_date: editing?.agreement_date ?? supersedes?.agreement_date ?? '', agreement_reference: editing?.agreement_reference ?? '', agreement_document_id: editing?.agreement_document_id ?? '' });
    idempotencyKey.current = newKey(); setFormError(''); setError(''); setDialog({ kind: 'plan', supersedes, editing, step: 'edit' });
  };
  const validatePlan = (f: PlanForm) => {
    if (f.method === 'fixed' && !validMoney(f.fixed_amount)) return 'invalidAmount';
    if (f.method === 'percentage' && !validPct(f.percentage)) return 'invalidPercentage';
    if (!validMonth(f.first_month)) return 'invalidMonth';
    if (f.first_month < advance.issue_date.slice(0, 7)) return 'firstMonthBeforeIssue';
    if (f.agreement_document_id.trim() && !validUuid(f.agreement_document_id)) return 'invalidDocument';
    if (f.agreement_reference.trim().length > 500) return 'referenceTooLong';
    return null;
  };
  const reviewPlan = (e: FormEvent) => {
    e.preventDefault(); if (!form || dialog?.kind !== 'plan') return;
    const invalid = validatePlan(form); if (invalid) { setFormError(l(invalid)); return; }
    setFormError(''); setDialog({ ...dialog, step: 'review' });
  };
  const submitPlan = async () => {
    if (!form || dialog?.kind !== 'plan') return;
    const body: Record<string, unknown> = { idempotency_key: idempotencyKey.current, method: form.method, first_month: toMonthDate(form.first_month) };
    if (form.method === 'fixed') body['fixed_amount'] = form.fixed_amount.trim(); else body['percentage'] = form.percentage.trim();
    if (form.agreement_date) body['agreement_date'] = form.agreement_date;
    if (form.agreement_reference.trim()) body['agreement_reference'] = form.agreement_reference.trim();
    if (form.agreement_document_id.trim()) body['agreement_document_id'] = form.agreement_document_id.trim().toLowerCase();
    if (dialog.supersedes) body['supersedes_plan_id'] = dialog.supersedes.id;
    if (dialog.editing) {
      const edit = dialog.editing; delete body['idempotency_key']; body['row_version'] = edit.row_version;
      const done = await run(async () => { await apiRequest(`/api/employee-salary-advance-installment-plans/${edit.id}`, onUnauthorized, 'PATCH', body); return { messages: [l('draftUpdated')], warnings: [] }; });
      if (done) { idempotencyKey.current = null; setDialog(null); }
      return;
    }
    const ok = await run(async () => {
      const r = await apiRequest<{ replayed: boolean }>(`/api/employee-salary-advances/${advance.id}/installment-plans`, onUnauthorized, 'POST', body);
      return { messages: [l(r.replayed ? 'planReplayed' : dialog.supersedes ? 'rescheduleCreated' : 'planCreated')], warnings: [] };
    });
    if (ok) { idempotencyKey.current = null; setDialog(null); }
  };
  const planWarnings = (f: PlanForm, supersedes: InstallmentPlan | null) => {
    const w: string[] = [l('warnPolicyRequired')];
    if (!f.agreement_date || (!f.agreement_reference.trim() && !f.agreement_document_id.trim())) w.push(l('warnAgreementMissing'));
    if (f.method === 'percentage') w.push(l('warnPercentageCap'));
    if (supersedes) {
      w.push(l('warnReschedule', { month: month(f.first_month) }));
      const deferred = installments.filter(i => i.plan_id === supersedes.id && i.status === 'deferred' && i.due_month.slice(0, 7) >= f.first_month).map(i => i.due_month);
      if (deferred.length) w.push(l('warnRescheduleDeferred', { months: months(deferred) }));
    }
    return w;
  };

  // ── Approve / cancel / schedule / defer ──
  const approve = async (plan: InstallmentPlan) => {
    const ok = await run(async () => {
      const r = await apiRequest<{ moved_months: string[]; carried_deferred_months: string[]; warnings: string[] }>(`/api/employee-salary-advance-installment-plans/${plan.id}/approve`, onUnauthorized, 'POST', { row_version: plan.row_version });
      const messages = [l('planApproved')]; if (r.moved_months.length) messages.push(l('monthsMoved', { months: months(r.moved_months) }));
      const warnings = r.warnings.map(w => w === 'ADVANCE_INSTALLMENT_DEFERRED_MONTHS_CARRIED' ? l('resultDeferredCarried', { months: months(r.carried_deferred_months) }) : t(`installmentWarnings.${w}`, { defaultValue: w }));
      return { messages, warnings };
    });
    if (ok) setDialog(null);
  };
  const cancel = async (plan: InstallmentPlan) => {
    const ok = await run(async () => { await apiRequest(`/api/employee-salary-advance-installment-plans/${plan.id}/cancel`, onUnauthorized, 'POST', { row_version: plan.row_version, reason: reason.trim() }); return { messages: [l('planCancelled')], warnings: [] }; });
    if (ok) setDialog(null);
  };
  const openSchedule = (plan: InstallmentPlan) => {
    const last = installments.filter(i => i.plan_id === plan.id).map(i => i.due_month.slice(0, 7)).sort().pop();
    setThrough(addMonths(last ?? plan.first_month.slice(0, 7), last ? 3 : 5)); setPreview(null); setAckReset(false); setError(''); setDialog({ kind: 'schedule', plan });
  };
  const scheduleRangeError = (plan: InstallmentPlan) => {
    if (!validMonth(through)) return l('invalidMonth');
    const span = monthsBetween(plan.first_month.slice(0, 7), through);
    return span < 0 || span >= MAX_SCHEDULE_MONTHS ? l('scheduleRange', { max: MAX_SCHEDULE_MONTHS }) : null;
  };
  const loadPreview = async (plan: InstallmentPlan) => {
    const invalid = scheduleRangeError(plan); if (invalid) { setError(invalid); return; }
    setBusy(true); setError(''); setPreview(null); setAckReset(false);
    try { setPreview(await apiRequest<SchedulePreview>(`/api/employee-salary-advance-installment-plans/${plan.id}/schedule-preview?through_month=${toMonthDate(through)}`, onUnauthorized)); }
    catch (e) { if (errorCode(e) !== AUTH_ERROR) setError(t(errorKey(e))); }
    finally { setBusy(false); }
  };
  const schedule = async (plan: InstallmentPlan) => {
    const ok = await run(async () => {
      const r = await apiRequest<{ warnings: string[]; reset_deferred_months: string[]; created_months: string[]; adopted_months: string[]; skipped_locked_months: string[]; estimated_due_months_for_fixed: number | null }>(`/api/employee-salary-advance-installment-plans/${plan.id}/schedule`, onUnauthorized, 'POST', { through_month: toMonthDate(through), acknowledge_deferred_reset_months: ackReset && preview ? preview.reset_deferred_months : [] });
      const messages = [l('scheduled', { created: r.created_months.length, adopted: r.adopted_months.length })];
      if (r.estimated_due_months_for_fixed !== null) messages.push(l('estimatedMonths', { count: r.estimated_due_months_for_fixed }));
      const warnings: string[] = [];
      if (r.reset_deferred_months.length) warnings.push(l('resultDeferredReset', { months: months(r.reset_deferred_months) }));
      if (r.skipped_locked_months.length) warnings.push(l('lockedSkipped', { months: months(r.skipped_locked_months) }));
      return { messages, warnings };
    });
    if (ok) setDialog(null); else { setPreview(null); setAckReset(false); }
  };
  const openDefer = (plan: InstallmentPlan, m?: string) => { setReason(''); setError(''); setDialog({ kind: 'defer', plan, month: m ?? currentMonth() }); };
  const defer = async (plan: InstallmentPlan, m: string) => {
    if (!validMonth(m)) { setError(l('invalidMonth')); return; }
    const ok = await run(async () => { const r = await apiRequest<{ replayed: boolean }>(`/api/employee-salary-advance-installment-plans/${plan.id}/installments/defer`, onUnauthorized, 'POST', { due_month: toMonthDate(m), reason: reason.trim() }); return { messages: [l(r.replayed ? 'alreadyDeferred' : 'deferred', { month: month(m) })], warnings: [] }; });
    if (ok) setDialog(null);
  };

  const approvalNote = (p: InstallmentPlan) => {
    const notes: string[] = [];
    if (!p.agreement_date || (!p.agreement_reference && !p.agreement_document_id)) notes.push(l('agreementRequired'));
    if (currentUserId && p.created_by === currentUserId) notes.push(l('independentApproval'));
    return notes;
  };
  const agreement = (p: InstallmentPlan) => <dl className="ai-facts">
    <div><dt>{l('terms')}</dt><dd>{terms(p)}</dd></div>
    <div><dt>{l('firstMonth')}</dt><dd>{month(p.first_month)}</dd></div>
    <div><dt>{l('agreementDate')}</dt><dd>{p.agreement_date ? <bdi dir="ltr">{p.agreement_date}</bdi> : <span className="ai-missing">{l('missing')}</span>}</dd></div>
    <div><dt>{l('agreementEvidence')}</dt><dd>{p.agreement_reference || p.agreement_document_id ? <>{p.agreement_reference && <bdi>{p.agreement_reference}</bdi>}{p.agreement_reference && p.agreement_document_id && ' · '}{p.agreement_document_id && <span>{l('documentLinked')}</span>}</> : <span className="ai-missing">{l('missing')}</span>}</dd></div>
  </dl>;
  const statusChip = (s: InstallmentPlan['status']) => <span className={`payroll-badge is-${s === 'superseded' ? 'withdrawn' : s === 'cancelled' ? 'cancelled' : s}`}>{l(`status_${s}`)}</span>;

  return <section className="ai-plans" aria-labelledby={`ai-plans-${advance.id}`}>
    <div className="ai-head"><div><h5 id={`ai-plans-${advance.id}`}>{l('title')}</h5><p className="ai-muted">{l('intro')}</p></div>
      {canManage && issued && !active && drafts.length === 0 && !loading && !loadError && <button type="button" className="primary" disabled={busy} onClick={() => openPlan(null)}>{l('newPlan')}</button>}</div>
    {result && <div role="status" className="ai-result">{result.messages.map(m => <p key={m} className="payroll-notice is-ok">{m}</p>)}{result.warnings.map(w => <p key={w} className="payroll-notice is-warn">{w}</p>)}</div>}
    {error && !dialog && <p role="alert" className="form-validation-error">{error}</p>}
    {loading ? <p role="status">{l('loading')}</p>
      : loadError ? <p role="alert" className="form-validation-error">{l('loadError')} <button type="button" onClick={() => void load()}>{l('retry')}</button></p>
        : <>
          <dl className="ai-facts ai-balance"><div><dt>{l('selectedAmount')}</dt><dd>{money(sumBy(installments, 'selected').toFixed(2))}</dd></div><div><dt>{l('activePlan')}</dt><dd>{active ? terms(active) : l('none')}</dd></div></dl>
          {!issued && <p className="ai-muted" role="note">{l('notIssued')}</p>}
          {issued && !active && drafts.length === 0 && <p className="ai-muted">{canManage ? l('emptyManage') : l('empty')}</p>}
          {drafts.map(p => <article key={p.id} className="ai-item is-draft">
            <div className="ai-item-head"><strong>{p.supersedes_plan_id ? l('rescheduleDraft') : l('draftPlan')}</strong>{statusChip(p.status)}</div>
            {agreement(p)}
            <p className="ai-muted">{l('draftNoEffect')}</p>
            {approvalNote(p).map(n => <p key={n} role="note" className="payroll-notice is-warn">{n}</p>)}
            <div className="ai-actions">
              {canApprove && <button type="button" className="primary" disabled={busy} onClick={() => { setError(''); setDialog({ kind: 'approve', plan: p }); }}>{l('approve')}</button>}
              {canManage && <button type="button" disabled={busy} onClick={() => openPlan(p.supersedes_plan_id ? (plans.find(x => x.id === p.supersedes_plan_id) ?? null) : null, p)}>{l('editDraft')}</button>}
              {canManage && <button type="button" disabled={busy} onClick={() => { setReason(''); setError(''); setDialog({ kind: 'cancel', plan: p }); }}>{l('cancelDraft')}</button>}
            </div>
          </article>)}
          {active && <article className="ai-item is-current">
            <div className="ai-item-head"><strong>{l('approvedPlan')}</strong>{statusChip(active.status)}</div>
            {agreement(active)}
            <p className="ai-muted ai-audit">{l('approvedOn', { date: dateText(active.approved_at) })}</p>
            <div className="ai-actions">
              {canManage && <button type="button" disabled={busy} onClick={() => openSchedule(active)}>{l('schedule')}</button>}
              {canManage && <button type="button" disabled={busy} onClick={() => openDefer(active)}>{l('deferMonth')}</button>}
              {canManage && drafts.length === 0 && <button type="button" disabled={busy} onClick={() => openPlan(active)}>{l('reschedule')}</button>}
              {canManage && canApprove && <button type="button" disabled={busy} onClick={() => { setReason(''); setError(''); setDialog({ kind: 'cancel', plan: active }); }}>{l('cancelPlan')}</button>}
            </div>
            {canManage && !canApprove && <p className="ai-muted" role="note">{l('cancelNeedsApprover')}</p>}
          </article>}
          {installments.length > 0 && <div className="ai-schedule">
            <h6>{l('scheduleTitle')}</h6>
            <ul className="ai-months">{installments.map(i => {
              const owner = plans.find(p => p.id === i.plan_id);
              return <li key={i.id} className={`ai-month is-${i.status}`}>
                <div className="ai-month-head"><strong>{month(i.due_month)}</strong>{i.recovery_status === 'posted' ? <span className="payroll-badge is-approved">{l('recoveryPostedShort')}</span> : <span className={`payroll-badge is-${i.status === 'deferred' ? 'pending' : i.status === 'due' ? 'draft' : 'approved'}`}>{t(`installmentStatus.${i.status}`, { defaultValue: i.status })}</span>}{owner && owner.status !== 'approved' && <span className="ai-muted">{l('oldVersion')}</span>}</div>
                <div className="ai-month-values"><span>{l('agreed')}: {money(i.agreed_amount)}</span>{i.proposed_amount !== null && <span>{l('proposed')}: {money(i.proposed_amount)}</span>}{i.policy_cap_amount !== null && <span>{l('policyLimit')}: {money(i.policy_cap_amount)}</span>}{i.limited_by && <span>{t(`installmentLimitedBy.${i.limited_by}`, { defaultValue: i.limited_by })}</span>}</div>
                {i.reason && <div className="ai-muted">{l('reason')}: {i.reason}</div>}
                {i.recovery_status && <div className="ai-muted" role="note">{l(i.recovery_status === 'posted' ? 'recoveryPosted' : i.recovery_status === 'reserved' ? 'recoveryReserved' : 'recoverySelected')}{i.recovery_amount != null && <>: {money(i.recovery_amount)}</>}{i.recovery_status === 'posted' && <> — {l('frozenMonthNote')}</>}</div>}
                {canManage && active && i.plan_id === active.id && i.status === 'due' && !i.recovery_status && <button type="button" className="ai-link" disabled={busy} onClick={() => openDefer(active, i.due_month.slice(0, 7))}>{l('deferThis')}</button>}
              </li>;
            })}</ul>
            {installments.some(i => i.agreed_amount === null) && <p className="ai-muted">{l('percentageAgreedLater')}</p>}
          </div>}
          {history.length > 0 && <div className="ai-history"><button type="button" className="ai-link" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>{showHistory ? l('hideHistory') : l('showHistory', { count: history.length })}</button>
            {showHistory && history.map(p => <article key={p.id} className="ai-item is-ended"><div className="ai-item-head"><strong>{terms(p)}</strong>{statusChip(p.status)}</div><p className="ai-muted">{l('firstMonth')}: {month(p.first_month)} · {l('endedOn', { date: dateText(p.ended_at) })}</p>{p.end_reason && <p className="ai-muted">{l('reason')}: {p.end_reason}</p>}</article>)}</div>}
        </>}

    {dialog?.kind === 'plan' && form && <Dialog title={dialog.editing ? l('editDraftTitle') : dialog.supersedes ? l('rescheduleTitle') : l('newPlanTitle')} size="wide" busy={busy} onClose={close}>
      {dialog.step === 'edit' ? <form className="ai-form" onSubmit={reviewPlan} noValidate>
        <p className="ai-muted">{advance.label} · {l('outstanding')}: {money(data?.outstanding_amount)}</p>
        <fieldset className="ai-method"><legend>{l('method')}</legend>
          <label><input type="radio" name="ai-method" checked={form.method === 'fixed'} onChange={() => setForm({ ...form, method: 'fixed' })} />{l('methodFixed')}</label>
          <label><input type="radio" name="ai-method" checked={form.method === 'percentage'} onChange={() => setForm({ ...form, method: 'percentage' })} />{l('methodPercentage')}</label>
        </fieldset>
        <div className="ai-form-grid">
          {form.method === 'fixed'
            ? <label>{l('fixedAmount')}<input dir="ltr" inputMode="decimal" value={form.fixed_amount} onChange={e => setForm({ ...form, fixed_amount: e.target.value })} /></label>
            : <label>{l('percentage')}<input dir="ltr" inputMode="decimal" value={form.percentage} onChange={e => setForm({ ...form, percentage: e.target.value })} /></label>}
          <label>{l('firstMonth')}<input type="month" value={form.first_month} min={advance.issue_date.slice(0, 7)} onChange={e => setForm({ ...form, first_month: e.target.value })} /></label>
          <label>{l('agreementDate')}<DateInput value={form.agreement_date} onChange={(iso)=>setForm({ ...form, agreement_date: iso })} /></label>
          <label>{l('agreementReference')}<input maxLength={500} value={form.agreement_reference} onChange={e => setForm({ ...form, agreement_reference: e.target.value })} /></label>
          <label>{l('agreementDocument')}<input dir="ltr" value={form.agreement_document_id} placeholder={l('optional')} onChange={e => setForm({ ...form, agreement_document_id: e.target.value })} /></label>
        </div>
        <p className="ai-muted">{form.method === 'fixed' ? l('fixedHint') : l('percentageHint')}</p>
        <p className="ai-muted">{l('agreementHint')}</p>
        {(formError || error) && <p role="alert" className="form-validation-error">{formError || error}</p>}
        <div className="modal-actions"><button type="button" disabled={busy} onClick={close}>{l('cancel')}</button><button className="primary" disabled={busy}>{l('reviewChanges')}</button></div>
      </form> : <div className="ai-form">
        <h4>{l('reviewTitle')}</h4>
        <dl className="ai-facts">
          <div><dt>{l('method')}</dt><dd>{form.method === 'fixed' ? l('methodFixed') : l('methodPercentage')}</dd></div>
          <div><dt>{l('terms')}</dt><dd>{form.method === 'fixed' ? money(form.fixed_amount) : <bdi dir="ltr">{form.percentage}%</bdi>}</dd></div>
          <div><dt>{l('firstMonth')}</dt><dd>{month(form.first_month)}</dd></div>
          <div><dt>{l('agreementDate')}</dt><dd>{form.agreement_date ? <bdi dir="ltr">{form.agreement_date}</bdi> : <span className="ai-missing">{l('missing')}</span>}</dd></div>
          <div><dt>{l('agreementEvidence')}</dt><dd>{form.agreement_reference.trim() || (form.agreement_document_id.trim() ? l('documentLinked') : <span className="ai-missing">{l('missing')}</span>)}</dd></div>
          {dialog.supersedes && <div><dt>{l('replaces')}</dt><dd>{terms(dialog.supersedes)} · {month(dialog.supersedes.first_month)}</dd></div>}
        </dl>
        {planWarnings(form, dialog.supersedes).map(w => <p key={w} role="note" className="payroll-notice is-warn">{w}</p>)}
        <p className="ai-muted">{l('draftNoEffect')}</p>
        {error && <p role="alert" className="form-validation-error">{error}</p>}
        <div className="modal-actions"><button type="button" disabled={busy} onClick={() => setDialog({ ...dialog, step: 'edit' })}>{l('back')}</button><button type="button" className="primary" disabled={busy} onClick={() => void submitPlan()}>{busy ? l('saving') : l('saveDraft')}</button></div>
      </div>}
    </Dialog>}

    {dialog?.kind === 'approve' && <Dialog title={l('approveTitle')} size="wide" busy={busy} onClose={close}>
      {agreement(dialog.plan)}
      {dialog.plan.supersedes_plan_id && (() => {
        const old = plans.find(p => p.id === dialog.plan.supersedes_plan_id);
        const deferred = installments.filter(i => i.plan_id === dialog.plan.supersedes_plan_id && i.status === 'deferred' && i.due_month >= dialog.plan.first_month).map(i => i.due_month);
        return <>
          <p role="note" className="payroll-notice is-warn">{l('approveReschedule', { month: month(dialog.plan.first_month) })}{old ? ` (${l('replaces')}: ${old.method === 'fixed' ? `${old.fixed_amount} SAR` : `${old.percentage}%`})` : ''}</p>
          {deferred.length > 0 && <p role="note" className="payroll-notice is-warn">{l('warnRescheduleDeferred', { months: months(deferred) })}</p>}
        </>;
      })()}
      {approvalNote(dialog.plan).map(n => <p key={n} role="note" className="payroll-notice is-warn">{n}</p>)}
      <p role="note" className="payroll-notice is-info">{l('approveEffect')}</p>
      {error && <p role="alert" className="form-validation-error">{error}</p>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={close}>{l('cancel')}</button><button type="button" className="primary" disabled={busy} onClick={() => void approve(dialog.plan)}>{busy ? l('saving') : l('confirmApprove')}</button></div>
    </Dialog>}

    {dialog?.kind === 'cancel' && <Dialog title={dialog.plan.status === 'approved' ? l('cancelPlan') : l('cancelDraft')} busy={busy} onClose={close}>
      <p>{terms(dialog.plan)} · {month(dialog.plan.first_month)}</p>
      <p role="note" className="payroll-notice is-warn">{dialog.plan.status === 'approved' ? l('cancelApprovedWarning') : l('cancelDraftWarning')}</p>
      <label>{l('reasonLabel')}<textarea maxLength={1000} value={reason} onChange={e => setReason(e.target.value)} /></label>
      {reason.trim().length > 0 && reason.trim().length < 10 && <p className="ai-muted">{l('reasonMin')}</p>}
      {error && <p role="alert" className="form-validation-error">{error}</p>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={close}>{l('keep')}</button><button type="button" className="primary" disabled={busy || reason.trim().length < 10} onClick={() => void cancel(dialog.plan)}>{busy ? l('saving') : l('confirmCancel')}</button></div>
    </Dialog>}

    {dialog?.kind === 'schedule' && <Dialog title={l('scheduleDialog')} size="wide" busy={busy} onClose={close}>
      <p className="ai-muted">{l('scheduleIntro')}</p>
      <div className="ai-inline"><label>{l('throughMonth')}<input type="month" value={through} min={dialog.plan.first_month.slice(0, 7)} onChange={e => { setThrough(e.target.value); setPreview(null); setAckReset(false); }} /></label>
        <button type="button" disabled={busy} onClick={() => void loadPreview(dialog.plan)}>{l('previewSchedule')}</button></div>
      {preview && <div className="ai-preview" aria-live="polite">
        <h4>{l('previewTitle')}</h4>
        <ul>
          <li>{l('wouldCreate')}: {preview.would_create_months.length ? months(preview.would_create_months) : l('none')}</li>
          <li>{l('wouldAdopt')}: {preview.would_adopt_months.length ? months(preview.would_adopt_months) : l('none')}</li>
          {preview.deferred_months_kept.length > 0 && <li>{l('deferredKept')}: {months(preview.deferred_months_kept)}</li>}
          {preview.skipped_locked_months.length > 0 && <li>{l('lockedSkippedShort')}: {months(preview.skipped_locked_months)}</li>}
        </ul>
        {preview.reset_deferred_months.length > 0 && <>
          <p role="alert" className="payroll-notice is-warn">{l('resetWarning', { months: months(preview.reset_deferred_months) })}</p>
          <label className="ai-check"><input type="checkbox" checked={ackReset} onChange={e => setAckReset(e.target.checked)} />{l('resetAcknowledge')}</label>
        </>}
        {preview.would_create_months.length === 0 && preview.would_adopt_months.length === 0 && <p className="ai-muted">{l('nothingToSchedule')}</p>}
      </div>}
      {error && <p role="alert" className="form-validation-error">{error}</p>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={close}>{l('cancel')}</button>
        <button type="button" className="primary" disabled={busy || !preview || (preview.reset_deferred_months.length > 0 && !ackReset) || (preview.would_create_months.length === 0 && preview.would_adopt_months.length === 0)} onClick={() => void schedule(dialog.plan)}>{busy ? l('saving') : l('confirmSchedule')}</button></div>
    </Dialog>}

    {dialog?.kind === 'defer' && <Dialog title={l('deferTitle')} busy={busy} onClose={close}>
      <label>{l('deferMonthLabel')}<input type="month" value={dialog.month} min={dialog.plan.first_month.slice(0, 7)} onChange={e => setDialog({ ...dialog, month: e.target.value })} /></label>
      <p role="note" className="payroll-notice is-warn">{l('deferWarning')}</p>
      <label>{l('reasonLabel')}<textarea maxLength={1000} value={reason} onChange={e => setReason(e.target.value)} /></label>
      {reason.trim().length > 0 && reason.trim().length < 10 && <p className="ai-muted">{l('reasonMin')}</p>}
      {error && <p role="alert" className="form-validation-error">{error}</p>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={close}>{l('cancel')}</button><button type="button" className="primary" disabled={busy || reason.trim().length < 10 || !validMonth(dialog.month)} onClick={() => void defer(dialog.plan, dialog.month)}>{busy ? l('saving') : l('confirmDefer')}</button></div>
    </Dialog>}
  </section>;
}
