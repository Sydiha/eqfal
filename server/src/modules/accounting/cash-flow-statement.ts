import { reportRangeIssue, type FieldIssues } from '../../shared/validation-errors';
import { Pool, PoolClient } from 'pg';
import type { CashFlowCategory, CashRole } from './account-classification.router';
import { assertCashFlowRange, CUTOVER_BOUNDS_SQL, CutoverBounds, ExternalPeriodReportError } from './external-period-guard';
import { loadCutoverDisclosure, preCutover } from './cutover-disclosure';
import { cents, money as exactMoney, SupplementLine } from './cutover-supplements';

export const CASH_FLOW_CLASSIFICATION_CODE='CASH_FLOW_CLASSIFICATION_BLOCKED';

export class CashFlowValidationError extends Error{constructor(message:string,readonly code?:string,readonly fields?:FieldIssues){super(message);}}
export class CashFlowNotFoundError extends Error{}
export class CashFlowClassificationError extends Error{
  constructor(readonly blockers:CashFlowBlocker[]){super('Cash flow statement is blocked by unmapped or ambiguous cash activity');}
}

const SETTLEMENT_SOURCES=new Set(['obligation_settlement','document_settlement','custody_payment']);
/** part * numerator / denominator in halalas, rounded half up (all values positive). */
const roundedShare=(part:bigint,numerator:bigint,denominator:bigint)=>(2n*part*numerator+denominator)/(2n*denominator);

/** `kind` marks collected proceeds of asset disposals: their own row (IAS 7.21 gross presentation), never netted with purchases on the same asset account. */
type InvestingLine={account_id:string;code:string;name:string;name_ar:string|null;name_en:string|null;kind?:'asset_disposal'};
type InvestingShare={line:InvestingLine;value:bigint};
type QueryRunner=Pick<Pool|PoolClient,'query'>;
type CashFlowLine={
  journal_id:string;accounting_date:string;reference:string|null;entry_type:'standard'|'opening_balance'|'cutover_balance';source_type:string|null;source_id:string|null;reversal_of_journal_id?:string|null;
  account_id:string;code:string;name:string;name_ar:string|null;name_en:string|null;account_type:string;cash_role:CashRole;cash_flow_category:CashFlowCategory;debit:string;credit:string;
};
export type CashFlowBlocker={journal_id:string;accounting_date:string;reference:string|null;reason:'unmapped'|'ambiguous';accounts:Array<{account_id:string;code:string;name:string;name_ar:string|null;name_en:string|null}>};
export type CashFlowRow={account_id:string;code:string;name:string;name_ar:string|null;name_en:string|null;amount:string;kind?:'asset_disposal'};
export type CashFlowSection={category:Exclude<CashFlowCategory,'unmapped'>;accounts:CashFlowRow[];total:string};

const DATE=/^\d{4}-\d{2}-\d{2}$/;
const validDate=(value:string)=>DATE.test(value)&&!Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const amount=(line:Pick<CashFlowLine,'debit'|'credit'>)=>cents(line.debit)-cents(line.credit);
const money=(value:bigint)=>exactMoney(value);
const material=(value:bigint)=>value!==0n;

export class CashFlowStatementService{
  constructor(private db:Pool){}

