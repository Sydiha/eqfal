import { Pool } from 'pg';
import { loadVatReconciliation, VatReconciliation } from './vat-reconciliation';
import { CARRIES_VAT, halalasToNumber, InvoiceVatTreatment, reportedGroup, toHalalas, VatInvoiceReconciliationRow } from './vat-invoice';
import { adjustmentSign, VatInvoiceAdjustmentRow } from './vat-invoice-adjustment';

type QueryRunner = Pick<Pool, 'query'>;
export type VatDocumentType = 'purchase' | 'expense' | 'sale';
export type VatTreatment = 'standard' | 'zero_rated' | 'exempt' | 'out_of_scope';

export interface VatReportDocument {
  id: string;
  original_filename: string;
  document_type: VatDocumentType;
  document_date: string | null;
  counterparty_name: string | null;
  total_amount: string | null;
  tax_date: string;
  treatment: VatTreatment;
  taxable_amount: string;
  vat_amount: string;
  recoverability_status: 'not_applicable'|'fully_recoverable'|'non_recoverable'|'partially_recoverable'|'needs_review';
  recoverable_vat_amount: string|null;
  non_recoverable_vat_amount: string|null;
  recoverability_reason: string|null;
  recoverability_reviewed_by_user_id: string|null;
  recoverability_reviewed_at: string|null;
  obligation_id?: string;
  journal_entry_id?: string;
  expected_memo?: 'VAT_INPUT' | 'VAT_OUTPUT';
  ledger_vat_amount?: string;
  reconciliation_status?: string;
}

type TreatmentTotal = { count: number; taxable_amount: number; vat_amount: number };
export interface VatClosingReport {
  period: { id: string; period_start: string; period_end: string; status: 'closed' };
  company: { id: string; name: string };
  totals: { output_vat:number;input_vat:number;net_vat:number;sales_total:number;purchase_expense_total:number;gross_reviewed_input_vat:number;recoverable_input_vat:number;non_recoverable_input_vat:number;recoverability_needs_review:number;fully_recoverable_documents:number;partially_recoverable_documents:number;non_recoverable_documents:number;output_vat_adjustments?:number;gross_input_vat_adjustments?:number;recoverable_input_vat_adjustments?:number;final_output_vat?:number;final_recoverable_input_vat?:number;base_net_vat?:number;net_adjustment_effect?:number;final_net_vat?:number };
  /** Reverse charge and import VAT appear only when the period has any, so earlier approved snapshots keep their shape. */
  treatments: Record<VatTreatment, TreatmentTotal> & Partial<Record<InvoiceVatTreatment, TreatmentTotal>>;
  documents: VatReportDocument[];
  reconciliation: VatReconciliation;
  adjustments?: VatReportAdjustment[];
  /** Reviewed invoices by tax date (V1 sales, V2 purchases). Absent when there are none, so historical reports and approved snapshots keep their shape. */
  invoices?: VatReportInvoice[];
  /** Approved externally issued credit/debit notes dated in the period (F4). Already folded into totals/treatments with their sign (credit -, debit +). Absent when there are none. */
  invoice_adjustments?: VatInvoiceAdjustmentRow[];
}
export type VatReportInvoice = VatInvoiceReconciliationRow;
export interface VatReportAdjustment { id:string; document_vat_review_id:string; document_type:VatDocumentType; original_vat_period_id:string; adjustment_vat_period_id:string; adjustment_type:string; reason:string; taxable_amount_delta:string; vat_amount_delta:string; recoverable_vat_amount_delta:string; status:'draft'|'reviewed'|'applied'; created_by_user_id:string; reviewed_by_user_id:string|null; reviewed_at:string|null; }

export class VatReportNotFoundError extends Error {}
export class VatReportOpenPeriodError extends Error {}

const treatments: VatTreatment[] = ['standard', 'zero_rated', 'exempt', 'out_of_scope'], PURCHASE_ONLY = ['reverse_charge', 'import'] as const;

