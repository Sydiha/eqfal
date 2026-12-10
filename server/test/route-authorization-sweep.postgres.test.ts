import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// G7 / AUD-10: every registered API route is exercised twice against a real database.
//  1. Unauthenticated: must be refused with 401 (only the documented public routes may answer otherwise).
//  2. Authenticated member of a company whose role holds ZERO capabilities: must never succeed (no 2xx) and never crash (no 5xx).
// A route that answers a capability-less member with anything but 401/403 is reported by name, so a missing guard cannot hide.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

type RouteDef = { method: string; path: string };
function collectRoutes(app: any): RouteDef[] {
  const out: RouteDef[] = [];
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: `${prefix}${layer.route.path}` });
      else if (layer.handle?.stack) {
        const mount = (layer.regexp?.source ?? '').match(/^\^\\\/([^\\?(]*)/);
        walk(layer.handle.stack, prefix + (mount ? `/${mount[1]!.replace(/\\\//g, '/')}` : ''));
      }
    }
  };
  walk(app._router.stack, '');
  return out;
}

/** Routes that are intentionally reachable without authentication (health probe, login, bootstrap of the first administrator, etc.). */
const PUBLIC = [/^GET \/api\/health/, /^POST \/api\/auth\/login$/, /^GET \/api\/auth\/session$/, /^POST \/api\/auth\/logout$/, /^POST \/api\/bootstrap/, /^GET \/api\/bootstrap/];
/** Routes that any signed-in user may call whatever their capabilities (their own session and profile). */
const SELF_SERVICE = [/^GET \/api\/auth\//, /^POST \/api\/auth\//, /^GET \/api\/me/, /^GET \/api\/companies$/, /^GET \/api\/memberships\/me/, /^GET \/api\/(user|account)/];

/**
 * Routes whose authorization is intentionally not a single static capability. Each may answer a capability-less member with 400/404 for an
 * empty body (the capability depends on the fields sent, or on membership of a group) but must never answer 2xx/5xx. Verified individually.
 *  - group routes: access is decided inside GroupAccess by group membership and per-company capabilities, never by the caller's active company.
 *  - body-dependent routes: `requireAll(<capabilities of the fields in the body>)`, or the decision chooses the capability (document review).
 */
const BODY_OR_GROUP_SCOPED = [/^\w+ \/api\/groups(\/|$)/, /^POST \/api\/documents\/:id\/review$/, /^PATCH \/api\/(partners|counterparties|obligations|companies)\/:id(\/active)?$/,
  /^POST \/api\/access\/roles\/:id\/capabilities\/bulk$/, /^(PUT|GET|DELETE) \/api\/companies\/:id\/logo$/];
/** Reads that disclose nothing without capabilities: they answer 200 with empty / hidden data by design. */
const EMPTY_FOR_NOBODY = [/^GET \/api\/home-alerts$/, /^GET \/api\/manager-financial-snapshot$/, /^GET \/api\/groups$/];

describeDatabase('route authorization sweep (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  it('refuses unauthenticated callers and never lets a capability-less member succeed', async () => {
    const { default: app } = await import('../src/app');
    const routes = collectRoutes(app);
    expect(routes.length).toBeGreaterThan(400);
    const owner = await h.user('sweep-own');
    const company = await h.company('sweep', owner.id);
    const nobody = await h.user('sweep-nobody');
    await h.member(company, nobody.id, []);
    await nobody.client.login();
    const id = '5b2c9d3e-8f41-4a7c-9e10-3f6a1d2b4c58';
    const fill = (p: string) => p.replace(/:[A-Za-z]+/g, id).replace(/\?$/, '');
    const unauth: string[] = [], member: string[] = [];
    for (const r of routes) {
      const label = `${r.method} ${r.path}`;
      if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(r.method)) continue;
      const url = fill(r.path).replace(/^\/api/, '');
      const body = r.method === 'GET' || r.method === 'DELETE' ? undefined : {};
      if (!PUBLIC.some((re) => re.test(label))) {
        const res = await new (nobody.client.constructor as any)('x').req(r.method, url, body);
        if (res.status !== 401) unauth.push(`${label} -> ${res.status}`);
      }
      if (PUBLIC.some((re) => re.test(label)) || SELF_SERVICE.some((re) => re.test(label))) continue;
      const res = await nobody.client.req(r.method, url, body);
      if (res.status === 401 || res.status === 403) continue;
      if (EMPTY_FOR_NOBODY.some((re) => re.test(label)) && res.status === 200) continue;
      if (BODY_OR_GROUP_SCOPED.some((re) => re.test(label)) && (res.status === 400 || res.status === 404)) continue;
      // Per-item reads answer 404 for an unknown id after the capability check; the home-alerts detail route does so for a key the caller cannot see.
      if (/^GET \/api\/home-alerts\/:key\/items$/.test(label) && res.status === 404) continue;
      member.push(`${label} -> ${res.status}`);
    }
    expect(unauth, `routes reachable without authentication:\n${unauth.join('\n')}`).toEqual([]);
    expect(member, `routes that answered a capability-less member with something other than 401/403:\n${member.join('\n')}`).toEqual([]);
  }, 120_000);
});
