import { periodBodyIssues, validationBody } from '../../shared/validation-errors';
import { mapLimited } from '../../shared/map-limited';
import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { Pool, PoolClient } from 'pg';
import pool from '../../db/pool';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { lineAssetCost } from '../invoices/purchase-lines';
import { lockAccountingRange } from './accounting-period.guard';
import { VatService } from '../vat/vat.router';
import { DOCUMENT_CARRIED_BY_APPROVED_INVOICE } from '../vat/vat-invoice';
import { loadVatLedgerIntegrity, vatLedgerBlockers } from '../vat/vat-ledger-integrity';
import { NEEDS_REVALIDATION_SQL, loadCloseCompleteness, monthsToRevalidate } from './close-completeness';
import { loadSubledgerReconciliation, subledgerDifferences } from '../accounting/subledger-reconciliation';
import { loadOperationalSources, type OperationalSource } from '../accounting/operational-sources';
import { CompanyReconciliation, CORRECTED_BANK_ROW_SQL, UNRESOLVED_BANK_TRANSACTION_SQL, evaluateCompanyBankReconciliation, priorYearsNotCarriedForwardSql, recordReconciliationSnapshots } from '../banking/bank-reconciliation-core';

export const monthlyCloseRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
type Period = { id:string; company_id:string; fiscal_year_id:string; period_start:string; period_end:string; status:'open'|'closed'; created_at:Date; updated_at:Date; revalidated_at?:Date|null; needs_revalidation?:boolean };
type FiscalYearOption = { id:string; company_id:string; name:string; start_date:string; end_date:string; status:'open'|'closed'; created_at:Date; updated_at:Date };
type BlockerCategory = 'documents'|'obligations'|'bank_transactions'|'vat'|'ledger'|'assets'|'opening_balances'|'periodic_adjustments'|'bank_reconciliation'|'payroll'|'revalidation'|'subledger';
/** `external_period`: the month lies inside an active cut-over range (books kept outside EQFAL). Its dated operational items are `warnings`, not blockers. */
type Blockers = Record<Exclude<BlockerCategory,'bank_reconciliation'|'payroll'|'revalidation'|'subledger'>,number> & { bank_reconciliation?:number; payroll?:number; revalidation?:number; subledger?:number; total:number; external_period?:boolean; warnings?:Record<string,number> };
type RequirementRow={documents:string;obligations:string;bank_transactions:string;opening_balances:string;periodic_adjustments:string;vat_applicable?:string;invoice_vat_mismatches?:string;vat_requires_resolution?:string;opening_balances_applicable?:string;opening_balance_approved?:string;cutover_from?:string|null;cutover_to?:string|null;prior_years_linked?:string};
const BLOCKER_CAPABILITIES:Record<BlockerCategory,string>={bank_reconciliation:'bank.view',documents:'document.view',obligations:'obligation.view',bank_transactions:'bank.view',vat:'vat.view',ledger:'accounting.view',assets:'asset.view',opening_balances:'opening_balance.view',periodic_adjustments:'periodic_adjustment.view',payroll:'payroll.view',revalidation:'monthly_close.view',subledger:'accounting.view'};
export class MonthlyCloseValidationError extends Error { constructor(message:string,readonly code?:string){super(message);} }
export class MonthlyCloseNotFoundError extends Error {}
export class MonthlyCloseConflictError extends Error { constructor(message='Conflict',readonly code?:string){super(message);} }
const route=(handler:(req:Request,res:Response)=>Promise<void>):RequestHandler=>(req,res,next:NextFunction)=>void handler(req,res).catch(next);
const context=(req:Request)=>getAuthenticatedContext(req)! as ReturnType<typeof getAuthenticatedContext>&{activeCompanyId:string};

function validDate(value:unknown): value is string { return typeof value==='string'&&DATE.test(value)&&!Number.isNaN(Date.parse(`${value}T00:00:00Z`)); }
function parseCreate(body:unknown){if(!body||typeof body!=='object'||Array.isArray(body))return null;const x=body as Record<string,unknown>;if(Object.keys(x).some(k=>!['fiscal_year_id','period_start','period_end'].includes(k))||typeof x.fiscal_year_id!=='string'||!UUID.test(x.fiscal_year_id)||!validDate(x.period_start)||!validDate(x.period_end)||x.period_end<x.period_start)return null;return{fiscalYearId:x.fiscal_year_id,start:x.period_start,end:x.period_end};}
function parseReason(body:unknown){if(!body||typeof body!=='object'||Array.isArray(body))return null;const x=body as Record<string,unknown>;if(Object.keys(x).length!==1||typeof x.reason!=='string')return null;const reason=x.reason.trim();return reason&&reason.length<=500?reason:null;}
function expectedMonthlyBounds(start:string,fiscalStart:string,fiscalEnd:string){const date=new Date(`${start}T00:00:00Z`);const monthStart=`${start.slice(0,7)}-01`;date.setUTCMonth(date.getUTCMonth()+1,0);const monthEnd=date.toISOString().slice(0,10);return{start:fiscalStart>monthStart?fiscalStart:monthStart,end:fiscalEnd<monthEnd?fiscalEnd:monthEnd};}