  async statement(companyId:string,fiscalYearId:string,start?:string,end?:string){
    const client=await this.db.connect();
    try{
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result=await computeCashFlowStatement(client,companyId,fiscalYearId,start,end);
      await client.query('COMMIT');
      return result;
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  }
}

/**
 * Whether the full-year statement can be produced now. The annual package takes its cash-flow readiness from here, so it can never call the statement ready while
 * the report itself is refused. Runs on the caller's pool or transaction client; anything other than a statement refusal is a real failure and is rethrown.
 */
export type CashFlowAvailability={available:boolean;blockers:Array<{code:string;count:number}>};
export async function cashFlowAvailability(db:QueryRunner,companyId:string,fiscalYearId:string,start?:string):Promise<CashFlowAvailability>{
  try{await computeCashFlowStatement(db,companyId,fiscalYearId,start);return{available:true,blockers:[]};}
  catch(error){
    if(error instanceof CashFlowClassificationError){
      const count=(test:(blocker:CashFlowBlocker)=>boolean)=>new Set(error.blockers.filter(test).map(blocker=>blocker.journal_id)).size;
      const reconciliation=(blocker:CashFlowBlocker)=>blocker.journal_id==='reconciliation';
      return{available:false,blockers:[
        {code:'cash_flow_unmapped_accounts',count:count(blocker=>blocker.reason==='unmapped')},
        {code:'cash_flow_ambiguous_journals',count:count(blocker=>blocker.reason==='ambiguous'&&!reconciliation(blocker))},
        {code:'cash_flow_not_reconciled',count:count(reconciliation)},
      ].filter(blocker=>blocker.count>0)};
    }
    if(error instanceof CashFlowValidationError||error instanceof ExternalPeriodReportError)return{available:false,blockers:[{code:'cash_flow_statement_unavailable',count:1}]};
    throw error;
  }
}

/** Computes the statement on the given connection. It opens no transaction: `statement()` gives it a repeatable-read snapshot. */
export async function computeCashFlowStatement(db:QueryRunner,companyId:string,fiscalYearId:string,start?:string,end?:string){
  return new CashFlowEngine().compute(db,companyId,fiscalYearId,start,end);
}

class CashFlowEngine{
  async compute(client:QueryRunner,companyId:string,fiscalYearId:string,start?:string,end?:string){
    const year=(await client.query<{start_date:string;end_date:string;disposals_exempt:boolean}&CutoverBounds>(
      `SELECT start_date::text,end_date::text,status='closed' AND EXISTS(SELECT 1 FROM cash_flow_presentation_exemptions x WHERE x.fiscal_year_id=fiscal_years.id) disposals_exempt,${CUTOVER_BOUNDS_SQL} FROM fiscal_years WHERE id=$1 AND company_id=$2`,
      [fiscalYearId,companyId],
    )).rows[0];
    if(!year)throw new CashFlowNotFoundError();
    const from=start??year.start_date,to=end??year.end_date;
    {const rangeIssue=reportRangeIssue(from,to,year.start_date,year.end_date);if(rangeIssue)throw new CashFlowValidationError(rangeIssue.message,rangeIssue.code,rangeIssue.fields);}
    // S2: a cut-over year's statement may start on 1 Jan only with an approved, reconciled cash-flow supplement (spec v2 E/F); otherwise the
    // S1 rule stands (no period on or before D). January-1 companies never reach the supplement query.
    const disclosure=year.cutover_to?await loadCutoverDisclosure(client,companyId,fiscalYearId):null;
    const supplement=disclosure&&from===year.start_date&&to>=year.cutover_to!&&disclosure.completeness.cash_flow.full_year_complete?disclosure.supplements!.cash_flow:null;
    if(!supplement)assertCashFlowRange(year,from);
    const lines=await this.lines(client,companyId,fiscalYearId,year.start_date,to);
    const supplementLines=supplement?supplement.lines:[];
    const supplementOpening=supplementLines.filter(line=>line.line_type==='cash_balance').reduce((sum,line)=>sum+cents(line.opening_amount!),0n);
    // Full-year mode: the opening is the supplement's 1 Jan cash; the cut-over journal is NOT a cash movement (its cash lines are the D balances,
    // reached by the supplement flows), so it is excluded from classification but still counted in the closing balance. No double counting.
    const opening=supplement?supplementOpening:lines.filter(line=>line.cash_role!=='non_cash'&&(line.entry_type==='opening_balance'||line.accounting_date<from)).reduce((sum,line)=>sum+amount(line),0n);
    const closing=lines.filter(line=>line.cash_role!=='non_cash').reduce((sum,line)=>sum+amount(line),0n);
    const journals=new Map<string,CashFlowLine[]>();
    for(const line of lines){
      if(line.entry_type==='opening_balance'||line.accounting_date<from)continue;
      if(supplement&&line.entry_type==='cutover_balance')continue;
      const journal=journals.get(line.journal_id)??[];journal.push(line);journals.set(line.journal_id,journal);
    }
    const grouped:Record<Exclude<CashFlowCategory,'unmapped'>,Map<string,CashFlowRow>>={operating:new Map(),investing:new Map(),financing:new Map()};
    const blockers:CashFlowBlocker[]=[];
    const investingShares=await this.investingShares(client,companyId,[...journals.values()]);
    // A year closed before this presentation existed keeps the statement it was closed with.
    const disposals=await this.disposalProceeds(client,companyId,year.disposals_exempt?[]:[...journals.values()],to);
    for(const [id,shares] of disposals.settlements)investingShares.set(id,[...(investingShares.get(id)??[]),...shares]);
    const excluded=this.reversedPairs(journals,investingShares,disposals.direct);
    for(const [id,journal] of journals)if(!excluded.has(id))this.classify(journal,grouped,blockers,investingShares.get(id),disposals.direct.get(id));
    if(blockers.length)throw new CashFlowClassificationError(blockers);
    const sections=(Object.keys(grouped) as Array<Exclude<CashFlowCategory,'unmapped'>>).map(category=>{
      const rows=[...grouped[category].values()].sort((a,b)=>a.code.localeCompare(b.code)||a.account_id.localeCompare(b.account_id)||(a.kind??'').localeCompare(b.kind??''));
      return{category,accounts:rows,total:money(rows.reduce((sum,row)=>sum+cents(row.amount),0n))};
    });
    if(supplement)return this.fullYear(fiscalYearId,from,to,sections,supplementLines,supplementOpening,closing,disclosure!);
    const operating=cents(sections[0]!.total),investing=cents(sections[1]!.total),financing=cents(sections[2]!.total);
    const net=operating+investing+financing,difference=opening+net-closing;
    if(material(difference))throw new CashFlowClassificationError([{journal_id:'reconciliation',accounting_date:to,reference:null,reason:'ambiguous',accounts:[]}]);
    // S1: a year with an active cut-over range discloses it (only periods after D reach this point); January-1 companies are unchanged.
    return{
      statement:'cash_flow',fiscal_year_id:fiscalYearId,start_date:from,end_date:to,...preCutover(disclosure,'cash_flow',false),sections,
      operating_cash_flow:money(operating),investing_cash_flow:money(investing),financing_cash_flow:money(financing),
      net_change_in_cash_and_cash_equivalents:money(net),opening_cash_and_cash_equivalents:money(opening),closing_cash_and_cash_equivalents:money(closing),
      reconciliation:{expected:money(opening+net),actual:money(closing),difference:money(difference),balanced:!material(difference)},
    };
  }

