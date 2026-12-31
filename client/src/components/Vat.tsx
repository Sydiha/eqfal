import { IndependentScopeNote } from './IndependentScopeNote';
import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { formatMoney, subtractMoney, sumMoney } from '../money-format';
import { useTranslation } from 'react-i18next';
import { formatDisplayDate } from '../date-format';
import { Dialog } from './Dialog';
import { WorkspacePage, WorkspaceState } from './SharedUI';
import { VatReportActions } from './VatReportActions';
import { readQueryParameter } from '../navigation/queryState';
import { useFinancialScope } from '../context/financialScope';
import { matchVatPeriod } from '../context/vatPeriodMatch';
import { ApiError, apiErrorMessage, parseApiError, toApiError } from '../api/apiError';
import { apiFieldErrors, focusFirstInvalid, periodFormErrors, type FieldErrors } from '../forms/apiFieldErrors';
import { FieldError, fieldA11y } from './FieldError';
import { VatReturnPanel } from './VatReturnPanel';
import { VatAdjustments } from './VatAdjustments';
import { VatLedgerCheck, VatPeriodCoverage } from './VatLedgerCheck';
import './Vat.css';
import { DateInput } from './DateInput';

type Blockers={unapproved_documents:number;missing_reviews:number;pending_reviews:number;vat_recoverability_pending:number;vat_ledger_mismatches:number;vat_adjustments_pending:number;vat_accounts_missing?:number;total:number};
type Period={id:string;fiscal_year_id:string;period_start:string;period_end:string;status:'open'|'closed';ready:boolean;blockers:Blockers};
type FiscalYear={id:string;name:string;start_date:string;end_date:string};
type VatDocument={id:string;status:string;original_filename:string;document_type:'purchase'|'expense'|'sale';document_date:string|null;counterparty_name:string|null;total_amount:string|null;review_id:string|null;tax_date:string|null;treatment:'standard'|'zero_rated'|'exempt'|'out_of_scope'|null;taxable_amount:string|null;vat_amount:string|null;review_status:'pending'|'reviewed'|null;review_note:string|null;version:number|null;recoverability_status?:'not_applicable'|'fully_recoverable'|'non_recoverable'|'partially_recoverable'|'needs_review'|null;recoverable_vat_amount?:string|null;recoverability_reason?:string|null;carried_by_invoice?:boolean};
type InvoiceVat={direction?:'purchase';reviewed_vat_amount:string};
type NoteVat={direction:'sales'|'purchase';adjustment_type:'credit'|'debit';vat_amount:string};
type Reconciliation={invoices?:InvoiceVat[];invoice_adjustments?:NoteVat[]};
interface Props{canView:boolean;canReview:boolean;canClose:boolean;canReopen:boolean;canViewDocuments?:boolean;canViewAccounting?:boolean;canPostCorrection?:boolean;onNavigate?:(page:'documents'|'accounting'|'invoiceMappings',parameters:Record<string,string>)=>void;onUnauthorized:()=>void}
// One contribution rule shared by the summary drill-down buttons and the drill-down register filter.
const contributes=(d:VatDocument)=>d.carried_by_invoice===true||(d.review_status==='reviewed'&&Number(d.vat_amount??0)>0);
const needsRecoverability=(d:VatDocument)=>(d.document_type==='purchase'||d.document_type==='expense')&&d.review_status==='reviewed'&&Number(d.vat_amount??0)>0&&(!d.recoverability_status||d.recoverability_status==='needs_review');
function RecoverabilityFields({doc,t}:{doc:VatDocument;t:(key:string)=>string}){
 const [status,setStatus]=useState<string>(doc.recoverability_status??'needs_review');
 return <>
  <label>{t('vat.recoverabilityStatus')}<select name="recoverability_status" value={status} onChange={e=>setStatus(e.target.value)}><option value="needs_review">{t('vat.recoverabilityNeedsReview')}</option><option value="fully_recoverable">{t('vat.recoverabilityFull')}</option><option value="non_recoverable">{t('vat.recoverabilityNone')}</option><option value="partially_recoverable">{t('vat.recoverabilityPartial')}</option></select></label>
  {status==='partially_recoverable'&&<label>{t('vat.recoverableAmount')}<input name="recoverable_vat_amount" inputMode="decimal" required defaultValue={doc.recoverable_vat_amount??''}/></label>}
  <label>{t('vat.recoverabilityReason')}<input name="recoverability_reason" maxLength={500} defaultValue={doc.recoverability_reason??''}/></label>
 </>;
}
async function api(url:string,options:RequestInit,onUnauthorized:()=>void){const response=await fetch(url,{credentials:'same-origin',...options});if(response.status===401)onUnauthorized();if(!response.ok)throw await parseApiError(response);return response;}

