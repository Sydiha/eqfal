import { Pool } from 'pg';
import { fromHalalas, halalasToNumber, loadInvoiceVatReconciliation, toHalalas, VatInvoiceReconciliationRow } from './vat-invoice';
import { VatIntegrityView, VatLedgerIntegrity, integrityView, loadVatLedgerIntegrity } from './vat-ledger-integrity';
import { adjustmentSign, loadInvoiceAdjustmentVat, VatInvoiceAdjustmentRow } from './vat-invoice-adjustment';

type QueryRunner = Pick<Pool, 'query'>;
export type RecoverabilityStatus = 'not_applicable'|'fully_recoverable'|'non_recoverable'|'partially_recoverable'|'needs_review';
export type VatReconciliationStatus = 'reconciled'|'missing_posted_journal'|'missing_vat_line'|'wrong_vat_direction'|'vat_amount_mismatch';

export interface VatReconciliationDocument {
  document_id:string; obligation_id:string; document_type:'purchase'|'expense'|'sale'; tax_date:string;
  treatment:'standard'|'zero_rated'|'exempt'|'out_of_scope'; reviewed_vat_amount:string;
  recoverability_status:RecoverabilityStatus; recoverable_vat_amount:string|null; non_recoverable_vat_amount:string|null;
  expected_vat_amount:string; expected_memo:'VAT_INPUT'|'VAT_OUTPUT'; journal_entry_id:string|null;
  journal_status:'draft'|'posted'|null; ledger_vat_amount:string|null; reconciliation_status:VatReconciliationStatus;
}
export interface VatReconciliation {
  totals:{reviewed_output_vat:number;reviewed_input_vat:number;gross_reviewed_input_vat:number;recoverable_input_vat:number;non_recoverable_input_vat:number;ledger_output_vat:number;ledger_input_vat:number;output_difference:number;input_difference:number};
  counts:{total_in_scope:number;reconciled:number;unreconciled:number}; documents:VatReconciliationDocument[];
  /** Reviewed invoices (V1 sales, V2 purchases). Present only when the period has reviewed invoices, so document-only results are unchanged. */
  invoices?:VatInvoiceReconciliationRow[];
  /** Approved externally issued credit/debit notes dated in the period (F4): credit notes reduce, debit notes increase the figures above. Present only when there are any. */
  invoice_adjustments?:VatInvoiceAdjustmentRow[];
  /** VAT-registered companies (G-04): the statuses and ledger figures above come from the VAT accounts, and every difference and timing item is listed here. */
  integrity?:VatIntegrityView;
}