export async function loadVatClosingReport(db: QueryRunner, companyId: string, periodId: string): Promise<VatClosingReport> {
  const periodResult = await db.query<{
    id: string; period_start: string; period_end: string; status: 'open' | 'closed'; company_name: string;
  }>(`SELECT vp.id, vp.period_start::text, vp.period_end::text, vp.status, c.name AS company_name
      FROM vat_periods vp JOIN companies c ON c.id=vp.company_id
      WHERE vp.id=$1 AND vp.company_id=$2`, [periodId, companyId]);
  const period = periodResult.rows[0];
  if (!period) throw new VatReportNotFoundError();
  if (period.status !== 'closed') throw new VatReportOpenPeriodError();

  const documentResult = await db.query<VatReportDocument>(`SELECT d.id,d.original_filename,d.document_type,d.document_date::text,d.counterparty_name,d.total_amount::text,
      r.tax_date::text,r.treatment,r.taxable_amount::text,r.vat_amount::text,r.recoverability_status,
      r.recoverable_vat_amount::text,CASE WHEN d.document_type='sale' OR r.recoverable_vat_amount IS NULL THEN NULL ELSE (r.vat_amount-r.recoverable_vat_amount)::text END non_recoverable_vat_amount,
      r.recoverability_reason,r.recoverability_reviewed_by_user_id,r.recoverability_reviewed_at::text
      FROM documents d JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id
      WHERE d.company_id=$1 AND d.status='approved' AND d.document_type IN ('purchase','expense','sale')
        AND r.review_status='reviewed'
        AND r.tax_date BETWEEN $2 AND $3
      ORDER BY r.tax_date,d.created_at,d.id`, [companyId, period.period_start, period.period_end]);
  const reconciliation = await loadVatReconciliation(db, companyId, period.period_start, period.period_end);
  const adjustmentResult = await db.query<VatReportAdjustment>(`SELECT a.id,a.document_vat_review_id,d.document_type,a.original_vat_period_id,a.adjustment_vat_period_id,a.adjustment_type,a.reason,a.taxable_amount_delta::text,a.vat_amount_delta::text,a.recoverable_vat_amount_delta::text,a.status,a.created_by_user_id,a.reviewed_by_user_id,a.reviewed_at::text FROM vat_adjustments a JOIN document_vat_reviews r ON r.id=a.document_vat_review_id AND r.company_id=a.company_id JOIN documents d ON d.id=r.document_id AND d.company_id=r.company_id WHERE a.company_id=$1 AND a.adjustment_vat_period_id=$2 ORDER BY a.created_at,a.id`, [companyId, period.id]);
  const adjustments=adjustmentResult.rows.filter(a=>Boolean(a.id&&a.adjustment_type));
  const reconciliationByDocument = new Map(reconciliation.documents.map(document => [document.document_id, document]));
  const documents = documentResult.rows.map(document => {
    const detail = reconciliationByDocument.get(document.id);
    return detail ? { ...document, obligation_id: detail.obligation_id, journal_entry_id: detail.journal_entry_id ?? undefined,
      expected_memo: detail.expected_memo, ledger_vat_amount: detail.ledger_vat_amount ?? undefined,
      reconciliation_status: detail.reconciliation_status } : document;
  });

  // Every sum below is an exact integer sum (halalas), converted once at the end.
  const buckets = Object.fromEntries([...treatments, ...PURCHASE_ONLY].map(t => [t, { count: 0, taxable: 0n, vat: 0n }])) as Record<InvoiceVatTreatment, { count: number; taxable: bigint; vat: bigint }>;
  let output=0n,input=0n,recoverableInput=0n,nonRecoverableInput=0n,salesTotal=0n,purchaseExpenseTotal=0n,needsReview=0,fully=0,partially=0,nonRecoverable=0;
  for (const document of documentResult.rows) {
    const vat = toHalalas(document.vat_amount), total = toHalalas(document.total_amount);
    const bucket = buckets[document.treatment];
    bucket.count += 1; bucket.taxable += toHalalas(document.taxable_amount); bucket.vat += vat;
    if (document.document_type === 'sale') { output += vat; salesTotal += total; }
    else { input+=vat;recoverableInput+=toHalalas(document.recoverable_vat_amount);nonRecoverableInput+=toHalalas(document.non_recoverable_vat_amount);purchaseExpenseTotal+=total;if(document.recoverability_status==='needs_review')needsReview++;else if(document.recoverability_status==='fully_recoverable')fully++;else if(document.recoverability_status==='partially_recoverable')partially++;else if(document.recoverability_status==='non_recoverable')nonRecoverable++; }
  }

  // Reviewed invoices (V1 sales, V2 purchases): added on top of the document figures.
  // Purchases follow the document convention: input_vat is gross reviewed input VAT; recoverable/non-recoverable are split out.
  const invoices = reconciliation.invoices ?? [];
  for (const invoice of invoices) {
    const vat = toHalalas(invoice.reviewed_vat_amount), total = toHalalas(invoice.total_amount);
    if (invoice.direction === 'purchase') {
      const own = toHalalas(invoice.self_vat_amount), recoverable = toHalalas(invoice.recoverable_vat_amount) + toHalalas(invoice.self_recoverable_vat_amount), vat = toHalalas(invoice.reviewed_vat_amount) + own;
      // Reverse charge: the same VAT is output VAT and, for its recoverable part, input VAT.
      output += own; input += vat; recoverableInput += recoverable; nonRecoverableInput += vat - recoverable; purchaseExpenseTotal += total;
      if (vat > 0n) { if (recoverable === vat) fully++; else if (recoverable === 0n) nonRecoverable++; else partially++; }
    } else { output += vat; salesTotal += total; }
    for (const treatment of new Set(invoice.groups.map(g => g.vat_treatment))) buckets[treatment].count += 1;
    for (const group of invoice.groups.map(reportedGroup)) { buckets[group.vat_treatment].taxable += toHalalas(group.taxable_amount); buckets[group.vat_treatment].vat += toHalalas(group.vat_amount); }
  }

  // Externally issued credit/debit notes (F4): the same figures as the invoices they correct, signed (credit -, debit +). Document counts are not touched.
  const notes = reconciliation.invoice_adjustments ?? [];
  for (const note of notes) {
    const sign = adjustmentSign(note.adjustment_type), vat = sign * toHalalas(note.vat_amount), total = sign * toHalalas(note.total_amount);
    if (note.direction === 'purchase') {
      const own = sign * toHalalas(note.self_vat_amount), recoverable = sign * (toHalalas(note.recoverable_vat_amount) + toHalalas(note.self_recoverable_vat_amount));
      output += own; input += vat + own; recoverableInput += recoverable; nonRecoverableInput += vat + own - recoverable; purchaseExpenseTotal += total;
    }
    else { output += vat; salesTotal += total; }
    for (const group of note.groups.map(reportedGroup)) { buckets[group.vat_treatment].taxable += sign * toHalalas(group.taxable_amount); buckets[group.vat_treatment].vat += sign * toHalalas(group.vat_amount); }
  }
  const treatmentTotals = Object.fromEntries([...treatments, ...PURCHASE_ONLY.filter(t => buckets[t].count > 0 || buckets[t].taxable !== 0n)].map(t => [t, { count: buckets[t].count, taxable_amount: halalasToNumber(buckets[t].taxable), vat_amount: halalasToNumber(buckets[t].vat) }])) as VatClosingReport['treatments'];
  const net = halalasToNumber(output - recoverableInput);

  const result: VatClosingReport = {
    period: { id: period.id, period_start: period.period_start, period_end: period.period_end, status: 'closed' },
    company: { id: companyId, name: period.company_name },
    totals:{output_vat:halalasToNumber(output),input_vat:halalasToNumber(input),net_vat:net,base_net_vat:net,sales_total:halalasToNumber(salesTotal),purchase_expense_total:halalasToNumber(purchaseExpenseTotal),gross_reviewed_input_vat:halalasToNumber(input),recoverable_input_vat:halalasToNumber(recoverableInput),non_recoverable_input_vat:halalasToNumber(nonRecoverableInput),recoverability_needs_review:needsReview,fully_recoverable_documents:fully,partially_recoverable_documents:partially,non_recoverable_documents:nonRecoverable},
    treatments: treatmentTotals,
    documents,
    reconciliation,
  };
  if (invoices.length) result.invoices = invoices;
  if (notes.length) result.invoice_adjustments = notes;
  if (adjustments.length) {
    const applied=adjustments.filter(a=>a.status==='applied');
    const sum=(rows:VatReportAdjustment[],field:'vat_amount_delta'|'recoverable_vat_amount_delta')=>rows.reduce((total,a)=>total+toHalalas(a[field]),0n);
    const sales=applied.filter(a=>a.document_type==='sale'),purchases=applied.filter(a=>a.document_type!=='sale');
    const outputAdjustment=sum(sales,'vat_amount_delta'),grossInputAdjustment=sum(purchases,'vat_amount_delta'),recoverableAdjustment=sum(purchases,'recoverable_vat_amount_delta');
    const finalOutput=output+outputAdjustment,finalRecoverable=recoverableInput+recoverableAdjustment;
    result.adjustments=adjustments;
    result.totals={...result.totals,output_vat_adjustments:halalasToNumber(outputAdjustment),gross_input_vat_adjustments:halalasToNumber(grossInputAdjustment),recoverable_input_vat_adjustments:halalasToNumber(recoverableAdjustment),final_output_vat:halalasToNumber(finalOutput),final_recoverable_input_vat:halalasToNumber(finalRecoverable),base_net_vat:net,net_adjustment_effect:halalasToNumber(outputAdjustment-recoverableAdjustment),final_net_vat:halalasToNumber(finalOutput-finalRecoverable)};
  }
  return result;
}

