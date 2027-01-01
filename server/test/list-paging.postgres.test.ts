import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, LedgerCompany, ok } from './helpers/ledger-company';

const databaseUrl = process.env['DATABASE_URL'];
type Row = Record<string, any>;

/** Every page of a list, in order, as the screen would read them. */
async function everyPage(co: LedgerCompany, url: string, name: string, filters: string, size = 7) {
  const rows: Row[] = []; let last: Row = {};
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    last = ok(await co.req('GET', `${url}?${filters}${filters && '&'}page=${page}&page_size=${size}`), 200);
    expect(last.paging.page).toBe(page);
    expect(last[name].length).toBeLessThanOrEqual(size);
    rows.push(...last[name]); pages = last.paging.pages;
  }
  expect(last.paging.total).toBe(rows.length);
  return { rows, last };
}
const ids = (rows: Row[]) => rows.map((r) => r.id ?? `${r.source_type}:${r.source_id}`);
const total = (rows: Row[], name: string) => rows.reduce((t, r) => t + Math.round(Number(r[name]) * 100), 0) / 100;

describe.skipIf(!databaseUrl)('server-side paging of the long lists (G-23)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>, co: LedgerCompany, other: LedgerCompany;
  beforeAll(async () => {
    h = await startHarness(databaseUrl!);
    for (const label of ['paging', 'paging-other']) {
      const c = await ledgerCompany(h, label);
      const day = (n: number) => `2026-0${1 + (n % 6)}-${String(1 + (n % 27)).padStart(2, '0')}`;
      const count = label === 'paging' ? 33 : 4;
      for (let n = 0; n < count; n += 1) {
        const tx = await c.bankTx(day(n), `${n % 2 ? '-' : ''}${100 + n}.50`);
        await h.q("UPDATE bank_transactions SET description=$2,bank_reference=$3 WHERE id=$1", [tx, n % 3 ? `Transfer ${n}` : `100% Cash_${n}`, `REF-${n}`]);
        const doc = await c.document(n % 2 ? 'sale' : 'expense', `${200 + n}.00`, day(n), n % 2 ? c.customer : c.supplier);
        if (n % 5 === 0) await h.q("UPDATE documents SET document_date=NULL,status='uploaded' WHERE id=$1", [doc]);
        if (n % 5 === 1) await h.q("UPDATE documents SET status='rejected',review_note='Wrong total' WHERE id=$1", [doc]);
        const ob = (await h.q<{ id: string }>(`INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,due_on,verification_status,source_type,source_note,created_by_user_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,'manual',$8,$9) RETURNING id`, [c.id, n % 2 ? 'receivable' : 'payable', n % 2 ? c.customer : c.supplier, 100 + n, day(n), n % 4 ? `2026-${String(7 + (n % 6)).padStart(2, '0')}-15` : null, n % 3 ? 'confirmed' : 'unconfirmed', `Note ${n}`, c.owner.id]))[0]!.id;
        if (n % 7 === 0) await h.q("INSERT INTO obligation_settlements(company_id,obligation_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,$4,$5)", [c.id, ob, await c.bankTx(day(n), `${n % 2 ? '' : '-'}${n % 14 ? 40 : 100 + n}`), n % 14 ? 40 : 100 + n, c.owner.id]);
        ok(await c.req('POST', '/journals', { fiscal_year_id: c.fy, accounting_date: day(n), description: n % 2 ? `Rent ${n}` : `Salary ${n}`, reference: `J-${n}` }));
      }
      if (label === 'paging') co = c; else other = c;
    }
  }, 120_000);
  afterAll(async () => { await h?.close(); });

  it('reads documents page by page: same rows and order as the filtered whole list, with the whole company in the counts', async () => {
    const whole = ok(await co.req('GET', '/documents'), 200).documents as Row[];
    const sorted = [...whole].sort((a, b) => a.document_date === b.document_date ? b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id) : !a.document_date ? 1 : !b.document_date ? -1 : b.document_date.localeCompare(a.document_date));
    const all = await everyPage(co, '/documents', 'documents', '');
    expect(ids(all.rows)).toEqual(ids(sorted));
    expect(all.rows[0]).toEqual(sorted[0]);
    expect(all.last.counts).toEqual({ all: 33, uploaded: 7, needs_review: 0, approved: whole.filter((d) => d.status === 'approved').length, issues: 7 });
    expect(all.last.type_counts.sale + all.last.type_counts.expense).toBe(33);
    const issues = await everyPage(co, '/documents', 'documents', 'bucket=issues&search=WRONG');
    expect(ids(issues.rows).sort()).toEqual(ids(whole.filter((d) => d.status === 'rejected')).sort());
    expect(issues.last.counts.all).toBe(33);
    const dated = await everyPage(co, '/documents', 'documents', `type=sale&counterparty=${co.customer}&from=2026-02-01&to=2026-03-31`);
    expect(ids(dated.rows).sort()).toEqual(ids(whole.filter((d) => d.document_type === 'sale' && d.document_date >= '2026-02-01' && d.document_date <= '2026-03-31')).sort());
    // A party that does not exist, or is not an id, filters nothing, as on the screen.
    for (const party of [other.customer, 'x']) expect((await everyPage(co, '/documents', 'documents', `counterparty=${party}`)).rows).toHaveLength(33);
  });

  it('reads bank transactions page by page, and matches the search text literally', async () => {
    const whole = ok(await co.req('GET', '/bank-transactions'), 200).transactions as Row[];
    const all = await everyPage(co, '/bank-transactions', 'transactions', '');
    expect(ids(all.rows)).toEqual(ids(whole));
    expect(all.rows[3]).toEqual(whole[3]);
    expect(Object.values(all.last.counts as Record<string, number>).reduce((a, b) => a + b)).toBe(whole.length);
    expect((await everyPage(co, '/bank-transactions', 'transactions', 'search=100%25%20cash_')).rows).toHaveLength(11);
    expect((await everyPage(co, '/bank-transactions', 'transactions', 'search=%25')).rows).toHaveLength(11);
    const priced = await everyPage(co, '/bank-transactions', 'transactions', 'amount_min=-110&amount_max=-40.00&from=2026-01-01&to=2026-04-30');
    expect(ids(priced.rows)).toEqual(ids(whole.filter((x) => Number(x.amount) >= -110 && Number(x.amount) <= -40 && x.transaction_date.slice(0, 10) <= '2026-04-30')));
    expect(priced.rows.length).toBeGreaterThan(0);
  });

  it('reads obligations page by page with totals of every matching one', async () => {
    const whole = ok(await co.req('GET', '/obligations'), 200).obligations as Row[];
    const check = async (filters: string, keep: (o: Row) => boolean) => {
      const { rows, last } = await everyPage(co, '/obligations', 'obligations', filters), expected = whole.filter(keep);
      expect(rows).toEqual(expected);
      expect([last.totals.original, last.totals.settled, last.totals.remaining].map(Number)).toEqual(['original_amount', 'settled_amount', 'remaining_amount'].map((x) => total(expected, x)));
      const overdue = expected.filter((o) => o.is_overdue);
      expect([Number(last.totals.overdue), last.totals.overdue_count]).toEqual([total(overdue, 'remaining_amount'), overdue.length]);
      for (const [name, direction] of [['open_receivables', 'receivable'], ['open_payables', 'payable']] as const) expect(Number(last.totals[name])).toBe(total(expected.filter((o) => o.direction === direction && o.verification_status === 'confirmed'), 'remaining_amount'));
      expect(last.register_total).toBe(33);
      return expected.length;
    };
    expect(await check('', () => true)).toBe(33);
    for (const state of ['open', 'partial', 'settled']) expect(await check(`state=${state}`, (o) => o.state === state)).toBeGreaterThan(0);
    await check('overdue=1', (o) => o.is_overdue);
    await check('direction=payable&confirmation=confirmed&scope_from=2026-02-01&scope_to=2026-05-31', (o) => o.direction === 'payable' && o.verification_status === 'confirmed' && o.recognized_on >= '2026-02-01' && o.recognized_on <= '2026-05-31');
    await check('due_from=2026-08-01&due_to=2026-10-31&source=non_document&labor=ordinary', (o) => o.due_on >= '2026-08-01' && o.due_on <= '2026-10-31');
    await check('source=document', () => false);
    await check('search=note%203', (o) => o.source_note.startsWith('Note 3'));
  });

  it('reads journals and waiting sources page by page', async () => {
    const whole = ok(await co.req('GET', '/journals'), 200).journals as Row[];
    const all = await everyPage(co, '/journals', 'journals', '');
    expect(new Set(ids(all.rows))).toEqual(new Set(ids(whole)));
    expect(all.rows.map((j) => j.accounting_date)).toEqual(whole.map((j) => j.accounting_date));
    const rent = await everyPage(co, '/journals', 'journals', 'search=rent&status=draft&entry_type=standard&from=2026-01-01&to=2026-03-31');
    expect(ids(rent.rows).sort()).toEqual(ids(whole.filter((j) => j.description.startsWith('Rent') && j.accounting_date <= '2026-03-31')).sort());
    expect(rent.last.register_total).toBe(whole.length);
    const sources = ok(await co.req('GET', '/accounting/operational-sources'), 200).sources as Row[];
    expect(sources.length).toBeGreaterThan(7);
    expect(ids((await everyPage(co, '/accounting/operational-sources', 'sources', '')).rows)).toEqual(ids(sources));
    const settled = await everyPage(co, '/accounting/operational-sources', 'sources', 'search=zzz&search_types=obligation_settlement');
    expect(ids(settled.rows)).toEqual(ids(sources.filter((s) => s.source_type === 'obligation_settlement')));
  });

  it('answers the last page for a page past the end, and brings the open record with any page', async () => {
    for (const [url, name] of [['/documents', 'documents'], ['/bank-transactions', 'transactions'], ['/journals', 'journals'], ['/obligations', 'obligations']] as const) {
      const past = ok(await co.req('GET', `${url}?page=999&page_size=10`), 200);
      expect(past.paging.page).toBe(past.paging.pages);
      const last = past[name].at(-1);
      const first = ok(await co.req('GET', `${url}?page=1&page_size=10&include=${last.id}`), 200);
      expect(ids(first[name])).not.toContain(last.id);
      expect(first.included).toEqual(last);
      // Never a record of another company.
      const foreign = ok(await other.req('GET', `${url}?page=1&include=${last.id}`), 200);
      expect(foreign.included).toBeNull();
      expect(ids(foreign[name])).not.toContain(last.id);
      expect(foreign.paging.total).toBeLessThan(10);
    }
  });

  it('refuses a malformed question with 400 and keeps the unpaged answer as it was', async () => {
    for (const bad of ['/documents?page=0', '/documents?page=1&page_size=201', '/documents?page=1&status=paid', '/documents?page=1&from=2026-02-30', '/bank-transactions?page=1&amount_min=1e5', '/journals?page=x', '/journals?page=1&include=1', '/obligations?page=1&state=old', '/accounting/operational-sources?page=1&to=tomorrow']) {
      const r = await co.req('GET', bad);
      expect([bad, r.status, r.json?.code]).toEqual([bad, 400, 'LIST_QUERY_INVALID']);
    }
    expect(Object.keys(ok(await co.req('GET', '/journals'), 200))).toEqual(['journals']);
    expect(Object.keys(ok(await co.req('GET', '/bank-transactions'), 200))).toEqual(['transactions']);
    expect(Object.keys(ok(await co.req('GET', '/obligations'), 200)).sort()).toEqual(['eligible_documents', 'obligations', 'summary']);
  });
});