/** Unresolved recoverability is deliberately excluded: readiness reports that control separately. */
async function loadDocumentVatReconciliation(db:QueryRunner,companyId:string,periodStart:string,periodEnd:string):Promise<VatReconciliation>{
 const result=await db.query<VatReconciliationDocument&{adjusted_output_vat:string;adjusted_gross_input_vat:string;adjusted_recoverable_input_vat:string}>(`WITH scoped AS (
  SELECT d.id document_id,o.id obligation_id,d.document_type,r.tax_date,r.treatment,r.vat_amount reviewed_vat_amount,
    r.recoverability_status,
    CASE WHEN d.document_type='sale' THEN NULL ELSE r.recoverable_vat_amount END recoverable_vat_amount,
    CASE WHEN d.document_type='sale' THEN NULL ELSE r.vat_amount-r.recoverable_vat_amount END non_recoverable_vat_amount,
    CASE WHEN d.document_type='sale' THEN r.vat_amount ELSE r.recoverable_vat_amount END expected_vat_amount,
    CASE WHEN d.document_type='sale' THEN 'VAT_OUTPUT' ELSE 'VAT_INPUT' END expected_memo
  FROM documents d JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id
  JOIN obligations o ON o.document_id=d.id AND o.company_id=d.company_id AND o.source_type='document' AND NOT o.is_cancelled AND o.verification_status='confirmed'
  WHERE d.company_id=$1 AND d.status='approved' AND d.document_type IN ('purchase','expense','sale')
    AND r.review_status='reviewed' AND r.tax_date BETWEEN $2 AND $3
    AND (d.document_type='sale' OR r.recoverability_status NOT IN ('needs_review','not_applicable'))
 ), adjustment_totals AS (
  SELECT COALESCE(SUM(CASE WHEN d.document_type='sale' THEN a.vat_amount_delta ELSE 0 END),0) adjusted_output_vat,
   COALESCE(SUM(CASE WHEN d.document_type IN ('purchase','expense') THEN a.vat_amount_delta ELSE 0 END),0) adjusted_gross_input_vat,
   COALESCE(SUM(CASE WHEN d.document_type IN ('purchase','expense') THEN a.recoverable_vat_amount_delta ELSE 0 END),0) adjusted_recoverable_input_vat
  FROM vat_adjustments a JOIN vat_periods p ON p.id=a.adjustment_vat_period_id AND p.company_id=a.company_id
  JOIN document_vat_reviews r ON r.id=a.document_vat_review_id AND r.company_id=a.company_id
  JOIN documents d ON d.id=r.document_id AND d.company_id=r.company_id
  WHERE a.company_id=$1 AND a.status='applied' AND p.period_start <= $3 AND p.period_end >= $2
 ), evaluated AS (
  SELECT s.*,j.id journal_entry_id,j.status journal_status,expected_lines.line_count expected_line_count,
   CASE WHEN expected_lines.line_count=1 THEN expected_lines.amount::text END ledger_vat_amount,
   COALESCE(expected_lines.direction_ok,FALSE) direction_ok,COALESCE(opposite_lines.line_count,0) opposite_line_count
  FROM scoped s LEFT JOIN journal_entries j ON j.company_id=$1 AND j.source_type='obligation' AND j.source_id=s.obligation_id
  LEFT JOIN LATERAL (SELECT COUNT(*)::int line_count,CASE WHEN COUNT(*)=1 THEN MAX(CASE WHEN s.expected_memo='VAT_OUTPUT' THEN l.credit ELSE l.debit END) END amount,
   CASE WHEN COUNT(*)=1 THEN BOOL_AND(CASE WHEN s.expected_memo='VAT_OUTPUT' THEN l.credit>0 AND l.debit=0 ELSE l.debit>0 AND l.credit=0 END) ELSE FALSE END direction_ok
   FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=j.id AND l.memo=s.expected_memo) expected_lines ON TRUE
  LEFT JOIN LATERAL (SELECT COUNT(*)::int line_count FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=j.id AND l.memo=CASE WHEN s.expected_memo='VAT_OUTPUT' THEN 'VAT_INPUT' ELSE 'VAT_OUTPUT' END) opposite_lines ON TRUE
 ) SELECT document_id,obligation_id,document_type,tax_date::text,treatment,reviewed_vat_amount::text,recoverability_status,
  recoverable_vat_amount::text,non_recoverable_vat_amount::text,expected_vat_amount::text,expected_memo,journal_entry_id,journal_status,ledger_vat_amount,
  CASE
   WHEN expected_vat_amount=0 AND opposite_line_count>0 THEN 'wrong_vat_direction'
   WHEN expected_vat_amount=0 AND expected_line_count>1 THEN 'vat_amount_mismatch'
   WHEN expected_vat_amount=0 AND expected_line_count=1 AND ledger_vat_amount::numeric<>0 THEN 'vat_amount_mismatch'
   WHEN expected_vat_amount=0 THEN 'reconciled'
   WHEN journal_entry_id IS NULL OR journal_status<>'posted' THEN 'missing_posted_journal'
   WHEN expected_line_count=0 AND opposite_line_count>0 THEN 'wrong_vat_direction'
   WHEN expected_line_count=0 THEN 'missing_vat_line'
   WHEN expected_line_count>1 THEN 'vat_amount_mismatch'
   WHEN NOT direction_ok THEN 'wrong_vat_direction'
   WHEN ledger_vat_amount::numeric<>expected_vat_amount THEN 'vat_amount_mismatch'
   ELSE 'reconciled'
  END reconciliation_status,a.adjusted_output_vat::text,a.adjusted_gross_input_vat::text,a.adjusted_recoverable_input_vat::text
 FROM evaluated RIGHT JOIN adjustment_totals a ON TRUE ORDER BY tax_date,document_id`,[companyId,periodStart,periodEnd]);
 const adjustment=result.rows[0];
 const rows=result.rows.filter(row=>row.document_id!==null);
 // Exact integer sums (halalas), converted once.
 const adjustedGrossInput=toHalalas(adjustment?.adjusted_gross_input_vat),adjustedRecoverableInput=toHalalas(adjustment?.adjusted_recoverable_input_vat);
 let output=toHalalas(adjustment?.adjusted_output_vat),grossInput=adjustedGrossInput,recoverableInput=adjustedRecoverableInput,nonRecoverableInput=adjustedGrossInput-adjustedRecoverableInput,ledgerOutput=0n,ledgerInput=0n,reconciled=0;
 for(const d of rows){const gross=toHalalas(d.reviewed_vat_amount);if(d.document_type==='sale')output+=gross;else{grossInput+=gross;recoverableInput+=toHalalas(d.recoverable_vat_amount);nonRecoverableInput+=toHalalas(d.non_recoverable_vat_amount)}if(d.reconciliation_status==='reconciled'){reconciled++;const ledger=toHalalas(d.ledger_vat_amount);if(d.document_type==='sale')ledgerOutput+=ledger;else ledgerInput+=ledger}}
 return{totals:{reviewed_output_vat:halalasToNumber(output),reviewed_input_vat:halalasToNumber(grossInput),gross_reviewed_input_vat:halalasToNumber(grossInput),recoverable_input_vat:halalasToNumber(recoverableInput),non_recoverable_input_vat:halalasToNumber(nonRecoverableInput),ledger_output_vat:halalasToNumber(ledgerOutput),ledger_input_vat:halalasToNumber(ledgerInput),output_difference:halalasToNumber(output-ledgerOutput),input_difference:halalasToNumber(recoverableInput-ledgerInput)},counts:{total_in_scope:rows.length,reconciled,unreconciled:rows.length-reconciled},documents:rows};
}

