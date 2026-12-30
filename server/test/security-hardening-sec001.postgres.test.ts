import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-SEC-001 regression: a malformed path identifier must be refused with 400 (never a 500 from PostgreSQL 22P02),
// and unauthorised callers must still get 401/403 first. Expired sessions are purged when the same user signs in again.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const OK_ID = '5b2c9d3e-8f41-4a7c-9e10-3f6a1d2b4c58';
const ROUTES: Array<[string, string]> = [
  ['POST', '/fiscal-years/:id/close'], ['POST', '/documents/:id/submit-review'], ['GET', '/documents/:id/file'],
  ['GET', '/bank-import-batches/:id/preview'], ['POST', '/bank-import-batches/:id/confirm'], ['GET', '/bank-import-batches/:id/resume'],
  ['GET', '/wht-reviews/:fiscalYearId'],
];

describeDatabase('SEC-001 hardening (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  it('answers 400 INVALID_IDENTIFIER (not 500) for a non-UUID id, after the auth checks', async () => {
    const owner = await h.user('sec1-own'); await h.company('sec1', owner.id); await owner.client.login();
    const nobody = await h.user('sec1-no');
    for (const [method, route] of ROUTES) {
      const bad = route.replace(/:[A-Za-z]+/, 'not-a-uuid');
      const body = method === 'GET' ? undefined : {};
      const anon = await nobody.client.req(method, bad, body);
      expect(anon.status, `${method} ${route} unauthenticated`).toBe(401);
      const res = await owner.client.req(method, bad, body);
      expect(res.status, `${method} ${route}`).toBe(400);
      expect(res.json?.code).toBe('INVALID_IDENTIFIER');
      const ok = await owner.client.req(method, route.replace(/:[A-Za-z]+/, OK_ID), body);
      expect(ok.status, `${method} ${route} with a well-formed id`).toBeLessThan(500);
    }
  });

  it('purges expired sessions of the signing-in user only', async () => {
    const a = await h.user('sec1-a'); const b = await h.user('sec1-b');
    await h.q(`INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,'old-a',NOW()-interval '1 day'),($2,'old-b',NOW()-interval '1 day')`, [a.id, b.id]);
    await a.client.login();
    expect(await h.count(`SELECT COUNT(*) n FROM sessions WHERE token_hash='old-a'`)).toBe(0);
    expect(await h.count(`SELECT COUNT(*) n FROM sessions WHERE token_hash='old-b'`)).toBe(1);
    expect(await h.count(`SELECT COUNT(*) n FROM sessions WHERE user_id=$1 AND expires_at>NOW()`, [a.id])).toBe(1);
  });
});