export class MonthlyCloseService {
  private audit=new AuditLogRepository();
  constructor(private db:Pool){}
  private async tx<T>(fn:(client:PoolClient)=>Promise<T>){const client=await this.db.connect();try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');if((error as {code?:string}).code==='23505')throw new MonthlyCloseConflictError('Monthly close period overlaps an existing period','MONTHLY_CLOSE_PERIOD_OVERLAP');throw error;}finally{client.release();}}
  /** Annual close takes the fiscal-year row before VAT/month scope locks; all period lifecycle writes use the same first lock. */
  private async lockOpenFiscalYear(companyId:string,fiscalYearId:string,client:PoolClient){
    const fiscalYear=(await client.query<{id:string;status:'open'|'closed';start_date:string;end_date:string}>(
      '/* monthly-close-parent-lock */ SELECT id,status,start_date::text,end_date::text FROM fiscal_years WHERE id=$1 AND company_id=$2 FOR UPDATE',
      [fiscalYearId,companyId],
    )).rows[0];
    if(!fiscalYear)throw new MonthlyCloseNotFoundError();
    if(fiscalYear.status==='closed')throw new MonthlyCloseConflictError('Fiscal year is closed; monthly periods cannot be changed','MONTHLY_CLOSE_FISCAL_YEAR_CLOSED');
    return fiscalYear;
  }
  /** Resolve without locking, then take the parent FY lock before locking the period row (same order as annual close). */
  private async lockOpenFiscalYearForPeriod(companyId:string,periodId:string,client:PoolClient){
    const reference=(await client.query<{fiscal_year_id:string}>(
      'SELECT fiscal_year_id FROM monthly_close_periods WHERE id=$1 AND company_id=$2',[periodId,companyId],
    )).rows[0];
    if(!reference)throw new MonthlyCloseNotFoundError();
    return this.lockOpenFiscalYear(companyId,reference.fiscal_year_id,client);
  }
  private assertPeriodBelongsToYear(period:Period,fiscalYearId:string){
    if(period.fiscal_year_id!==fiscalYearId)throw new MonthlyCloseConflictError('Monthly period fiscal year changed; reload and retry','MONTHLY_CLOSE_PERIOD_CHANGED');
  }
  /**
   * VAT rule (Owner decision 2026-10-12, Option A): the ledger carries the full output VAT of a sale, but only the RECOVERABLE input VAT of a purchase or expense; the
   * rest belongs to the expense or asset. `expected_vat` is that amount. It stays NULL, and the document stays incomplete, until recoverability is decided.
   * Where the VAT ledger check applies (a registered company, G-04) it covers every path and every VAT account, so the VAT part is reported once, under `vat`.
   */
  private async incompleteMaterialDocuments(companyId:string,start:string,end:string,client:PoolClient|Pool,vatCheckedInLedger=false){
    const {rows}=await client.query<{id:string}>(`WITH material AS (
      SELECT d.id,d.document_type,d.document_date,d.total_amount,r.review_status,r.vat_amount,
       CASE WHEN d.document_type='sale' THEN r.vat_amount WHEN r.recoverability_status IN ('fully_recoverable','partially_recoverable','non_recoverable') THEN r.recoverable_vat_amount END expected_vat
      FROM documents d LEFT JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id
      WHERE d.company_id=$1 AND d.status='approved' AND d.document_type IN ('sale','purchase','expense') AND d.document_date BETWEEN $2 AND $3
      AND NOT ${DOCUMENT_CARRIED_BY_APPROVED_INVOICE}
    ), obligation_path AS (
      SELECT m.id document_id,o.id source_id,EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='obligation' AND j.source_id=o.id AND j.status='posted') posted
      FROM material m JOIN obligations o ON o.document_id=m.id AND o.company_id=$1 AND o.source_type='document' AND o.verification_status='confirmed' AND NOT o.is_cancelled
       AND o.direction=CASE WHEN m.document_type='sale' THEN 'receivable' ELSE 'payable' END AND o.original_amount=m.total_amount
       AND (o.recognized_on=m.document_date OR EXISTS(SELECT 1 FROM posted_source_corrections pc WHERE pc.company_id=$1 AND pc.replacement_obligation_id=o.id))
    ), custody_path AS (
      SELECT m.id document_id,SUM(a.amount)=m.total_amount amount_ok,BOOL_AND(j.id IS NOT NULL) posted
      FROM material m JOIN custody_document_allocations a ON a.document_id=m.id AND a.company_id=$1
      LEFT JOIN journal_entries j ON j.company_id=a.company_id AND j.source_type='custody_allocation' AND j.source_id=a.id AND j.status='posted'
      WHERE m.document_type='expense' GROUP BY m.id,m.total_amount
    ), personal_path AS (
      SELECT m.id document_id,(p.amount=m.total_amount) amount_ok,EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='personal_payment' AND j.source_id=p.id AND j.status='posted') posted
      FROM material m JOIN personal_payments p ON p.document_id=m.id AND p.company_id=$1 AND p.status='approved' WHERE m.document_type='expense'
    ), recognition AS (
      SELECT m.id,m.document_type,m.review_status,m.vat_amount,m.expected_vat,
       CASE WHEN m.document_type='expense' THEN ((op.document_id IS NOT NULL)::int+(cp.document_id IS NOT NULL)::int+(pp.document_id IS NOT NULL)::int)=1 AND COALESCE(op.posted,cp.amount_ok AND cp.posted,pp.amount_ok AND pp.posted,FALSE)
            ELSE op.document_id IS NOT NULL AND op.posted END recognition_ok
      FROM material m LEFT JOIN obligation_path op ON op.document_id=m.id LEFT JOIN custody_path cp ON cp.document_id=m.id LEFT JOIN personal_path pp ON pp.document_id=m.id
    ), recognition_journals AS (
      SELECT o.document_id,j.id journal_id FROM obligations o JOIN journal_entries j ON j.company_id=o.company_id AND j.source_type='obligation' AND j.source_id=o.id AND j.status='posted' WHERE o.company_id=$1 AND o.corrected_on IS NULL
      UNION ALL
      SELECT a.document_id,j.id FROM custody_document_allocations a JOIN journal_entries j ON j.company_id=a.company_id AND j.source_type='custody_allocation' AND j.source_id=a.id AND j.status='posted' WHERE a.company_id=$1
      UNION ALL
      SELECT p.document_id,j.id FROM personal_payments p JOIN journal_entries j ON j.company_id=p.company_id AND j.source_type='personal_payment' AND j.source_id=p.id AND j.status='posted' WHERE p.company_id=$1 AND p.document_id IS NOT NULL AND p.status='approved'
    ), vat_lines AS (
      SELECT r.id document_id,
       COALESCE(SUM(CASE WHEN r.document_type='sale' AND l.memo='VAT_OUTPUT' AND a.account_type='liability' AND l.debit=0 THEN l.credit WHEN r.document_type<>'sale' AND l.memo='VAT_INPUT' AND a.account_type='asset' AND l.credit=0 THEN l.debit ELSE 0 END),0) vat_covered,
       COUNT(*) FILTER(WHERE l.memo IN ('VAT_INPUT','VAT_OUTPUT') AND NOT ((r.document_type='sale' AND l.memo='VAT_OUTPUT' AND a.account_type='liability' AND l.debit=0) OR (r.document_type<>'sale' AND l.memo='VAT_INPUT' AND a.account_type='asset' AND l.credit=0))) invalid_lines
      FROM recognition r LEFT JOIN recognition_journals rj ON rj.document_id=r.id LEFT JOIN journal_lines l ON l.journal_entry_id=rj.journal_id AND l.company_id=$1 LEFT JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id GROUP BY r.id
    )
    SELECT r.id FROM recognition r LEFT JOIN vat_lines v ON v.document_id=r.id
    WHERE NOT r.recognition_ok OR (NOT $4::boolean AND r.review_status='reviewed' AND r.vat_amount>0 AND (r.expected_vat IS NULL OR v.vat_covered<>r.expected_vat OR v.invalid_lines<>0))`,[companyId,start,end,vatCheckedInLedger]);
    return new Set(rows.map(row=>row.id));
  }
  private async blockers(companyId:string,fiscalYearId:string,start:string,end:string,client:PoolClient|Pool=this.db,capture?:{reconciliation?:CompanyReconciliation},companySources?:OperationalSource[]):Promise<Blockers>{
    const {rows}=await client.query<RequirementRow>(`SELECT
      (SELECT COUNT(*) FROM documents WHERE company_id=$1 AND document_date BETWEEN $2 AND $3 AND status IN ('uploaded','needs_review','incomplete'))::text documents,
      ((SELECT COUNT(*) FROM obligations WHERE company_id=$1 AND recognized_on BETWEEN $2 AND $3 AND NOT is_cancelled AND verification_status='unconfirmed')
        + (SELECT COUNT(*) FROM personal_payments pp WHERE pp.company_id=$1 AND pp.status IN ('draft','submitted') AND pp.accounting_date BETWEEN $2 AND $3))::text obligations,
      (SELECT COUNT(*) FROM opening_balance_reviews WHERE company_id=$1 AND fiscal_year_id=$4 AND status<>'approved')::text opening_balances,
      (SELECT COUNT(DISTINCT adjustment_id) FROM (
        SELECT a.id adjustment_id
        FROM periodic_adjustments a
        WHERE a.company_id=$1 AND a.workflow_status IN ('draft','in_review')
          AND a.recognition_start <= $3 AND a.recognition_end >= $2
        UNION ALL
        SELECT s.adjustment_id
        FROM periodic_adjustment_schedule s
        JOIN periodic_adjustments a ON a.id=s.adjustment_id AND a.company_id=s.company_id
        WHERE s.company_id=$1 AND a.workflow_status='approved' AND s.status='pending'
          AND s.recognition_date BETWEEN $2 AND $3
      ) pending_adjustments)::text periodic_adjustments,
      (SELECT COUNT(*) FROM bank_transactions t WHERE t.company_id=$1 AND (t.transaction_date BETWEEN $2 AND $3 OR ${CORRECTED_BANK_ROW_SQL}) AND ${UNRESOLVED_BANK_TRANSACTION_SQL})::text bank_transactions,
      (SELECT COUNT(*) FROM invoice_vat_reviews r JOIN invoices i ON i.id=r.invoice_id AND i.company_id=r.company_id
        JOIN obligations ob ON ob.company_id=i.company_id AND ob.invoice_id=i.id AND ob.source_type='invoice' AND NOT ob.is_cancelled AND ob.verification_status='confirmed'
        JOIN journal_entries je ON je.company_id=ob.company_id AND je.source_type='obligation' AND je.source_id=ob.id AND je.status='posted'
        WHERE r.company_id=$1 AND i.issue_date BETWEEN $2 AND $3 AND NOT (
          COALESCE((SELECT array_agg(v ORDER BY v) FROM (SELECT CASE WHEN g.vat_treatment='reverse_charge' THEN g.self_recoverable_vat_amount ELSE COALESCE(g.recoverable_vat_amount,g.vat_amount) END v FROM invoice_vat_review_groups g WHERE g.review_id=r.id AND g.company_id=r.company_id AND g.vat_treatment IN ('standard','reverse_charge','import')) e WHERE v>0),ARRAY[]::numeric[])
          = COALESCE((SELECT array_agg(CASE WHEN r.direction='purchase' THEN l.debit ELSE l.credit END ORDER BY CASE WHEN r.direction='purchase' THEN l.debit ELSE l.credit END) FROM journal_lines l WHERE l.journal_entry_id=je.id AND l.company_id=je.company_id AND l.memo=CASE WHEN r.direction='purchase' THEN 'VAT_INPUT' ELSE 'VAT_OUTPUT' END),ARRAY[]::numeric[])
          AND (r.direction<>'purchase' OR r.self_vat_amount=COALESCE((SELECT SUM(l.credit) FROM journal_lines l WHERE l.journal_entry_id=je.id AND l.company_id=je.company_id AND l.memo='VAT_OUTPUT'),0))
          AND NOT EXISTS (SELECT 1 FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.journal_entry_id=je.id AND l.company_id=je.company_id
            AND l.memo IN ('VAT_INPUT','VAT_OUTPUT') AND NOT (CASE WHEN r.direction='purchase'
              THEN (l.memo='VAT_INPUT' AND a.account_type='asset' AND l.credit=0 AND l.debit>0) OR (l.memo='VAT_OUTPUT' AND a.account_type='liability' AND l.debit=0 AND l.credit>0)
              ELSE l.memo='VAT_OUTPUT' AND a.account_type='liability' AND l.debit=0 AND l.credit>0 END))))::text invoice_vat_mismatches,
      -- Every approved profile version that touches the month counts: a registration that starts (or ends) inside the month applies to its registered days.
      COALESCE((SELECT BOOL_OR(CASE
        WHEN p.vat_status='not_registered' THEN FALSE
        WHEN p.vat_status='registered' THEN p.vat_registered_from IS NULL OR LEAST(COALESCE(p.effective_to,$3::date),$3::date)>=p.vat_registered_from
        WHEN p.vat_status='deregistered' THEN p.vat_deregistered_from IS NULL OR GREATEST(p.effective_from,$2::date)<p.vat_deregistered_from
        ELSE TRUE END)
        FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.effective_from<=$3::date AND (p.effective_to IS NULL OR p.effective_to>=$2::date)),TRUE)::text vat_applicable,
      (EXISTS(SELECT 1 FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.vat_status='needs_review' AND p.effective_from<=$3::date AND (p.effective_to IS NULL OR p.effective_to>=$2::date))
        OR EXISTS(SELECT 1 FROM generate_series($2::date,$3::date,interval '1 day') d(day) WHERE NOT EXISTS(SELECT 1 FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.effective_from<=d.day::date AND (p.effective_to IS NULL OR p.effective_to>=d.day::date))))::text vat_requires_resolution,
      COALESCE((SELECT p.first_live_accounting_date BETWEEN fy.start_date AND fy.end_date
        FROM company_accounting_profiles p JOIN fiscal_years fy ON fy.id=$4 AND fy.company_id=p.company_id
        WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.effective_from<=$3::date AND (p.effective_to IS NULL OR p.effective_to>=$2::date)
        ORDER BY p.effective_from DESC,p.version_no DESC LIMIT 1),TRUE)::text opening_balances_applicable,
      EXISTS(SELECT 1 FROM opening_balance_reviews WHERE company_id=$1 AND fiscal_year_id=$4 AND status='approved')::text opening_balance_approved,
      (SELECT a.from_date::text FROM ledger_source_authority a JOIN fiscal_years fy ON fy.id=$4 AND fy.company_id=$1 WHERE a.company_id=$1 AND a.status='active' AND a.from_date<=fy.end_date AND a.to_date>=fy.start_date ORDER BY a.from_date LIMIT 1) cutover_from,
      (SELECT a.to_date::text FROM ledger_source_authority a JOIN fiscal_years fy ON fy.id=$4 AND fy.company_id=$1 WHERE a.company_id=$1 AND a.status='active' AND a.from_date<=fy.end_date AND a.to_date>=fy.start_date ORDER BY a.from_date LIMIT 1) cutover_to,
      ${priorYearsNotCarriedForwardSql('$3')}::text prior_years_linked`,[companyId,start,end,fiscalYearId]);
    const row=rows[0]!;
    const pendingDocuments=Number(row.documents),obligations=Number(row.obligations),bank_transactions=Number(row.bank_transactions),periodic_adjustments=Number(rows[0]!.periodic_adjustments);
    const vatApplicable=row.vat_applicable===undefined?true:row.vat_applicable==='true';
    const vatRequiresResolution=row.vat_requires_resolution===undefined?false:row.vat_requires_resolution==='true';
    const openingBalancesApplicable=row.opening_balances_applicable===undefined?false:row.opening_balances_applicable==='true';
    const openingBalanceApproved=row.opening_balance_approved==='true';
    const openingBalanceRows=Number(row.opening_balances);
    // C1B-3b: a fiscal year governed by an active cut-over range follows the cut-over path, so the opening-balance requirement never applies to any of its months.
    const cut=row.cutover_from&&row.cutover_to?{from_date:row.cutover_from,to_date:row.cutover_to}:null;
    const external=!!cut&&start>=cut.from_date&&end<=cut.to_date;
    const opening_balances=cut?0:row.opening_balances_applicable===undefined?openingBalanceRows:(openingBalancesApplicable?(openingBalanceApproved?0:Math.max(1,openingBalanceRows)):0);
    // G-04: a registered (or formerly registered) company closes a month only when its VAT accounts equal the VAT it reports, item by item.
    const integrity=external?null:await loadVatLedgerIntegrity(client,companyId,start,end);
    const vat=external?0:vatApplicable?(vatRequiresResolution?1:(await new VatService(this.db).readiness(companyId,start,end,client)).ready?0:1):integrity&&vatLedgerBlockers(integrity)?1:0;
    const incompleteDocuments=await this.incompleteMaterialDocuments(companyId,start,end,client,integrity!==null);
    const completeness=await loadCloseCompleteness(client,companyId,start,end);
    const payroll=completeness.unposted_payroll_runs+completeness.pending_payroll_corrections;
    const sources=(companySources??await loadOperationalSources(companyId,client)).filter(source=>source.accounting_date>=start&&source.accounting_date<=end);
    const toPost=sources.filter(source=>{if(source.source_type==='periodic_adjustment')return false;const documentId=typeof source.context.document_id==='string'?source.context.document_id:null;return !(documentId&&incompleteDocuments.has(documentId)&&(source.source_type==='obligation'||source.source_type==='custody_allocation'));});
    const postedSources=new Set(toPost.length?(await client.query<{source_type:string;source_id:string}>("SELECT DISTINCT source_type,source_id FROM journal_entries WHERE company_id=$1 AND source_id=ANY($2::uuid[]) AND status='posted'",[companyId,toPost.map(source=>source.source_id)])).rows.map(row=>`${row.source_type}:${row.source_id}`):[]);
    const unpostedSources=toPost.filter(source=>!postedSources.has(`${source.source_type}:${source.source_id}`)).length;
    const sourceKeys=new Set(sources.map(source=>`${source.source_type}:${source.source_id}`));
    const draftJournals=(await client.query<{source_type:string|null;source_id:string|null}>("SELECT source_type,source_id FROM journal_entries WHERE company_id=$1 AND accounting_date BETWEEN $2 AND $3 AND status='draft' UNION ALL SELECT 'draft_partner_transaction',id FROM partner_transactions WHERE company_id=$1 AND status='draft' AND transaction_date BETWEEN $2 AND $3 UNION ALL SELECT 'draft_related_party_transaction',id FROM related_party_transactions WHERE company_id=$1 AND status='draft' AND transaction_date BETWEEN $2 AND $3",[companyId,start,end])).rows;
    const independentDrafts=draftJournals.filter(journal=>!journal.source_type||!journal.source_id||!sourceKeys.has(`${journal.source_type}:${journal.source_id}`)).length;
    // Reviewed invoices (V1 sales, V2 purchases): a posted journal is already required above (their obligation is an operational source). Here the VAT lines
    // must also match the reviewed snapshot exactly; missing_posted_journal is not counted twice.
    const invoiceVatMismatches=vatApplicable&&!external&&!integrity?Number(row.invoice_vat_mismatches??0):0;
    const documents=pendingDocuments+completeness.submitted_invoices;
    const ledger=incompleteDocuments.size+unpostedSources+independentDrafts+invoiceVatMismatches;
    const assetCounts=(await client.query<{pending:string;drafts:string;unregistered?:string[]}>(`SELECT
      (SELECT COUNT(*) FROM asset_depreciation_entries WHERE company_id=$1 AND status='pending' AND period_end BETWEEN $2 AND $3)::text pending,
      (SELECT COUNT(*) FROM fixed_assets WHERE company_id=$1 AND source_type IN ('document','invoice_line') AND status='draft' AND acquisition_date BETWEEN $2 AND $3)::text drafts,
      (SELECT COALESCE(array_agg(l.id::text),'{}') FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id WHERE l.company_id=$1 AND l.asset_category_id IS NOT NULL AND i.status='approved' AND i.direction='purchase' AND i.issue_date BETWEEN $2 AND $3
        AND NOT EXISTS(SELECT 1 FROM fixed_assets a WHERE a.company_id=l.company_id AND a.source_invoice_line_id=l.id AND a.status<>'cancelled')) unregistered`,[companyId,start,end])).rows[0]!;
    // An asset line whose draft was cancelled still has its cost in the ledger: register it again, or credit the line. After the close it could only be registered by hand.
    let unregistered=0;for(const line of assetCounts.unregistered??[])if(Number((await lineAssetCost(client,companyId,line))?.cost??0)>0)unregistered+=1;
    const assets=Number(assetCounts.pending)+Number(assetCounts.drafts)+unregistered;
    if(external){
      // Externally maintained month: nothing dated here can be posted (the ledger refuses it), so open items are warnings. Stray DRAFT journals stay a blocker (they can be deleted).
      return{documents:0,obligations:0,bank_transactions:0,vat:0,ledger:independentDrafts,assets:0,opening_balances:0,periodic_adjustments:0,total:independentDrafts,external_period:true,
        warnings:{documents,obligations,bank_transactions,periodic_adjustments,assets,ledger:incompleteDocuments.size+unpostedSources,...(payroll?{payroll}:{})}};
    }
    // T2: statement-balance reconciliation. Off by default; a closing transaction (PoolClient) locks each bank account before reading its statement.
    const reconciliation=await evaluateCompanyBankReconciliation(client,companyId,start,end,{lock:'release' in client});
    if(capture)capture.reconciliation=reconciliation;
    const reconciliationBlockers=reconciliation.blockers;
    // Owner decision 10: a month may close before the prior year is carried forward. It is a visible notice, never a blocker.
    const warnings={...(reconciliation.warnings?{bank_reconciliation:reconciliation.warnings}:{}),...(row.prior_years_linked==='true'?{prior_years_not_carried_forward:1}:{}),
      ...(integrity?.timing.length?{vat_timing_difference:integrity.timing.length}:{}),...(completeness.draft_invoices?{draft_invoices:completeness.draft_invoices}:{}),
      ...(completeness.undated_documents?{undated_documents:completeness.undated_documents}:{}),...(completeness.employees_without_payroll?{employees_without_payroll:completeness.employees_without_payroll}:{})};
    // G-07 (batch B): the receivables and payables registers must equal their control accounts at the end of the month. Items that only wait for posting are already counted under
    // `ledger`. Ways out: correct the posted source, register the advance, or reverse or move the manual entry on the control account.
    const subledger=subledgerDifferences(await loadSubledgerReconciliation(client,companyId,end));
    // Earlier months closed before the opening entry of the year was posted must be checked again first.
    const revalidation=(await monthsToRevalidate(client,companyId,fiscalYearId,start)).length;
    return{documents,obligations,bank_transactions,vat,ledger,assets,opening_balances,periodic_adjustments,...(payroll?{payroll}:{}),...(revalidation?{revalidation}:{}),...(subledger?{subledger}:{}),
      ...(reconciliation.effective_mode==='enforce'?{bank_reconciliation:reconciliationBlockers}:{}),
      total:documents+obligations+bank_transactions+vat+ledger+assets+opening_balances+periodic_adjustments+reconciliationBlockers+payroll+revalidation+subledger,
      ...(Object.keys(warnings).length?{warnings}:{})};
  }
  async fiscalYears(companyId:string){const {rows}=await this.db.query<FiscalYearOption>(`SELECT id,company_id,name,to_char(start_date,'YYYY-MM-DD') start_date,to_char(end_date,'YYYY-MM-DD') end_date,status,created_at,updated_at FROM fiscal_years WHERE company_id=$1 ORDER BY fiscal_years.start_date`,[companyId]);return{fiscalYears:rows};}
  /** `only`: check just these months (the home alerts need the ended open ones). */
  async list(companyId:string,capabilities:readonly string[],only:(period:Period)=>boolean=()=>true){
    const rows=(await this.db.query<Period>(`SELECT m.*,m.period_start::text,m.period_end::text,(${NEEDS_REVALIDATION_SQL} AND f.status='open') needs_revalidation FROM monthly_close_periods m JOIN fiscal_years f ON f.id=m.fiscal_year_id AND f.company_id=m.company_id WHERE m.company_id=$1 ORDER BY m.period_start DESC`,[companyId])).rows.filter(only);
    const sources=rows.length?await loadOperationalSources(companyId,this.db):[];
    return {periods:await mapLimited(rows,3,async period=>{
      const blockers=await this.blockers(companyId,period.fiscal_year_id,period.period_start,period.period_end,this.db,undefined,sources);
      const disclosed=Object.entries(BLOCKER_CAPABILITIES).filter(([,capability])=>capabilities.includes(capability)).reduce<Partial<Record<BlockerCategory,number>>>((result,[category])=>blockers[category as BlockerCategory]===undefined&&(category==='payroll'||category==='revalidation'||category==='subledger')?result:({...result,[category]:blockers[category as BlockerCategory]}),{});
      const disclosedTotal=Object.values(disclosed).reduce((total,count)=>total+(count??0),0);
      const hasHiddenBlockers=Object.entries(BLOCKER_CAPABILITIES).some(([category,capability])=>!capabilities.includes(capability)&&(blockers[category as BlockerCategory]??0)>0);
      return {...period,blockers:disclosed,disclosed_total:disclosedTotal,has_hidden_blockers:hasHiddenBlockers,ready:blockers.total===0&&!blockers.external_period,external_period:blockers.external_period===true,...(blockers.warnings?{warnings:blockers.warnings}:{})};
    })};
  }
  async create(companyId:string,actor:string,fiscalYearId:string,start:string,end:string){return this.tx(async client=>{
    const fy=await this.lockOpenFiscalYear(companyId,fiscalYearId,client);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`monthly-close-periods:${companyId}`]);
    if(start<fy.start_date||end>fy.end_date)throw new MonthlyCloseValidationError('Period must be within its fiscal year','MONTHLY_CLOSE_INVALID_PERIOD');const expected=expectedMonthlyBounds(start,fy.start_date,fy.end_date);if(start!==expected.start||end!==expected.end)throw new MonthlyCloseValidationError('Period must represent one calendar month','MONTHLY_CLOSE_INVALID_PERIOD');
    if((await client.query('SELECT 1 FROM monthly_close_periods WHERE company_id=$1 AND period_start<=$3 AND period_end>=$2',[companyId,start,end])).rowCount)throw new MonthlyCloseConflictError('Monthly close period overlaps an existing period','MONTHLY_CLOSE_PERIOD_OVERLAP');
    const period=(await client.query<Period>("INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,$3,$4,'open') RETURNING *,period_start::text,period_end::text",[companyId,fiscalYearId,start,end])).rows[0]!;
    await this.audit.logEvent({company_id:companyId,actor_user_id:actor,action:'monthly_close.create',entity_type:'monthly_close_period',entity_id:period.id,before_data:null,after_data:period as never},client);return period;
  });}
  async close(companyId:string,actor:string,id:string){return this.tx(async client=>{const fy=await this.lockOpenFiscalYearForPeriod(companyId,id,client);const period=(await client.query<Period>('SELECT *,period_start::text,period_end::text FROM monthly_close_periods WHERE id=$1 AND company_id=$2 FOR UPDATE',[id,companyId])).rows[0];if(!period)throw new MonthlyCloseNotFoundError();this.assertPeriodBelongsToYear(period,fy.id);if(period.status!=='open')throw new MonthlyCloseConflictError('Period is not open','MONTHLY_CLOSE_PERIOD_NOT_OPEN');await lockAccountingRange(companyId,period.period_start,period.period_end,client);const gate:{reconciliation?:CompanyReconciliation}={};const blockers=await this.blockers(companyId,period.fiscal_year_id,period.period_start,period.period_end,client,gate);if(blockers.external_period)throw new MonthlyCloseConflictError('This month is maintained outside EQFAL and cannot be closed here','MONTHLY_CLOSE_EXTERNAL_PERIOD');if(blockers.total)throw new MonthlyCloseConflictError('Monthly close has blockers','MONTHLY_CLOSE_BLOCKED');if(gate.reconciliation)await recordReconciliationSnapshots(client,companyId,'monthly_close',id,gate.reconciliation,actor);const after=(await client.query<Period>("UPDATE monthly_close_periods SET status='closed',updated_at=clock_timestamp() WHERE id=$1 AND company_id=$2 RETURNING *,period_start::text,period_end::text",[id,companyId])).rows[0]!;await this.audit.logEvent({company_id:companyId,actor_user_id:actor,action:'monthly_close.close',entity_type:'monthly_close_period',entity_id:id,before_data:{status:'open'},after_data:{status:'closed',...(blockers.warnings?.prior_years_not_carried_forward?{prior_years_not_carried_forward:true}:{})}},client);return{...after,blockers,ready:true};});}
  /**
   * Mandatory check of a month that was closed before the opening entry of its year was posted: the same blockers as a close, on the current ledger, under the same locks.
   * It never reopens the month. A month that fails is reopened by the user (with a reason), corrected and closed again.
   */
  async revalidate(companyId:string,actor:string,id:string){return this.tx(async client=>{
    const fy=await this.lockOpenFiscalYearForPeriod(companyId,id,client);
    const period=(await client.query<Period>(`SELECT m.*,m.period_start::text,m.period_end::text,${NEEDS_REVALIDATION_SQL} needs_revalidation FROM monthly_close_periods m WHERE m.id=$1 AND m.company_id=$2 FOR UPDATE`,[id,companyId])).rows[0];
    if(!period)throw new MonthlyCloseNotFoundError();
    this.assertPeriodBelongsToYear(period,fy.id);
    if(period.status!=='closed')throw new MonthlyCloseConflictError('Period is not closed','MONTHLY_CLOSE_PERIOD_NOT_CLOSED');
    if(!period.needs_revalidation)throw new MonthlyCloseConflictError('This month does not need revalidation','MONTHLY_CLOSE_REVALIDATION_NOT_NEEDED');
    await lockAccountingRange(companyId,period.period_start,period.period_end,client);
    const gate:{reconciliation?:CompanyReconciliation}={},blockers=await this.blockers(companyId,period.fiscal_year_id,period.period_start,period.period_end,client,gate);
    if(blockers.total)throw new MonthlyCloseConflictError('The month no longer passes the closing checks; reopen it, correct it and close it again','MONTHLY_CLOSE_REVALIDATION_FAILED');
    if(gate.reconciliation)await recordReconciliationSnapshots(client,companyId,'monthly_close',id,gate.reconciliation,actor);
    const after=(await client.query<Period>("UPDATE monthly_close_periods SET revalidated_at=clock_timestamp(),revalidated_by=$3 WHERE id=$1 AND company_id=$2 RETURNING *,period_start::text,period_end::text",[id,companyId,actor])).rows[0]!;
    await this.audit.logEvent({company_id:companyId,actor_user_id:actor,action:'monthly_close.revalidate',entity_type:'monthly_close_period',entity_id:id,before_data:{status:'closed',closed_at:period.updated_at,revalidated_at:period.revalidated_at??null},after_data:{status:'closed',revalidated_at:after.revalidated_at??null}} as never,client);
    return{...after,needs_revalidation:false,blockers,ready:true};
  });}
  async reopen(companyId:string,actor:string,id:string,reason:string){return this.tx(async client=>{const fy=await this.lockOpenFiscalYearForPeriod(companyId,id,client);const period=(await client.query<Period>('SELECT *,period_start::text,period_end::text FROM monthly_close_periods WHERE id=$1 AND company_id=$2 FOR UPDATE',[id,companyId])).rows[0];if(!period)throw new MonthlyCloseNotFoundError();this.assertPeriodBelongsToYear(period,fy.id);if(period.status!=='closed')throw new MonthlyCloseConflictError('Period is not closed','MONTHLY_CLOSE_PERIOD_NOT_CLOSED');await lockAccountingRange(companyId,period.period_start,period.period_end,client);const after=(await client.query<Period>("UPDATE monthly_close_periods SET status='open',revalidated_at=NULL,revalidated_by=NULL,updated_at=NOW() WHERE id=$1 AND company_id=$2 RETURNING *,period_start::text,period_end::text",[id,companyId])).rows[0]!;await this.audit.logEvent({company_id:companyId,actor_user_id:actor,action:'monthly_close.reopen',entity_type:'monthly_close_period',entity_id:id,before_data:{status:'closed'},after_data:{status:'open'},reason},client);return after;});}
}
function service(res:Response){if(!pool){res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });return null;}return new MonthlyCloseService(pool);}
function handle(error:unknown,res:Response){if(error instanceof MonthlyCloseValidationError)res.status(400).json({error:error.message,...(error.code?{code:error.code}:{})});else if(error instanceof MonthlyCloseNotFoundError)res.status(404).json({error:'Not found'});else if(error instanceof MonthlyCloseConflictError)res.status(409).json({error:error.message,...(error.code?{code:error.code}:{})});else throw error;}
monthlyCloseRouter.get('/monthly-close-fiscal-years',requireAuth,requireActiveCompany,requireCapability('monthly_close.create'),route(async(req,res)=>{const value=service(res);if(value)res.json(await value.fiscalYears(context(req).activeCompanyId));}));
monthlyCloseRouter.get('/monthly-close-periods',requireAuth,requireActiveCompany,requireCapability('monthly_close.view'),route(async(req,res)=>{const value=service(res);if(value)res.json(await value.list(context(req).activeCompanyId,context(req).capabilities));}));
monthlyCloseRouter.post('/monthly-close-periods',requireSameOrigin,requireAuth,requireActiveCompany,requireCapability('monthly_close.create'),route(async(req,res)=>{try{const body=parseCreate(req.body);if(!body){const issue=periodBodyIssues(req.body);if(issue){res.status(400).json(validationBody(issue.code,issue.fields,issue.message));return;}throw new MonthlyCloseValidationError('Invalid request');}const value=service(res);if(value)res.status(201).json(await value.create(context(req).activeCompanyId,context(req).user.id,body.fiscalYearId,body.start,body.end));}catch(error){handle(error,res);}}));
monthlyCloseRouter.post('/monthly-close-periods/:id/close',requireSameOrigin,requireAuth,requireActiveCompany,requireCapability('monthly_close.close'),route(async(req,res)=>{try{if(!UUID.test(req.params.id)||Object.keys(req.body??{}).length)throw new MonthlyCloseValidationError('Invalid request');const value=service(res);if(value)res.json(await value.close(context(req).activeCompanyId,context(req).user.id,req.params.id));}catch(error){handle(error,res);}}));
monthlyCloseRouter.post('/monthly-close-periods/:id/revalidate',requireSameOrigin,requireAuth,requireActiveCompany,requireCapability('monthly_close.close'),route(async(req,res)=>{try{if(!UUID.test(req.params.id)||Object.keys(req.body??{}).length)throw new MonthlyCloseValidationError('Invalid request');const value=service(res);if(value)res.json(await value.revalidate(context(req).activeCompanyId,context(req).user.id,req.params.id));}catch(error){handle(error,res);}}));
monthlyCloseRouter.post('/monthly-close-periods/:id/reopen',requireSameOrigin,requireAuth,requireActiveCompany,requireCapability('monthly_close.reopen'),route(async(req,res)=>{try{const reason=parseReason(req.body);if(!UUID.test(req.params.id)||!reason)throw new MonthlyCloseValidationError('Reason is required');const value=service(res);if(value)res.json(await value.reopen(context(req).activeCompanyId,context(req).user.id,req.params.id,reason));}catch(error){handle(error,res);}}));
