import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiErrorMessage, parseApiError, toApiError } from '../api/apiError';
import { lastServerContact, onCompanyChangedElsewhere } from '../api/companyRequests';
import { useAuth } from '../context/AuthContext';
import { Dialog } from './Dialog';
import { EqfalBrandLockup } from './EqfalBrand';

const MINUTE = 60_000;
export const IDLE_LIMIT_MS = 30 * MINUTE, IDLE_WARNING_MS = 28 * MINUTE, KEEP_ALIVE_MS = 5 * MINUTE;
const ACTIVITY_KEY = 'eqfal-last-activity';
const readActivity = () => { try { return Number(localStorage.getItem(ACTIVITY_KEY)) || 0; } catch { return 0; } };

/**
 * Inactivity: 30 minutes without input in any tab signs the user out, with a warning two minutes before. While the user is typing a long
 * form no request is sent, so an occasional session read keeps the server's own 30-minute clock in step and the form can still be saved.
 */
export function IdleGuard() {
  const { t } = useTranslation();
  const { logout, refreshSession } = useAuth();
  const [warning, setWarning] = useState(false);
  const last = useRef(Date.now());
  const mark = useCallback(() => {
    const now = Date.now();
    if (now - last.current < 5000 && last.current !== 0) return;
    last.current = now;
    try { localStorage.setItem(ACTIVITY_KEY, String(now)); } catch { /* this tab only */ }
    if (now - lastServerContact() > KEEP_ALIVE_MS) void refreshSession();
  }, [refreshSession]);
  useEffect(() => {
    last.current = Date.now();
    try { localStorage.setItem(ACTIVITY_KEY, String(last.current)); } catch { /* this tab only */ }
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    const active = () => { if (Date.now() - Math.max(last.current, readActivity()) < IDLE_WARNING_MS) mark(); };
    for (const name of events) window.addEventListener(name, active, { passive: true });
    const timer = window.setInterval(() => {
      const idle = Date.now() - Math.max(last.current, readActivity());
      if (idle >= IDLE_LIMIT_MS) { window.clearInterval(timer); void logout('idle'); }
      else {
        setWarning(idle >= IDLE_WARNING_MS);
        // Input after the last request: the server's clock started earlier than this one, so bring it up to the last input before it runs out.
        if (idle < IDLE_WARNING_MS && Date.now() - idle > lastServerContact() && Date.now() - lastServerContact() > KEEP_ALIVE_MS) void refreshSession();
      }
    }, 5000);
    return () => { window.clearInterval(timer); for (const name of events) window.removeEventListener(name, active); };
  }, [logout, mark, refreshSession]);
  if (!warning) return null;
  const stay = () => { last.current = 0; mark(); setWarning(false); void refreshSession(); };
  return <Dialog title={t('accessSecurity.idleTitle')} onClose={stay}>
    <p>{t('accessSecurity.idleBody')}</p>
    <div className="modal-actions"><button type="button" className="primary" onClick={stay}>{t('accessSecurity.idleStay')}</button></div>
  </Dialog>;
}

/** Shown when the server refused a request because another tab changed the active company. Entries on the page stay until the user decides. */
export function CompanyChangedGuard({ companyId, companyName }: { companyId: string; companyName: string }) {
  const { t } = useTranslation();
  const { switchCompany } = useAuth();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => { onCompanyChangedElsewhere(() => { setFailed(false); setOpen(true); }); return () => onCompanyChangedElsewhere(null); }, []);
  if (!open) return null;
  const back = async () => { setBusy(true); try { if (await switchCompany(companyId)) setOpen(false); else setFailed(true); } catch { setFailed(true); } finally { setBusy(false); } };
  return <Dialog title={t('accessSecurity.staleTitle')} busy={busy} onClose={() => undefined}>
    <p>{t('accessSecurity.staleBody', { company: companyName })}</p>
    {failed && <p role="alert" className="login-error">{t('accessSecurity.staleFailed')}</p>}
    <div className="modal-actions">
      <button type="button" disabled={busy} onClick={() => window.location.assign(window.location.pathname)}>{t('accessSecurity.staleReload')}</button>
      <button type="button" className="primary" disabled={busy || failed} onClick={() => void back()}>{t('accessSecurity.staleReturn', { company: companyName })}</button>
    </div>
  </Dialog>;
}

