import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../Dialog';
import { SectionCard, WorkspaceState } from '../SharedUI';
import { payrollMonthLabel } from '../payroll-month';
import { AUTH_ERROR, DeductionPolicy, apiRequest, currentMonth, errorCode, errorKey, toMonthDate, validMonth, validPct } from './api';
import './AdvanceInstallments.css';

type Form = { jurisdiction_code: string; wage_base: DeductionPolicy['wage_base']; advance_recovery_max_pct: string; total_deductions_max_pct: string; effective_from: string; legal_basis_reference: string };
const blank = (): Form => ({ jurisdiction_code: 'SA', wage_base: 'basic', advance_recovery_max_pct: '', total_deductions_max_pct: '', effective_from: currentMonth(), legal_basis_reference: '' });
const WAGE_BASES: DeductionPolicy['wage_base'][] = ['basic', 'basic_plus_fixed_allowances', 'gross_earnings'];

/** The approved version with the latest effective month on or before `month` (same rule as the server). */
export function policyInForce(policies: DeductionPolicy[], month: string) {
  return policies.filter(p => p.status === 'approved' && p.effective_from.slice(0, 7) <= month)
    .sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0] ?? null;
}

function validate(f: Form): string | null {
  if (!/^[A-Z]{2}(-[A-Z0-9]{1,8})?$/.test(f.jurisdiction_code)) return 'invalidJurisdiction';
  if (!validPct(f.advance_recovery_max_pct)) return 'invalidPct';
  if (f.total_deductions_max_pct.trim() && !validPct(f.total_deductions_max_pct)) return 'invalidPct';
  if (!validMonth(f.effective_from)) return 'invalidMonth';
  if (f.legal_basis_reference.trim().length < 3) return 'invalidReference';
  return null;
}

/**
 * ADVANCE-PLAN-01 / PR-D: payroll deduction policy versions (PR-B API). Values are entered and
 * approved by the company; EQFAL applies them but does not certify legal compliance.
 */
