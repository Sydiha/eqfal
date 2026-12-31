import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// EQFAL-REMEDIATION-001 / G-18: the VAT working paper printed totals from before the adjustments next to a net from after them, and summed binary fractions. The sheet
// now adds up: before + each applied adjustment = after, and output less recoverable input = net, to the halala. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

/** Rows of the single sheet inside the stored (uncompressed) xlsx package. */
function sheetRows(file: Buffer): Array<Array<string | number>> {
  const xml = file.toString('utf8'); const start = xml.indexOf('<sheetData>'); const end = xml.indexOf('</sheetData>');
  return [...xml.slice(start, end).matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map((row) => [...row[1]!.matchAll(/<c [^>]*?(?:><v>(.*?)<\/v>| t="inlineStr"><is><t>(.*?)<\/t><\/is>)<\/c>/gs)].map((c) => (c[1] !== undefined ? Number(c[1]) : c[2]!)));
}

describeDatabase('VAT working paper (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  const ok = (r: { status: number; json: any }, status = 200) => { expect(r.status, JSON.stringify(r.json)).toBe(status); return r.json; };

  async function setup(label: string) {
    const owner = await h.user(`${label}-own`); const id = await h.company(label, owner.id); await owner.client.login();
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    const period = async (start: string, end: string) => (await h.q<{ id: string }>("INSERT INTO vat_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,$3,$4,'open') RETURNING id", [id, fy, start, end]))[0]!.id;
    const q1 = await period('2026-01-01', '2026-03-31'); const q2 = await period('2026-04-01', '2026-06-30');
    /** A reviewed document; returns its VAT review id. `recoverable` null = sale. */
    const reviewed = async (date: string, vat: string, recoverable: string | null) => {
      const doc = (await h.q<{ id: string }>("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount) VALUES($1,$2,'d.pdf','application/pdf',10,$3,$4,'approved',$5,$6,$7) RETURNING id",
        [id, owner.id, `k-${randomUUID()}`, randomUUID().replace(/-/g, '').padEnd(64, '0'), recoverable === null ? 'sale' : 'purchase', date, vat]))[0]!.id;
      const status = recoverable === null ? 'not_applicable' : recoverable === vat ? 'fully_recoverable' : Number(recoverable) === 0 ? 'non_recoverable' : 'partially_recoverable';
      return (await h.q<{ id: string }>("INSERT INTO document_vat_reviews(company_id,document_id,review_status,tax_date,treatment,taxable_amount,vat_amount,recoverability_status,recoverable_vat_amount,recoverability_reason,reviewed_by_user_id,reviewed_at) VALUES($1,$2,'reviewed',$3,'standard',0.10,$4,$5,$6,$7,$8,NOW()) RETURNING id",
        [id, doc, date, vat, status, recoverable, status.startsWith('partially') || status.startsWith('non') ? 'Mixed use' : null, owner.id]))[0]!.id;
    };
    const close = (p: string) => h.q("UPDATE vat_periods SET status='closed' WHERE id=$1", [p]);
    const adjust = async (review: string, vat: string, recoverable: string, apply = true) => {
      const created = ok(await owner.client.req('POST', '/vat-adjustments', { document_vat_review_id: review, original_vat_period_id: q1, adjustment_vat_period_id: q2, adjustment_type: 'amount_correction', reason: `Correction ${vat}`, vat_amount_delta: vat, recoverable_vat_amount_delta: recoverable }), 201);
      if (!apply) return;
      const checked = ok(await owner.client.req('POST', `/vat-adjustments/${created.id}/review`, { version: created.version }));
      ok(await owner.client.req('POST', `/vat-adjustments/${created.id}/apply`, { version: checked.version }));
    };
    const paper = async (p: string) => {
      const res = await fetch(`${h.base}/api/vat-periods/${p}/working-paper.xlsx`, { headers: { cookie: owner.client.cookie } });
      expect(res.status).toBe(200);
      const rows = sheetRows(Buffer.from(await res.arrayBuffer()));
      const at = (title: string) => rows.findIndex((r) => String(r[0]).includes(title));
      const block = (title: string) => { const i = at(title); return i < 0 ? null : rows.slice(i + 1, i + 6).map((r) => r[1]); };
      return { rows, block, adjustments: rows.slice(at('Adjustments applied in this period') + 1, at('Totals after adjustments')).filter((r) => r.length) };
    };
    return { id, owner, q1, q2, reviewed, close, adjust, paper };
  }

  it('adds up to the halala: before, each applied adjustment, after, and net', async () => {
    const co = await setup('adj');
    const oldSale = await co.reviewed('2026-02-01', '150.00', null); const oldPurchase = await co.reviewed('2026-02-02', '60.00', '30.00');
    await co.close(co.q1);
    for (const vat of ['0.10', '0.20', '1500.00']) await co.reviewed('2026-05-01', vat, null);                       // output 1,500.30
    for (const [vat, rec] of [['0.70', '0.70'], ['0.10', '0.10'], ['600.00', '300.00']]) await co.reviewed('2026-05-02', vat!, rec!);   // input 600.80, recoverable 300.80
    await co.adjust(oldSale, '45.10', '0'); await co.adjust(oldPurchase, '-15.00', '-7.50'); await co.adjust(oldSale, '9.00', '0', false);
    await co.close(co.q2);

    const paper = await co.paper(co.q2);
    // Whatever the layout, the figures printed with the net must produce it.
    const printed = (label: RegExp) => paper.rows.filter((r) => label.test(String(r[0]))).at(-1)![1] as number;
    const [output, recoverable, net] = [printed(/(^|\/ )Output VAT$/), printed(/(^|\/ )Recoverable Input VAT$/), printed(/Net VAT \(Output/)];
    expect.soft({ output, recoverable, net, adds_up: Math.round((output - recoverable) * 100) === Math.round(net * 100) }).toEqual({ output: 1545.4, recoverable: 293.3, net: 1252.1, adds_up: true });
    //                                       output, gross input, recoverable, non-recoverable, net
    expect.soft(paper.block('Totals before adjustments')).toEqual([1500.3, 600.8, 300.8, 300, 1199.5]);
    expect.soft(paper.adjustments.slice(1).map((r) => r.slice(2))).toEqual([['Correction 45.10', 45.1, 0, 0, 45.1], ['Correction -15.00', 0, -15, -7.5, 7.5], ['', 45.1, -15, -7.5, 52.6]]);
    expect.soft(paper.block('Totals after adjustments')).toEqual([1545.4, 585.8, 293.3, 292.5, 1252.1]);

    const report = ok(await co.owner.client.req('GET', `/vat-periods/${co.q2}/report`));
    expect.soft(report.totals).toMatchObject({ output_vat: 1500.3, input_vat: 600.8, recoverable_input_vat: 300.8, base_net_vat: 1199.5, final_output_vat: 1545.4, final_recoverable_input_vat: 293.3, net_adjustment_effect: 52.6, final_net_vat: 1252.1 });
    expect.soft(report.treatments.standard).toEqual({ count: 6, taxable_amount: 0.6, vat_amount: 2101.1 });

    // The approved return keeps the same figures as the sheet.
    const draft = ok(await co.owner.client.req('POST', '/vat-returns', { vat_period_id: co.q2 }), 201);
    const approved = ok(await co.owner.client.req('POST', `/vat-returns/${draft.id}/approve`, { version: draft.version }));
    expect(approved.snapshot_json.totals).toMatchObject({ final_output_vat: 1545.4, final_recoverable_input_vat: 293.3, final_net_vat: 1252.1 });
  });

  it('shows equal totals before and after when the period has no adjustment', async () => {
    const co = await setup('none');
    await co.reviewed('2026-02-01', '0.10', null); await co.reviewed('2026-02-01', '0.20', null); await co.reviewed('2026-02-02', '0.05', '0.05');
    await co.close(co.q1);
    const paper = await co.paper(co.q1);
    expect.soft(paper.block('Totals before adjustments')).toEqual([0.3, 0.05, 0.05, 0, 0.25]);
    expect(paper.block('Totals after adjustments')).toEqual([0.3, 0.05, 0.05, 0, 0.25]);
  });
});
