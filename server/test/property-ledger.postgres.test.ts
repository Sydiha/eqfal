import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agree, detect, DETECT_TIMEOUT } from './helpers/detect';
import { Books, compareReports, sar, vat15, type Key, type OpenItem } from './helpers/expected-books';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany, type LedgerLine, type Reply, type VatCompany } from './helpers/vat-company';

// Random sequences of real operations on one company. Independent books (helpers/expected-books.ts) decide which operation must be accepted and what every report must show
// afterwards. A refused operation must leave nothing behind, and no operation may answer with a server error. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

const MANUAL = ['capital', 'retained', 'revenue', 'expense', 'equipment'] as const;
// Most operations fall in the same few months, so that they meet each other and a closed month.
const day = fc.oneof({ weight: 5, arbitrary: fc.integer({ min: 0, max: 119 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 364 }) });
const month = fc.oneof({ weight: 5, arbitrary: fc.integer({ min: 1, max: 4 }) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 12 }) });
const amount = fc.oneof(fc.bigInt({ min: 1n, max: 500n }), fc.bigInt({ min: 1n, max: 9_999_999n }), fc.bigInt({ min: 1n, max: 9_999_999_999_999n }));
const index = fc.nat({ max: 50 });
const operation = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant('manual' as const), day, lines: fc.array(fc.tuple(fc.constantFrom(...MANUAL), fc.constantFrom(...MANUAL), amount), { minLength: 1, maxLength: 4 }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('unbalanced' as const), day, amount, off: fc.bigInt({ min: 1n, max: 3n }) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('reverse' as const), pick: index, day }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant('document' as const), side: fc.constantFrom<OpenItem['side']>('receivable', 'payable'), day, net: amount.filter((n) => n >= 4n) }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant('settle' as const), pick: index, after: fc.nat({ max: 60 }), part: fc.constantFrom<'all' | 'half' | 'over'>('all', 'half', 'over') }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('correct' as const), pick: index, to: index }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('close' as const), month }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('reopen' as const), month }) },
);
type Operation = typeof operation extends fc.Arbitrary<infer T> ? T : never;
const dateOf = (n: number) => new Date(Date.UTC(2025, 0, 1 + n)).toISOString().slice(0, 10);
const lastDay = (month: number) => new Date(Date.UTC(2025, month, 0)).toISOString().slice(0, 10);