export function DeductionPolicies({ capabilities, onUnauthorized, currentUserId }: { capabilities: string[]; onUnauthorized: () => void; currentUserId?: string }) {
  const { t, i18n } = useTranslation(); const l = (k: string, o?: Record<string, unknown>) => t(`deductionPolicy.${k}`, o);
  const visible = capabilities.includes('payroll.view');
  const canManage = capabilities.includes('payroll.deduction_policy.manage'), canApprove = capabilities.includes('payroll.deduction_policy.approve');
  const [policies, setPolicies] = useState<DeductionPolicy[]>([]), [loading, setLoading] = useState(true), [loadError, setLoadError] = useState(false);
  const [error, setError] = useState(''), [success, setSuccess] = useState(''), [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ id: string | null; rowVersion: string | null } | null>(null), [form, setForm] = useState<Form>(blank()), [formError, setFormError] = useState('');
  const [confirm, setConfirm] = useState<{ kind: 'approve' | 'retire'; policy: DeductionPolicy } | null>(null), [retireReason, setRetireReason] = useState('');
  const pending = useRef(false);

  const load = useCallback(async () => {
    if (!visible) return;
    setLoading(true); setLoadError(false);
    try { const r = await apiRequest<{ policies: DeductionPolicy[] }>('/api/payroll/deduction-policies', onUnauthorized); setPolicies(r.policies); }
    catch (e) { if (errorCode(e) !== AUTH_ERROR) setLoadError(true); }
    finally { setLoading(false); }
  }, [visible, onUnauthorized]);
  useEffect(() => { void load(); }, [load]);
  if (!visible) return null;

  const run = async (fn: () => Promise<void>, done: string) => {
    if (pending.current) return false; pending.current = true; setBusy(true); setError(''); setSuccess('');
    try { await fn(); setSuccess(l(done)); await load(); return true; }
    catch (e) { if (errorCode(e) !== AUTH_ERROR) setError(t(errorKey(e))); if (errorCode(e) === 'PAYROLL_DEDUCTION_POLICY_CONFLICT') await load(); return false; }
    finally { pending.current = false; setBusy(false); }
  };
  const openCreate = (from?: DeductionPolicy) => {
    setForm(from ? { jurisdiction_code: from.jurisdiction_code, wage_base: from.wage_base, advance_recovery_max_pct: from.advance_recovery_max_pct, total_deductions_max_pct: from.total_deductions_max_pct ?? '', effective_from: currentMonth() > from.effective_from.slice(0, 7) ? currentMonth() : from.effective_from.slice(0, 7), legal_basis_reference: from.legal_basis_reference } : blank());
    setFormError(''); setError(''); setEditor({ id: null, rowVersion: null });
  };
  const openEdit = (p: DeductionPolicy) => {
    setForm({ jurisdiction_code: p.jurisdiction_code, wage_base: p.wage_base, advance_recovery_max_pct: p.advance_recovery_max_pct, total_deductions_max_pct: p.total_deductions_max_pct ?? '', effective_from: p.effective_from.slice(0, 7), legal_basis_reference: p.legal_basis_reference });
    setFormError(''); setError(''); setEditor({ id: p.id, rowVersion: p.row_version });
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault(); if (!editor) return;
    const invalid = validate(form); if (invalid) { setFormError(l(invalid)); return; }
    const body: Record<string, unknown> = { jurisdiction_code: form.jurisdiction_code, wage_base: form.wage_base, advance_recovery_max_pct: form.advance_recovery_max_pct.trim(), effective_from: toMonthDate(form.effective_from), legal_basis_reference: form.legal_basis_reference.trim() };
    if (form.total_deductions_max_pct.trim()) body['total_deductions_max_pct'] = form.total_deductions_max_pct.trim();
    if (editor.id) body['row_version'] = editor.rowVersion;
    const ok = await run(async () => { await apiRequest(editor.id ? `/api/payroll/deduction-policies/${editor.id}` : '/api/payroll/deduction-policies', onUnauthorized, editor.id ? 'PUT' : 'POST', body); }, editor.id ? 'draftUpdated' : 'draftCreated');
    if (ok) setEditor(null);
  };
  const decide = async () => {
    if (!confirm) return;
    const { kind, policy } = confirm;
    const ok = await run(async () => {
      await apiRequest(`/api/payroll/deduction-policies/${policy.id}/${kind}`, onUnauthorized, 'POST', kind === 'approve' ? { row_version: policy.row_version } : { row_version: policy.row_version, reason: retireReason.trim() });
    }, kind === 'approve' ? 'approved' : 'retired');
    if (ok) { setConfirm(null); setRetireReason(''); }
  };

  const month = currentMonth(), inForce = policyInForce(policies, month);
  const monthText = (v: string) => payrollMonthLabel(v, i18n.language);
  const dateText = (v: string | null) => v ? new Intl.DateTimeFormat(i18n.language.startsWith('ar') ? 'ar-SA' : 'en-US', { dateStyle: 'medium' }).format(new Date(v)) : '—';
  const pct = (v: string | null) => v === null ? l('notSet') : <bdi dir="ltr">{v}%</bdi>;
  const terms = (p: Pick<DeductionPolicy, 'jurisdiction_code' | 'wage_base' | 'advance_recovery_max_pct' | 'total_deductions_max_pct' | 'effective_from' | 'legal_basis_reference'>) => <dl className="ai-facts">
    <div><dt>{l('effectiveFrom')}</dt><dd>{monthText(p.effective_from)}</dd></div>
    <div><dt>{l('jurisdiction')}</dt><dd><bdi dir="ltr">{p.jurisdiction_code}</bdi></dd></div>
    <div><dt>{l('wageBase')}</dt><dd>{l(`wageBase_${p.wage_base}`)}</dd></div>
    <div><dt>{l('advanceCap')}</dt><dd>{pct(p.advance_recovery_max_pct)}</dd></div>
    <div><dt>{l('totalCap')}</dt><dd>{pct(p.total_deductions_max_pct)}</dd></div>
    <div className="ai-facts-wide"><dt>{l('legalReference')}</dt><dd>{p.legal_basis_reference}</dd></div>
  </dl>;

  return <SectionCard className="ai-policies">
    <div className="ai-head"><div><h3>{l('title')}</h3><p className="ai-muted">{l('intro')}</p></div>{canManage && <button type="button" className="primary" disabled={busy} onClick={() => openCreate()}>{l('newDraft')}</button>}</div>
    <p role="note" className="payroll-notice is-info ai-disclaimer">{l('disclaimer')}</p>
    {error && !editor && !confirm && <p role="alert" className="form-validation-error">{error}</p>}
    {success && <p role="status" className="payroll-notice is-ok">{success}</p>}
    {loading ? <WorkspaceState>{l('loading')}</WorkspaceState>
      : loadError ? <WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{l('retry')}</button>}>{l('loadError')}</WorkspaceState>
        : <>
          <div className={`ai-in-force ${inForce ? '' : 'is-missing'}`} role="status">
            <strong>{l('inForceTitle', { month: monthText(month) })}</strong>
            {inForce ? <span>{l('inForceSummary', { pct: inForce.advance_recovery_max_pct, base: l(`wageBase_${inForce.wage_base}`), month: monthText(inForce.effective_from) })}</span> : <span>{l('noneInForce')}</span>}
          </div>
          {policies.length === 0 ? <WorkspaceState kind="empty">{canManage ? l('emptyManage') : l('empty')}</WorkspaceState>
            : <div className="ai-list" aria-label={l('history')}>
              <h4>{l('history')}</h4>
              {policies.map(p => <article key={p.id} className={`ai-item${p.id === inForce?.id ? ' is-current' : ''}`}>
                <div className="ai-item-head"><strong>{l('version', { month: monthText(p.effective_from) })}</strong>
                  <span className={`payroll-badge is-${p.status === 'retired' ? 'withdrawn' : p.status}`}>{l(`status_${p.status}`)}</span>
                  {p.id === inForce?.id && <span className="payroll-badge is-approved">{l('inForceBadge')}</span>}</div>
                {terms(p)}
                <p className="ai-muted ai-audit">{l('createdOn', { date: dateText(p.created_at) })}{p.approved_at && ` · ${l('approvedOn', { date: dateText(p.approved_at) })}`}{p.retired_at && ` · ${l('retiredOn', { date: dateText(p.retired_at) })}`}</p>
                {p.retire_reason && <p className="ai-muted">{l('retireReason')}: {p.retire_reason}</p>}
                {p.status === 'draft' && <p className="ai-muted">{l('draftNotApplied')}</p>}
                {p.status === 'draft' && canApprove && currentUserId === p.created_by && <p role="note" className="payroll-notice is-warn">{l('independentApproval')}</p>}
                <div className="ai-actions">
                  {p.status === 'draft' && canManage && <button type="button" disabled={busy} onClick={() => openEdit(p)}>{l('editDraft')}</button>}
                  {p.status === 'draft' && canApprove && <button type="button" className="primary" disabled={busy} onClick={() => { setError(''); setConfirm({ kind: 'approve', policy: p }); }}>{l('approve')}</button>}
                  {p.status === 'approved' && canManage && <button type="button" disabled={busy} onClick={() => openCreate(p)}>{l('newVersion')}</button>}
                  {p.status === 'approved' && canApprove && <button type="button" disabled={busy} onClick={() => { setError(''); setRetireReason(''); setConfirm({ kind: 'retire', policy: p }); }}>{l('retire')}</button>}
                </div>
              </article>)}
            </div>}
          {!canManage && !canApprove && <p role="note" className="ai-muted">{l('readOnly')}</p>}
        </>}

    {editor && <Dialog title={editor.id ? l('editDraft') : l('newDraft')} size="wide" busy={busy} onClose={() => setEditor(null)}>
      <form className="ai-form" onSubmit={e => void submit(e)} noValidate>
        <p role="note" className="payroll-notice is-info">{l('disclaimer')}</p>
        <div className="ai-form-grid">
          <label>{l('effectiveFrom')}<input type="month" required value={form.effective_from} onChange={e => setForm({ ...form, effective_from: e.target.value })} /></label>
          <label>{l('jurisdiction')}<input dir="ltr" required value={form.jurisdiction_code} maxLength={11} onChange={e => setForm({ ...form, jurisdiction_code: e.target.value.toUpperCase() })} /></label>
          <label>{l('wageBase')}<select value={form.wage_base} onChange={e => setForm({ ...form, wage_base: e.target.value as Form['wage_base'] })}>{WAGE_BASES.map(w => <option key={w} value={w}>{l(`wageBase_${w}`)}</option>)}</select></label>
          <label>{l('advanceCapInput')}<input dir="ltr" inputMode="decimal" required value={form.advance_recovery_max_pct} placeholder="25" onChange={e => setForm({ ...form, advance_recovery_max_pct: e.target.value })} /></label>
          <label>{l('totalCapInput')}<input dir="ltr" inputMode="decimal" value={form.total_deductions_max_pct} placeholder={l('optional')} onChange={e => setForm({ ...form, total_deductions_max_pct: e.target.value })} /></label>
        </div>
        <label>{l('legalReference')}<textarea required maxLength={1000} value={form.legal_basis_reference} placeholder={l('legalReferenceHint')} onChange={e => setForm({ ...form, legal_basis_reference: e.target.value })} /></label>
        <p className="ai-muted">{l('wageBaseHint')}</p>
        {(formError || error) && <p role="alert" className="form-validation-error">{formError || error}</p>}
        <div className="modal-actions"><button type="button" disabled={busy} onClick={() => setEditor(null)}>{l('cancel')}</button><button className="primary" disabled={busy}>{busy ? l('saving') : l('saveDraft')}</button></div>
      </form>
    </Dialog>}

    {confirm && <Dialog title={confirm.kind === 'approve' ? l('approveTitle') : l('retireTitle')} size="wide" busy={busy} onClose={() => setConfirm(null)}>
      {terms(confirm.policy)}
      {confirm.kind === 'approve' ? <>
        <p role="note" className="payroll-notice is-warn">{l('approveWarning')}</p>
        <p role="note" className="payroll-notice is-info">{l('disclaimer')}</p>
      </> : <>
        <p role="note" className="payroll-notice is-warn">{l('retireWarning')}</p>
        <label>{l('retireReason')}<textarea maxLength={1000} value={retireReason} onChange={e => setRetireReason(e.target.value)} /></label>
        {retireReason.trim().length > 0 && retireReason.trim().length < 10 && <p className="ai-muted">{l('reasonMin')}</p>}
      </>}
      {error && <p role="alert" className="form-validation-error">{error}</p>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={() => setConfirm(null)}>{l('cancel')}</button>
        <button type="button" className="primary" disabled={busy || (confirm.kind === 'retire' && retireReason.trim().length < 10)} onClick={() => void decide()}>{busy ? l('saving') : confirm.kind === 'approve' ? l('confirmApprove') : l('confirmRetire')}</button></div>
    </Dialog>}
  </SectionCard>;
}