/** Net VAT = output VAT minus RECOVERABLE input VAT (never gross input). Adjusted figure when present; recomputed from components for older snapshots. */
export function netVatOf(t: { output_vat: number; recoverable_input_vat?: number; base_net_vat?: number; final_net_vat?: number; net_vat?: number }): number {
  return t.final_net_vat ?? t.base_net_vat ?? (t.recoverable_input_vat === undefined ? t.net_vat ?? 0 : t.output_vat - t.recoverable_input_vat);
}

/** Recoverability label derived from the actual amounts (halalas): fully / non / partial. Never assumed. */
export function recoverabilityOf(vat: string, recoverable: string | null | undefined): 'fully_recoverable' | 'non_recoverable' | 'partially_recoverable' | 'not_applicable' {
  const v = toHalalas(vat), r = toHalalas(recoverable ?? '0');
  if (v === 0n) return 'not_applicable';
  return r === v ? 'fully_recoverable' : r === 0n ? 'non_recoverable' : 'partially_recoverable';
}

function xml(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function colName(index: number): string { let n=index+1,s=''; while(n){n--;s=String.fromCharCode(65+n%26)+s;n=Math.floor(n/26);} return s; }
function crc32(buffer: Buffer): number {
  let crc=0xffffffff;
  for (const byte of buffer) { crc ^= byte; for(let i=0;i<8;i++) crc=(crc>>>1)^((crc&1)?0xedb88320:0); }
  return (crc^0xffffffff)>>>0;
}
function zipStore(files: Array<{name:string;data:Buffer}>): Buffer {
  const locals: Buffer[]=[]; const centrals: Buffer[]=[]; let offset=0;
  for (const file of files) {
    const name=Buffer.from(file.name); const crc=crc32(file.data); const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0); local.writeUInt16LE(20,4); local.writeUInt16LE(0,6); local.writeUInt16LE(0,8);
    local.writeUInt16LE(0,10); local.writeUInt16LE(0,12); local.writeUInt32LE(crc,14); local.writeUInt32LE(file.data.length,18); local.writeUInt32LE(file.data.length,22); local.writeUInt16LE(name.length,26); local.writeUInt16LE(0,28);
    locals.push(local,name,file.data);
    const central=Buffer.alloc(46); central.writeUInt32LE(0x02014b50,0); central.writeUInt16LE(20,4); central.writeUInt16LE(20,6); central.writeUInt16LE(0,8); central.writeUInt16LE(0,10); central.writeUInt16LE(0,12); central.writeUInt16LE(0,14); central.writeUInt32LE(crc,16); central.writeUInt32LE(file.data.length,20); central.writeUInt32LE(file.data.length,24); central.writeUInt16LE(name.length,28); central.writeUInt16LE(0,30); central.writeUInt16LE(0,32); central.writeUInt16LE(0,34); central.writeUInt16LE(0,36); central.writeUInt32LE(0,38); central.writeUInt32LE(offset,42);
    centrals.push(central,name); offset += local.length+name.length+file.data.length;
  }
  const centralSize=centrals.reduce((n,b)=>n+b.length,0); const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0); end.writeUInt16LE(0,4); end.writeUInt16LE(0,6); end.writeUInt16LE(files.length,8); end.writeUInt16LE(files.length,10); end.writeUInt32LE(centralSize,12); end.writeUInt32LE(offset,16); end.writeUInt16LE(0,20);
  return Buffer.concat([...locals,...centrals,end]);
}

