import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { accessSecurityAr, accessSecurityEn, accessSecurityErrorsAr, accessSecurityErrorsEn } from '../i18n/locales/accessSecurity';
import { setScreenCompany, withCompanyHeader, whileSwitching } from '../api/companyRequests';
import { AuthProvider } from '../context/AuthContext';
import { CompanyChangedGuard, IdleGuard, IDLE_LIMIT_MS, IDLE_WARNING_MS, MfaChallenge, MfaSettings } from '../components/SessionGuards';
import { PolicyActivation } from '../components/AccessPolicies';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const session = { user: { id: 'u', email: 'u@x.test' }, allowedCompanies: [], activeCompanyId: 'co-a', capabilities: [] };
let server: ReturnType<typeof vi.fn<(...args: any[]) => Promise<Response>>>;
const headerOf = (call: unknown[]) => new Headers((call[1] as RequestInit | undefined)?.headers).get('x-eqfal-company');

beforeEach(async () => { await i18n.changeLanguage('en'); localStorage.clear(); server = vi.fn(async () => json(session)); vi.stubGlobal('fetch', withCompanyHeader(((...a: unknown[]) => server(...a)) as typeof fetch)); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); setScreenCompany(null); });

describe('stale company tab', () => {
  it('sends the screen company on data requests only and keeps the caller headers', async () => {
    setScreenCompany('co-a');
    await fetch('/api/journals', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await fetch('/api/auth/session'); await fetch('/assets/x.json');
    expect(server.mock.calls.map(headerOf)).toEqual(['co-a', null, null]);
    expect(new Headers(server.mock.calls[0]![1].headers).get('content-type')).toBe('application/json');
  });
  it('offers to return to the company of the page without losing it, and stays quiet during its own switch', async () => {
    render(<AuthProvider><CompanyChangedGuard companyId="co-a" companyName="Alpha" /></AuthProvider>);
    await waitFor(() => expect(server).toHaveBeenCalled());
    server.mockImplementation(async (url: string) => (url === '/api/journals' ? json({ code: 'COMPANY_CONTEXT_CHANGED' }, 409) : json(session)));
    setScreenCompany('co-a');
    await act(async () => { await whileSwitching(() => fetch('/api/journals')); });
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { await fetch('/api/journals'); });
    fireEvent.click(await screen.findByRole('button', { name: /Return to Alpha/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.mock.calls.at(-1)).toMatchObject(['/api/auth/switch-company', { body: JSON.stringify({ companyId: 'co-a' }) }]);
  });
});

describe('inactivity', () => {
  it('warns before 30 idle minutes, lets the user stay, and then signs out', async () => {
    vi.useFakeTimers();
    render(<AuthProvider><IdleGuard /></AuthProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_WARNING_MS + 5000); });
    fireEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const logouts = () => server.mock.calls.filter((c) => c[0] === '/api/auth/logout').length;
    await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_LIMIT_MS - 60_000); });
    expect(logouts()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(70_000); });
    expect(logouts()).toBe(1);
  });
  it('keeps the server session alive while the user types without saving', async () => {
    vi.useFakeTimers();
    render(<AuthProvider><IdleGuard /></AuthProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const before = server.mock.calls.length;
    for (let minute = 0; minute < 12; minute += 1) await act(async () => { await vi.advanceTimersByTimeAsync(60_000); fireEvent.keyDown(window, { key: 'a' }); });
    expect(server.mock.calls.length - before).toBeGreaterThanOrEqual(1); expect(server.mock.calls.length - before).toBeLessThanOrEqual(3);
  });
});

describe('inactivity, edge cases', () => {
  it('contacts the server after the last input even when that input came shortly after a request', async () => {
    vi.useFakeTimers();
    render(<AuthProvider><IdleGuard /></AuthProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
    fireEvent.keyDown(window, { key: 'a' });
    const before = server.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(20 * 60_000); });
    expect(server.mock.calls.slice(before).map((c) => c[0])).toEqual(['/api/auth/session']); // once, not again and again
  });
  it('asks instead of replacing the page when the kept-alive session moved to another company', async () => {
    vi.useFakeTimers();
    render(<AuthProvider><IdleGuard /><CompanyChangedGuard companyId="co-a" companyName="Alpha" /></AuthProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    server.mockImplementation(async () => json({ ...session, activeCompanyId: 'co-b' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); fireEvent.keyDown(window, { key: 'a' }); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('button', { name: /Return to Alpha/ })).toBeInTheDocument();
  });
});

describe('second factor', () => {
  it('shows a clear message for a wrong code', async () => {
    render(<AuthProvider><MfaChallenge /></AuthProvider>);
    server.mockImplementation(async () => json({ code: 'MFA_INVALID_CODE' }, 400));
    fireEvent.change(screen.getByLabelText('Verification code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/wrong or was already used/);
  });
  it('sets up in two steps and shows the recovery codes once', async () => {
    server.mockImplementation(async (url: string) => url.endsWith('/enroll') ? json({ secret: 'ABCDEFGH', otpauth_url: 'otpauth://totp/x' })
      : url.endsWith('/confirm') ? json({ recovery_codes: ['aaaa-1111'] }) : json({ enabled: false, available: true, recovery_codes_left: 0, required: false }));
    render(<MfaSettings />);
    fireEvent.change(await screen.findByLabelText('Your password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
    expect(await screen.findByText('ABCD EFGH')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Verification code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('aaaa-1111')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'I saved the codes' }));
    await waitFor(() => expect(screen.queryByText('aaaa-1111')).toBeNull());
  });
});

it('lists what a company still needs and activates only the pending ones', async () => {
  const base = { name_ar: null, enforce_from: null };
  server.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'POST' ? json({}) : json({ companies: [
    { ...base, company_id: '1', name: 'Ready Co', active: true, reconciliation_mode: 'enforce', enforce_from: '2026-12-01', roles_pending: [], issues: [] },
    { ...base, company_id: '2', name: 'Late Co', active: false, reconciliation_mode: 'off', roles_pending: [{ id: 'r', name: 'Finance Manager', members: 2 }], issues: [{ code: 'bank_account_unlinked', bank_account_id: 'b', label: 'Main' }] }] }));
  render(<PolicyActivation onUnauthorized={() => undefined} />);
  expect(await screen.findByText('Main: not linked to a ledger account')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Activate' }));
  await waitFor(() => expect(server.mock.calls.some((c) => c[0] === '/api/admin/policy-activation/2')).toBe(true));
  expect(server.mock.calls.some((c) => c[0] === '/api/admin/policy-activation/1')).toBe(false);
});

it('has every text in both languages', () => {
  expect(Object.keys(accessSecurityAr.accessSecurity)).toEqual(Object.keys(accessSecurityEn.accessSecurity));
  for (const code of Object.keys(accessSecurityErrorsEn)) { expect(i18n.exists(`errors.${code}`, { lng: 'ar' })).toBe(true); expect(accessSecurityErrorsAr[code]).toMatch(/[\u0600-\u06FF]/); }
});
