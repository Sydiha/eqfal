import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addresses, changedTables, companyTables, foreignReferences, idsOf, instead, intruded, random, recordsOf, routeOf, snapshot, storming, type Client } from './helpers/adversary';
import { agree, DETECT_TIMEOUT, evidence, Finding, SCALE, SEED } from './helpers/detect';
import { startHarness } from './helpers/http-pg';
import { collectRoutes } from './helpers/routes';
import { SCENARIOS, verifyCheckpoint } from './helpers/scenarios';
import { vatCompany, type VatCompany } from './helpers/vat-company';

// The accounting scenarios under attack: other companies, read-only colleagues and duplicate requests. Whatever the attack, the hand-computed balances must still come out.
// Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const refused = (status: number) => status >= 400 && status < 500;
/** Drafts with no source: the person may really want two equal ones, and each is still reviewed or posted by itself. */
const mayRepeat = (route: string, body: any) => (route === 'POST /journals' && !body.source_id) || route === 'POST /opening-balances/:id/items' || route === 'POST /invoices';
/** Confirmed defects, each with its own test in confirmed-defects.postgres.test.ts. Remove the line when the defect is fixed. */
const KNOWN_SERVER_ERRORS = ['DELETE /api/documents/:documentId/settlements/:settlementId', 'DELETE /api/custodies/:id/documents/:allocationId'];
/** Routes about one record. */
const routesWithRecords = async () => collectRoutes((await import('../src/app')).default).filter((r) => r.path.includes(':') && /^(GET|POST|PUT|PATCH|DELETE)$/.test(r.method));
/** Routes that could lock the user of the check out of their own company. */
const OWN_ACCESS = /^\/api\/(auth|memberships|companies|access|users)\b/;

/** First request that closes something: until then the books of a scenario are open and full of posted records. */
const FIRST_CLOSE = ['POST /monthly-close-periods/:id/close', 'POST /vat-periods/:id/close'];

