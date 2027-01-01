import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PASSWORD, startHarness } from './helpers/http-pg';
import { currentStep, totpAt } from '../src/modules/auth/totp';
import { PolicyActivationService } from '../src/modules/companies/policy-activation.service';
import { mfaRateLimiter } from '../src/modules/auth/auth.router';

vi.hoisted(() => { process.env['SESSION_SECRET'] = 'test-session-secret-0123456789'; });

// EQFAL-REMEDIATION-001 batch A: G-09 stale tab, G-10 policy activation, G-20 inactivity, sign-in log and second factor. Real HTTP + PostgreSQL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const base32 = (text: string) => {
  const bits = [...text].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
};

it('computes the RFC 6238 test vectors', () => {
  const secret = Buffer.from('12345678901234567890');
  expect([59, 1111111109, 20000000000].map((t) => totpAt(secret, Math.floor(t / 30)))).toEqual(['287082', '081804', '353130']);
});

describeDatabase('access and session security (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  type User = Awaited<ReturnType<typeof h.user>>;
  beforeAll(async () => { h = await startHarness(); });
  beforeEach(() => { mfaRateLimiter.reset(); delete process.env['MFA_REQUIRED']; });
  afterAll(() => h.close());
  const events = async (userId: string) => (await h.q<{ action: string }>("SELECT action FROM system_audit_log WHERE target_user_id=$1 AND action LIKE 'auth.%' ORDER BY created_at,id", [userId])).map((r) => r.action);
  const enroll = async (u: User) => {
    const started = await u.client.req('POST', '/auth/mfa/enroll', { password: PASSWORD });
    expect(started.status).toBe(200);
    const secret = base32(started.json.secret);
    const confirmed = await u.client.req('POST', '/auth/mfa/confirm', { code: totpAt(secret, currentStep() - 1) });
    expect(confirmed.status).toBe(200);
    return { secret, recovery: confirmed.json.recovery_codes as string[] };
  };

  it('refuses every request a tab built for another company, and lets the user return to it', async () => {
    const u = await h.user('tab'); const a = await h.company('tab-a', u.id), b = await h.company('tab-b', u.id);
    await u.client.login();
    expect((await u.client.req('POST', '/auth/switch-company', { companyId: b })).status).toBe(200); // another tab
    const write = () => u.client.req('POST', '/counterparties', { name: 'Stale', type: 'supplier' }, { 'x-eqfal-company': a });
    const refused = await write();
    expect([refused.status, refused.json.code]).toEqual([409, 'COMPANY_CONTEXT_CHANGED']);
    expect((await u.client.req('GET', '/counterparties', undefined, { 'x-eqfal-company': a })).status).toBe(409);
    expect(await h.count('SELECT COUNT(*) n FROM counterparties WHERE company_id=ANY($1::uuid[])', [[a, b]])).toBe(0);
    await u.client.req('POST', '/auth/switch-company', { companyId: a });
    expect((await write()).status).toBe(201);
    expect(await h.count('SELECT COUNT(*) n FROM counterparties WHERE company_id=$1', [a])).toBe(1);
  });

  it('ends a session after 30 idle minutes, keeps an active one, and records sign-in events once', async () => {
    const u = await h.user('idle'); await h.company('idle', u.id); await u.client.login();
    const setIdle = (minutes: number) => h.q("UPDATE sessions SET last_activity_at=NOW()-make_interval(mins=>$2) WHERE user_id=$1", [u.id, minutes]);
    await setIdle(29);
    expect((await u.client.req('GET', '/home-alerts')).status).toBe(200);
    expect(await h.count("SELECT COUNT(*) n FROM sessions WHERE user_id=$1 AND last_activity_at>NOW()-INTERVAL '1 minute'", [u.id])).toBe(1);
    await setIdle(30);
    const cookie = u.client.cookie;
    expect((await u.client.req('GET', '/home-alerts')).status).toBe(401);
    u.client.cookie = cookie;
    expect((await u.client.req('GET', '/auth/session')).status).toBe(401);
    expect((await u.client.req('POST', '/auth/login', { email: u.client.email, password: 'wrong-password' })).status).toBe(401);
    await u.client.login(); await u.client.req('POST', '/auth/logout');
    expect(await events(u.id)).toEqual(['auth.login', 'auth.session.idle_timeout', 'auth.login.failed', 'auth.login', 'auth.logout']);
  });

  it('never stores the text typed for an unknown account', async () => {
    const u = await h.user('ghost'); u.client.cookie = '';
    await u.client.req('POST', '/auth/login', { email: 'MyPassword@oops.test', password: 'x' });
    const row = (await h.q("SELECT row_to_json(l)::text AS t FROM system_audit_log l WHERE action='auth.login.failed' AND target_user_id IS NULL ORDER BY created_at DESC LIMIT 1"))[0]!;
    expect(row.t).toContain('unknown-account'); expect(row.t.toLowerCase()).not.toContain('oops');
  });

  it('requires the second factor after the password, accepts each code once, and offers recovery codes and an administrator reset', async () => {
    const u = await h.user('mfa'); await h.company('mfa', u.id); await u.client.login();
    expect((await u.client.req('POST', '/auth/mfa/enroll', { password: 'wrong-password' })).json.code).toBe('INVALID_CURRENT_PASSWORD');
    const { secret, recovery } = await enroll(u);
    expect(recovery).toHaveLength(10);
    const stored = (await h.q('SELECT row_to_json(m)::text AS t FROM user_mfa m WHERE user_id=$1', [u.id]))[0]!.t as string;
    expect(stored).not.toContain(recovery[0]!); expect(stored).not.toContain(secret.toString('base64url'));

    await u.client.login(); // password accepted, second factor pending
    const pending = await u.client.req('GET', '/auth/session');
    expect(pending.json).toMatchObject({ user: { mfaPending: true }, allowedCompanies: [], activeCompanyId: null, capabilities: [] });
    expect((await u.client.req('GET', '/home-alerts')).json.code).toBe('MFA_REQUIRED');
    expect((await u.client.req('POST', '/auth/switch-company', { companyId: '5b2c9d3e-8f41-4a7c-9e10-3f6a1d2b4c58' })).status).toBe(403);
    expect((await u.client.req('POST', '/auth/change-password', { currentPassword: PASSWORD, newPassword: 'Another-Pass-9!' })).status).toBe(401);
    await u.client.login();
    expect((await u.client.req('POST', '/auth/mfa/disable', { password: PASSWORD, code: recovery[0] })).json.code).toBe('MFA_REQUIRED');
    expect((await u.client.req('POST', '/auth/mfa/verify', { code: totpAt(secret, currentStep() - 1) })).json.code).toBe('MFA_INVALID_CODE'); // used at enrollment
    const code = totpAt(secret, currentStep());
    expect((await u.client.req('POST', '/auth/mfa/verify', { code })).status).toBe(200);
    expect((await u.client.req('GET', '/home-alerts')).status).toBe(200);
    await u.client.login();
    expect((await u.client.req('POST', '/auth/mfa/verify', { code })).status).toBe(400); // replay
    expect((await u.client.req('POST', '/auth/mfa/verify', { code: recovery[0] })).status).toBe(200);
    await u.client.login();
    expect((await u.client.req('POST', '/auth/mfa/verify', { code: recovery[0] })).status).toBe(400);
    for (let i = 0; i < 5; i += 1) await u.client.req('POST', '/auth/mfa/verify', { code: '000000' });
    expect((await u.client.req('POST', '/auth/mfa/verify', { code: '000001' })).status).toBe(429);
    expect((await u.client.req('POST', '/auth/mfa/verify', { code: recovery[1] })).status, 'guesses of someone else do not block a recovery code').toBe(200);
    expect((await u.client.req('POST', '/auth/change-password', { currentPassword: PASSWORD, newPassword: 'Another-Pass-9!' })).status).toBeLessThan(300);
    expect((await u.client.req('GET', '/home-alerts')).status, 'the session that passed the second step stays usable after a password change').toBe(200);
    await h.q('UPDATE users SET password_hash=(SELECT password_hash FROM users WHERE email<>$2 AND password_hash IS NOT NULL ORDER BY created_at DESC LIMIT 1) WHERE id=$1', [u.id, u.client.email]);

    const admin = await h.user('mfa-admin'); await h.q('UPDATE users SET is_system_admin=TRUE WHERE id=$1', [admin.id]); await admin.client.login();
    expect((await admin.client.req('DELETE', `/admin/users/${u.id}/mfa`)).status).toBe(204);
    await u.client.login();
    expect((await u.client.req('GET', '/home-alerts')).status).toBe(200);
    await enroll(admin);
    const own = await admin.client.req('DELETE', `/admin/users/${admin.id}/mfa`);
    expect([own.status, own.json.code]).toEqual([403, 'ACCESS_SELF_MFA_RESET']);
    expect((await admin.client.req('GET', '/admin/sign-in-events')).json.events.some((e: { action: string; reason: string | null }) => e.action === 'auth.login' && e.reason === 'second_factor_pending')).toBe(true);
    expect((await admin.client.req('GET', '/admin/sign-in-events')).json.events.map((e: { action: string }) => e.action)).toContain('auth.mfa.reset');
    expect((await u.client.req('GET', '/admin/sign-in-events')).status).toBe(403);
  });

  it('a sign-in that runs while the second factor is turned on never keeps a password-only session', async () => {
    const u = await h.user('mfa-race'); await h.company('mfa-race', u.id); await u.client.login();
    await u.client.req('POST', '/auth/mfa/enroll', { password: PASSWORD });
    const confirm = await h.db.connect();
    try {
      await confirm.query('BEGIN'); await confirm.query('UPDATE user_mfa SET enabled_at=NOW() WHERE user_id=$1', [u.id]);
      const login = u.client.login();
      await vi.waitFor(async () => expect(await h.count("SELECT COUNT(*) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%INSERT INTO sessions%'")).toBe(1), 5000);
      await confirm.query('COMMIT'); await login;
    } finally { confirm.release(); }
    expect((await u.client.req('GET', '/home-alerts')).json.code).toBe('MFA_REQUIRED');
  });

  it('with MFA_REQUIRED=privileged a manager must enroll before working, other users are not affected', async () => {
    const boss = await h.user('mfa-boss'), clerk = await h.user('mfa-clerk'); const co = await h.company('mfa-boss', boss.id);
    await h.member(co, clerk.id, ['document.view']);
    process.env['MFA_REQUIRED'] = 'privileged';
    await boss.client.login(); await clerk.client.login();
    expect((await clerk.client.req('GET', '/home-alerts')).status).toBe(200);
    expect((await boss.client.req('GET', '/home-alerts')).json.code).toBe('MFA_ENROLLMENT_REQUIRED');
    const { recovery } = await enroll(boss);
    expect((await boss.client.req('GET', '/home-alerts')).status).toBe(200);
    expect((await boss.client.req('POST', '/auth/mfa/disable', { password: PASSWORD, code: recovery[0] })).json.code).toBe('MFA_REQUIRED_BY_POLICY');
  });

  it('activates the approved policies per company only when ready, tells who must act, and keeps a recorded way out', async () => {
    const boss = await h.user('pol'), admin = await h.user('pol-admin'); const co = await h.company('pol', boss.id);
    await h.q('UPDATE users SET is_system_admin=TRUE WHERE id=$1', [admin.id]); await boss.client.login(); await admin.client.login();
    const status = async () => (await admin.client.req('GET', '/admin/policy-activation')).json.companies.find((c: { company_id: string }) => c.company_id === co);
    expect(await status()).toMatchObject({ active: true, reconciliation_mode: 'enforce', roles_pending: [] }); // new companies start active

    // A company created before the policy, with a bank account that is not set up.
    await h.q('UPDATE roles SET authorization_policy_version=0 WHERE company_id=$1', [co]);
    await h.q('DELETE FROM company_bank_reconciliation_settings WHERE company_id=$1', [co]);
    const bank = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2) RETURNING id", [co, boss.id]))[0]!.id;
    const alert = async () => (await boss.client.req('GET', '/home-alerts')).json.alerts.find((a: { key: string }) => a.key === 'policy_activation_pending');
    expect((await alert()).count).toBe(2);
    expect((await boss.client.req('GET', '/home-alerts/policy_activation_pending/items')).json.items.map((i: { reason: string }) => i.reason).sort()).toEqual(['policy_accounting_currency_missing', 'policy_bank_account_unlinked']);
    expect((await boss.client.req('POST', `/admin/policy-activation/${co}`, {})).status).toBe(403);
    expect((await admin.client.req('POST', `/admin/policy-activation/${co}`, {})).json).toMatchObject({ active: false, roles_pending: [], reconciliation_mode: 'warn' });

    await h.q("UPDATE bank_accounts SET is_active=FALSE WHERE id=$1", [bank]);
    expect((await admin.client.req('POST', `/admin/policy-activation/${co}`, {})).json).toMatchObject({ active: true, reconciliation_mode: 'enforce', issues: [] });
    expect(await alert()).toBeUndefined();
    expect(await h.count("SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action='authorization.policy.activate' AND actor_user_id=$2", [co, admin.id])).toBe(2);

    await h.q("UPDATE company_bank_reconciliation_settings SET enforce_from='2099-01-01' WHERE company_id=$1", [co]);
    expect(await status(), 'mandatory from a later date is not active yet').toMatchObject({ active: false });
    expect((await admin.client.req('POST', `/admin/policy-activation/${co}`, {})).json).toMatchObject({ active: true });

    const version = (await boss.client.req('GET', '/bank-reconciliation/settings')).json.version;
    const relax = (reason?: string) => boss.client.req('PUT', '/bank-reconciliation/settings', { mode: 'warn', enforce_from: null, version, ...(reason ? { reason } : {}) });
    expect((await relax()).json.code).toBe('BANK_RECON_REASON_REQUIRED');
    expect((await relax('Statement delayed by the bank')).status).toBe(200);
    expect(await h.count("SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action='bank_reconciliation.settings' AND reason='Statement delayed by the bank'", [co])).toBe(1);
  });

  it('reads the policy status of every company with the same few queries, however many companies there are', async () => {
    const owner = await h.user('pol-many'), first = await h.company('pol-many-a', owner.id), second = await h.company('pol-many-b', owner.id);
    await h.q('UPDATE roles SET authorization_policy_version=0 WHERE company_id=$1', [first]);
    await h.q("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2)", [first, owner.id]);
    let queries = 0;
    const pool = { query: async (text: string, values?: unknown[]) => { queries += 1; return { rows: await h.q(text, values) }; } };
    const list = await new PolicyActivationService(pool as never).list(), of = (id: string) => list.find((c) => c.company_id === id)!;
    expect(queries).toBe(5);
    expect(of(first)).toMatchObject({ active: false, issues: [{ code: 'accounting_currency_missing' }, { code: 'bank_account_unlinked', label: 'Main' }] });
    expect(of(first).roles_pending.length).toBeGreaterThan(0);
    expect(of(second), 'nothing leaks from one company to another').toMatchObject({ active: true, roles_pending: [], issues: [], reconciliation_mode: 'enforce' });
  });
});