const typeLabel: Record<VatDocumentType,string> = {
  purchase:'شراء / Purchase', expense:'مصروف / Expense', sale:'بيع / Sale',
};
const treatmentLabel: Record<InvoiceVatTreatment,string> = {
  reverse_charge:'احتساب عكسي / Reverse charge', import:'ضريبة استيراد / Import VAT',
  standard:'النسبة الأساسية / Standard', zero_rated:'نسبة صفر / Zero rated', exempt:'معفى / Exempt', out_of_scope:'خارج النطاق / Out of scope',
};

const adjustmentTypeLabel: Record<string,string> = {
  late_document:'مستند متأخر / Late document', credit_note:'إشعار دائن / Credit note', debit_note:'إشعار مدين / Debit note', tax_date_correction:'تصحيح تاريخ الضريبة / Tax date correction',
  treatment_correction:'تصحيح المعاملة الضريبية / Treatment correction', recoverability_correction:'تصحيح قابلية الاسترداد / Recoverability correction', amount_correction:'تصحيح المبلغ / Amount correction', other:'أخرى / Other',
};

/** Three blocks that add up on the sheet: totals before the adjustments, each applied adjustment, and the totals after them. The net is output less recoverable input. */
function workingPaperTotals(report: VatClosingReport): Array<Array<string|number>> {
  const t=report.totals;
  const applied=(report.adjustments??[]).filter(a=>a.status==='applied');
  const cents=(v:number|undefined)=>BigInt(Math.round((v??0)*100));
  const outputDelta=cents(t.output_vat_adjustments),grossDelta=cents(t.gross_input_vat_adjustments),recoverableDelta=cents(t.recoverable_input_vat_adjustments);
  const output=cents(t.output_vat),gross=cents(t.input_vat),recoverable=cents(t.recoverable_input_vat);
  const block=(title:string,o:bigint,g:bigint,r:bigint):Array<Array<string|number>>=>[[title],
    ['ضريبة المخرجات / Output VAT',halalasToNumber(o)],['ضريبة المدخلات / Input VAT (Gross Reviewed Input VAT)',halalasToNumber(g)],['ضريبة المدخلات القابلة للخصم / Recoverable Input VAT',halalasToNumber(r)],['ضريبة المدخلات غير القابلة للخصم / Non-Recoverable Input VAT',halalasToNumber(g-r)],
    ['صافي الضريبة / Net VAT (Output − Recoverable Input)',halalasToNumber(o-r)]];
  return [
    ...block('الإجماليات قبل التسويات / Totals before adjustments',output,gross,recoverable),[],
    ['التسويات المطبقة في الفترة / Adjustments applied in this period'],
    ...(applied.length?[['نوع التسوية / Adjustment','نوع المستند / Document type','السبب / Reason','ضريبة المخرجات / Output VAT','ضريبة المدخلات / Input VAT','القابل للخصم / Recoverable Input VAT','الأثر على الصافي / Effect on net VAT'],
      ...applied.map(a=>{const sale=a.document_type==='sale',vat=toHalalas(a.vat_amount_delta),rec=toHalalas(a.recoverable_vat_amount_delta);return [adjustmentTypeLabel[a.adjustment_type]??a.adjustment_type,typeLabel[a.document_type],a.reason,sale?halalasToNumber(vat):0,sale?0:halalasToNumber(vat),sale?0:halalasToNumber(rec),halalasToNumber(sale?vat:-rec)];}),
      ['إجمالي التسويات / Total adjustments','','',halalasToNumber(outputDelta),halalasToNumber(grossDelta),halalasToNumber(recoverableDelta),halalasToNumber(outputDelta-recoverableDelta)]] as Array<Array<string|number>>:[['لا توجد / None']]),[],
    ...block('الإجماليات بعد التسويات / Totals after adjustments',output+outputDelta,gross+grossDelta,recoverable+recoverableDelta),[],
  ];
}