  /**
   * S2 full-year statement (1 Jan -> end): supplement flows (1 Jan -> D, tagged `pre_cutover_supplement`) + native flows after D, in exact
   * halalas. Each section keeps its native accounts; the supplement part is reported beside them. fx_effect is its own line. The closing
   * reconciliation must hold exactly or the statement is refused, as for any other period.
   */
  private fullYear(fiscalYearId:string,from:string,to:string,nativeSections:CashFlowSection[],supplementLines:SupplementLine[],opening:bigint,closing:bigint,disclosure:NonNullable<Awaited<ReturnType<typeof loadCutoverDisclosure>>>){
    const flows=supplementLines.filter(line=>line.line_type==='cash_flow');
    const pre=(section:string)=>flows.filter(line=>line.section===section).reduce((sum,line)=>sum+cents(line.amount!),0n);
    const sections=nativeSections.map(section=>{
      const native=cents(section.total),supplement=pre(section.category);
      return{...section,native_total:section.total,pre_cutover_total:exactMoney(supplement),total:exactMoney(native+supplement),
        pre_cutover_lines:flows.filter(line=>line.section===section.category).map(line=>({label:line.label!,account_id:line.account_id,amount:line.amount!,source:'pre_cutover_supplement' as const,...(line.classification_override_reason?{classification_override_reason:line.classification_override_reason}:{})}))};
    });
    const fx=pre('fx_effect');
    const operating=cents(sections[0]!.total),investing=cents(sections[1]!.total),financing=cents(sections[2]!.total);
    const net=operating+investing+financing+fx,difference=opening+net-closing;
    if(difference!==0n)throw new CashFlowClassificationError([{journal_id:'reconciliation',accounting_date:to,reference:null,reason:'ambiguous',accounts:[]}]);
    return{
      statement:'cash_flow',fiscal_year_id:fiscalYearId,start_date:from,end_date:to,...preCutover(disclosure,'cash_flow',true),sections,
      operating_cash_flow:exactMoney(operating),investing_cash_flow:exactMoney(investing),financing_cash_flow:exactMoney(financing),
      fx_effect:exactMoney(fx),fx_effect_lines:flows.filter(line=>line.section==='fx_effect').map(line=>({label:line.label!,amount:line.amount!,source:'pre_cutover_supplement' as const})),
      net_change_in_cash_and_cash_equivalents:exactMoney(net),opening_cash_and_cash_equivalents:exactMoney(opening),closing_cash_and_cash_equivalents:exactMoney(closing),
      reconciliation:{expected:exactMoney(opening+net),actual:exactMoney(closing),difference:exactMoney(difference),balanced:true},
    };
  }

