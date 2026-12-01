import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../Dialog';
import { SectionCard, WorkspaceState } from '../SharedUI';
import { formatMoney } from '../../money-format';
import { AUTH_ERROR, PayrollInstallment, PayrollInstallmentsResponse, ProposeResponse, apiRequest, errorCode, errorKey } from './api';
import './AdvanceInstallments.css';

type Line = { employee_id: string; employee_number: string; display_name: string; version: number };
type DraftRef = { id: string; status: string; version: number };
type Confirm = { kind: 'refresh' | 'review'; employeeId: string };

/**
 * ADVANCE-PLAN-01 / PR-D: installment proposals inside the existing payroll month (PR-C API).
 * Proposals are `selected` recoveries only; nothing here reserves or posts. Refresh and review
 * are always explicit, and existing selected or reserved recoveries are never replaced silently.
 */
export function PayrollInstallmentProposals({ draft, lines, capabilities, onUnauthorized, onChanged }: { draft: DraftRef; lines: Line[]; capabilities: string[]; onUnauthorized: () => void; onChanged: () => Promise<void> | void }) {
  const { t } = useTranslation(); const l = (k: string, o?: Record<string, unknown>) => t(`payrollInstallment.${k}`, o);
  const visible = capabilities.includes('payroll.employee_advance_recovery.view');
  const canAct = capabilities.includes('payroll.employee_advance_recovery.select') && draft.status === 'draft';
  const [data, setData] = useState<PayrollInstallmentsResponse | null>(null), [loading, setLoading] = useState(true), [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirm, setConfirm] = useState<Confirm | null>(null);
  const [results, setResults] = useState<Record<string, ProposeResponse>>({}), [success, setSuccess] = useState('');
  const pending = useRef(false), seq = useRef(0);

  const load = useCallback(async () => {
    if (!visible) return;
    const n = ++seq.current; setLoading(true); setLoadError(false);
    try { const r = await apiRequest<PayrollInstallmentsResponse>(`/api/payroll/drafts/${draft.id}/advance-installments`, onUnauthorized); if (n === seq.current) setData(r); }
    catch (e) { if (n === seq.current && errorCode(e) !== AUTH_ERROR) setLoadError(true); }
    finally { if (n === seq.current) setLoading(false); }
  }, [visible, draft.id, onUnauthorized]);
  // Reload whenever the payroll draft changes (line saves can add proposals on the server).
  useEffect(() => { void load(); }, [load, draft.version, draft.status]);
  useEffect(() => { setResults({}); setSuccess(''); setError(''); }, [draft.id]);
  if (!visible) return null;

  const money = (v: string | null | undefined) => v == null ? '—' : <bdi className="payroll-amount" dir="ltr">{formatMoney(v, '0.00')} SAR</bdi>;
  const rows = data?.installments ?? [];
  const byEmployee = new Map<string, PayrollInstallment[]>();
  for (const r of rows) byEmployee.set(r.employee_id, [...(byEmployee.get(r.employee_id) ?? []), r]);
  const lineFor = (id: string) => lines.find(x => x.employee_id === id);
  const name = (id: string) => { const x = lineFor(id); return x ? `${x.employee_number} · ${x.display_name}` : l('employeeNotInPayroll'); };
  const pendingReview = (list: PayrollInstallment[]) => list.filter(r => r.review_required && !r.stale);
  const staleRows = (list: PayrollInstallment[]) => list.filter(r => r.stale);
  const refreshable = (list: PayrollInstallment[]) => list.filter(r => r.recovery_origin === 'installment' && r.recovery_status === 'selected');

  const act = async (employeeId: string, fn: (version: number) => Promise<string>) => {
    const line = lineFor(employeeId);
    if (!line) { setError(l('lineRequired')); return false; }
    if (pending.current) return false; pending.current = true; setBusy(true); setError(''); setSuccess('');
    try { setSuccess(await fn(line.version)); await onChanged(); await load(); return true; }
    catch (e) {
      if (errorCode(e) === AUTH_ERROR) return false;
      setError(t(errorKey(e)));
      if (['PAYROLL_CONFLICT', 'PAYROLL_RECOVERY_PROPOSAL_STALE', 'PAYROLL_RECOVERY_REVIEW_MISMATCH', 'PAYROLL_ALREADY_APPROVED'].includes(errorCode(e))) { await onChanged(); await load(); }
      return false;
    }
    finally { pending.current = false; setBusy(false); }
  };
  const propose = (employeeId: string, refresh: boolean) => act(employeeId, async version => {
    const r = await apiRequest<ProposeResponse>(`/api/payroll/drafts/${draft.id}/employees/${employeeId}/advance-installments/propose`, onUnauthorized, 'POST', { refresh, version });
    setResults(prev => ({ ...prev, [employeeId]: r }));
    const proposed = r.outcomes.filter(o => o.status === 'proposed').length;
    return refresh ? l('refreshed', { proposed, released: r.released.length }) : l('calculated', { proposed });
  });
  const review = (employeeId: string, ids: string[]) => act(employeeId, async version => {
    await apiRequest(`/api/payroll/drafts/${draft.id}/employees/${employeeId}/advance-recoveries/confirm`, onUnauthorized, 'POST', { recovery_ids: ids, version });
    return l('reviewed', { count: ids.length });
  });
  const submitConfirm = async () => {
    if (!confirm) return;
    const list = byEmployee.get(confirm.employeeId) ?? [];
    const ok = confirm.kind === 'refresh' ? await propose(confirm.employeeId, true) : await review(confirm.employeeId, pendingReview(list).map(r => r.recovery_id!));
    if (ok) setConfirm(null);
  };

  const recoveryState = (r: PayrollInstallment) => {
    if (r.status === 'deferred') return <span className="payroll-badge is-pending">{l('deferred')}</span>;
    if (!r.recovery_id) return <span className="payroll-badge is-withdrawn">{l('noRecovery')}</span>;
    if (r.stale) return <span className="payroll-badge is-expired">{l('stale')}</span>;
    if (r.recovery_status === 'reserved') return <span className="payroll-badge is-approved">{l('reserved')}</span>;
    if (r.recovery_status === 'posted') return <span className="payroll-badge is-posted">{l('posted')}</span>;
    if (r.review_required) return <span className="payroll-badge is-draft">{l('awaitingReview')}</span>;
    return <span className="payroll-badge is-approved">{r.recovery_origin === 'installment' ? l('reviewedProposal') : l('manualSelection')}</span>;
  };
  const outcomeText = (o: ProposeResponse['outcomes'][number]) => o.status === 'skipped' ? l(`skip_${o.reason ?? 'installment_unavailable'}`) : o.status === 'zero' ? l('zeroProposal', { limit: t(`installmentLimitedBy.${o.limited_by ?? 'policy'}`, { defaultValue: o.limited_by }) }) : l('proposedAmount', { amount: o.proposed_amount });

  return <SectionCard className="ai-payroll">
    <div className="ai-head"><div><h3>{l('title')}</h3><p className="ai-muted">{l('intro')}</p></div><button type="button" disabled={loading || busy} onClick={() => void load()}>{l('reload')}</button></div>
    {data?.refresh_required && <p role="alert" className="payroll-notice is-error">{l('refreshRequiredBanner')}</p>}
    {data?.review_required && <p role="status" className="payroll-notice is-warn">{l('reviewRequiredBanner')}</p>}
    {!canAct && rows.length > 0 && <p role="note" className="ai-muted">{draft.status === 'draft' ? l('noSelectPermission') : l('readOnlyApproved')}</p>}
    {error && !confirm && <p role="alert" className="form-validation-error">{error}</p>}
    {success && <p role="status" className="payroll-notice is-ok">{success}</p>}
    {loading && !data ? <WorkspaceState>{l('loading')}</WorkspaceState>
      : loadError ? <WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{l('retry')}</button>}>{l('loadError')}</WorkspaceState>
        : rows.length === 0 ? <WorkspaceState kind="empty">{l('empty')}</WorkspaceState>
          : <div className="ai-employees">{[...byEmployee.entries()].map(([employeeId, list]) => {
            const stale = staleRows(list), toReview = pendingReview(list), selectedProposals = refreshable(list), line = lineFor(employeeId), result = results[employeeId];
            const reserved = list.some(r => r.recovery_status === 'reserved');
            return <article key={employeeId} className="ai-employee" aria-label={name(employeeId)}>
              <div className="ai-item-head"><strong><bdi>{name(employeeId)}</bdi></strong>{stale.length > 0 && <span className="payroll-badge is-expired">{l('staleCount', { count: stale.length })}</span>}{toReview.length > 0 && <span className="payroll-badge is-draft">{l('reviewCount', { count: toReview.length })}</span>}</div>
              <ul className="ai-rows">{list.map(r => <li key={r.installment_id} className="ai-row">
                <div className="ai-row-head"><span>{l('advanceIssued')} <bdi dir="ltr">{r.issue_date}</bdi> · {r.method === 'fixed' ? l('fixed') : l('percentage')}</span>{recoveryState(r)}</div>
                <dl className="ai-amounts">
                  <div><dt>{l('agreed')}</dt><dd>{money(r.agreed_amount)}</dd></div>
                  <div><dt>{l('proposed')}</dt><dd>{money(r.proposed_amount)}</dd></div>
                  <div><dt>{l('selectedAmount')}</dt><dd>{money(r.recovery_amount)}</dd></div>
                  <div><dt>{l('policyLimit')}</dt><dd>{money(r.policy_cap_amount)}</dd></div>
                  <div><dt>{l('netAvailable')}</dt><dd>{money(r.net_available_amount)}</dd></div>
                  <div><dt>{l('shortfall')}</dt><dd>{money(r.shortfall_amount)}</dd></div>
                  {result?.outcomes.find(o => o.installment_id === r.installment_id)?.balance_amount && <div><dt>{l('outstanding')}</dt><dd>{money(result.outcomes.find(o => o.installment_id === r.installment_id)!.balance_amount)}</dd></div>}
                </dl>
                {r.limited_by && r.limited_by !== 'none' && <p className="ai-muted">{l('limitedBy')}: {t(`installmentLimitedBy.${r.limited_by}`, { defaultValue: r.limited_by })}</p>}
                {r.status === 'deferred' && r.reason && <p className="ai-muted">{l('deferReason')}: {r.reason}</p>}
                {r.stale && <div role="note" className="payroll-notice is-error ai-stale"><strong>{l('staleTitle')}</strong><ul>{r.stale_reasons.map(x => <li key={x}>{t(`installmentStale.${x}`, { defaultValue: x })}</li>)}</ul><span>{l('staleAction')}</span></div>}
                {r.recovery_origin && r.recovery_origin !== 'installment' && r.recovery_status === 'selected' && <p className="ai-muted">{l('manualKept')}</p>}
              </li>)}</ul>
              {result && <div className="ai-outcomes" role="status"><strong>{l('lastResult')}</strong><ul>{result.outcomes.map(o => <li key={`${o.advance_id}-${o.installment_id}`}>{outcomeText(o)}{o.balance_amount ? <> · {l('outstanding')}: {money(o.balance_amount)}</> : null}</li>)}{result.warnings.map(w => <li key={w} className="ai-warn">{t(`installmentWarnings.${w}`, { defaultValue: w })}</li>)}</ul></div>}
              {canAct && <div className="ai-actions">
                {!line && <p className="ai-muted">{l('lineRequired')}</p>}
                <button type="button" disabled={busy || !line} onClick={() => void propose(employeeId, false)}>{l('calculate')}</button>
                {selectedProposals.length > 0 && <button type="button" disabled={busy || !line} onClick={() => { setError(''); setConfirm({ kind: 'refresh', employeeId }); }}>{l('refresh')}</button>}
                {toReview.length > 0 && <button type="button" className="primary" disabled={busy || !line || stale.length > 0} onClick={() => { setError(''); setConfirm({ kind: 'review', employeeId }); }}>{l('review')}</button>}
              </div>}
              {canAct && stale.length > 0 && toReview.length > 0 && <p className="ai-muted">{l('reviewBlockedByStale')}</p>}
              {reserved && <p className="ai-muted">{l('reservedUntouched')}</p>}
            </article>;
          })}</div>}

    {confirm && (() => {
      const list = byEmployee.get(confirm.employeeId) ?? [];
      const affected = confirm.kind === 'refresh' ? refreshable(list) : pendingReview(list);
      return <Dialog title={confirm.kind === 'refresh' ? l('refreshTitle') : l('reviewTitle')} size="wide" busy={busy} onClose={() => { if (!busy) setConfirm(null); }}>
        <p><bdi>{name(confirm.employeeId)}</bdi></p>
        <ul className="ai-confirm-list">{affected.map(r => <li key={r.installment_id}>{l('advanceIssued')} <bdi dir="ltr">{r.issue_date}</bdi>: {money(r.recovery_amount)}{confirm.kind === 'refresh' && <> · {r.reviewed_by ? l('wasReviewed') : l('notReviewed')}</>}{r.stale && <> · {l('stale')}</>}</li>)}</ul>
        {confirm.kind === 'refresh' ? <>
          <p role="note" className="payroll-notice is-warn">{l('refreshWarning')}</p>
          {affected.some(r => r.reviewed_by) && <p role="note" className="payroll-notice is-warn">{l('refreshReviewedWarning')}</p>}
          <p className="ai-muted">{l('refreshKeeps')}</p>
        </> : <>
          <p role="note" className="payroll-notice is-info">{l('reviewEffect')}</p>
          <p className="ai-muted">{l('reviewContributor')}</p>
        </>}
        {error && <p role="alert" className="form-validation-error">{error}</p>}
        <div className="modal-actions"><button type="button" disabled={busy} onClick={() => setConfirm(null)}>{l('cancel')}</button><button type="button" className="primary" disabled={busy || affected.length === 0} onClick={() => void submitConfirm()}>{busy ? l('saving') : confirm.kind === 'refresh' ? l('confirmRefresh') : l('confirmReview')}</button></div>
      </Dialog>;
    })()}
  </SectionCard>;
}