export function buildVatWorkingPaperXlsx(report: VatClosingReport): Buffer {
  const headers=['المستند / Document','العميل / المورد / Customer / Supplier','النوع / Type','تاريخ المستند / Document Date','التاريخ الضريبي / Tax Date','الإجمالي / Total','المعالجة / Treatment','المبلغ الخاضع / Taxable Amount','مبلغ الضريبة / VAT Amount','Recoverability Status','Recoverable VAT Amount','Non-Recoverable VAT Amount','Recoverability Reason','Recoverability Reviewed By','Recoverability Reviewed At','Obligation ID','Journal Entry ID','Expected VAT Memo','Ledger VAT Amount','Reconciliation Status'];
  const reconciliation=report.reconciliation;
  const rows: Array<Array<string|number>>=[
    ['ورقة عمل ضريبة القيمة المضافة / VAT Working Paper'],['الشركة / Company',report.company.name],['الفترة / Period',`${report.period.period_start} — ${report.period.period_end}`],
    ['الحالة / Status','مقفلة / Closed'],['تاريخ الإنشاء / Generated At',new Date().toISOString()],
    [],...workingPaperTotals(report),
    ['Fully Recoverable Documents',report.totals.fully_recoverable_documents],['Partially Recoverable Documents',report.totals.partially_recoverable_documents],['Non-Recoverable Documents',report.totals.non_recoverable_documents],['Recoverability Review Pending',report.totals.recoverability_needs_review],[],
    ['VAT Reconciliation Summary'],['Reviewed Output VAT (after adjustments)',reconciliation.totals.reviewed_output_vat],['Ledger Output VAT',reconciliation.totals.ledger_output_vat],['Output Difference',reconciliation.totals.output_difference],['Recoverable Input VAT (after adjustments)',reconciliation.totals.recoverable_input_vat],['Ledger Input VAT',reconciliation.totals.ledger_input_vat],['Input Difference',reconciliation.totals.input_difference],['Total in-scope documents',reconciliation.counts.total_in_scope],['Reconciled documents',reconciliation.counts.reconciled],['Unreconciled documents',reconciliation.counts.unreconciled],[],headers,
    // Credit/debit notes: amounts are signed (credit -, debit +) so the sheet sums to the report totals.
    ...(report.invoice_adjustments??[]).flatMap(n=>n.groups.map(reportedGroup).map((g,gi)=>{const sg=adjustmentSign(n.adjustment_type);const sv=(v:string)=>Number(sg*toHalalas(v))/100;const purchase=n.direction==='purchase';return [`${n.adjustment_type==='credit'?'Credit note':'Debit note'} ${n.external_number} (invoice ${n.original_internal_number??n.original_invoice_id})`,n.counterparty_name,purchase?typeLabel.purchase:typeLabel.sale,n.adjustment_date,n.tax_date,gi===0?sv(n.total_amount):'',`${treatmentLabel[g.vat_treatment]} ${g.vat_rate}%`,sv(g.taxable_amount),sv(g.vat_amount),purchase?(CARRIES_VAT.includes(g.vat_treatment)?recoverabilityOf(g.vat_amount,g.recoverable_vat_amount):'not_applicable'):'not_applicable',purchase?sv(g.recoverable_vat_amount??'0'):'',purchase?Number(sg*(toHalalas(g.vat_amount)-toHalalas(g.recoverable_vat_amount??'0')))/100:'','','','','',n.journal_entry_id??'',purchase?'VAT_INPUT':'VAT_OUTPUT',n.ledger_vat_amount===null||gi!==0?'':Number(n.ledger_vat_amount),n.reconciliation_status]})),
    ...(report.invoices??[]).flatMap(inv=>inv.groups.map(reportedGroup).map((g,gi)=>[`Invoice ${inv.internal_number??inv.invoice_id}`,inv.counterparty_name,inv.direction==='purchase'?typeLabel.purchase:typeLabel.sale,inv.issue_date,inv.tax_date,gi===0?Number(inv.total_amount):'',`${treatmentLabel[g.vat_treatment]} ${g.vat_rate}%`,Number(g.taxable_amount),Number(g.vat_amount),inv.direction==='purchase'?(CARRIES_VAT.includes(g.vat_treatment)?recoverabilityOf(g.vat_amount,g.recoverable_vat_amount):'not_applicable'):'not_applicable',inv.direction==='purchase'?Number(g.recoverable_vat_amount??0):'',inv.direction==='purchase'?Number(toHalalas(g.vat_amount)-toHalalas(g.recoverable_vat_amount??'0'))/100:'','','','',inv.obligation_id??'',inv.journal_entry_id??'',inv.expected_memo,inv.ledger_vat_amount===null||gi!==0?'':Number(inv.ledger_vat_amount),inv.reconciliation_status])),
    // Reverse charge: the output side of the purchases above. The taxable amount is left out, because the input row already shows it.
    ...[...(report.invoice_adjustments??[]).map(n=>({name:`${n.adjustment_type==='credit'?'Credit note':'Debit note'} ${n.external_number}`,date:n.adjustment_date,sign:adjustmentSign(n.adjustment_type),row:n})),...(report.invoices??[]).map(i=>({name:`Invoice ${i.internal_number??i.invoice_id}`,date:i.issue_date,sign:1n,row:i}))]
      .filter(x=>toHalalas(x.row.self_vat_amount)>0n).map(x=>[x.name,x.row.counterparty_name,'ضريبة مخرجات باحتساب عكسي / Reverse-charge output VAT',x.date,x.row.tax_date,'',treatmentLabel.reverse_charge,'',Number(x.sign*toHalalas(x.row.self_vat_amount))/100,'not_applicable','','','','','','',x.row.journal_entry_id??'','VAT_OUTPUT','',x.row.reconciliation_status]),
    ...report.documents.map(d=>[d.original_filename,d.counterparty_name??'',typeLabel[d.document_type],d.document_date??'',d.tax_date,Number(d.total_amount??0),treatmentLabel[d.treatment],Number(d.taxable_amount),Number(d.vat_amount),d.document_type==='sale'?'not_applicable':d.recoverability_status,d.document_type==='sale'?'':Number(d.recoverable_vat_amount??0),d.document_type==='sale'?'':Number(d.non_recoverable_vat_amount??0),d.document_type==='sale'?'':d.recoverability_reason??'',d.document_type==='sale'?'':d.recoverability_reviewed_by_user_id??'',d.document_type==='sale'?'':d.recoverability_reviewed_at??'',d.obligation_id??'',d.journal_entry_id??'',d.expected_memo??'',d.ledger_vat_amount===undefined?'':Number(d.ledger_vat_amount),d.reconciliation_status??'']),
  ];
  const sheetRows=rows.map((row,r)=>`<row r="${r+1}">${row.map((v,c)=>typeof v==='number'?`<c r="${colName(c)}${r+1}"><v>${Number.isFinite(v)?v:0}</v></c>`:`<c r="${colName(c)}${r+1}" t="inlineStr"><is><t>${xml(v)}</t></is></c>`).join('')}</row>`).join('');
  const files=[
    {name:'[Content_Types].xml',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)},
    {name:'_rels/.rels',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)},
    {name:'xl/workbook.xml',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="VAT Working Paper" sheetId="1" r:id="rId1"/></sheets></workbook>`)},
    {name:'xl/_rels/workbook.xml.rels',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)},
    {name:'xl/worksheets/sheet1.xml',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`)},
  ];
  return zipStore(files);
}
