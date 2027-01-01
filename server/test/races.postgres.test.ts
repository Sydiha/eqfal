import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { instead, random, routeOf, together, type Client } from './helpers/adversary';
import { agree, DETECT_TIMEOUT, evidence, Finding, SCALE, SEED } from './helpers/detect';
import { Books, compareReports, sar, type Key } from './helpers/expected-books';
import { startHarness } from './helpers/http-pg';
import { SCENARIOS, verifyCheckpoint } from './helpers/scenarios';
import { reply as ok, vatCompany, type LedgerLine, type Reply, type VatCompany } from './helpers/vat-company';

// Different operations on the same records at the same moment. Exactly the allowed number wins, the others are refused without a server error, and the reports equal independent
// books that hold only what was accepted. Delays and amounts come from the seed. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const ROUNDS = Math.min(12, 6 * SCALE);

describeDatabase('competing operations (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  /** Runs the calls together; no server error is allowed. Returns the accepted answers with their position. */
  const race = async (operation: string, next: () => number, calls: Array<() => Promise<Reply>>) => {
    const replies = await together(next, calls), text = replies.map((r) => `${r.status} ${JSON.stringify(r.json)}`);
    if (replies.some((r) => r.status >= 500)) throw new Finding(operation, 'success or a refusal (4xx) for each', text);
    return replies.flatMap((r, index) => r.status < 300 ? [{ index, json: r.json }] : []);
  };
  const start = async (label: string) => {
    const co = await vatCompany(h, label, { liveFrom: '2024-01-01' }); await co.workAs('finance_manager');
    await h.q(`UPDATE accounts SET cash_flow_category=CASE WHEN id=$2 THEN 'investing' WHEN id=ANY($3::uuid[]) THEN 'financing' ELSE 'operating' END WHERE company_id=$1`, [co.id, co.a.equipment, [co.a.capital, co.a.retained]]);
    const books = new Books(), line = ([key, value]: [Key, bigint]): LedgerLine => value > 0n ? [co.a[key], sar(value), '0'] : [co.a[key], '0', sar(-value)];
    const draft = async (date: string, entry: Array<[Key, bigint]>, source: Record<string, unknown> = {}) => {
      const j = ok(await co.req('POST', '/journals', { fiscal_year_id: co.fy, accounting_date: date, description: 'race', ...source }));
      ok(await co.req('PUT', `/journals/${j.id}/lines`, { lines: entry.map(line).map(([account_id, debit, credit]) => ({ account_id, debit, credit, memo: null })) }, { 'if-match': String(j.version ?? 1) }), 200); return j.id as string;
    };
    const post = async (date: string, entry: Array<[Key, bigint]>, source: Record<string, unknown> = {}) => { const id = await draft(date, entry, source); ok(await co.req('POST', `/journals/${id}/post`, {}), 200); books.post(date, entry); return id; };
    return { co, books, draft, post };
  };
  /** A posted sale of `net` plus 15% VAT; `net` is a multiple of 100 halalas, so the VAT is exact. */
  const invoice = async (co: VatCompany, post: Awaited<ReturnType<typeof start>>['post'], books: Books, date: string, net: bigint) => {
    const vat = net * 15n / 100n, total = net + vat, id = await co.doc('sale', sar(total), date); ok(await co.review(id, date, sar(net), sar(vat)), 200);
    await post(date, [['ar', total], ['revenue', -net], ['vatOut', -vat]], { source_type: 'obligation', source_id: await co.obligation(id, sar(total), date, 'receivable') });
    const item = { side: 'receivable' as const, date, total, paid: [] as Array<{ date: string; amount: bigint }> }; books.items.push(item); return { id, total, item };
  };

  it('one entry is reversed once, whatever the dates', () => evidence(async () => {
    const next = random(SEED), { co, books, post } = await start('race-rev');
    for (let round = 1; round <= ROUNDS; round++) {
      const month = `2025-${String(round).padStart(2, '0')}`, value = BigInt(1 + Math.floor(next() * 1e7)), entry: Array<[Key, bigint]> = [['expense', value], ['capital', -value]];
      const id = await post(`${month}-05`, entry), dates = [`${month}-06`, `${month}-06`, `${month}-20`, '2025-12-31'];
      const won = await race(`reverse the entry of ${month}-05 on ${dates.join(', ')} at once`, next, dates.map((date) => () => co.req('POST', `/journals/${id}/reverse`, { accounting_date: date, reason: 'race' })));
      agree(`reverse one entry ${dates.length} times at once: accepted`, 1, won.length);
      books.post(dates[won[0]!.index]!, entry.map(([k, v]) => [k, -v]));
    }
    await compareReports(co, books, '2025-01-01', '2025-12-31');
  }), DETECT_TIMEOUT);

  it('an invoice is not collected twice, and a payment is posted and corrected once', () => evidence(async () => {
    const next = random(SEED + 1), { co, books, post } = await start('race-pay');
    for (let round = 1; round <= ROUNDS; round++) {
      const month = `2025-${String(round).padStart(2, '0')}`, net = 100n * BigInt(100 + Math.floor(next() * 1e5)), first = await invoice(co, post, books, `${month}-02`, net), second = await invoice(co, post, books, `${month}-02`, net);
      const value = first.total * 3n / 5n, rows = await Promise.all([0, 1, 2].map(() => co.bankLine(`${month}-10`, sar(value))));
      const match = (row: string, document: string) => () => co.req('POST', `/bank-transactions/${row}/match`, { document_id: document });
      agree('match one bank row to two invoices at once: accepted', 1, (await race('match one bank row to two invoices at once', next, [match(rows[0]!, first.id), match(rows[0]!, second.id)])).length);
      ok(await co.req('DELETE', `/bank-transactions/${rows[0]}/match`), 200); for (const row of rows) ok(await match(row, first.id)());
      // Three receipts of 60% each: only one fits.
      const settled = await race(`settle three receipts of ${sar(value)} on one invoice of ${sar(first.total)} at once`, next, rows.map((row) => () => co.req('POST', `/documents/${first.id}/settlements`, { bank_transaction_id: row, amount: sar(value) })));
      agree(`settle three receipts of ${sar(value)} on one invoice of ${sar(first.total)} at once: accepted`, 1, settled.length);
      const bank = rows[settled[0]!.index]!, source = { source_type: 'document_settlement', source_id: (settled[0]!.json.settlement ?? settled[0]!.json).id as string }, entry: Array<[Key, bigint]> = [['bank', value], ['ar', -value]];
      const posted = await race('create and post the entry of one settlement three times at once', next, [0, 1, 2].map(() => async () => {
        const j = await co.req('POST', '/journals', { fiscal_year_id: co.fy, accounting_date: `${month}-10`, description: 'race', ...source }); if (j.status >= 300) return j;
        const lines = await co.req('PUT', `/journals/${j.json.id}/lines`, { lines: [{ account_id: co.a.bank, debit: sar(value), credit: '0', memo: null }, { account_id: co.a.ar, debit: '0', credit: sar(value), memo: null }] }, { 'if-match': String(j.json.version ?? 1) });
        return lines.status >= 300 ? lines : co.req('POST', `/journals/${j.json.id}/post`, {});
      }));
      agree('create and post the entry of one settlement three times at once: posted', 1, posted.length);
      for (const { id } of await h.q<{ id: string }>("SELECT id FROM journal_entries WHERE company_id=$1 AND status='draft'", [co.id])) ok(await co.req('DELETE', `/journals/${id}`), 200);
      books.post(`${month}-10`, entry); first.item.paid.push({ date: `${month}-10`, amount: value });
      const journal = (await h.q<{ id: string }>("SELECT id FROM journal_entries WHERE company_id=$1 AND source_id=$2 AND status='posted'", [co.id, source.source_id]))[0]!.id;
      // The same payment: three corrections, a plain reversal, removing its bank match and deleting the settlement itself. Only one correction may win.
      const correct = () => co.req('POST', `/journals/${journal}/correct-source`, { reason: 'race' });
      const undone = (await race('correct one posted payment three times, reverse it, remove its bank match and delete it at once', next, [correct, correct, correct, () => co.req('POST', `/journals/${journal}/reverse`, { accounting_date: `${month}-10`, reason: 'race' }), () => co.req('DELETE', `/bank-transactions/${bank}/match`), () => co.req('DELETE', `/documents/${first.id}/settlements/${source.source_id}`, { reason: 'race' })])).filter((w) => w.index < 4); // the match and the settlement may go once the payment is corrected
      agree('correct one posted payment three times, reverse it, remove its bank match and delete it at once: corrections accepted', 1, undone.length);
      const date = undone[0]!.json.reversal_date ?? `${month}-10`; books.post(date, entry.map(([k, v]) => [k, -v])); first.item.paid.push({ date, amount: -value });
    }
    await compareReports(co, books, '2025-01-01', '2025-12-31');
  }), DETECT_TIMEOUT);

  it('a month closes once, and never over an entry that is still a draft', () => evidence(async () => {
    const next = random(SEED + 2), { co, books, draft, post } = await start('race-month'); let refusedClose = 0, closedAfter = 0;
    for (let round = 1; round <= ROUNDS; round++) {
      const key = `2025-${String(round).padStart(2, '0')}`, month = await co.month(`${key}-01`), entry: Array<[Key, bigint]> = [['expense', 700n], ['capital', -700n]], old = await post(`${key}-03`, entry), waiting = await draft(`${key}-04`, entry);
      const close = () => co.req('POST', `/monthly-close-periods/${month}/close`, {});
      const won = await race(`close ${key} twice, post its draft and reverse its entry at once`, next, [close, close, () => co.req('POST', `/journals/${waiting}/post`, {}), () => co.req('POST', `/journals/${old}/reverse`, { accounting_date: `${key}-20`, reason: 'race' })]);
      const has = (index: number) => won.some((w) => w.index === index), closed = [0, 1].filter(has).length;
      if (closed > 1) throw new Finding(`close ${key} twice at once`, 'accepted at most once', `accepted ${closed} times`);
      agree(`close ${key} while its draft is being posted: the draft may only stay unposted in an open month`, true, has(2) || !closed);
      closed ? closedAfter++ : refusedClose++;
      if (has(2)) books.post(`${key}-04`, entry); if (has(3)) books.post(`${key}-20`, entry.map(([k, v]) => [k, -v]));
      const state = await co.monthState(`${key}-01`); agree(`state of ${key} after the race`, closed ? 'closed' : 'open', state.status);
      if (closed) agree(`blockers of the closed month ${key}`, [], Object.entries(state.blockers as Record<string, number>).filter(([, n]) => n));
      else { if (!has(2)) { ok(await co.req('POST', `/journals/${waiting}/post`, {}), 200); books.post(`${key}-04`, entry); } ok(await close(), 200); }
      const reopened = await race(`reopen ${key} three times at once`, next, [0, 1, 2].map(() => () => co.req('POST', `/monthly-close-periods/${month}/reopen`, { reason: 'race' })));
      agree(`reopen ${key} three times at once: accepted`, 1, reopened.length); ok(await close(), 200);
    }
    await compareReports(co, books, '2025-01-01', '2025-12-31'); console.log(`[detect] month closed during the race ${closedAfter} times, refused ${refusedClose} times`);
  }), DETECT_TIMEOUT);

  it('a year never closes over a month that is being reopened or an entry that is being posted', () => evidence(async () => {
    const next = random(SEED + 3), scenario = SCENARIOS.find((s) => s.name.startsWith('a full year'))!, outcomes: string[] = [];
    for (let round = 0; round < Math.min(4, 1 + SCALE); round++) {
      const { co, checkpoints } = await scenario.run(h, `race-year${round}`, (company, real: Client) => company.as(instead(real, async (send, method, url, body, headers) => {
        if (routeOf(method, url) !== 'POST /fiscal-years/:id/close') return send(method, url, body, headers);
        const december = (await h.q<{ id: string }>("SELECT id FROM monthly_close_periods WHERE company_id=$1 AND period_start='2025-12-01'", [company.id]))[0]!.id, close = () => send(method, url, body, headers);
        // The reopening is much quicker than the close, which checks the whole year, yet reaches the lock later, so it gets a head start: in the second round a safe one, later ones close.
        const headStart = [0, 250, 20, 40][round % 4]!, late = async () => { await new Promise((resolve) => setTimeout(resolve, headStart)); return close(); };
        const won = await race('close the year twice and reopen its December at once', next, [late, late, () => send('POST', `/monthly-close-periods/${december}/reopen`, { reason: 'race' })]);
        const year = (await h.q<{ status: string }>('SELECT status FROM fiscal_years WHERE id=$1', [company.fy]))[0]!.status, month = (await h.q<{ status: string }>('SELECT status FROM monthly_close_periods WHERE id=$1', [december]))[0]!.status;
        outcomes.push(`${year}/${month}`);
        agree('close the year twice and reopen its December at once: accepted', 1, won.length);
        agree('close the year and reopen its December at once: year and month', won[0]!.index < 2 ? 'closed/closed' : 'open/open', `${year}/${month}`);
        if (year === 'closed') return { status: 200, json: won[0]!.json };
        ok(await send('POST', `/monthly-close-periods/${december}/close`, {}), 200);
        return close();
      })));
      for (const checkpoint of checkpoints) await verifyCheckpoint(co, checkpoint);
    }
    console.log(`[detect] year and December after each race: ${outcomes.join(', ')}`); expect(outcomes, 'the reopening also won').toContain('open/open');
  }), DETECT_TIMEOUT);
});