export function Vat({canView,canReview,canClose,canReopen,canViewDocuments=false,canViewAccounting=false,canPostCorrection=false,onNavigate=()=>undefined,onUnauthorized}:Props){
 const {t,i18n}=useTranslation();
 const scope=useFinancialScope();
 const [periods,setPeriods]=useState<Period[]>([]);const [years,setYears]=useState<FiscalYear[]>([]);const [selectedId,setSelectedId]=useState<string|null>(null);const [loadedDocuments,setDocuments]=useState<VatDocument[]>([]);const [loadedFor,setLoadedFor]=useState<string|null>(null);const [selectedDocument,setSelectedDocument]=useState<VatDocument|null>(null);const [search,setSearch]=useState('');const [reviewFilter,setReviewFilter]=useState('');const [typeFilter,setTypeFilter]=useState('');const [treatmentFilter,setTreatmentFilter]=useState('');const [loading,setLoading]=useState(canView);const [error,setError]=useState(false);const [creating,setCreating]=useState(false);const [editing,setEditing]=useState<VatDocument|null>(null);const [reopen,setReopen]=useState<Period|null>(null);const [saving,setSaving]=useState(false);const [actionError,setActionError]=useState<string|null>(null);const [periodErrors,setPeriodErrors]=useState<FieldErrors>({});const createRef=useRef<HTMLFormElement>(null);
 const [reconciliation,setReconciliation]=useState<Reconciliation>({});
 const [ledgerCard,setLedgerCard]=useState(false);
 const [adjusting,setAdjusting]=useState<VatDocument|null>(null);
 const [side,setSide]=useState<''|'output'|'input'|'net'>('');
 const selected=periods.find(p=>p.id===selectedId)??null;
 // Details are bound to the period they were loaded for: never show another period's documents/totals/actions under the selected one.
 const documents=useMemo(()=>loadedFor!==null&&loadedFor===selectedId?loadedDocuments:[],[loadedDocuments,loadedFor,selectedId]);
 const detailLoading=selectedId!==null&&loadedFor!==selectedId;
 const periodsSeq=useRef(0);const detailSeq=useRef(0);const selectionSource=useRef<'manual'|'auto'|'default'|null>(null);
 const loadPeriods=async(quiet=false)=>{const seq=++periodsSeq.current;if(!quiet)setLoading(true);setError(false);try{const [p,y]=await Promise.all([api('/api/vat-periods',{},onUnauthorized),api('/api/fiscal-years',{},onUnauthorized)]);const next=((await p.json()) as {periods:Period[]}).periods;if(seq!==periodsSeq.current)return;const from=readQueryParameter('vatFrom'),to=readQueryParameter('vatTo');const requested=from&&to?next.find(period=>period.period_start===from&&period.period_end===to):null;setPeriods(next);setYears(((await y.json()) as {fiscalYears:FiscalYear[]}).fiscalYears);if(requested)selectionSource.current='manual';setSelectedId(current=>requested?.id??(current&&next.some(x=>x.id===current)?current:(scope&&scope.ready?null:(selectionSource.current='default',next[0]?.id??null))));}catch{setError(true)}finally{setLoading(false)}};
 const loadDetail=async(id:string)=>{const seq=++detailSeq.current;try{const response=await api(`/api/vat-periods/${id}`,{},onUnauthorized);const data=await response.json() as {period:Period;documents:VatDocument[];reconciliation?:Reconciliation};if(seq!==detailSeq.current)return;setLoadedFor(id);setPeriods(current=>current.map(p=>p.id===id?data.period:p));setDocuments(data.documents);setReconciliation(data.reconciliation??{});setSelectedDocument(current=>current?data.documents.find(document=>document.id===current.id)??null:null);}catch{if(seq===detailSeq.current)setError(true)}};
 useEffect(()=>{if(canView)void loadPeriods();// eslint-disable-next-line react-hooks/exhaustive-deps
 },[canView]);
 useEffect(()=>{setSide('');setSelectedDocument(null);setAdjusting(null);if(selectedId)void loadDetail(selectedId);else{detailSeq.current++;setDocuments([]);setLoadedFor(null)}// eslint-disable-next-line react-hooks/exhaustive-deps
 },[selectedId]);
 const vatMatch=useMemo(()=>matchVatPeriod(scope,periods),[scope?.key,scope?.ready,periods]);
 const syncedScope=useRef<string|null>(null);
 // Follow the header month only when exactly one VAT period contains it; apply once per header scope change so a later manual choice is kept.
 useEffect(()=>{if(!scope||periods.length===0||vatMatch.kind==='pending')return;if(syncedScope.current===scope.key)return;syncedScope.current=scope.key;if(vatMatch.kind==='match'){selectionSource.current='auto';setSelectedId(vatMatch.id)}else if(selectionSource.current!=='manual'){selectionSource.current=null;setSelectedId(null);setSelectedDocument(null)}},[scope?.key,vatMatch,periods.length]);
 // Reviewed documents plus approved invoices and their notes; adjustments to closed periods are listed separately.
 const totals=useMemo(()=>{const sums=documents.reduce((acc,d)=>{if(d.review_status!=='reviewed'||!d.vat_amount)return acc;if(d.document_type==='sale')acc.output.push(d.vat_amount);else acc.input.push(d.vat_amount);return acc},{input:[] as string[],output:[] as string[]});if(loadedFor===selectedId){for(const invoice of reconciliation.invoices??[])(invoice.direction==='purchase'?sums.input:sums.output).push(invoice.reviewed_vat_amount);for(const note of reconciliation.invoice_adjustments??[])(note.direction==='purchase'?sums.input:sums.output).push(note.adjustment_type==='credit'?subtractMoney('0',note.vat_amount):note.vat_amount)}return sums},[documents,reconciliation,loadedFor,selectedId]);
 const visibleDocuments=useMemo(()=>{const query=search.trim().toLocaleLowerCase();return documents.filter(d=>(!query||[d.original_filename,d.counterparty_name,d.review_note].some(value=>value?.toLocaleLowerCase().includes(query)))&&(!reviewFilter||(reviewFilter==='not_reviewed'?!d.review_status&&!d.carried_by_invoice:reviewFilter==='recoverability'?needsRecoverability(d):d.review_status===reviewFilter))&&(!typeFilter||d.document_type===typeFilter)&&(!treatmentFilter||d.treatment===treatmentFilter)&&(!side||(contributes(d)&&(side==='net'||(side==='output')===(d.document_type==='sale')))))},[documents,search,reviewFilter,typeFilter,treatmentFilter,side]);
 const ar=i18n.language.startsWith('ar');
 if(!canView)return <WorkspacePage><WorkspaceState>{t('vat.noAccess')}</WorkspaceState></WorkspacePage>;
 const refresh=async(quiet=false)=>{await loadPeriods(quiet);if(selectedId)await loadDetail(selectedId)};
 // A failed action keeps its form open and explains the stable server code; the raw server text is never shown.
 const fail=(reason:unknown)=>setActionError(apiErrorMessage(toApiError(reason),t)??t('vat.actionError'));
 const create=async(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();const data=new FormData(event.currentTarget);const local=periodFormErrors({fiscal_year_id:String(data.get('fiscal_year_id')??''),period_start:String(data.get('period_start')??''),period_end:String(data.get('period_end')??'')},t);setPeriodErrors(local);if(Object.keys(local).length){focusFirstInvalid(createRef.current);return;}setSaving(true);setActionError(null);try{await api('/api/vat-periods',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({fiscal_year_id:data.get('fiscal_year_id'),period_start:data.get('period_start'),period_end:data.get('period_end')})},onUnauthorized);setCreating(false);setPeriodErrors({});await loadPeriods()}catch(reason){const named=reason instanceof ApiError&&reason.status===400?apiFieldErrors(reason,t):null;if(named){setPeriodErrors({...Object.fromEntries(named.invalid.map(n=>[n,''])),...named.messages});focusFirstInvalid(createRef.current);}else fail(reason)}finally{setSaving(false)}};
 const close=async(period:Period)=>{setSaving(true);setActionError(null);try{await api(`/api/vat-periods/${period.id}/close`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'},onUnauthorized);await refresh()}catch(reason){fail(reason)}finally{setSaving(false)}};
 const submitReopen=async(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();if(!reopen)return;const reason=String(new FormData(event.currentTarget).get('reason')??'').trim();if(!reason)return;setSaving(true);setActionError(null);try{await api(`/api/vat-periods/${reopen.id}/reopen`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({reason})},onUnauthorized);setReopen(null);await refresh()}catch(reason){fail(reason)}finally{setSaving(false)}};
 const recoverabilityBody=(doc:VatDocument,data:FormData)=>{
  // Only purchase/expense VAT above zero carries a recoverability decision; the server derives the rest.
  const vat=String(data.get('vat_amount')??'');const status=String(data.get('recoverability_status')??'');
  if((doc.document_type!=='purchase'&&doc.document_type!=='expense')||!status||!(Number(vat)>0))return{};
  const reason=String(data.get('recoverability_reason')??'').trim();
  const amount=status==='fully_recoverable'?vat:status==='non_recoverable'?'0.00':status==='partially_recoverable'?String(data.get('recoverable_vat_amount')??''):undefined;
  return{recoverability_status:status,...(amount!==undefined?{recoverable_vat_amount:amount}:{}),...(reason?{recoverability_reason:reason}:{})};
 };
 const saveReview=async(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();if(!editing)return;const data=new FormData(event.currentTarget);const status=String(data.get('review_status'));const body=status==='pending'?{tax_date:data.get('tax_date'),treatment:null,taxable_amount:null,vat_amount:null,review_status:'pending',review_note:data.get('review_note')||null,...(editing.version?{version:editing.version}:{})}:{tax_date:data.get('tax_date'),treatment:data.get('treatment'),taxable_amount:String(data.get('taxable_amount')??''),vat_amount:String(data.get('vat_amount')??''),review_status:'reviewed',review_note:data.get('review_note')||null,...recoverabilityBody(editing,data),...(editing.version?{version:editing.version}:{})};setSaving(true);setActionError(null);try{await api(`/api/documents/${editing.id}/vat-review`,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)},onUnauthorized);setEditing(null);if(selectedId)await loadDetail(selectedId);await loadPeriods()}catch(reason){fail(reason)}finally{setSaving(false)}};
 const rangeLabel=(period:Period)=><span className="vat-range" dir="ltr"><bdi dir="rtl">{formatDisplayDate(period.period_start,i18n.language)}</bdi> — <bdi dir="rtl">{formatDisplayDate(period.period_end,i18n.language)}</bdi></span>;
 const optionLabel=(period:Period)=>`\u2067${formatDisplayDate(period.period_start,i18n.language)}\u2069 — \u2067${formatDisplayDate(period.period_end,i18n.language)}\u2069`;
 const reviewLabel=(d:VatDocument)=>d.carried_by_invoice?t('vat.carriedByInvoice'):d.review_status?t(`vat.${d.review_status}`):d.status==='approved'?t('vat.notReviewed'):t('vat.documentNotApproved');
 const reviewTone=(d:VatDocument)=>d.carried_by_invoice||d.review_status==='reviewed'?'ok':d.review_status==='pending'?'warn':'neutral';
 const canEdit=(d:VatDocument)=>canReview&&selected?.status==='open'&&d.status==='approved'&&!d.carried_by_invoice;
 const amount=(value:string|null)=><bdi dir="ltr">{value??'—'}</bdi>;
 const showRegister=(filter:'not_reviewed'|'pending'|'recoverability')=>()=>{
  const matches=filter==='recoverability'?documents.filter(needsRecoverability):[];
  setReviewFilter(filter);
  // A single pending-recoverability document opens its detail pane so "Edit VAT review" is immediately visible; nothing is edited or submitted.
  if(filter==='recoverability'){setSearch('');setTypeFilter('');setTreatmentFilter('')}
  setSelectedDocument(matches.length===1?matches[0]!:null);
  window.setTimeout(()=>document.getElementById('vat-register')?.scrollIntoView?.({block:'start'}),0)};
 // A blocker is actionable only when it has a safe existing destination the user is allowed to open; otherwise it stays informational.
 const blockerRows:{key:string;label:string;count:number;action:(()=>void)|null}[]=selected?[
  {key:'unapproved',label:t('vat.unapprovedLabel'),count:selected.blockers.unapproved_documents,action:canViewDocuments?()=>onNavigate('documents',{from:selected.period_start,to:selected.period_end}):null},
  {key:'missing',label:t('vat.missingReviewsLabel'),count:selected.blockers.missing_reviews,action:showRegister('not_reviewed')},
  {key:'pending',label:t('vat.pendingReviewsLabel'),count:selected.blockers.pending_reviews,action:showRegister('pending')},
  {key:'recoverability',label:t('vat.recoverabilityLabel'),count:selected.blockers.vat_recoverability_pending??0,action:showRegister('recoverability')},
  {key:'ledger',label:t('vat.ledgerMismatchLabel'),count:selected.blockers.vat_ledger_mismatches??0,action:!ledgerCard?(canViewAccounting?()=>onNavigate('accounting',{accountingTab:'sources',sourceFrom:selected.period_start,sourceTo:selected.period_end}):null):()=>{const panel=document.getElementById('vat-ledger-check');panel?.scrollIntoView?.({block:'start'});panel?.focus?.({preventScroll:true})}},
  {key:'adjustments',label:t('vat.adjustmentsPendingLabel'),count:selected.blockers.vat_adjustments_pending??0,action:()=>{const panel=document.getElementById('vat-adjustments');panel?.scrollIntoView?.({block:'start'});panel?.focus?.({preventScroll:true})}},
  ...(selected.blockers.vat_accounts_missing?[{key:'accounts',label:t('vatLedger.accountsBlocker'),count:selected.blockers.vat_accounts_missing,action:()=>onNavigate('invoiceMappings',{})}]:[])]:[];
 const hasFilters=Boolean(search||reviewFilter||typeFilter||treatmentFilter||side);
 // Summary figures are sums of reviewed documents already loaded in the register, so drilling in only filters that register (no recalculation).
 const drill=(next:'output'|'input'|'net')=>()=>{const active=side===next;setSide(active?'':next);if(!active){setSearch('');setReviewFilter('');setTypeFilter('');setTreatmentFilter('');setSelectedDocument(null);window.setTimeout(()=>document.getElementById('vat-register')?.scrollIntoView?.({block:'start'}),0)}};
 // A figure is drillable only when a reviewed document with VAT > 0 actually contributes to it; otherwise it stays plain text.
 const hasOutput=documents.some(d=>contributes(d)&&d.document_type==='sale'),hasInput=documents.some(d=>contributes(d)&&d.document_type!=='sale');
 const drillable={output:hasOutput,input:hasInput,net:hasOutput||hasInput};
 const drillValue=(key:'output'|'input'|'net',value:string)=>detailLoading?<bdi dir="ltr" aria-busy="true">…</bdi>:drillable[key]?<button type="button" className={`vat-drill${side===key?' is-active':''}`} aria-pressed={side===key} aria-label={`${t(key==='output'?'vat.outputVat':key==='input'?'vat.inputVat':'vat.netVat')}: ${t('vat.drillAction')}`} onClick={drill(key)}><bdi dir="ltr">{formatMoney(value)}</bdi></button>:<bdi dir="ltr">{formatMoney(value)}</bdi>;
 const currency=t('vat.currency');
 return <section className="panel vat-view" aria-labelledby="vat-title">
  <header className="vat-header"><h2 id="vat-title">{t('vat.title')}</h2><p>{t('vat.description')}</p></header>
  <IndependentScopeNote page="vat"/>
  {actionError&&!creating&&!editing&&!reopen&&<WorkspaceState tone="error">{actionError}</WorkspaceState>}
  {error&&<WorkspaceState tone="error" action={<button onClick={()=>void refresh()}>{t('common.retry')}</button>}>{t('vat.error')}</WorkspaceState>}
  {loading?<WorkspaceState>{t('vat.loading')}</WorkspaceState>:periods.length===0?<>{canClose&&<div className="vat-card vat-periods"><button className="vat-primary" onClick={()=>{setActionError(null);setCreating(true)}}>{t('vat.createPeriod')}<svg className="vat-icon" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg></button></div>}<WorkspaceState>{t('vat.empty')}</WorkspaceState></>:<>
   <section className="vat-card vat-periods" aria-label={t('vat.period')}>
    <label className="vat-periods__select"><span>{t('vat.period')}</span><select dir="ltr" value={selectedId??''} onChange={e=>{selectionSource.current='manual';setSelectedId(e.target.value);setSelectedDocument(null)}}>{selectedId===null&&<option value="" disabled>{t('vat.scope.choose')}</option>}{periods.map(p=><option key={p.id} value={p.id}>{optionLabel(p)}</option>)}</select></label>
    {selected&&<>{rangeLabel(selected)}<span className={`vat-badge vat-badge--${selected.status==='open'?'ok':'closed'}`}>{t(`vat.${selected.status}`)}</span></>}
    {scope&&(()=>{const m=scope.month?.slice(0,7)??'';const text=vatMatch.kind==='pending'?null:vatMatch.kind==='match'?(selected&&selected.id===vatMatch.id?t('vat.scope.followed',{month:m}):t('vat.scope.manual',{month:m})):!selected?(vatMatch.kind==='year'?t('vat.scope.yearChoose'):vatMatch.kind==='none'?t('vat.scope.noneChoose',{month:m}):t('vat.scope.ambiguousChoose',{month:m})):vatMatch.kind==='year'?t('vat.scope.year'):vatMatch.kind==='none'?t('vat.scope.none',{month:m}):t('vat.scope.ambiguous',{month:m});return text?<p className="vat-scope-note" role="note" data-testid="vat-scope-note">{text}</p>:null})()}
    {canClose&&<button className="vat-primary vat-periods__create" onClick={()=>{setActionError(null);setCreating(true)}}>{t('vat.createPeriod')}<svg className="vat-icon" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg></button>}
   </section>
   {selected&&<section className={`vat-card vat-readiness ${selected.status}`} aria-label={t('vat.readinessTitle')}>
    <div className="vat-readiness__summary">
     <div className="vat-readiness__titles"><h3>{t('vat.readinessTitle')}</h3><p><strong>{selected.ready?t('vat.ready'):t('vat.blocked',{count:selected.blockers.total})}</strong></p></div>
     <span className={`vat-badge vat-badge--${selected.ready?'ok':'warn'}`}>{selected.ready?t('vat.ready'):t('vat.notReady')}</span>
    </div>
    <ul className="vat-blockers">{blockerRows.map(({key,label,count,action})=><li key={key}>{action&&count>0?<button type="button" className="vat-blocker-link" onClick={action}>{label}</button>:<span>{label}</span>}<b>{count}</b><span className={`vat-badge vat-badge--${count===0?'ok':'warn'}`}>{count===0?t('vat.noBlockers'):t('vat.hasBlockers')}</span></li>)}</ul>
    <div className="vat-readiness__close">
     <div className="vat-readiness__actions">{canClose&&selected.status==='open'&&<button className={selected.ready?'vat-dark':'vat-disabled'} disabled={!selected.ready||saving} onClick={()=>void close(selected)}>{t('vat.closePeriod')}{!selected.ready&&<svg className="vat-icon" viewBox="0 0 14 14" aria-hidden="true"><rect x="2.5" y="6" width="9" height="6" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3"/><path d="M4.5 6V4.5a2.5 2.5 0 015 0V6" fill="none" stroke="currentColor" strokeWidth="1.3"/></svg>}</button>}{canReopen&&selected.status==='closed'&&<button className="vat-ghost" disabled={saving} onClick={()=>{setActionError(null);setReopen(selected)}}>{t('vat.reopenPeriod')}</button>}{selected.status==='closed'&&<VatReportActions periodId={selected.id} language={i18n.language} onError={()=>setError(true)}/>}</div>
     {selected.status==='open'&&!selected.ready&&<div className="vat-readiness__reason"><p>{t('vat.closeUnavailable')}</p><p>{t('vat.nextStep')}</p></div>}
    </div>
   </section>}
   {selected?.status==='closed'&&<VatReturnPanel periodId={selected.id} canClose={canClose} onUnauthorized={onUnauthorized} onChanged={()=>void refresh()}/>}
   {selected&&!detailLoading&&<VatLedgerCheck start={selected.period_start} end={selected.period_end} reloadKey={loadedDocuments} canCorrect={canReview&&canPostCorrection} canViewAccounting={canViewAccounting} onNavigate={onNavigate} onUnauthorized={onUnauthorized} onApplicable={setLedgerCard} onChanged={()=>void refresh(true)}/>}
   {selected&&!detailLoading&&<VatAdjustments periodId={selected.id} periods={periods} canReview={canReview} pending={selected.blockers.vat_adjustments_pending??0} target={adjusting} onTargetDone={()=>setAdjusting(null)} onUnauthorized={onUnauthorized} onChanged={()=>void refresh()}/>}
   <section className="vat-card vat-summary" aria-label={t('vat.summaryTitle')}>
    <dl className="vat-summary__values">
     <div><dt>{t('vat.outputVat')}</dt><dd>{drillValue('output',sumMoney(totals.output))}<small>{currency}</small></dd></div>
     <div><dt>{t('vat.inputVat')}</dt><dd>{drillValue('input',sumMoney(totals.input))}<small>{currency}</small></dd></div>
     <div><dt>{t('vat.netVat')}</dt><dd>{drillValue('net',subtractMoney(sumMoney(totals.output),sumMoney(totals.input)))}<small>{currency}</small></dd></div>
    </dl>
    <p className="vat-summary__note">{t('vat.summaryNote')}</p>
   </section>
   <div className="vat-filters">
    <div className="vat-search"><input type="search" aria-label={t('vat.search')} value={search} placeholder={t('vat.searchPlaceholder')} onChange={e=>setSearch(e.target.value)}/></div>
    <div className="vat-filter"><span aria-hidden="true">{t('vat.reviewStatus')}:</span><select aria-label={t('vat.reviewStatus')} value={reviewFilter} onChange={e=>setReviewFilter(e.target.value)}><option value="">{t('vat.all')}</option><option value="reviewed">{t('vat.reviewed')}</option><option value="pending">{t('vat.pending')}</option><option value="not_reviewed">{t('vat.notReviewed')}</option><option value="recoverability">{t('vat.recoverabilityFilter')}</option></select></div>
    <div className="vat-filter"><span aria-hidden="true">{t('vat.type')}:</span><select aria-label={t('vat.type')} value={typeFilter} onChange={e=>setTypeFilter(e.target.value)}><option value="">{t('vat.all')}</option>{['purchase','expense','sale'].map(x=><option key={x} value={x}>{t(`documents.intake.types.${x}`)}</option>)}</select></div>
    <div className="vat-filter"><span aria-hidden="true">{t('vat.treatment')}:</span><select aria-label={t('vat.treatment')} value={treatmentFilter} onChange={e=>setTreatmentFilter(e.target.value)}><option value="">{t('vat.all')}</option>{['standard','zero_rated','exempt','out_of_scope'].map(x=><option key={x} value={x}>{t(`vat.treatments.${x}`)}</option>)}</select></div>
    {hasFilters&&<button className="vat-ghost" onClick={()=>{setSearch('');setReviewFilter('');setTypeFilter('');setTreatmentFilter('');setSide('')}}>{t('vat.clearFilters')}</button>}
   </div>
   {detailLoading?<WorkspaceState>{t('vat.scope.detailsLoading')}</WorkspaceState>:documents.length===0?<WorkspaceState>{t('vat.noDocuments')}</WorkspaceState>:<div className={`vat-workspace${selectedDocument?' has-detail':''}`}>
    <section id="vat-register" className="vat-card vat-register" aria-label={t('vat.registerTitle')}>
     <div className="vat-register__heading"><h3>{t('vat.registerTitle')}</h3>{side&&<span className="vat-chip" role="status">{t(`vat.drillActive.${side}`)}</span>}<span className="vat-muted">{t('vat.resultCount',{count:visibleDocuments.length})} • {t('vat.amountsIn',{currency})}</span></div>
     <div className="vat-table-wrap"><table><thead><tr><th>{t('vat.document')}</th><th>{ar?'العميل / المورد':'Customer / Supplier'}</th><th>{t('vat.documentDate')}</th><th>{t('vat.type')}</th><th>{t('vat.total')}</th><th>{t('vat.vatAmount')}</th><th>{t('vat.reviewStatus')}</th><th>{t('vat.actions')}</th></tr></thead><tbody>{visibleDocuments.map(d=><tr key={d.id} tabIndex={0} aria-selected={selectedDocument?.id===d.id} className={selectedDocument?.id===d.id?'is-selected':undefined} onClick={()=>setSelectedDocument(d)} onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==='Enter'||e.key===' ')){e.preventDefault();setSelectedDocument(d)}}}><td>{d.original_filename}</td><td>{d.counterparty_name??'—'}</td><td>{d.document_date?formatDisplayDate(d.document_date,i18n.language):'—'}</td><td>{t(`documents.intake.types.${d.document_type}`)}</td><td>{d.total_amount??'—'}</td><td>{d.vat_amount??'—'}</td><td><span className={`vat-badge vat-badge--${reviewTone(d)}`}>{reviewLabel(d)}</span></td><td>{canEdit(d)?<button className="vat-link" onClick={event=>{event.stopPropagation();setEditing(d)}}>{d.review_id?t('vat.editReview'):t('vat.review')}</button>:'—'}</td></tr>)}</tbody></table>{visibleDocuments.length===0&&<WorkspaceState>{t('vat.noResults')}</WorkspaceState>}</div>
     <p className="vat-register__count">{t('vat.showing',{count:visibleDocuments.length,total:documents.length})}</p>
    </section>
    {selectedDocument&&<aside className="vat-card vat-detail" aria-label={t('vat.documentDetails')}>
     <div className="vat-detail__header"><h3>{t('vat.detailTitle')}</h3><button className="vat-close" onClick={()=>setSelectedDocument(null)} aria-label={t('common.close')}>×</button></div>
     <div className="vat-detail__identity"><h4>{selectedDocument.original_filename}</h4><span className={`vat-badge vat-badge--${reviewTone(selectedDocument)}`}>{reviewLabel(selectedDocument)}</span></div>
     <dl className="vat-detail__rows">
      <div><dt>{t('vat.taxDate')}</dt><dd>{selectedDocument.tax_date?formatDisplayDate(selectedDocument.tax_date,i18n.language):'—'}</dd></div>
      <div className="vat-detail__stack"><dt>{t('vat.treatment')}</dt><dd>{selectedDocument.treatment?t(`vat.treatments.${selectedDocument.treatment}`):'—'}</dd></div>
      <div className="vat-detail__sep"><dt>{t('vat.taxable')} ({currency})</dt><dd>{amount(selectedDocument.taxable_amount)}</dd></div>
      <div><dt>{t('vat.vatAmount')} ({currency})</dt><dd>{amount(selectedDocument.vat_amount)}</dd></div>
     </dl>
     {selectedDocument.total_amount&&selectedDocument.taxable_amount&&selectedDocument.vat_amount&&<div className="vat-detail__compare"><span>{t('vat.totalFormula')}</span><bdi dir="ltr">{selectedDocument.total_amount} = {selectedDocument.taxable_amount} + {selectedDocument.vat_amount}</bdi></div>}
     <dl className="vat-detail__rows"><div><dt>{t('vat.note')}</dt><dd>{selectedDocument.review_note??'—'}</dd></div></dl>
     {canReview&&selected?.status==='closed'&&selectedDocument.review_status==='reviewed'&&<button type="button" className="vat-ghost vat-detail__edit" onClick={()=>setAdjusting(selectedDocument)}>{t('vat.adjustment.create')}</button>}
     {canEdit(selectedDocument)&&<button className="vat-ghost vat-detail__edit" onClick={()=>{setActionError(null);setEditing(selectedDocument)}}>{selectedDocument.review_id?t('vat.editReview'):t('vat.review')}<svg className="vat-icon" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 12l.6-2.6L9.5 2.5l2 2-6.9 6.9L2 12z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round"/></svg></button>}
    </aside>}
   </div>}
  </>}
  {!loading&&!error&&<VatPeriodCoverage years={years} defaultYearId={selected?.fiscal_year_id??scope?.fiscalYearId??null} reloadKey={periods} canClose={canClose} onSelect={id=>{selectionSource.current='manual';setSelectedId(id);setSelectedDocument(null);document.getElementById('vat-title')?.scrollIntoView?.({block:'start'})}} onUnauthorized={onUnauthorized} onChanged={()=>void refresh(true)}/>}
  {creating&&<Dialog title={t('vat.createPeriod')} busy={saving} onClose={()=>{setActionError(null);setPeriodErrors({});setCreating(false)}}><form ref={createRef} className="form-grid" onSubmit={create} noValidate><label>{t('vat.fiscalYear')}<select name="fiscal_year_id" required {...fieldA11y('vat-fiscal_year_id','fiscal_year_id' in periodErrors)}>{years.map(y=><option key={y.id} value={y.id}>{y.name}</option>)}</select>{periodErrors.fiscal_year_id&&<FieldError id="vat-fiscal_year_id-error">{periodErrors.fiscal_year_id}</FieldError>}</label><label>{t('vat.start')}<DateInput name="period_start" required {...fieldA11y('vat-period_start','period_start' in periodErrors)}/>{periodErrors.period_start&&<FieldError id="vat-period_start-error">{periodErrors.period_start}</FieldError>}</label><label>{t('vat.end')}<DateInput name="period_end" required {...fieldA11y('vat-period_end','period_end' in periodErrors)}/>{periodErrors.period_end&&<FieldError id="vat-period_end-error">{periodErrors.period_end}</FieldError>}</label>{actionError&&<WorkspaceState tone="error">{actionError}</WorkspaceState>}<div className="modal-actions"><button type="button" onClick={()=>setCreating(false)}>{t('common.cancel')}</button><button className="primary" disabled={saving}>{t('common.save')}</button></div></form></Dialog>}
  {editing&&<Dialog title={t('vat.review')} busy={saving} onClose={()=>{setActionError(null);setEditing(null)}}><form className="form-grid" onSubmit={saveReview}><label>{t('vat.taxDate')}<DateInput name="tax_date" required defaultValue={editing.tax_date??editing.document_date??''}/></label><label>{t('vat.reviewStatus')}<select name="review_status" defaultValue={editing.review_status??'reviewed'}><option value="reviewed">{t('vat.reviewed')}</option><option value="pending">{t('vat.pending')}</option></select></label><label>{t('vat.treatment')}<select name="treatment" defaultValue={editing.treatment??'standard'}><option value="standard">{t('vat.treatments.standard')}</option><option value="zero_rated">{t('vat.treatments.zero_rated')}</option><option value="exempt">{t('vat.treatments.exempt')}</option><option value="out_of_scope">{t('vat.treatments.out_of_scope')}</option></select></label><label>{t('vat.taxable')}<input name="taxable_amount" inputMode="decimal" defaultValue={editing.taxable_amount??''}/></label><label>{t('vat.vatAmount')}<input name="vat_amount" inputMode="decimal" defaultValue={editing.vat_amount??''}/></label>{(editing.document_type==='purchase'||editing.document_type==='expense')&&<RecoverabilityFields key={editing.id} doc={editing} t={t}/>}<label>{t('vat.note')}<textarea name="review_note" maxLength={500} defaultValue={editing.review_note??''}/></label>{actionError&&<WorkspaceState tone="error">{actionError}</WorkspaceState>}<div className="modal-actions"><button type="button" onClick={()=>setEditing(null)}>{t('common.cancel')}</button><button className="primary" disabled={saving}>{t('common.save')}</button></div></form></Dialog>}
  {reopen&&<Dialog title={t('vat.reopenPeriod')} busy={saving} onClose={()=>{setActionError(null);setReopen(null)}}><form className="form-grid" onSubmit={submitReopen}><label>{t('vat.reason')}<textarea name="reason" required maxLength={500}/></label>{actionError&&<WorkspaceState tone="error">{actionError}</WorkspaceState>}<div className="modal-actions"><button type="button" onClick={()=>{setActionError(null);setReopen(null)}}>{t('common.cancel')}</button><button className="primary" disabled={saving}>{t('vat.reopenPeriod')}</button></div></form></Dialog>}
 </section>;
}
