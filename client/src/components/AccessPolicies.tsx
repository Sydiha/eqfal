import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, parseApiError, screenErrorMessage, toApiError } from '../api/apiError';
import { formatDisplayDate, formatDisplayDateTime } from '../date-format';
import { roleDisplayName } from '../labels/displayLabels';
import { StatusBadge, WorkspaceState } from './SharedUI';

interface PolicyStatus {
  company_id: string; name: string; name_ar: string | null; active: boolean; reconciliation_mode: 'off' | 'warn' | 'enforce'; enforce_from: string | null;
  roles_pending: Array<{ id: string; name: string; members: number }>; issues: Array<{ code: string; bank_account_id: string | null; label: string | null }>;
}
interface SignInEvent { id: string; action: string; email: string | null; ip: string | null; reason?: string | null; created_at: string }

async function api<T>(url: string, init: RequestInit, onUnauthorized: () => void): Promise<T> {
  let response: Response;
  try { response = await fetch(url, { credentials: 'same-origin', ...init }); } catch (reason) { throw toApiError(reason); }
  if (response.status === 401) onUnauthorized();
  if (!response.ok) throw await parseApiError(response);
  return response.json() as Promise<T>;
}

/** Approved manager roles and mandatory reconciliation, per company, with what is still missing. The server decides whether a company is ready. */
export function PolicyActivation({ onUnauthorized }: { onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation();
  const [companies, setCompanies] = useState<PolicyStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setCompanies((await api<{ companies: PolicyStatus[] }>('/api/admin/policy-activation', {}, onUnauthorized)).companies); }
    catch (reason) { setError(screenErrorMessage(reason, t, t('errors.NETWORK_ERROR'))); }
  }, [onUnauthorized, t]);
  useEffect(() => { void load(); }, [load]);
  const activate = async (ids: string[]) => {
    setBusy(true); setError(null);
    try { for (const id of ids) await api(`/api/admin/policy-activation/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, onUnauthorized); }
    catch (reason) { setError(screenErrorMessage(reason, t, t('errors.NETWORK_ERROR'))); }
    await load(); setBusy(false);
  };
  const pending = (companies ?? []).filter((c) => !c.active);
  return <div className="acc-card">
    <p className="acc-hint">{t('accessSecurity.policiesHelp')}</p>
    {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
    {!companies ? !error && <WorkspaceState>{t('access.loading')}</WorkspaceState> : <>
      {pending.length > 1 && <div className="acc-bulk"><button type="button" className="acc-primary" disabled={busy} onClick={() => void activate(pending.map((c) => c.company_id))}>{t('accessSecurity.activateAll')}</button></div>}
      <div className="acc-table"><table><thead><tr><th>{t('systemAdmin.company')}</th><th>{t('accessSecurity.roles')}</th><th>{t('accessSecurity.reconciliation')}</th><th>{t('accessSecurity.issues')}</th><th>{t('access.actions')}</th></tr></thead>
        <tbody>{companies.map((c) => <tr key={c.company_id}>
          <td>{i18n.language.startsWith('ar') && c.name_ar ? c.name_ar : c.name}</td>
          <td>{c.roles_pending.length === 0 ? t('accessSecurity.rolesActive') : t('accessSecurity.rolesPending', { roles: c.roles_pending.map((r) => roleDisplayName(r.name, t)).join('، '), count: c.roles_pending.reduce((sum, r) => sum + r.members, 0) })}</td>
          <td><StatusBadge status={c.reconciliation_mode === 'enforce' ? 'open' : 'needs_review'}>{t(`accessSecurity.mode_${c.reconciliation_mode}`, { date: c.enforce_from ? formatDisplayDate(c.enforce_from, i18n.language) : '' })}</StatusBadge></td>
          <td>{c.issues.length === 0 ? t('accessSecurity.noIssues') : <ul>{c.issues.map((issue) => <li key={`${issue.code}${issue.bank_account_id ?? ''}`}>{t(`accessSecurity.issue_${issue.code}`, { label: issue.label ?? '' })}</li>)}</ul>}</td>
          <td>{!c.active && <button type="button" className="acc-ghost" disabled={busy} onClick={() => void activate([c.company_id])}>{t('accessSecurity.activate')}</button>}</td>
        </tr>)}</tbody></table></div></>}
  </div>;
}

/** Latest 100 sign-in events of all accounts (append-only on the server). */
export function SignInLog({ onUnauthorized }: { onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation();
  const [events, setEvents] = useState<SignInEvent[] | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  useEffect(() => {
    let cancelled = false;
    api<{ events: SignInEvent[] }>('/api/admin/sign-in-events', {}, onUnauthorized).then((r) => { if (!cancelled) setEvents(r.events); }).catch((reason) => { if (!cancelled) setError(toApiError(reason)); });
    return () => { cancelled = true; };
  }, [onUnauthorized]);
  if (error) return <WorkspaceState tone="error">{screenErrorMessage(error, t, t('errors.NETWORK_ERROR'))}</WorkspaceState>;
  if (!events) return <WorkspaceState>{t('access.loading')}</WorkspaceState>;
  return <div className="acc-card"><div className="acc-table"><table><thead><tr><th>{t('accessSecurity.signInTime')}</th><th>{t('accessSecurity.signInAccount')}</th><th>{t('accessSecurity.signInEvent')}</th><th>{t('accessSecurity.signInIp')}</th></tr></thead>
    <tbody>{events.length === 0 ? <tr><td colSpan={4} className="acc-empty">{t('accessSecurity.signInEmpty')}</td></tr> : events.map((e) => <tr key={e.id}>
      <td>{formatDisplayDateTime(e.created_at, i18n.language)}</td><td dir={e.email ? 'ltr' : undefined}>{e.email ?? t('accessSecurity.signInUnknown')}</td>
      <td>{t(`accessSecurity.event_${e.reason === 'second_factor_pending' ? 'login_pending' : e.action.replace(/^auth\./, '').replace(/\./g, '_')}`)}</td><td dir="ltr">{e.ip ?? '—'}</td>
    </tr>)}</tbody></table></div></div>;
}