  private async lines(db:QueryRunner,companyId:string,fiscalYearId:string,start:string,end:string){
    return(await db.query<CashFlowLine>(
      `SELECT j.id journal_id,j.accounting_date::text,j.reference,j.entry_type,j.source_type,j.source_id,j.reversal_of_journal_id,
              a.id account_id,a.code,a.name,a.name_ar,a.name_en,a.account_type,a.cash_role,a.cash_flow_category,l.debit::text,l.credit::text
       FROM journal_lines l
       JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id
       JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
       WHERE l.company_id=$1 AND j.company_id=$1 AND j.fiscal_year_id=$2 AND j.status='posted'
         AND j.accounting_date BETWEEN $3 AND $4
       ORDER BY j.accounting_date,j.created_at,j.id,l.sequence,l.id`,
      [companyId,fiscalYearId,start,end],
    )).rows;
  }

  /**
   * A payment that settles a payable raised by buying a long-term asset on credit is an investing cash flow, although its counterpart account (payables) is
   * operating. The settlement is traced to the POSTED recognition journal of its own obligation; the investing part of the payment is its share of the
   * recognised amount (the recoverable VAT stays operating, exactly as when the asset is bought for cash). Shares are cumulative, so partial payments add up to
   * the exact asset cost. Payments that cannot be traced (manual journals, opening obligations) are not re-classified.
   * Custody payments follow the same rule when the custody account is cash (its funding is then an internal transfer). Their reversal is an event of its own on
   * the reversal date that takes back the investing part of the running total, so the original period is never restated.
   */
  private async investingShares(db:QueryRunner,companyId:string,journals:CashFlowLine[][]){
    const shares=new Map<string,InvestingShare[]>();
    const settlements=journals.filter(journal=>(SETTLEMENT_SOURCES.has(journal[0]!.source_type??'')&&journal[0]!.source_id)||journal[0]!.reversal_of_journal_id);
    if(!settlements.length)return shares;
    const recognised=(await db.query<InvestingLine&{settlement_journal_id:string;obligation_amount:string;payment:string;paid_before:string;total:string}>(
      `WITH settled AS (
         SELECT s.id,'obligation_settlement' source_type,s.obligation_id,s.amount,s.created_at,COALESCE(s.posting_date,t.transaction_date) transaction_date FROM obligation_settlements s
           JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id WHERE s.company_id=$1
         UNION ALL
         SELECT s.id,'document_settlement',o.id,s.amount,s.created_at,COALESCE(s.posting_date,t.transaction_date) FROM document_settlements s
           JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id
           JOIN obligations o ON o.document_id=s.document_id AND o.company_id=s.company_id AND o.source_type='document' AND NOT o.is_cancelled WHERE s.company_id=$1
         UNION ALL
         SELECT p.id,'custody_payment',p.obligation_id,p.amount,p.created_at,p.payment_date FROM custody_obligation_payments p WHERE p.company_id=$1
         UNION ALL
         SELECT p.reversal_journal_id,'custody_payment_reversal',p.obligation_id,-p.amount,p.reversed_at,p.reversal_date FROM custody_obligation_payments p WHERE p.company_id=$1 AND p.reversed_at IS NOT NULL
         UNION ALL -- a settlement corrected later stays an event of its own date, and its reversal is another one
         SELECT c.source_id,c.source_type,c.obligation_id,c.amount,c.source_created_at,c.original_date FROM posted_source_corrections c WHERE c.company_id=$1 AND c.source_type IN ('obligation_settlement','document_settlement') AND c.obligation_id IS NOT NULL
         UNION ALL
         SELECT c.reversal_journal_id,'settlement_correction',c.obligation_id,-c.amount,c.created_at,c.reversal_date FROM posted_source_corrections c WHERE c.company_id=$1 AND c.source_type IN ('obligation_settlement','document_settlement') AND c.obligation_id IS NOT NULL
       ), ordered AS (
         SELECT settled.*,COALESCE(SUM(amount) OVER (PARTITION BY obligation_id ORDER BY transaction_date,created_at,id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) paid_before FROM settled
       )
       SELECT j.id settlement_journal_id,s.amount::text payment,s.paid_before::text,o.original_amount::text obligation_amount,
              a.id account_id,a.code,a.name,a.name_ar,a.name_en,(SUM(l.debit-l.credit)-COALESCE((SELECT SUM(x.self_vat_amount-line_recoverable('purchase','standard',x.self_vat_amount,x.vat_recoverability,x.vat_recoverable_percent)) FROM invoice_lines x
                WHERE x.company_id=j.company_id AND x.invoice_id=o.invoice_id AND x.account_id=a.id AND x.self_vat_amount IS NOT NULL),0))::text total -- reverse-charge VAT in the cost is paid with the VAT return, not to the supplier
         FROM journal_entries j
         JOIN ordered s ON (s.id=j.source_id AND s.source_type=j.source_type) OR (s.id=j.id AND s.source_type IN ('custody_payment_reversal','settlement_correction'))
         JOIN obligations o ON o.id=s.obligation_id AND o.company_id=j.company_id AND o.direction='payable'
         JOIN journal_entries r ON r.company_id=j.company_id AND r.source_type='obligation' AND r.source_id=o.id AND r.status='posted'
         JOIN journal_lines l ON l.journal_entry_id=r.id AND l.company_id=r.company_id
         JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id AND a.cash_role='non_cash' AND a.cash_flow_category='investing'
        WHERE j.company_id=$1 AND j.id=ANY($2::uuid[])
        GROUP BY j.id,j.company_id,o.invoice_id,s.amount,s.paid_before,o.original_amount,a.id,a.code,a.name,a.name_ar,a.name_en
       HAVING SUM(l.debit-l.credit)>0
        ORDER BY j.id,a.code,a.id`,
      [companyId,settlements.map(journal=>journal[0]!.journal_id)],
    )).rows;
    for(const row of recognised){
      const total=cents(row.obligation_amount),before=cents(row.paid_before),after=before+cents(row.payment);
      if(total<=0n||cents(row.total)>total)continue;
      const value=roundedShare(cents(row.total),after,total)-roundedShare(cents(row.total),before,total);
      if(!material(value))continue;
      const list=shares.get(row.settlement_journal_id)??[];
      list.push({line:{account_id:row.account_id,code:row.code,name:row.name,name_ar:row.name_ar,name_en:row.name_en},value:-value});
      shares.set(row.settlement_journal_id,list);
    }
    return shares;
  }