describeDatabase('random accounting sequences against independent books (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let label = 0;
  const seen = new Map<string, number>();
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  async function run(operations: Operation[]): Promise<void> {
    const co = await vatCompany(h, `prop${++label}`, { liveFrom: '2024-01-01' }), { a } = co, books = new Books(), closed = new Set<string>();
    await h.q(`UPDATE accounts SET cash_flow_category=CASE WHEN id=$2 THEN 'investing' WHEN id=ANY($3::uuid[]) THEN 'financing' ELSE 'operating' END WHERE company_id=$1`, [co.id, a.equipment, [a.capital, a.retained]]);
    const manual: Array<{ id: string; date: string; lines: Array<[Key, bigint]>; reversed: boolean }> = [], documents: Array<{ id: string; item: OpenItem }> = [];
    const payments: Array<{ document: (typeof documents)[number]; bank: string; bankDate: string; date: string; amount: bigint; journal: string }> = [];
    const left = (item: OpenItem) => item.total - item.paid.reduce((sum, p) => sum + p.amount, 0n);
    /** The same day, or the first day of the next open month; null when the rest of the year is closed. */
    const openFrom = (date: string) => { for (let d = date; d <= '2025-12-31'; d = new Date(Date.UTC(2025, Number(d.slice(5, 7)), 1)).toISOString().slice(0, 10)) if (isOpen(d)) return d; return null; };
    const isOpen = (date: string) => !closed.has(date.slice(0, 7));
    const line = ([key, value]: [Key, bigint]): LedgerLine => value > 0n ? [a[key], sar(value), '0'] : [a[key], '0', sar(-value)];
    const fingerprint = async () => (await h.q<{ f: string }>(`SELECT md5(COALESCE(string_agg(x,'|' ORDER BY x),'')) f FROM (
      SELECT j::text x FROM journal_entries j WHERE company_id=$1 AND status='posted' UNION ALL SELECT l::text FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE l.company_id=$1 AND j.status='posted'
      UNION ALL SELECT s::text FROM document_settlements s WHERE company_id=$1) t`, [co.id]))[0]!.f;
    /** The answer must be a success exactly when `allowed`; a refusal is a 4xx and changes neither posted entries nor settlements. */
    const attempt = async (name: string, allowed: boolean, call: () => Promise<Reply>): Promise<Reply | null> => {
      const before = allowed ? '' : await fingerprint(), r = await call(), outcome = r.status < 300 ? 'accepted' : r.status < 500 ? 'refused' : `server error ${r.status}`;
      const wanted = allowed ? 'accepted' : 'refused';
      const kind = `${name.replace(/^step \d+, /, '').split(' ')[0]} ${wanted}`; seen.set(kind, (seen.get(kind) ?? 0) + 1);
      agree(name, wanted, outcome === wanted ? outcome : `${outcome}: ${JSON.stringify(r.json)}`);
      if (!allowed) {
        agree(`${name}: posted entries and settlements after the refusal`, before, await fingerprint());
        // A refused entry stays as a draft, and a draft rightly stops the month close; the person would delete it.
        for (const { id } of await h.q<{ id: string }>("SELECT id FROM journal_entries WHERE company_id=$1 AND status='draft'", [co.id])) ok(await co.req('DELETE', `/journals/${id}`), 200);
      }
      return allowed ? r : null;
    };

    /** Matches the bank row, settles the document and posts the entry. `date` is the day the entry must take. */
    const pay = async (at: string, document: (typeof documents)[number], bank: string, bankDate: string, date: string, value: bigint, allowed: boolean) => {
      const { item } = document, sale = item.side === 'receivable';
      ok(await co.req('POST', `/bank-transactions/${bank}/match`, { document_id: document.id }));
      const r = await attempt(`${at}settle ${sar(value)} on ${bankDate} of a ${item.side} with ${sar(left(item))} open`, allowed, () => co.req('POST', `/documents/${document.id}/settlements`, { bank_transaction_id: bank, amount: sar(value) }));
      if (!r) { await h.q('DELETE FROM bank_transaction_matches WHERE bank_transaction_id=$1', [bank]); await h.q('DELETE FROM bank_transactions WHERE id=$1', [bank]); return; }
      const entry: Array<[Key, bigint]> = sale ? [['bank', value], ['ar', -value]] : [['ap', value], ['bank', -value]];
      const posted = await attempt(`${at}post the settlement of ${sar(value)} on ${date}`, true, () => co.tryJournal(date, entry.map(line), { source_type: 'document_settlement', source_id: (r.json.settlement ?? r.json).id }));
      item.paid.push({ date, amount: value }); books.post(date, entry); payments.push({ document, bank, bankDate, date, amount: value, journal: (posted as unknown as { id: string }).id });
    };
    for (const [step, o] of operations.entries()) {
      const at = `step ${step + 1}, `;
      if (o.op === 'manual') {
        const date = dateOf(o.day), net = new Map<Key, bigint>(), lines: Array<[Key, bigint]> = o.lines.flatMap(([debit, credit, value]) => [[debit, value], [credit, -value]] as Array<[Key, bigint]>);
        for (const [k, v] of lines) net.set(k, (net.get(k) ?? 0n) + v);
        const r = await attempt(`${at}post a manual entry on ${date}`, isOpen(date), () => co.tryJournal(date, lines.map(line)).catch((e: Error) => ({ status: 409, json: e.message })));
        if (r) { manual.push({ id: (r as unknown as { id: string }).id, date, lines, reversed: false }); books.post(date, lines); }
      } else if (o.op === 'unbalanced') {
        const date = dateOf(o.day);
        await attempt(`${at}post an entry that is off by ${sar(o.off)} on ${date}`, false, () => co.tryJournal(date, [[a.expense, sar(o.amount + o.off), '0'], [a.capital, '0', sar(o.amount)]]).catch((e: Error) => ({ status: 400, json: e.message })));
      } else if (o.op === 'reverse') {
        const target = manual[o.pick % (manual.length || 1)]; if (!target) continue;
        const date = dateOf(o.day), allowed = !target.reversed && date >= target.date && isOpen(date);
        const r = await attempt(`${at}reverse on ${date} the entry of ${target.date}${target.reversed ? ' that is already reversed' : ''}`, allowed, () => co.req('POST', `/journals/${target.id}/reverse`, { accounting_date: date, reason: 'random check' }));
        if (r) { target.reversed = true; books.post(date, target.lines.map(([k, v]) => [k, -v])); }
      } else if (o.op === 'document') {
        const date = dateOf(o.day), vat = vat15(o.net), total = o.net + vat, sale = o.side === 'receivable'; if (!isOpen(date)) continue;
        const id = await co.doc(sale ? 'sale' : 'purchase', sar(total), date);
        ok(await co.review(id, date, sar(o.net), sar(vat), ...(sale ? [] : ['fully_recoverable', sar(vat)])), 200);
        const entry: Array<[Key, bigint]> = sale ? [['ar', total], ['revenue', -o.net], ['vatOut', -vat]] : [['expense', o.net], ['vatIn', vat], ['ap', -total]];
        const obligation = await co.obligation(id, sar(total), date, o.side);
        if (await attempt(`${at}recognise a ${o.side} of ${sar(total)} on ${date}`, true, () => co.tryJournal(date, entry.map(line), { source_type: 'obligation', source_id: obligation }))) {
          const item: OpenItem = { side: o.side, date, total, paid: [] }; books.items.push(item); documents.push({ id, item }); books.post(date, entry);
        }
      } else if (o.op === 'settle') {
        const target = documents[o.pick % (documents.length || 1)]; if (!target) continue;
        const { item } = target, open = left(item), date = dateOf(Math.min(364, Math.round((Date.parse(item.date) - Date.parse('2025-01-01')) / 86_400_000) + o.after));
        if (!isOpen(date) || (open === 0n && o.part !== 'over')) continue;
        const value = o.part === 'all' ? open : o.part === 'half' ? (open + 1n) / 2n : open + 1n;
        await pay(at, target, await co.bankLine(date, sar(item.side === 'receivable' ? value : -value)), date, date, value, o.part !== 'over');
      } else if (o.op === 'correct') {
        // The payment was entered on the wrong item: reverse it, then enter the same bank row on another item of the same side (or the same one again).
        const payment = payments[o.pick % (payments.length || 1)]; if (!payment) continue;
        const { item } = payment.document, date = openFrom(payment.date), sale = item.side === 'receivable';
        if (!await attempt(`${at}correct the posted payment of ${sar(payment.amount)} dated ${payment.date}`, date !== null, async () => {
          const r = await co.req('POST', `/journals/${payment.journal}/correct-source`, { reason: 'random check' }); if (r.status < 300) agree(`${at}date of the correction`, date, r.json.reversal_date); return r; })) continue;
        payments.splice(payments.indexOf(payment), 1); item.paid.push({ date: date!, amount: -payment.amount });
        books.post(date!, sale ? [['ar', payment.amount], ['bank', -payment.amount]] : [['bank', payment.amount], ['ap', -payment.amount]]);
        ok(await co.req('DELETE', `/bank-transactions/${payment.bank}/match`), 200);
        const again = openFrom(payment.bankDate)!, fits = documents.filter((d) => d.item.side === item.side && d.item.date <= payment.bankDate && left(d.item) >= payment.amount);
        await pay(at, fits[o.to % fits.length]!, payment.bank, payment.bankDate, again, payment.amount, true);
      } else {
        const key = `2025-${String(o.month).padStart(2, '0')}`, id = await co.month(`${key}-01`), isClosed = closed.has(key);
        if (o.op === 'close') {
          if (await attempt(`${at}close ${isClosed ? 'the already closed' : 'the complete'} month ${key}`, !isClosed, () => co.req('POST', `/monthly-close-periods/${id}/close`, {}))) closed.add(key);
        } else if (await attempt(`${at}reopen ${isClosed ? 'the closed' : 'the open'} month ${key}`, isClosed, () => co.req('POST', `/monthly-close-periods/${id}/reopen`, { reason: 'random check' }))) closed.delete(key);
      }
    }
    await compareReports(co, books, '2025-01-01', '2025-12-31');
    const last = operations.length % 4 + 1; await compareReports(co, books, `2025-${String(last).padStart(2, '0')}-01`, lastDay(last));
    // The day of a payment: what happens on the last day of a report belongs to it.
    const paid = payments.at(-1)?.date; if (paid) await compareReports(co, books, '2025-01-01', paid);
  }

  it('reports equal the independent books, and refused operations leave nothing behind', async () => {
    await detect(fc.array(operation, { minLength: 10, maxLength: 24, size: 'max' }), 15, run);
    // A check that never reached an operation proves nothing about it.
    console.log(`[detect] ${label} companies: ${JSON.stringify(Object.fromEntries([...seen].sort()))}`);
    if (!process.env['DETECT_PATH']) for (const kind of ['post accepted', 'post refused', 'reverse accepted', 'reverse refused', 'recognise accepted', 'settle accepted', 'settle refused', 'correct accepted', 'close accepted', 'close refused', 'reopen accepted', 'reopen refused']) expect(seen.get(kind) ?? 0, kind).toBeGreaterThan(0);
  }, DETECT_TIMEOUT);
});
