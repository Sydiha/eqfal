import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-REMEDIATION-001 / G-16: the home page sales and purchases include approved invoices (they showed 0 while the books held 2,300), net of credit and debit
// notes, and a document that only supports an invoice is counted once. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('manager financial snapshot with invoices (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  type Client = Awaited<ReturnType<typeof h.user>>['client'];
  const ok = (r: { status: number; json: any }, status = 201) => { expect(r.status, JSON.stringify(r.json)).toBe(status); return r.json; };
  let seq = 0;

  async function setup(label: string) {
    const owner = await h.user(`${label}-own`); const approver = await h.user(`${label}-appr`);
    const id = await h.company(label, owner.id);
    await h.member(id, approver.id, ['invoice.view', 'invoice.approve', 'invoice.adjust_approve', 'obligation.confirm', 'obligation.view', 'accounting.journal.create', 'accounting.journal.post']);
    await owner.client.login(); await approver.client.login();
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW(),'300000000000003','2025-01-01','quarterly')`, [id, owner.id]);
    const { InvoiceAccountMappingService } = await import('../src/modules/invoices/invoice-account-mapping.service');
    const mappings = new InvoiceAccountMappingService(h.db);
    for (const [key, type] of Object.entries({ receivable: 'asset', payable: 'liability', sales_revenue: 'revenue', purchase_expense: 'expense', vat_output: 'liability', vat_input: 'asset' })) await mappings.set(id, approver.id, key, await h.account(id, key, type));
    const party = async (type: string) => (await h.q<{ id: string }>('INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,$2,$2,$3) RETURNING id', [id, type, owner.id]))[0]!.id;
    return { id, fy, owner, approver, customer: await party('customer'), supplier: await party('supplier') };
  }
  type Co = Awaited<ReturnType<typeof setup>>;

  const document = async (co: Co, type: 'sale' | 'purchase' | 'expense', date: string, total: string) => (await h.q<{ id: string }>(
    "INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount) VALUES($1,$2,'d.pdf','application/pdf',10,$3,$4,'approved',$5,$6,$7) RETURNING id",
    [co.id, co.owner.id, `k-${randomUUID()}`, randomUUID().replace(/-/g, '').padEnd(64, '0'), type, date, total]))[0]!.id;

  /** Draft → submitted → approved (unless `approve` is false), its journal posted. `net` excludes VAT 15%. */
  async function invoice(co: Co, direction: 'sales' | 'purchase', date: string, net: string, opts: { approve?: boolean; source?: string } = {}) {
    const created = ok(await co.owner.client.req('POST', '/invoices', { direction, counterparty_id: direction === 'sales' ? co.customer : co.supplier, issue_date: date, tax_point_date: date, ...(opts.source ? { source_document_id: opts.source } : {}),
      lines: [{ description: 'Service', quantity: '1', unit_price: net, vat_rate: '15', vat_treatment: 'standard', ...(direction === 'purchase' ? { vat_recoverability: 'fully_recoverable' } : {}) }] })).invoice;
    const submitted = ok(await co.owner.client.req('POST', `/invoices/${created.id}/submit`, { version: created.version }), 200).invoice;
    if (opts.approve === false) return created.id as string;
    const approved = ok(await co.approver.client.req('POST', `/invoices/${created.id}/approve`, { version: submitted.version }), 200);
    ok(await co.owner.client.req('POST', `/journals/${approved.journal_id}/post`, {}), 200);
    return created.id as string;
  }
  async function note(co: Co, invoiceId: string, type: 'credit' | 'debit', date: string, net: string, approve = true) {
    const recoverability = (await h.q<{ direction: string }>('SELECT direction FROM invoices WHERE id=$1', [invoiceId]))[0]!.direction === 'purchase' ? { vat_recoverability: 'fully_recoverable' } : {};
    const created = ok(await co.owner.client.req('POST', `/invoices/${invoiceId}/adjustments`, { adjustment_type: type, external_number: `EXT-${++seq}`, adjustment_date: date, reason: 'Agreed', lines: [{ description: 'Correction', vat_treatment: 'standard', vat_rate: '15', net_amount: net, ...recoverability }] }));
    const row = created.adjustment ?? created;
    if (approve) ok(await co.approver.client.req('POST', `/invoice-adjustments/${row.id}/approve`, { version: row.version }), 200);
  }
  const figures = async (client: Client, query: string) => { const m = ok(await client.req('GET', `/manager-financial-snapshot?${query}`), 200).metrics; return [m.current_month_sales, m.current_month_purchases_expenses].map((x: { state: string; amount?: string }) => (x.state === 'available' ? Number(x.amount) : x.state)); };

  it('shows approved invoices by issue date, VAT included, for the month and for the year', async () => {
    const co = await setup('plain');
    await invoice(co, 'sales', '2026-03-05', '2000.00');                          // the audit example: 2,300
    await invoice(co, 'purchase', '2026-03-09', '100.10');                        // 115.12 (VAT 15.02 rounded on the invoice)
    await invoice(co, 'sales', '2026-03-31', '10.00', { approve: false });        // submitted only
    await invoice(co, 'sales', '2026-04-01', '1000.00');                          // next month
    await document(co, 'sale', '2026-03-20', '400.00'); await document(co, 'expense', '2026-03-21', '50.00');
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}&month=2026-03`)).toEqual([2700, 165.12]);
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}&month=2026-04`)).toEqual([1150, 0]);
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}`)).toEqual([3850, 165.12]);
  });

  it('counts the document behind an approved invoice once', async () => {
    const co = await setup('linked');
    await invoice(co, 'sales', '2026-03-05', '2000.00', { source: await document(co, 'sale', '2026-03-05', '2300.00') });
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}&month=2026-03`)).toEqual([2300, 0]);
    // While the invoice is not approved the document is still the only approved record.
    await invoice(co, 'purchase', '2026-05-05', '100.00', { source: await document(co, 'purchase', '2026-05-05', '115.00'), approve: false });
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}&month=2026-05`)).toEqual([0, 115]);
  });

  it('subtracts credit notes and adds debit notes on their own dates', async () => {
    const co = await setup('notes');
    ok(await co.owner.client.req('POST', '/vat-periods', { fiscal_year_id: co.fy, period_start: '2026-01-01', period_end: '2026-03-31' }));   // a note needs the open VAT period of its invoice
    const sale = await invoice(co, 'sales', '2026-02-05', '2000.00'); const purchase = await invoice(co, 'purchase', '2026-03-06', '1000.00');
    await note(co, sale, 'credit', '2026-02-20', '200.00');       // -230
    await note(co, sale, 'debit', '2026-03-10', '100.00');        // +115, a month later
    await note(co, purchase, 'credit', '2026-03-25', '40.00');    // -46
    await note(co, sale, 'credit', '2026-02-21', '1.00', false);  // draft: ignored
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}&month=2026-02`)).toEqual([2070, 0]);
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}&month=2026-03`)).toEqual([115, 1104]);
    expect(await figures(co.owner.client, `fiscal_year_id=${co.fy}`)).toEqual([2185, 1104]);
  });

  it('keeps companies apart and hides the figures without the capabilities', async () => {
    const a = await setup('iso-a'); const b = await setup('iso-b');
    await invoice(a, 'sales', '2026-03-05', '2000.00');
    expect(await figures(b.owner.client, `fiscal_year_id=${b.fy}&month=2026-03`)).toEqual([0, 0]);
    expect((await b.owner.client.req('GET', `/manager-financial-snapshot?fiscal_year_id=${a.fy}&month=2026-03`)).status).toBe(404);
    const limited = await h.user('iso-limited'); await h.member(a.id, limited.id, ['invoice.view', 'document.view']); await limited.client.login();
    expect(await figures(limited.client, `fiscal_year_id=${a.fy}&month=2026-03`)).toEqual(['hidden', 'hidden']);
  });
});