  /**
   * Collected proceeds of asset disposals are investing (IAS 7.16(b)), although the receivable they settle is operating. Only the substance decides: the disposal journal must be
   * posted, dated on or before the end of the statement, and the money must settle the sale (or claim) linked to it. The share is the recorded proceeds, without VAT, over the
   * whole receivable; it is cumulative, so partial collections add up to the exact proceeds and the VAT part stays operating. A cash disposal carries its own cash line.
   * `$3` keeps earlier statements unchanged: a disposal recorded later never re-classifies a collection inside a period that ended before it.
   */
  private async disposalProceeds(db:QueryRunner,companyId:string,journals:CashFlowLine[][],end:string){
    const settlements=new Map<string,InvestingShare[]>(),direct=new Map<string,InvestingShare>();
    const own=journals.filter(journal=>journal[0]!.source_type==='asset_disposal'&&journal.some(line=>line.cash_role!=='non_cash')).map(journal=>journal[0]!.journal_id);
    const settling=journals.filter(journal=>(['obligation_settlement','document_settlement'].includes(journal[0]!.source_type??'')&&journal[0]!.source_id)||journal[0]!.reversal_of_journal_id).map(journal=>journal[0]!.journal_id);
    if(!own.length&&!settling.length)return{settlements,direct};
    const posted=`posted AS (
      SELECT d.id,j.id journal_id,d.disposal_proceeds proceeds,d.source_sale_document_id document_id,d.source_obligation_id,a.id account_id,a.code,a.name,a.name_ar,a.name_en
        FROM asset_disposals d JOIN journal_entries j ON j.company_id=d.company_id AND j.source_type='asset_disposal' AND j.source_id=d.id AND j.status='posted' AND j.accounting_date<=$3::date
        JOIN fixed_assets f ON f.id=d.asset_id AND f.company_id=d.company_id JOIN asset_categories c ON c.id=f.asset_category_id AND c.company_id=f.company_id
        LEFT JOIN asset_category_depreciation_policies p ON p.id=f.depreciation_policy_version_id AND p.company_id=f.company_id
        JOIN accounts a ON a.id=COALESCE(p.asset_account_id,c.asset_account_id) AND a.company_id=d.company_id WHERE d.company_id=$1 AND d.disposal_proceeds>0)`;
    const line=(row:InvestingLine):InvestingLine=>({account_id:row.account_id,code:row.code,name:row.name,name_ar:row.name_ar,name_en:row.name_en,kind:'asset_disposal'});
    if(own.length){
      for(const row of (await db.query<InvestingLine&{journal_id:string;proceeds:string}>(`WITH ${posted} SELECT journal_id,proceeds::text,account_id,code,name,name_ar,name_en FROM posted WHERE journal_id=ANY($2::uuid[])`,[companyId,own,end])).rows){
        direct.set(row.journal_id,{line:line(row),value:cents(row.proceeds)});
      }
    }
    // A corrected cash disposal and its reversal stay investing, in opposite directions, so neither reaches the operating part of an interim statement.
    for(const row of (await db.query<InvestingLine&{journal_id:string;proceeds:string}>(
      `SELECT x.journal_id,x.proceeds::numeric(18,2)::text proceeds,a.id account_id,a.code,a.name,a.name_ar,a.name_en FROM posted_source_corrections k
         CROSS JOIN LATERAL (VALUES (k.original_journal_id,(k.snapshot->>'disposal_proceeds')::numeric),(k.reversal_journal_id,-(k.snapshot->>'disposal_proceeds')::numeric)) x(journal_id,proceeds)
         JOIN fixed_assets f ON f.id=(k.snapshot->>'asset_id')::uuid AND f.company_id=k.company_id JOIN asset_categories c ON c.id=f.asset_category_id AND c.company_id=f.company_id
         LEFT JOIN asset_category_depreciation_policies p ON p.id=f.depreciation_policy_version_id AND p.company_id=f.company_id JOIN accounts a ON a.id=COALESCE(p.asset_account_id,c.asset_account_id) AND a.company_id=k.company_id
        WHERE k.company_id=$1 AND k.source_type='asset_disposal' AND k.snapshot->>'proceeds_cash_account_id' IS NOT NULL AND x.journal_id=ANY($2::uuid[])`,[companyId,[...own,...settling]])).rows)direct.set(row.journal_id,{line:line(row),value:cents(row.proceeds)});
    if(settling.length){
      const obligationOf=(document:string)=>`(SELECT o.id FROM obligations o WHERE o.company_id=$1 AND o.direction='receivable' AND NOT o.is_cancelled AND (o.document_id=${document}
        OR o.invoice_id IN (SELECT il.invoice_id FROM invoice_source_links il JOIN invoices i ON i.id=il.invoice_id AND i.company_id=il.company_id AND i.status='approved' AND i.direction='sales' WHERE il.company_id=$1 AND il.document_id=${document})) ORDER BY o.id LIMIT 1)`;
      const rows=(await db.query<InvestingLine&{settlement_journal_id:string;payment:string;paid_before:string;gross:string;total:string}>(
        `WITH ${posted}, sold AS (SELECT p.*,COALESCE(p.source_obligation_id,${obligationOf('p.document_id')}) obligation_id FROM posted p),
         settled AS (
           SELECT s.id,'obligation_settlement' source_type,s.obligation_id,NULL::uuid document_id,s.amount,s.created_at,COALESCE(s.posting_date,t.transaction_date) transaction_date FROM obligation_settlements s
             JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id WHERE s.company_id=$1 AND s.obligation_id IN (SELECT obligation_id FROM sold)
           UNION ALL
           SELECT s.id,'document_settlement',${obligationOf('s.document_id')},s.document_id,s.amount,s.created_at,COALESCE(s.posting_date,t.transaction_date) FROM document_settlements s
             JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id WHERE s.company_id=$1 AND EXISTS(SELECT 1 FROM sold)
           UNION ALL
           SELECT c.source_id,c.source_type,c.obligation_id,c.document_id,c.amount,c.source_created_at,c.original_date FROM posted_source_corrections c WHERE c.company_id=$1 AND c.source_type IN ('obligation_settlement','document_settlement') AND EXISTS(SELECT 1 FROM sold)
           UNION ALL
           SELECT c.reversal_journal_id,'settlement_correction',c.obligation_id,c.document_id,-c.amount,c.created_at,c.reversal_date FROM posted_source_corrections c WHERE c.company_id=$1 AND c.source_type IN ('obligation_settlement','document_settlement') AND EXISTS(SELECT 1 FROM sold)
         ), ordered AS (
           SELECT settled.*,COALESCE(SUM(amount) OVER (PARTITION BY COALESCE(obligation_id,document_id) ORDER BY transaction_date,created_at,id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) paid_before FROM settled
         )
         SELECT j.id settlement_journal_id,s.amount::text payment,s.paid_before::text,
                COALESCE((SELECT o.original_amount+obligation_adjustment_net(o.id,o.company_id,$3::date) FROM obligations o WHERE o.id=s.obligation_id AND o.company_id=$1),(SELECT d.total_amount FROM documents d WHERE d.id=s.document_id AND d.company_id=$1))::numeric(18,2)::text gross,
                x.account_id,x.code,x.name,x.name_ar,x.name_en,SUM(x.proceeds)::numeric(18,2)::text total
           FROM journal_entries j JOIN ordered s ON (s.id=j.source_id AND s.source_type=j.source_type) OR (s.id=j.id AND s.source_type='settlement_correction')
           JOIN sold x ON CASE WHEN s.obligation_id IS NOT NULL THEN x.obligation_id=s.obligation_id ELSE x.obligation_id IS NULL AND x.document_id=s.document_id END
          WHERE j.company_id=$1 AND j.id=ANY($2::uuid[])
          GROUP BY j.id,s.amount,s.paid_before,s.obligation_id,s.document_id,x.account_id,x.code,x.name,x.name_ar,x.name_en ORDER BY j.id,x.code`,[companyId,settling,end])).rows;
      for(const row of rows){
        const gross=cents(row.gross),total=cents(row.total),before=cents(row.paid_before),after=before+cents(row.payment);
        if(gross<=0n||total>gross||after>gross)continue;
        const value=roundedShare(total,after,gross)-roundedShare(total,before,gross);
        if(material(value))settlements.set(row.settlement_journal_id,[...(settlements.get(row.settlement_journal_id)??[]),{line:line(row),value}]);
      }
    }
    return{settlements,direct};
  }

