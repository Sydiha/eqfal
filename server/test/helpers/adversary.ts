import { agree, Finding } from './detect';
import type { startHarness } from './http-pg';
import type { Reply, VatCompany } from './vat-company';

/**
 * Clients that take the place of the signed-in user of a scenario (`prepare` of helpers/scenarios.ts) and attack every change the scenario makes, at the moment when the
 * real request is about to succeed: another company or a read-only colleague sends it first (`intruded`), or it is sent several times at once (`storming`).
 */
type Harness = Awaited<ReturnType<typeof startHarness>>;
export type Client = Parameters<VatCompany['as']>[0];
type Send = Client['req'];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** "POST /invoices/:id/approve" */
export const routeOf = (method: string, url: string) => `${method} ${url.split('?')[0]!.replace(UUID, ':id')}`;
/** A stand-in for `client`: reads pass through, every change goes to `change`. */
export const instead = (client: Client, change: (send: Send, ...request: Parameters<Send>) => Promise<Reply>): Client => {
  const send: Send = (...request) => client.req(...request);
  return { req: (...request: Parameters<Send>) => (request[0] === 'GET' ? send(...request) : change(send, ...request)) } as unknown as Client;
};

/** Every table that carries company_id, except the append-only trail of refused and allowed actions. */
export async function companyTables(h: Harness): Promise<string[]> {
  return (await h.q<{ t: string }>(`SELECT c.table_name t FROM information_schema.columns c JOIN information_schema.tables x USING(table_schema,table_name)
    WHERE c.table_schema='public' AND c.column_name='company_id' AND x.table_type='BASE TABLE' AND c.table_name<>'audit_log' ORDER BY 1`)).map((r) => r.t);
}
/** One fingerprint per table over every row of the company. */
export async function snapshot(h: Harness, tables: string[], company: string): Promise<Record<string, string>> {
  const rows = await h.q<{ t: string; f: string }>(tables.map((t) => `SELECT '${t}' t, md5(COALESCE(string_agg(x::text,'|' ORDER BY x::text),'')) f FROM "${t}" x WHERE company_id=$1`).join(' UNION ALL '), [company]);
  return Object.fromEntries(rows.map((r) => [r.t, r.f]));
}
export const changedTables = (before: Record<string, string>, after: Record<string, string>) => Object.keys(before).filter((t) => before[t] !== after[t]);
/** Ids of the company's own records. */
export async function idsOf(h: Harness, tables: string[], company: string): Promise<Set<string>> {
  const withId = new Set((await h.q<{ t: string }>("SELECT table_name t FROM information_schema.columns WHERE table_schema='public' AND column_name='id' AND data_type='uuid'")).map((r) => r.t));
  return new Set((await h.q<{ id: string }>(tables.filter((t) => withId.has(t)).map((t) => `SELECT id::text id FROM "${t}" WHERE company_id=$1`).join(' UNION ALL '), [company])).map((r) => r.id));
}
/** Rows of `company` that mention a record of somebody else. */
export async function foreignReferences(h: Harness, tables: string[], company: string, foreign: Set<string>): Promise<string[]> {
  const rows = await h.q<{ t: string; x: string }>(tables.map((t) => `SELECT '${t}' t, x::text x FROM "${t}" x WHERE company_id=$1`).join(' UNION ALL '), [company]);
  return rows.filter((r) => (r.x.match(UUID) ?? []).some((id) => foreign.has(id))).map((r) => `${r.t}: ${r.x}`);
}

