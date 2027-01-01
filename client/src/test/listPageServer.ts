import { sourceTypeLabel } from '../labels/generatedText';
import { moneyToMinorUnits } from '../money-format';

/**
 * Stands in for the server's paging in screen tests. A test keeps describing its whole list (`{ documents: [...] }`); this filters, orders, counts and cuts it the way the server does
 * (the server's own rules are proven in `server/test/list-paging.postgres.test.ts`). Asking again for the page on screen reads the list again; another filter or page uses the list already read.
 */
type Row = Record<string, any>;
type Params = Record<string, string>;
const has = (needle: string | undefined, values: unknown[]) => !needle || values.some((v) => String(v ?? '').toLowerCase().includes(needle.toLowerCase()));
const between = (value: string | null | undefined, from?: string, to?: string) => (!from || (!!value && value.slice(0, 10) >= from)) && (!to || (!!value && value.slice(0, 10) <= to));
const cents = (value: unknown) => moneyToMinorUnits(String(value ?? '0')) ?? 0n;
const sum = (rows: Row[], name: string) => { const v = rows.reduce((total, r) => total + cents(r[name]), 0n), a = String(v < 0n ? -v : v).padStart(3, '0'); return `${v < 0n ? '-' : ''}${a.slice(0, -2)}.${a.slice(-2)}`; };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date());
const bucket = (status: string) => ['uploaded', 'needs_review', 'approved'].includes(status) ? status : 'issues';
const by = (...keys: Array<[string, 1 | -1]>) => (a: Row, b: Row) => { for (const [k, way] of keys) { const x = a[k] ?? '', y = b[k] ?? ''; if (x !== y) return !x ? 1 : !y ? -1 : (x < y ? -1 : 1) * way; } return 0; };