  /** A manual journal that cannot be classified and its full reversal inside the same period move no cash together: both are left out, which is the supported way to replace a wrong entry. */
  private reversedPairs(journals:Map<string,CashFlowLine[]>,investing:Map<string,InvestingShare[]>,direct:Map<string,InvestingShare>){
    const excluded=new Set<string>();
    for(const [id,journal] of journals){
      const original=journal[0]!.reversal_of_journal_id;
      if(!original||journal[0]!.source_type||!journals.has(original))continue;
      const trial:CashFlowBlocker[]=[];
      this.classify(journals.get(original)!,{operating:new Map(),investing:new Map(),financing:new Map()},trial,investing.get(original),direct.get(original));
      if(trial.length){excluded.add(id);excluded.add(original);}
    }
    return excluded;
  }

  private classify(journal:CashFlowLine[],grouped:Record<Exclude<CashFlowCategory,'unmapped'>,Map<string,CashFlowRow>>,blockers:CashFlowBlocker[],investing:InvestingShare[]=[],disposal?:InvestingShare){
    const cash=journal.filter(line=>line.cash_role!=='non_cash'),counterparts=journal.filter(line=>line.cash_role==='non_cash');
    if(!cash.length){
      // The money left the bank as operating when a non-cash custody was funded, so an asset it pays for cannot be shown as investing without double counting.
      // Such payments are refused (custody-payment-cash-flow.ts); if the custody account is re-classified afterwards, the statement stops instead of misreporting.
      if(investing.length)blockers.push({journal_id:journal[0]!.journal_id,accounting_date:journal[0]!.accounting_date,reference:journal[0]!.reference,reason:'ambiguous',
        accounts:[...new Map([...counterparts,...investing.map(row=>row.line)].map(line=>[line.account_id,{account_id:line.account_id,code:line.code,name:line.name,name_ar:line.name_ar,name_en:line.name_en}])).values()]});
      return;
    }
    const cashNet=cash.reduce((sum,line)=>sum+amount(line),0n);
    if(!counterparts.length)return; // A cash/cash-equivalent-only journal is an internal transfer.
    const accounts=[...new Map(counterparts.map(line=>[line.account_id,{account_id:line.account_id,code:line.code,name:line.name,name_ar:line.name_ar,name_en:line.name_en}])).values()];
    const blocker=(reason:'unmapped'|'ambiguous'):CashFlowBlocker=>({journal_id:journal[0]!.journal_id,accounting_date:journal[0]!.accounting_date,reference:journal[0]!.reference,reason,accounts});
    if(!material(cashNet)){
      blockers.push(blocker('ambiguous'));return;
    }
    const add=(category:Exclude<CashFlowCategory,'unmapped'>,line:InvestingLine,value:bigint)=>{
      if(!material(value))return;
      const key=line.kind?`${line.account_id}:${line.kind}`:line.account_id,existing=grouped[category].get(key);
      grouped[category].set(key,{account_id:line.account_id,code:line.code,name:line.name,name_ar:line.name_ar,name_en:line.name_en,amount:money((existing?cents(existing.amount):0n)+value),...(line.kind?{kind:line.kind}:{})});
    };
    if(disposal){
      // Cash received by the disposal journal itself: up to the recorded proceeds it is investing. Entries posted before the exact-journal rule may also carry VAT; anything else stops.
      // The reversal of a corrected disposal is the same journal with the signs turned.
      const sign=disposal.value<0n?-1n:1n,net=cashNet*sign,proceeds=disposal.value*sign,output=(line:CashFlowLine)=>-amount(line)*sign;
      const extra=net-proceeds,vat=counterparts.filter(line=>line.account_type==='liability'&&line.cash_flow_category==='operating'&&output(line)>0n);
      if(extra>0n&&vat.reduce((sum,line)=>sum+output(line),0n)!==extra||net<0n){blockers.push(blocker('ambiguous'));return;}
      add('investing',disposal.line,extra>0n?disposal.value:cashNet);
      if(extra>0n)for(const line of vat)add('operating',line,-amount(line));
      return;
    }
    if(counterparts.some(line=>line.cash_flow_category==='unmapped')){
      blockers.push(blocker('unmapped'));return;
    }
    const movements=counterparts.map(line=>({line,value:-amount(line)})).filter(row=>material(row.value));
    // Lines of opposite signs are ambiguous only when they could belong to different activities. When every counterpart is operating (output VAT settled net of
    // input VAT, for example) the whole net payment is operating, whatever the signs.
    const mixedSigns=movements.some(row=>(row.value>0n)!==(cashNet>0n))&&movements.some(row=>row.line.cash_flow_category!=='operating');
    if(!movements.length||mixedSigns||movements.reduce((sum,row)=>sum+row.value,0n)!==cashNet){
      blockers.push(blocker('ambiguous'));return;
    }
    // Re-classify only a plain settlement: one operating counterpart (the payable) that absorbs the whole investing share.
    const control=movements.length===1&&movements[0]!.line.cash_flow_category==='operating'?movements[0]!:null;
    const moved=control?investing.reduce((sum,row)=>sum+row.value,0n):0n;
    const traced=control!==null&&(control.value<0n?moved<0n&&moved>=control.value:moved>0n&&moved<=control.value);
    if(traced)for(const row of investing)add('investing',row.line,row.value);
    for(const {line,value} of movements)add(line.cash_flow_category as Exclude<CashFlowCategory,'unmapped'>,line,traced?value-moved:value);
  }
}
