import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-REMEDIATION-001 / G-03: month close expects only the RECOVERABLE input VAT on the VAT account (Owner decision 2026-10-12, Option A). Before the fix it compared
// the ledger with the gross VAT, so a correctly posted partial or non-recoverable document blocked its month for good. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('monthly close with partially recoverable VAT (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  type Response = Awaited<ReturnType<Awaited<ReturnType<typeof h.user>>['client']['req']>>;
  const ok = (r: Response, status = 201) => { expect(r.status, JSON.stringify(r.json)).toBe(status); return r.json; };

  async function setup(label: string) {
    const owner = await h.user(`${label}-own`);
    const id = await h.company(label, owner.id);
    await owner.client.login();
    const req = (m: string, u: string, b?: unknown, x?: Record<string, string>) => owner.client.req(m, u, b, x);
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW(),'300000000000003','2025-01-01','quarterly')`, [id, owner.id]);
    const a = {
      ar: await h.account(id, 'AR', 'asset', 'current_asset'), ap: await h.account(id, 'AP', 'liability', 'current_liability'), vatIn: await h.account(id, 'VATIN', 'asset', 'current_asset'),
      vatOut: await h.account(id, 'VATOUT', 'liability', 'current_liability'), revenue: await h.account(id, 'REV', 'revenue', 'revenue'), expense: await h.account(id, 'EXP', 'expense', 'operating_expense'),
    };
    await h.mapVat(id, owner.id, { output: a.vatOut, input: a.vatIn });
    const party = async (type: string) => (await h.q<{ id: string }>('INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,$2,$2,$3) RETURNING id', [id, type, owner.id]))[0]!.id;
    return { id, owner, req, fy, a, supplier: await party('supplier'), customer: await party('customer') };
  }
  type Co = Awaited<ReturnType<typeof setup>>;
  type Line = [account: string, debit: string, credit: string, memo?: string];

  /** One approved 1,150 document (1,000 + VAT 150), reviewed, recognised and posted through the real routes. */
  async function document(co: Co, type: 'sale' | 'purchase' | 'expense', month: string, recoverability: { status: string; amount: string } | null, lines: Line[], refused?: string) {
    const date = `2026-${month}-10`; const party = type === 'sale' ? co.customer : co.supplier;
    const doc = (await h.q<{ id: string }>("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,'d.pdf','application/pdf',10,$3,$4,'approved',$5,$6,1150,$7) RETURNING id",
      [co.id, co.owner.id, `k-${randomUUID()}`, randomUUID().replace(/-/g, '').padEnd(64, '0'), type, date, party]))[0]!.id;
    ok(await co.req('PUT', `/documents/${doc}/vat-review`, { tax_date: date, treatment: 'standard', taxable_amount: '1000.00', vat_amount: '150.00', review_status: 'reviewed',
      ...(recoverability ? { recoverability_status: recoverability.status, recoverable_vat_amount: recoverability.amount, recoverability_reason: recoverability.status === 'fully_recoverable' ? null : 'Mixed use' } : {}) }), 200);
    const obligation = ok(await co.req('POST', '/obligations', { direction: type === 'sale' ? 'receivable' : 'payable', counterparty_id: party, document_id: doc, original_amount: '1150.00', recognized_on: date, verification_status: 'confirmed', source_type: 'document' }));
    const journal = ok(await co.req('POST', '/journals', { fiscal_year_id: co.fy, accounting_date: date, description: 'Recognition', source_type: 'obligation', source_id: obligation.id }));
    ok(await co.req('PUT', `/journals/${journal.id}/lines`, { lines: lines.map(([account_id, debit, credit, memo]) => ({ account_id, debit, credit, memo: memo ?? null })) }, { 'if-match': String(journal.version ?? 1) }), 200);
    const posted = await co.req('POST', `/journals/${journal.id}/post`, {});
    if (refused) expect({ status: posted.status, code: posted.json.code }).toEqual({ status: 400, code: refused }); else ok(posted, 200);
    return doc;
  }
  async function month(co: Co, m: string) {
    const end = new Date(Date.UTC(2026, Number(m), 0)).toISOString().slice(0, 10);
    const id = ok(await co.req('POST', '/monthly-close-periods', { fiscal_year_id: co.fy, period_start: `2026-${m}-01`, period_end: end })).id as string;
    const listed = ok(await co.req('GET', '/monthly-close-periods'), 200).periods.find((p: { id: string }) => p.id === id);
    const close = await co.req('POST', `/monthly-close-periods/${id}/close`, {});
    return { ledger: listed.blockers.ledger, vat: listed.blockers.vat, ready: listed.ready, close: close.status };
  }
  const closes = { ledger: 0, vat: 0, ready: true, close: 200 };

  it.each(['purchase', 'expense'] as const)('closes the month of a correctly posted %s whatever part of its VAT is recoverable', async (type) => {
    const co = await setup(`rec-${type}`); const { expense, vatIn, ap } = co.a;
    await document(co, type, '01', { status: 'fully_recoverable', amount: '150.00' }, [[expense, '1000.00', '0'], [vatIn, '150.00', '0'], [ap, '0', '1150.00']]);
    await document(co, type, '02', { status: 'partially_recoverable', amount: '75.00' }, [[expense, '1075.00', '0'], [vatIn, '75.00', '0'], [ap, '0', '1150.00']]);
    await document(co, type, '03', { status: 'non_recoverable', amount: '0.00' }, [[expense, '1150.00', '0'], [ap, '0', '1150.00']]);
    expect.soft(await month(co, '01'), 'fully recoverable').toEqual(closes);
    expect.soft(await month(co, '02'), 'partially recoverable').toEqual(closes);
    expect.soft(await month(co, '03'), 'non-recoverable').toEqual(closes);
  });

  // Since migration 152 the wrong entry is refused when it is posted, not only when the month closes; the unposted document still keeps the month open.
  it('keeps the month open while recoverability is undecided', async () => {
    const co = await setup('undecided');
    await document(co, 'purchase', '01', null, [[co.a.expense, '1000.00', '0'], [co.a.vatIn, '150.00', '0'], [co.a.ap, '0', '1150.00']], 'VAT_RECOVERABILITY_REQUIRED');
    expect(await month(co, '01')).toEqual({ ledger: 1, vat: 1, ready: false, close: 409 });
  });

  it('refuses a ledger that claims VAT the review marked as not recoverable', async () => {
    const co = await setup('overclaim');
    await document(co, 'purchase', '01', { status: 'non_recoverable', amount: '0.00' }, [[co.a.expense, '1000.00', '0'], [co.a.vatIn, '150.00', '0', 'VAT_INPUT'], [co.a.ap, '0', '1150.00']], 'VAT_LINE_MISMATCH');
    expect(await month(co, '01')).toMatchObject({ ledger: 1, ready: false, close: 409 });
  });

  it('still expects the full output VAT of a sale', async () => {
    const co = await setup('sale');
    await document(co, 'sale', '01', null, [[co.a.ar, '1150.00', '0'], [co.a.vatOut, '0', '150.00'], [co.a.revenue, '0', '1000.00']]);
    expect(await month(co, '01')).toEqual(closes);
  });
});