/**
 * Document reconciliation (unchanged) plus reviewed invoices: sales add to output VAT, purchases (V2) to input VAT (gross,
 * recoverable and, in V2 always zero, non-recoverable). With no reviewed invoice in the period the result is exactly the
 * document-only result. Invoice figures are exact (halalas) and count towards the same totals and counts.
 */
async function loadMemoVatReconciliation(db:QueryRunner,companyId:string,periodStart:string,periodEnd:string):Promise<VatReconciliation>{
 const base=await loadDocumentVatReconciliation(db,companyId,periodStart,periodEnd);
 const invoices=await loadInvoiceVatReconciliation(db,companyId,periodStart,periodEnd,'tax_date');
 const notes=await loadInvoiceAdjustmentVat(db,companyId,periodStart,periodEnd);
 if(!invoices.length&&!notes.length)return base;
 let reviewed=0n,ledger=0n,grossIn=0n,recoverableIn=0n,ledgerIn=0n,reconciled=0,purchases=0;
 for(const invoice of invoices){
  const purchase=invoice.direction==='purchase';if(purchase)purchases++;
  // Reverse charge: output and input VAT of the same purchase.
  const own=toHalalas(invoice.self_vat_amount);
  if(purchase){grossIn+=toHalalas(invoice.reviewed_vat_amount)+own;recoverableIn+=toHalalas(invoice.recoverable_vat_amount)+toHalalas(invoice.self_recoverable_vat_amount);reviewed+=own;}else reviewed+=toHalalas(invoice.reviewed_vat_amount);
  if(invoice.reconciliation_status==='reconciled'){reconciled++;if(purchase){ledgerIn+=toHalalas(invoice.ledger_vat_amount);ledger+=own;}else ledger+=toHalalas(invoice.ledger_vat_amount);}
 }
 // Notes: signed (credit -, debit +) on the same figures as the invoices they correct; their ledger side is their own posted journal.
 for(const note of notes){
  const purchase=note.direction==='purchase',sign=adjustmentSign(note.adjustment_type),own=sign*toHalalas(note.self_vat_amount);if(purchase)purchases++;
  if(purchase){grossIn+=sign*toHalalas(note.vat_amount)+own;recoverableIn+=sign*(toHalalas(note.recoverable_vat_amount)+toHalalas(note.self_recoverable_vat_amount));reviewed+=own;}else reviewed+=sign*toHalalas(note.vat_amount);
  if(note.reconciliation_status==='reconciled'){reconciled++;if(purchase){ledgerIn+=sign*toHalalas(note.ledger_vat_amount);ledger+=own;}else ledger+=sign*toHalalas(note.ledger_vat_amount);}
 }
 // The document totals are whole halalas already, so adding to them stays exact.
 const plus=(total:number,halalas:bigint)=>halalasToNumber(BigInt(Math.round(total*100))+halalas);
 const output=plus(base.totals.reviewed_output_vat,reviewed),ledgerOutput=plus(base.totals.ledger_output_vat,ledger);
 // Sales-only periods keep exactly the V1 totals object; input figures change only when a purchase invoice or note is present.
 const input=purchases?{reviewed_input_vat:plus(base.totals.reviewed_input_vat,grossIn),gross_reviewed_input_vat:plus(base.totals.gross_reviewed_input_vat,grossIn),
  recoverable_input_vat:plus(base.totals.recoverable_input_vat,recoverableIn),non_recoverable_input_vat:plus(base.totals.non_recoverable_input_vat,grossIn-recoverableIn),
  ledger_input_vat:plus(base.totals.ledger_input_vat,ledgerIn),input_difference:plus(base.totals.input_difference,recoverableIn-ledgerIn)}:{};
 return{...base,
  totals:{...base.totals,reviewed_output_vat:output,ledger_output_vat:ledgerOutput,output_difference:plus(base.totals.output_difference,reviewed-ledger),...input},
  counts:{total_in_scope:base.counts.total_in_scope+invoices.length+notes.length,reconciled:base.counts.reconciled+reconciled,unreconciled:base.counts.unreconciled+invoices.length+notes.length-reconciled},
  ...(invoices.length?{invoices}:{}),...(notes.length?{invoice_adjustments:notes}:{})};
}