async function post(path: string, body: unknown): Promise<Response> {
  let response: Response;
  try { response = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  catch (reason) { throw toApiError(reason); }
  if (!response.ok) throw await parseApiError(response);
  return response;
}

function CodeField({ label, recovery = false }: { label: string; recovery?: boolean }) {
  return <label>{label}<input name="code" required maxLength={64} dir="ltr" autoComplete="one-time-code" inputMode={recovery ? 'text' : 'numeric'} /></label>;
}

function GuardScreen({ intro, children }: { intro: string; children: ReactNode }) {
  const { t, i18n } = useTranslation();
  const { logout } = useAuth();
  return <main className="login-shell">
    <div className="login-language"><button onClick={() => void i18n.changeLanguage(i18n.language === 'ar' ? 'en' : 'ar')}>{t('app.switchLanguage')}</button></div>
    <section className="login-layout login-layout--guard" aria-labelledby="mfa-title"><div className="login-card">
      <div className="login-card-header"><div className="login-card-mobile-brand"><EqfalBrandLockup subtitle={t('app.subtitle')} /></div><h2 id="mfa-title">{t('accessSecurity.mfaTitle')}</h2><p>{intro}</p></div>
      {children}
      <button className="acc-ghost" onClick={() => void logout()}>{t('accessSecurity.mfaSignOut')}</button>
    </div></section>
  </main>;
}

/** Second step of a sign-in: the password was accepted, nothing else is available until the code is. */
export function MfaChallenge() {
  const { t } = useTranslation();
  const { refreshSession } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setBusy(true); setError(null);
    try { await post('/api/auth/mfa/verify', { code: String(new FormData(event.currentTarget).get('code') ?? '') }); await refreshSession(); }
    catch (reason) { setError(apiErrorMessage(toApiError(reason), t) ?? t('errors.NETWORK_ERROR')); }
    finally { setBusy(false); }
  };
  return <GuardScreen intro={t('accessSecurity.mfaChallenge')}><form className="login-form" onSubmit={(event) => void submit(event)}>
    <CodeField label={t('accessSecurity.mfaCode')} recovery />
    {error && <p role="alert" className="login-error">{error}</p>}
    <button className="primary login-submit" disabled={busy}>{t('accessSecurity.mfaVerify')}</button>
  </form></GuardScreen>;
}

interface MfaStatus { enabled: boolean; available: boolean; recovery_codes_left: number; required: boolean }

/** Set up or turn off the second factor of the signed-in account. The key and the recovery codes are shown once and never stored in the browser. */
export function MfaSettings({ onDone }: { onDone?: () => void }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauth_url: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { const response = await fetch('/api/auth/mfa', { credentials: 'same-origin' }); if (!response.ok) throw await parseApiError(response); setStatus(await response.json() as MfaStatus); }
    catch (reason) { setError(apiErrorMessage(toApiError(reason), t) ?? t('errors.NETWORK_ERROR')); }
  }, [t]);
  useEffect(() => { void load(); }, [load]);
  const run = (work: (data: FormData) => Promise<void>) => async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const data = new FormData(event.currentTarget); setBusy(true); setError(null);
    try { await work(data); } catch (reason) { setError(apiErrorMessage(toApiError(reason), t) ?? t('errors.NETWORK_ERROR')); } finally { setBusy(false); }
  };
  const text = (data: FormData, name: string) => String(data.get(name) ?? '');
  const alert = error && <p role="alert" className="login-error">{error}</p>;
  if (codes) return <div><h4>{t('accessSecurity.mfaRecoveryTitle')}</h4><p>{t('accessSecurity.mfaRecoveryHelp')}</p>
    <ul dir="ltr" style={{ columns: 2, fontFamily: 'monospace', listStyle: 'none', padding: 0 }}>{codes.map((code) => <li key={code}>{code}</li>)}</ul>
    <button type="button" className="primary" onClick={() => { setCodes(null); void load(); onDone?.(); }}>{t('accessSecurity.mfaSaved')}</button></div>;
  if (!status) return <>{alert}</>;
  if (setup) return <form className="login-form" onSubmit={(event) => void run(async (data) => {
    const result = await (await post('/api/auth/mfa/confirm', { code: text(data, 'code') })).json() as { recovery_codes: string[] };
    setSetup(null); setCodes(result.recovery_codes);
  })(event)}>
    <p>{t('accessSecurity.mfaKeyHelp')}</p>
    <p>{t('accessSecurity.mfaKey')}: <strong dir="ltr" style={{ overflowWrap: 'anywhere' }}>{setup.secret.match(/.{1,4}/g)!.join(' ')}</strong></p>
    <p><a href={setup.otpauth_url}>{t('accessSecurity.mfaOpenApp')}</a></p>
    <CodeField label={t('accessSecurity.mfaCode')} />{alert}
    <button className="primary login-submit" disabled={busy}>{t('accessSecurity.mfaConfirm')}</button>
  </form>;
  const password = <label>{t('accessSecurity.mfaPassword')}<input name="password" type="password" autoComplete="current-password" required maxLength={256} dir="ltr" /></label>;
  if (status.enabled) return <><p role="status">{t('accessSecurity.mfaOn', { count: status.recovery_codes_left })}</p>
    {status.required ? <p>{t('accessSecurity.mfaRequiredByRole')}</p> : <form className="login-form" onSubmit={(event) => void run(async (data) => { await post('/api/auth/mfa/disable', { password: text(data, 'password'), code: text(data, 'code') }); await load(); })(event)}>
      {password}<CodeField label={t('accessSecurity.mfaCode')} recovery />{alert}<button className="login-submit" disabled={busy}>{t('accessSecurity.mfaDisable')}</button></form>}</>;
  if (!status.available) return <p role="status">{t('accessSecurity.mfaUnavailable')}</p>;
  return <><p role="status">{t('accessSecurity.mfaOff')}</p><form className="login-form" onSubmit={(event) => void run(async (data) => { setSetup(await (await post('/api/auth/mfa/enroll', { password: text(data, 'password') })).json() as { secret: string; otpauth_url: string }); })(event)}>
    {password}{alert}<button className="primary login-submit" disabled={busy}>{t('accessSecurity.mfaStart')}</button></form></>;
}

/** Shown instead of the application while policy requires a second factor and the account has none. */
export function RequiredMfaEnrollment() {
  const { t } = useTranslation();
  const { refreshSession } = useAuth();
  return <GuardScreen intro={t('accessSecurity.mfaRequiredIntro')}><MfaSettings onDone={() => void refreshSession()} /></GuardScreen>;
}