describeDatabase('accounting scenarios under attack (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>, other: VatCompany;
  beforeAll(async () => { h = await startHarness(); other = await vatCompany(h, 'adv-other'); });
  afterAll(() => h.close());

  /** Runs a scenario up to its first close and returns its company with the signed-in user. */
  const openBooks = async (index: number, label: string) => {
    let real!: Client, co!: VatCompany; const stop = new Error('the books are ready');
    await SCENARIOS[index]!.run(h, label, (company, client) => { co = company; real = client; company.as(instead(client, async (send, method, url, body, headers) => { if (routeOf(method, url) === FIRST_CLOSE[index]) throw stop; return send(method, url, body, headers); })); }).catch((e) => { if (e !== stop) throw e; });
    return { co, client: real };
  };

  for (const [index, scenario] of SCENARIOS.entries()) {
    it(`another company and a read-only colleague try every change first, ${scenario.name}`, () => evidence(async () => {
      const tried = new Map<string, number>(), twin = await openBooks(index, `adv-twin${index}`), own = await recordsOf(h, await companyTables(h), twin.co.id, 50);
      // The scenario signs in its user synchronously before its first change, so the intruders are prepared on that first change.
      let client: Promise<Client> | null = null;
      const { co, checkpoints } = await scenario.run(h, `adv-in${index}`, (company, real) => company.as({ req: async (...request: Parameters<Client['req']>) => {
        client ??= (async () => {
          const reader = await h.user(`adv-reader${index}`), views = (await h.q<{ id: string }>("SELECT id FROM capabilities WHERE id LIKE '%.view'")).map((r) => r.id);
          await h.member(company.id, reader.id, views); await reader.client.login();
          return intruded(h, company, real, [
            { name: 'the company manager or finance manager of another company with the same kind of records', client: twin.client, refusals: refused, own },
            { name: 'a colleague who may only view', client: reader.client, refusals: (status) => status === 403 },
          ], tried);
        })();
        return (await client).req(...request);
      } } as unknown as Client));
      for (const checkpoint of checkpoints) await verifyCheckpoint(co, checkpoint);
      const tables = await companyTables(h);
      agree('rows of the other company that refer to a record of this company', [], await foreignReferences(h, tables, twin.co.id, await idsOf(h, tables, co.id)));
      console.log(`[detect] ${tried.size} different changes tried`); expect(tried.size).toBeGreaterThan(10);
    }), DETECT_TIMEOUT);

    it(`every change is sent three times at once, ${scenario.name}`, () => evidence(async () => {
      const tried = new Map<string, number>();
      const { co, checkpoints } = await scenario.run(h, `adv-st${index}`, (company, real) => company.as(storming(real, 3, random(SEED + index), mayRepeat, tried)));
      for (const checkpoint of checkpoints) await verifyCheckpoint(co, checkpoint);
      console.log(`[detect] ${tried.size} different changes sent more than once`); expect(tried.size).toBeGreaterThan(10);
    }), DETECT_TIMEOUT);
  }

  it('no route answers another company about the records of this one', () => evidence(async () => {
    const { co } = await SCENARIOS[1]!.run(h, 'adv-sweep'), next = random(SEED), tables = await companyTables(h), client = other.owner.client, records = await recordsOf(h, tables, co.id, 3);
    const known = await idsOf(h, tables, co.id), before = await snapshot(h, tables, co.id), secret = co.owner.email.split('@')[0]!; let sent = 0;
    for (const route of await routesWithRecords()) for (const url of addresses(route.path, records, next, SCALE > 1 ? 16 : 4)) {
      const operation = `${route.method} ${url} sent by the Full Access user of another company`, r = await client.req(route.method, url, route.method === 'GET' ? undefined : {}); sent++;
      if (r.status >= 500) throw new Finding(operation, 'no server error', `${r.status} ${JSON.stringify(r.json)}`);
      const revealed = (r.text.match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) ?? []).filter((id) => known.has(id) && !url.includes(id));
      if (revealed.length || r.text.includes(secret)) throw new Finding(operation, 'nothing about the company', `${r.status} ${r.text.slice(0, 500)}`);
      if (route.method !== 'GET' && r.status < 300) agree(`${operation}: tables of the company changed by it`, [], changedTables(before, await snapshot(h, tables, co.id)));
    }
    agree('tables of the company changed by the whole sweep', [], changedTables(before, await snapshot(h, tables, co.id)));
    agree('rows of the other company that refer to a record of this company', [], await foreignReferences(h, tables, other.id, known));
    console.log(`[detect] ${sent} requests with the ids of another company`); expect(sent).toBeGreaterThan(500);
  }), DETECT_TIMEOUT);

  // The books are left open and full of posted records, then every route is called on them by their own user in an order nobody planned: a refusal is fine, a server error never is.
  it.each([0, 1])('no route ends in a server error for the user of the company (scenario %i)', (index) => evidence(async () => {
    const { co, client: real } = await openBooks(index, `adv-own${index}`);
    const next = random(SEED + index), records = await recordsOf(h, await companyTables(h), co.id, 12), broken = new Map<string, string>(); let sent = 0;
    for (const route of (await routesWithRecords()).filter((r) => !OWN_ACCESS.test(r.path))) for (const url of addresses(route.path, records, next, SCALE > 1 ? 12 : 2)) for (const body of route.method === 'GET' ? [undefined] : [{}, { reason: 'check' }, { version: 1 }, { version: 1, reason: 'check' }]) {
      const r = await real.req(route.method, url, body); sent++;
      if (r.status >= 500 && !KNOWN_SERVER_ERRORS.includes(`${route.method} ${route.path}`)) broken.set(`${route.method} ${route.path}`, `${route.method} ${url}, body ${JSON.stringify(body)}`);
    }
    if (broken.size) throw new Finding([...broken.values()].join('\n           '), 'success or a refusal (4xx) for each', 'server error 5xx');
    console.log(`[detect] ${sent} requests on posted records`); expect(sent).toBeGreaterThan(500);
  }), DETECT_TIMEOUT);
});