/** Memo-based result, replaced item by item by the ledger check of the VAT accounts where that check applies. */
export async function loadVatReconciliation(db:QueryRunner,companyId:string,periodStart:string,periodEnd:string):Promise<VatReconciliation>{
 const base=await loadMemoVatReconciliation(db,companyId,periodStart,periodEnd);
 const integrity=await loadVatLedgerIntegrity(db,companyId,periodStart,periodEnd);
 return integrity?withLedgerIntegrity(base,integrity):base;
}

function withLedgerIntegrity(base:VatReconciliation,integrity:VatLedgerIntegrity):VatReconciliation{
 const byId=new Map(integrity.items.map(item=>[`${item.subject_type}:${item.subject_id}`,item]));
 const overlay=<T extends {journal_entry_id:string|null;ledger_vat_amount:string|null;reconciliation_status:VatReconciliationStatus}>(row:T,key:string,output:boolean,sign=1n):T=>{
  const item=byId.get(key);if(!item)return row;
  const posted=toHalalas(output?item.posted_output:item.posted_input)*sign;
  const status:VatReconciliationStatus=item.status==='reconciled'||item.status==='timing_difference'?'reconciled':item.status==='not_recognised'?'missing_posted_journal':'vat_amount_mismatch';
  return{...row,ledger_vat_amount:row.journal_entry_id===null&&posted===0n?null:fromHalalas(posted),reconciliation_status:status};
 };
 const t=integrity.totals,n=(value:string)=>halalasToNumber(toHalalas(value)),difference=(side:'output'|'input')=>halalasToNumber(toHalalas(t[`reported_${side}`])-toHalalas(t[`posted_${side}`]));
 const ok=integrity.items.length-integrity.unresolved.length;
 return{...base,
  documents:base.documents.map(d=>overlay(d,`document:${d.document_id}`,d.document_type==='sale')),
  ...(base.invoices?{invoices:base.invoices.map(i=>overlay(i,`invoice:${i.invoice_id}`,i.direction!=='purchase'))}:{}),
  ...(base.invoice_adjustments?{invoice_adjustments:base.invoice_adjustments.map(a=>overlay(a,`invoice_adjustment:${a.adjustment_id}`,a.direction!=='purchase',adjustmentSign(a.adjustment_type)))}:{}),
  totals:{reviewed_output_vat:n(t.reported_output),reviewed_input_vat:n(t.gross_input),gross_reviewed_input_vat:n(t.gross_input),recoverable_input_vat:n(t.reported_input),non_recoverable_input_vat:halalasToNumber(toHalalas(t.gross_input)-toHalalas(t.reported_input)),ledger_output_vat:n(t.posted_output),ledger_input_vat:n(t.posted_input),output_difference:difference('output'),input_difference:difference('input')},
  counts:{total_in_scope:integrity.items.length,reconciled:ok,unreconciled:integrity.unresolved.length},integrity:integrityView(integrity)};
}