export interface Intruder {
  name: string; client: Client; /** Statuses that count as a refusal. */ refusals: (status: number) => boolean;
  /** Set for a user of another company: its own records. A request that names nothing of the attacked company is then an ordinary one, and each request is also sent with all but one id replaced by own ones. */
  own?: Array<{ t: string; id: string }>;
}
/** Id of every record of the company with its table. */
const tablesById = async (h: Harness, tables: string[], company: string) => new Map((await recordsOf(h, tables, company, 100_000)).map((r) => [r.id, r.t]));
/** Before each change, every intruder sends the same request. It must not change the company, reveal one of its records, or end in a server error. */
export async function intruded(h: Harness, co: VatCompany, client: Client, intruders: Intruder[], tried: Map<string, number>): Promise<Client> {
  const tables = await companyTables(h);
  return instead(client, async (send, method, url, body, headers) => {
    const before = await snapshot(h, tables, co.id), known = await tablesById(h, tables, co.id), text = JSON.stringify([url, body ?? null]), route = routeOf(method, url);
    const named = [...new Set(text.match(UUID) ?? [])].filter((id) => known.has(id));
    for (const { name, client: intruder, refusals, own } of intruders) {
      const mine = (id: string) => own?.find((r) => r.t === known.get(id))?.id ?? id;
      const requests = [text, ...(own && named.length > 1 ? named.map((kept) => text.replace(UUID, (id) => (id === kept || !known.has(id) ? id : mine(id)))) : [])];
      for (const request of new Set(requests)) {
        const [path, payload] = JSON.parse(request) as [string, unknown], r = await intruder.req(method, path, payload ?? undefined, headers), operation = `${method} ${path} sent by ${name}, body ${JSON.stringify(payload)}`;
        tried.set(route, (tried.get(route) ?? 0) + 1);
        if (!refusals(r.status) && !(own && !named.length && r.status < 300)) throw new Finding(operation, 'refused', `${r.status} ${JSON.stringify(r.json)}`);
        agree(`${operation}: tables of the company changed by it`, [], changedTables(before, await snapshot(h, tables, co.id)));
        agree(`${operation}: records of the company revealed by the answer`, [], [...new Set(JSON.stringify(r.json ?? '').match(UUID) ?? [])].filter((id) => known.has(id) && !request.includes(id)));
      }
    }
    return send(method, url, body, headers);
  });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Small repeatable generator (mulberry32) for delays. */
export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** Starts the calls together, each after its own small delay. */
export const together = <T>(next: () => number, calls: Array<() => Promise<T>>): Promise<T[]> => Promise.all(calls.map(async (call) => { await wait(Math.floor(next() * 12)); return call(); }));
/** The record an answer is about: `{ id }` or `{ journal: { id } }`. Without one, the whole answer. */
const recordOf = ({ json }: Reply): string => json?.id ?? Object.values(json ?? {}).map((v: any) => v?.id).find(Boolean) ?? JSON.stringify(json);

/** Sends every change `copies` times at once. A creation may succeed once only, unless `repeatable` accepts it or every success is an answer about the same record. */
export const storming = (client: Client, copies: number, next: () => number, repeatable: (route: string, body: any) => boolean, tried: Map<string, number>): Client => instead(client, async (send, method, url, body, headers) => {
  const route = routeOf(method, url), once = method === 'POST' && !repeatable(route, body);
  if (method === 'POST' && !once) return send(method, url, body, headers);
  tried.set(route, (tried.get(route) ?? 0) + 1);
  const replies = await together(next, Array.from({ length: copies }, () => () => send(method, url, body, headers))), operation = `${method} ${url} sent ${copies} times at once, body ${JSON.stringify(body ?? null)}`;
  const won = replies.filter((r) => r.status < 300), broken = replies.filter((r) => r.status >= 500);
  if (broken.length) throw new Finding(operation, 'success or a refusal (4xx) for each', replies.map((r) => `${r.status} ${JSON.stringify(r.json)}`));
  if (once && won.length > 1 && new Set(won.map(recordOf)).size > 1) throw new Finding(operation, 'accepted once', `accepted ${won.length} times: ${won.map((r) => JSON.stringify(r.json)).join(' and ')}`);
  return won.sort((a, b) => b.status - a.status)[0] ?? replies[0]!; // 201 (made it) before 200 (it is already there)
});

/** Up to `perTable` records of the company from every table, oldest first (ids are random, the order of work is not): what the addresses below are filled with. */
export async function recordsOf(h: Harness, tables: string[], company: string, perTable: number): Promise<Array<{ t: string; id: string }>> {
  const withId = (await h.q<{ t: string }>("SELECT table_name t FROM information_schema.columns WHERE table_schema='public' AND column_name='id' AND data_type='uuid'")).map((r) => r.t);
  return h.q<{ t: string; id: string }>(tables.filter((t) => withId.includes(t)).map((t) => `(SELECT '${t}' t, id::text id FROM "${t}" WHERE company_id=$1 ORDER BY ctid LIMIT ${perTable})`).join(' UNION ALL '), [company]);
}
/** Addresses of a route filled with real records: for each parameter mostly those whose table looks like the part of the path before it, in an order that follows the seed. */
export function addresses(path: string, records: Array<{ t: string; id: string }>, next: () => number, limit: number): string[] {
  const parts = path.replace(/^\/api/, '').split('/'), stem = (w: string) => w.replace(/(ies|es|s|y)$/, '');
  const choices = parts.map((part, i) => {
    if (!part.startsWith(':')) return null;
    const words = [...(parts[i - 1] ?? '').split('-'), ...part.slice(1).replace(/Id$/, '').split(/(?=[A-Z])/)].map((w) => stem(w.toLowerCase())).filter((w) => w.length > 3);
    return records.map((r) => ({ id: r.id, rank: words.filter((w) => r.t.includes(w)).length * 2 - r.t.split('_').length * 0.1 + next() })).sort((a, b) => b.rank - a.rank).map((r) => r.id);
  });
  const out = new Set<string>();
  for (let i = 0; i < limit * 3 && out.size < limit; i++) out.add(parts.map((part, k) => { const c = choices[k]; return c ? c[i < 1 ? 0 : Math.floor(next() * next() * c.length)]! : part; }).join('/'));
  return [...out];
}