const lists: Record<string, { name: string; rows: (body: Row, q: Params) => Row[]; more: (body: Row, matched: Row[]) => Row; alwaysInclude?: boolean }> = {
  '/api/documents': {
    name: 'documents',
    rows: (body, q) => (body.documents as Row[]).filter((d) => has(q.search, [d.original_filename, d.reference_number, d.relational_counterparty_name ?? d.counterparty_name, d.intake_note, d.review_note])
      && (!q.bucket || bucket(d.status) === q.bucket) && (!q.status || d.status === q.status) && (!q.type || d.document_type === q.type) && (!q.id || d.id === q.id)
      && (!q.counterparty || !(body.counterparties ?? []).some((c: Row) => c.id === q.counterparty) || d.counterparty_id === q.counterparty) && between(d.document_date, q.from, q.to))
      .sort(by(['document_date', -1], ['created_at', -1], ['id', 1])),
    more: (body) => {
      const counts: Record<string, number> = { all: body.documents.length, uploaded: 0, needs_review: 0, approved: 0, issues: 0 }, type_counts: Record<string, number> = { purchase: 0, expense: 0, sale: 0, other: 0 };
      for (const d of body.documents as Row[]) { counts[bucket(d.status)]! += 1; if (d.document_type) type_counts[d.document_type]! += 1; }
      return { counts, type_counts, counterparties: body.counterparties };
    },
  },
  '/api/bank-transactions': {
    name: 'transactions',
    rows: (body, q) => (body.transactions as Row[]).filter((t) => has(q.search, [t.description, t.bank_reference, t.amount, `${Number(t.amount).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${t.currency_code}`, t.running_balance])
      && (!q.reconciliation || t.reconciliation_status === q.reconciliation) && between(t.transaction_date, q.from, q.to)
      && (!q.amount_min || cents(t.amount) >= cents(q.amount_min)) && (!q.amount_max || cents(t.amount) <= cents(q.amount_max))).sort(by(['transaction_date', -1])),
    more: (body) => { const counts: Record<string, number> = { unmatched: 0, matched: 0, reconciled: 0 }; for (const t of body.transactions as Row[]) counts[t.reconciliation_status]! += 1; return { counts }; },
  },
  '/api/journals': {
    name: 'journals', alwaysInclude: true,
    rows: (body, q) => (body.journals as Row[]).filter((j) => has(q.search, [j.description, j.reference, j.id, j.entry_type]) && (!q.status || j.status === q.status) && (!q.entry_type || j.entry_type === q.entry_type) && between(j.accounting_date, q.from, q.to)),
    more: (body) => ({ register_total: body.journals.length }),
  },
  '/api/accounting/operational-sources': {
    name: 'sources',
    rows: (body, q) => (body.sources as Row[]).filter((s) => (has(q.search, [s.description, s.reference, s.source_type, sourceTypeLabel(s.source_type, 'en'), s.source_id, s.amount]) || (q.search_types ?? '').split(',').includes(s.source_type))
      && (!q.type || !body.sources.some((x: Row) => x.source_type === q.type) || s.source_type === q.type) && between(s.accounting_date, q.from, q.to)
      && (!q.amount_min || Number(s.amount) >= Number(q.amount_min)) && (!q.amount_max || Number(s.amount) <= Number(q.amount_max))),
    more: (body) => ({ types: [...new Set((body.sources as Row[]).map((s) => s.source_type))].sort(), register_total: body.sources.length }),
  },
  '/api/obligations': {
    name: 'obligations', alwaysInclude: true,
    rows: (body, q) => (body.obligations as Row[]).filter((o) => has(q.search, [o.counterparty_name, o.id, o.document_id, o.original_filename, o.source_note, o.source_type])
      && (!q.direction || o.direction === q.direction) && (!q.state || o.state === q.state) && (!q.confirmation || o.verification_status === q.confirmation)
      && (!q.overdue || (o.is_overdue && o.due_on && cents(o.remaining_amount) > 0n && o.state !== 'settled' && !o.is_cancelled))
      && between(o.due_on, q.due_from, q.due_to) && between(o.recognized_on, q.recognized_from, q.recognized_to) && between(o.recognized_on, q.scope_from, q.scope_to)
      && (!q.source || (o.source_type === 'document') === (q.source === 'document')) && (!q.counterparty || !body.obligations.some((x: Row) => x.counterparty_id === q.counterparty) || o.counterparty_id === q.counterparty)
      && (!q.labor || (q.labor === 'labor' ? !!o.counterparty_labor_relationship : q.labor === 'ordinary' ? !o.counterparty_labor_relationship : o.counterparty_labor_relationship === q.labor))),
    more: (body, matched) => {
      const live = matched.filter((o) => !o.is_cancelled), unpaid = live.filter((o) => o.state !== 'settled' && o.due_on && cents(o.remaining_amount) > 0n), now = today();
      const open = (direction: string) => sum(live.filter((o) => o.direction === direction && o.verification_status === 'confirmed'), 'remaining_amount');
      const overdue = unpaid.filter((o) => o.is_overdue), due = unpaid.filter((o) => o.due_on === now);
      return {
        eligible_documents: body.eligible_documents ?? [], register_total: body.obligations.length,
        totals: {
          original: sum(matched, 'original_amount'), settled: sum(matched, 'settled_amount'), remaining: sum(matched, 'remaining_amount'), open_receivables: open('receivable'), open_payables: open('payable'),
          due_today: sum(due, 'remaining_amount'), due_today_count: due.length, overdue: sum(overdue, 'remaining_amount'), overdue_count: overdue.length,
          collected_receivable: sum(live.filter((o) => o.direction === 'receivable'), 'settled_amount'), collected_payable: sum(live.filter((o) => o.direction === 'payable'), 'settled_amount'),
          not_due: sum(unpaid.filter((o) => o.due_on > now), 'remaining_amount'),
        },
      };
    },
  },
};

const read = new WeakMap<object, Map<string, { shown: Record<string, string>; body: Row }>>();

export async function listPageFromWholeList(url: string, query: string): Promise<Response> {
  const list = lists[url];
  if (!list) throw new Error(`No list for ${url}`);
  const q = Object.fromEntries(new URLSearchParams(query)) as Params, size = Number(q.page_size), { include, ...asked } = q, key = JSON.stringify(asked);
  const source = globalThis.fetch as unknown as object, known = read.get(source) ?? new Map<string, { shown: Record<string, string>; body: Row }>();
  read.set(source, known);
  let held = known.get(url);
  if (!held || held.shown[size] === key) {
    const response = await globalThis.fetch(url, { credentials: 'same-origin' });
    if (!response.ok) return response;
    held = { shown: {}, body: await response.json() as Row };
    known.set(url, held);
  }
  held.shown[size] = key;
  const body = { [list.name]: [], ...held.body }, rows = list.rows(body, q), pages = Math.max(1, Math.ceil(rows.length / size)), page = Math.min(Number(q.page), pages);
  const included = include ? (list.alwaysInclude ? body[list.name] as Row[] : rows).find((r) => r.id === include) ?? null : null;
  return new Response(JSON.stringify({ [list.name]: rows.slice((page - 1) * size, page * size), included, paging: { page, page_size: size, pages, total: rows.length }, ...list.more(body, rows) }), { status: 200 });
}
