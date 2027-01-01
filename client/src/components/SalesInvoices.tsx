import {FormEvent,KeyboardEvent,ReactNode,RefObject,useCallback,useEffect,useRef,useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Dialog} from './Dialog';
import {formatDisplayDateLtr} from '../date-format';
import {formatPercentage} from '../percentage-format';
import {isolateLtrText,LtrValue} from './LtrValue';
import {clearQueryParameters,readQueryParameter,writeQueryParameters} from '../navigation/queryState';
import {INVOICE_STATUSES,InvoiceCaps,PAGE_SIZE,deleteAction,nextAction,settlementAction,sumDecimalStrings} from './invoiceWorkspaceLogic';
import {InvoiceNotes} from './InvoiceNotes';
import {PurchaseAccountField,carriesVat,enteredRate,treatmentsFor,usePurchaseOptions} from './purchaseLines';
import {RecurringInvoices} from './RecurringInvoices';
import {IndependentScopeNote} from './IndependentScopeNote';
import {UUID_PATTERN} from './obligationSettlementLogic';
import './SalesInvoices.css';
import { formatMoney, normalizeMoneyInput, parseMoneyInput } from '../money-format';
import { DateInput } from './DateInput';
import { localizedAccountName } from './accounting-contracts';

/**
 * One invoice workspace for both directions (sales and purchase). Amounts, numbering, VAT, obligations and journals are
 * always decided by the server; this component only collects raw inputs, offers the next permitted action and navigates.
 */
export type SalesInvoiceCapabilities=InvoiceCaps;
export type InvoiceDirection='sales'|'purchase';
type Line={id?:string;line_number?:number;account_id?:string|null;asset_category_id?:string|null;vat_base_amount?:string|null;self_vat_rate?:string|null;self_vat_amount?:string|null;account?:{id:string;code:string;name:string;name_ar:string|null;name_en:string|null}|null;asset?:{id:string;asset_number:string;status:string}|null;description:string;quantity:string;unit_price:string;discount_amount:string;vat_rate:string;net_amount?:string;vat_amount?:string;total_amount?:string;vat_treatment:string|null;vat_recoverability?:string|null;vat_recoverable_percent?:string|null};
type Invoice={id:string;status:'draft'|'submitted'|'approved'|'cancelled';counterparty_id:string;counterparty_name:string;internal_number:string|null;external_reference:string|null;issue_date:string;due_date:string|null;supply_date:string|null;tax_point_date:string|null;currency:string;subtotal_amount:string;vat_amount:string;total_amount:string;notes:string|null;version:number;created_by_user_id?:string|null;source_document_id?:string|null;lines?:Line[];
 obligation?:{id:string;is_cancelled:boolean;original_amount:string}|null;cancellation?:{cancelled_by_user_id:string;cancelled_at:string;reason:string}|null;adjusted_amount?:string;adjustments?:{id:string;adjustment_type:'credit'|'debit';status:string;adjustment_date:string;total_amount:string;reason:string}[];journal?:{id:string;status:string}|null;vat?:{status:'pending'|'reviewed'|'missing';review_id:string|null;tax_date:string|null};paid_amount?:string|null;outstanding_amount?:string|null;actionable_status?:string;settlements?:Array<{id:string;amount:string;transaction_date:string;description:string|null;note:string|null}>};
type Counterparty={id:string;name:string;type:string};
type EvidenceDocument={id:string;original_filename:string;reference_number:string|null;document_type:string|null;status:string;document_date:string|null};
type FormLine={description:string;quantity:string;unit_price:string;discount_amount:string;vat_rate:string;vat_treatment:string;vat_recoverability:string;vat_recoverable_percent:string;vat_base_amount:string;account_id:string;asset_category_id:string;rate_source:'auto'|'saved'};
type RateState={date:string;status:'loading'|'ok'|'missing'|'error';value?:string};
type FormValues={counterparty_id:string;issue_date:string;due_date:string;supply_date:string;tax_point_date:string;external_reference:string;notes:string;source_document_id:string;lines:FormLine[]};
type Filters={q:string;status:string;party:string;from:string;to:string};
const emptyLine=():FormLine=>({description:'',quantity:'1',unit_price:'',discount_amount:'',vat_rate:'',vat_treatment:'',vat_recoverability:'',vat_recoverable_percent:'',vat_base_amount:'',account_id:'',asset_category_id:'',rate_source:'auto'});
const emptyForm=():FormValues=>({counterparty_id:'',issue_date:'',due_date:'',supply_date:'',tax_point_date:'',external_reference:'',notes:'',source_document_id:'',lines:[emptyLine()]});
const fromInvoice=(i:Invoice):FormValues=>({counterparty_id:i.counterparty_id,issue_date:i.issue_date,due_date:i.due_date??'',supply_date:i.supply_date??'',tax_point_date:i.tax_point_date??'',external_reference:i.external_reference??'',notes:i.notes??'',source_document_id:i.source_document_id??'',lines:(i.lines??[]).map(l=>({description:l.description,quantity:l.quantity,unit_price:l.unit_price,discount_amount:l.discount_amount==='0.00'?'':l.discount_amount,vat_rate:enteredRate(l),vat_treatment:l.vat_treatment??'',vat_base_amount:l.vat_base_amount??'',account_id:l.asset_category_id?'':l.account_id??'',asset_category_id:l.asset_category_id??'',vat_recoverability:l.vat_recoverability??'',vat_recoverable_percent:l.vat_recoverable_percent??'',rate_source:'saved'}))});
// Amounts are always computed by the server; the client only sends the raw inputs as strings.
// The source document link is part of the full draft replacement, so an edit must send the existing link back or the server removes it.
const toPayload=(v:FormValues,direction:InvoiceDirection)=>({counterparty_id:v.counterparty_id,issue_date:v.issue_date,due_date:v.due_date||null,supply_date:v.supply_date||null,tax_point_date:v.tax_point_date||null,external_reference:v.external_reference.trim()||null,notes:v.notes.trim()||null,source_document_id:v.source_document_id||null,lines:v.lines.map(l=>({description:l.description,...(l.vat_treatment==='import'?{quantity:'1',unit_price:'0',vat_base_amount:normalizeMoneyInput(l.vat_base_amount)!}:{quantity:l.quantity,unit_price:normalizeMoneyInput(l.unit_price)!}),...(direction==='purchase'&&l.asset_category_id?{asset_category_id:l.asset_category_id}:direction==='purchase'&&l.account_id?{account_id:l.account_id}:{}),...(l.discount_amount&&l.vat_treatment!=='import'?{discount_amount:normalizeMoneyInput(l.discount_amount)!}:{}),vat_rate:carriesVat(l.vat_treatment)?l.vat_rate:l.vat_treatment?'0':l.vat_rate,vat_treatment:l.vat_treatment||null,...(direction==='purchase'&&carriesVat(l.vat_treatment)&&l.vat_recoverability?{vat_recoverability:l.vat_recoverability,...(l.vat_recoverability==='partially_recoverable'?{vat_recoverable_percent:l.vat_recoverable_percent}:{})}:{})}))});
const validDate=(value:string|null)=>value&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value?value:'';

type MoreItem={key:string;label:string;enabled:boolean;onSelect:()=>void;note?:ReactNode};
/**
 * Menu for the sensitive invoice actions (cancel / delete). It only regroups buttons the workspace already decided to show:
 * each item keeps its enablement and opens the same confirmation step. Arrow keys move between enabled items; Escape closes
 * the menu (not the dialog) and returns focus to the trigger.
 */
function MoreMenu({label,menuLabel,items,disabled,triggerRef,onOpenChange}:{label:string;menuLabel:string;items:MoreItem[];disabled:boolean;triggerRef:RefObject<HTMLButtonElement>;onOpenChange?:(open:boolean)=>void}){
 const[open,setOpen]=useState(false);
 const openChangeRef=useRef(onOpenChange);openChangeRef.current=onOpenChange;
 // The footer clips overflow while scrolling; it is told when the menu opens so it can let the menu show in full.
 useEffect(()=>{openChangeRef.current?.(open);return()=>{if(open)openChangeRef.current?.(false)}},[open]);
 const menuRef=useRef<HTMLDivElement>(null);
 const menuId=useRef(`invoice-more-${Math.random().toString(36).slice(2)}`).current;
 const enabledItems=()=>Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')??[]);
 useEffect(()=>{
  if(!open)return;
  (enabledItems()[0]??menuRef.current)?.focus();
  const outside=(event:MouseEvent)=>{const target=event.target as Node;if(!menuRef.current?.contains(target)&&!triggerRef.current?.contains(target))setOpen(false)};
  document.addEventListener('mousedown',outside);
  return()=>document.removeEventListener('mousedown',outside);
 },[open,triggerRef]);
 const close=()=>{setOpen(false);triggerRef.current?.focus()};
 const onKeyDown=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();return;}
  if(event.key==='Tab'){setOpen(false);return;}
  const list=enabledItems();if(list.length===0)return;
  const index=list.indexOf(document.activeElement as HTMLButtonElement);
  const next=event.key==='ArrowDown'?(index+1)%list.length:event.key==='ArrowUp'?(index-1+list.length)%list.length:event.key==='Home'?0:event.key==='End'?list.length-1:-1;
  if(next>=0){event.preventDefault();list[next]!.focus();}
 };
 return <div className="sales-invoices__more">
  <button ref={triggerRef} type="button" aria-haspopup="menu" aria-expanded={open} aria-controls={open?menuId:undefined} disabled={disabled} onClick={()=>setOpen(value=>!value)} onKeyDown={event=>{if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();setOpen(true)}}}>{label}</button>
  {open&&<div ref={menuRef} id={menuId} role="menu" aria-label={menuLabel} className="sales-invoices__menu" tabIndex={-1} onKeyDown={onKeyDown}>
   {items.map(item=><div key={item.key} role="none"><button type="button" role="menuitem" disabled={!item.enabled} onClick={()=>{setOpen(false);item.onSelect()}}>{item.label}</button>{item.note}</div>)}
  </div>}
 </div>;
}

/** Wraps an existing confirmation step and moves focus into it when it opens, so keyboard users land on the choice. */
function ConfirmStep({label,children}:{label:string;children:ReactNode}){
 const ref=useRef<HTMLDivElement>(null);
 useEffect(()=>{ref.current?.querySelector<HTMLElement>('textarea, button:not(:disabled)')?.focus()},[]);
 return <div ref={ref} className="sales-invoices__confirm" role="group" aria-label={label}>{children}</div>;
}

export function InvoiceWorkspace({direction='sales',onNavigate,onUnauthorized,...caps}:SalesInvoiceCapabilities&{direction?:InvoiceDirection;onUnauthorized:()=>void;onNavigate?:(page:string,parameters:Record<string,string>)=>void}){
 const{canView,canCreate,canEdit,canSubmit,canCancel=false,canAdjust=false,canAdjustApprove=false,canAdjustVoid=false,canRecurring=false,canViewDocuments=false}=caps;
 const{t,i18n}=useTranslation();
 const ns=direction==='purchase'?'purchaseInvoice':'salesInvoice';
 const d=(key:string,options?:Record<string,unknown>)=>t(`${ns}.${key}`,options);
 const prefix=direction==='purchase'?'purchaseInv':'salesInv';
 const unauthorizedRef=useRef(onUnauthorized);unauthorizedRef.current=onUnauthorized;
 const unauthorized=useCallback(()=>unauthorizedRef.current(),[]);
 const[list,setList]=useState<Invoice[]|null>(null),[total,setTotal]=useState(0),[loadError,setLoadError]=useState(false),[detail,setDetail]=useState<Invoice|null>(null),[form,setForm]=useState<{id:string|null;version:number|null;values:FormValues}|null>(null),[parties,setParties]=useState<Counterparty[]>([]),[documents,setDocuments]=useState<EvidenceDocument[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null),[missingKeys,setMissingKeys]=useState<string[]>([]),[confirmPost,setConfirmPost]=useState(false),[cancelReason,setCancelReason]=useState<string|null>(null),[confirmDelete,setConfirmDelete]=useState(false);
 const[rate,setRate]=useState<RateState|null>(null);
 const moreRef=useRef<HTMLButtonElement>(null);
 const[moreOpen,setMoreOpen]=useState(false);
 const readFilters=():Filters=>({q:readQueryParameter(`${prefix}Q`)??'',status:readQueryParameter(`${prefix}Status`,{allowedValues:INVOICE_STATUSES})??'',party:readQueryParameter(`${prefix}Party`,{pattern:/^[0-9a-f-]{36}$/i})??'',from:validDate(readQueryParameter(`${prefix}From`)),to:validDate(readQueryParameter(`${prefix}To`))});
 const[filters,setFilters]=useState<Filters>(readFilters);
 const[searchText,setSearchText]=useState(filters.q);
 const[offset,setOffset]=useState(()=>{const page=Number(readQueryParameter(`${prefix}Page`,{pattern:/^\d{1,5}$/})??'1');return page>1?(page-1)*PAGE_SIZE:0});
 const loadSeq=useRef(0);
 const isPurchase=direction==='purchase';
 const rangeInvalid=!!filters.from&&!!filters.to&&filters.to<filters.from;
 const filtersActive=Object.values(filters).some(Boolean);
 // Sales may show a provisional rate from the issue date; purchases suggest a rate only once the tax point date is known.
 const purchaseOptions=usePurchaseOptions(isPurchase&&!!form,unauthorized);
 const rateDate=form?(isPurchase?form.values.tax_point_date:(form.values.tax_point_date||form.values.issue_date)):'';
 const formOpen=!!form;
 const money=(value:string|null|undefined)=>formatMoney(value,'0.00');
 const displayDate=(value:string|null|undefined)=><LtrValue>{formatDisplayDateLtr(value,i18n.language)}</LtrValue>;
 // Most specific first: the stated reason of a code, this direction's text, the shared invoice text, then the app-wide code (e.g. FORBIDDEN).
 const errorText=(code:string|undefined,reason?:unknown)=>{if(!code)return t('salesInvoice.errors.generic');const keys=[...(typeof reason==='string'?[`salesInvoice.errorReasons.${code}.${reason}`]:[]),`${ns}.errors.${code}`,`salesInvoice.errors.${code}`,`errors.${code}`];for(const key of keys){const text=t(key);if(text!==key)return text;}return t('salesInvoice.errors.generic')};

 const load=useCallback(async()=>{
  if(rangeInvalid)return;
  const seq=++loadSeq.current;
  const query=new URLSearchParams({direction,limit:String(PAGE_SIZE),offset:String(offset)});
  if(filters.status)query.set('status',filters.status);
  if(filters.party)query.set('counterparty_id',filters.party);
  if(filters.from)query.set('from',filters.from);
  if(filters.to)query.set('to',filters.to);
  if(filters.q.trim())query.set('q',filters.q.trim());
  const response=await fetch(`/api/invoices?${query.toString()}`);
  if(response.status===401){unauthorized();return;}
  if(!response.ok)throw Error();
  const payload=await response.json() as {invoices:Invoice[];total?:number};
  if(seq!==loadSeq.current)return;
  setList(payload.invoices);setTotal(payload.total??payload.invoices.length);setLoadError(false);
 },[unauthorized,direction,offset,filters,rangeInvalid]);
 useEffect(()=>{if(canView)void load().catch(()=>setLoadError(true))},[canView,load]);
 // A page past the end (for example after the data changed) falls back to the last page instead of showing a misleading empty table.
 useEffect(()=>{if(list&&list.length===0&&total>0&&offset>0)setOffset(Math.max(0,Math.floor((total-1)/PAGE_SIZE)*PAGE_SIZE))},[list,total,offset]);
 // The text search is committed to the filters (and the URL) shortly after typing stops.
 useEffect(()=>{
  if(searchText===filters.q)return;
  const timer=setTimeout(()=>{setFilters(current=>({...current,q:searchText}));setOffset(0);writeQueryParameters({[`${prefix}Q`]:searchText||null,[`${prefix}Page`]:null},'replace')},300);
  return()=>clearTimeout(timer);
 },[searchText,filters.q,prefix]);

 const request=async(url:string,method:string,body?:unknown):Promise<Invoice|null>=>{
  setBusy(true);setError(null);setMissingKeys([]);
  try{
   const response=await fetch(url,{method,headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
   if(response.status===401){unauthorized();return null;}
   const payload=await response.json().catch(()=>({})) as {invoice?:Invoice;code?:string;reason?:unknown;missing_keys?:unknown[]};
   if(!response.ok||!payload.invoice){setError(errorText(payload.code,payload.reason));if(payload.code==='INVOICE_MAPPING_MISSING'&&Array.isArray(payload.missing_keys))setMissingKeys(payload.missing_keys.filter((k):k is string=>typeof k==='string'));return null;}
   return payload.invoice;
  }catch{setError(errorText(undefined));return null;}
  finally{setBusy(false)}
 };
 useEffect(()=>{
  if(!formOpen||!rateDate){setRate(null);return;}
  let cancelled=false;setRate({date:rateDate,status:'loading'});
  fetch(`/api/invoices/standard-rate?date=${rateDate}`).then(async response=>{
   if(cancelled)return;
   if(response.status===401){unauthorized();return;}
   if(response.ok){const payload=await response.json() as {rate:string};if(cancelled)return;setRate({date:rateDate,status:'ok',value:payload.rate});
    // Only lines whose rate was resolved automatically (or is still empty) follow the resolved rate; a saved rate is never overwritten.
    setForm(current=>current&&{...current,values:{...current.values,lines:current.values.lines.map(l=>carriesVat(l.vat_treatment)&&(isPurchase?l.vat_rate==='':(l.rate_source==='auto'||l.vat_rate===''))?{...l,vat_rate:payload.rate,rate_source:'auto'}:l)}});}
   else setRate({date:rateDate,status:response.status===404?'missing':'error'});
  }).catch(()=>{if(!cancelled)setRate({date:rateDate,status:'error'})});
  return()=>{cancelled=true};
 },[formOpen,rateDate,unauthorized,isPurchase]);
 const sameRate=(a:string,b:string)=>a!==''&&b!==''&&Number(a).toFixed(2)===Number(b).toFixed(2);
 // Every line with VAT uses the rate in force on the tax point date; the server applies the same rule.
 const lineRateState=(line:FormLine):'na'|'ok'|'pending'|'mismatch'|'missing'|'error'|'loading'=>{
  if(!carriesVat(line.vat_treatment))return 'na';
  if(isPurchase&&!rateDate)return 'na';
  if(!rate||rate.status==='loading')return 'loading';
  if(rate.status==='missing')return 'missing';
  if(rate.status==='error')return 'error';
  if(line.vat_rate==='')return 'pending';
  return sameRate(line.vat_rate,rate.value??'')?'ok':'mismatch';
 };
 const refresh=async()=>{if(canView)await load().catch(()=>setLoadError(true))};
 // Returning from the settlement workflow: reopen exactly this invoice once (a UUID; the server still decides whether it exists in this company).
 const returnInvoiceRef=useRef<string|null>(readQueryParameter('invoiceId',{pattern:UUID_PATTERN}));
 const loadParties=useCallback(async()=>{try{const response=await fetch(isPurchase?'/api/invoices/customers?direction=purchase':'/api/invoices/customers');if(response.status===401){unauthorized();return;}if(response.ok){const payload=await response.json() as {customers?:Counterparty[];suppliers?:Counterparty[]};setParties((isPurchase?payload.suppliers:payload.customers)??[])}}catch{/* the picker stays empty; the server still validates the choice */}},[isPurchase,unauthorized]);
 useEffect(()=>{if(canView||canCreate)void loadParties()},[canView,canCreate,loadParties]);
 const loadDocuments=async()=>{if(!canViewDocuments)return;try{const response=await fetch('/api/documents');if(response.status===401){unauthorized();return;}if(response.ok)setDocuments(((await response.json()) as {documents?:EvidenceDocument[]}).documents??[])}catch{/* evidence linking is optional */}};

 const open=async(id:string)=>{setError(null);setConfirmPost(false);setCancelReason(null);setConfirmDelete(false);const response=await fetch(`/api/invoices/${id}`);if(response.status===401){unauthorized();return;}if(!response.ok){setLoadError(true);return;}setDetail((await response.json() as {invoice:Invoice}).invoice)};
 useEffect(()=>{const id=returnInvoiceRef.current;if(!id||!canView)return;returnInvoiceRef.current=null;writeQueryParameters({invoiceId:null},'replace');void open(id)},[canView]);
 const startNew=()=>{setError(null);setDetail(null);setForm({id:null,version:null,values:emptyForm()});void loadParties();void loadDocuments()};
 const startEdit=(invoice:Invoice)=>{setError(null);setDetail(null);setForm({id:invoice.id,version:invoice.version,values:fromInvoice(invoice)});void loadParties();void loadDocuments()};
 const save=async(event:FormEvent)=>{
  event.preventDefault();if(!form)return;
  if(form.values.lines.some(line=>line.vat_treatment==='import'?parseMoneyInput(line.vat_base_amount,{maxWholeDigits:16,allowZero:false})===null:parseMoneyInput(line.unit_price,{maxWholeDigits:16})===null||(line.discount_amount.trim()&&parseMoneyInput(line.discount_amount,{maxWholeDigits:16})===null))){setError(i18n.language.startsWith('ar')?'أدخل سعر الوحدة والخصم كمبالغ صحيحة بحد أقصى منزلتين عشريتين.':'Enter valid unit prices and discounts with at most two decimal places.');return;}
  const saved=form.id?await request(`/api/invoices/${form.id}`,'PUT',{...toPayload(form.values,direction),version:form.version}):await request('/api/invoices','POST',{direction,...toPayload(form.values,direction)});
  if(saved){setForm(null);await refresh();await open(saved.id)}
 };
 const transition=async(invoice:Invoice,action:'submit'|'return'|'approve')=>{
  const next=await request(`/api/invoices/${invoice.id}/${action}`,'POST',{version:invoice.version});
  if(next){await refresh();await open(next.id)}
 };
 // Cancellation needs a reason and the current version; the server rejects approved invoices (they are corrected by credit/debit notes).
 const cancelInvoice=async(invoice:Invoice)=>{
  const next=await request(`/api/invoices/${invoice.id}/cancel`,'POST',{version:invoice.version,reason:(cancelReason??'').trim()});
  if(next){setCancelReason(null);await refresh();await open(next.id)}
 };
 // Permanent deletion of a DRAFT only (invoice.delete). The server refuses anything else; on success the invoice is gone and the list is reloaded.
 const deleteInvoice=async(invoice:Invoice)=>{
  setBusy(true);setError(null);
  try{
   const response=await fetch(`/api/invoices/${invoice.id}?version=${invoice.version}`,{method:'DELETE'});
   if(response.status===401){unauthorized();return;}
   const payload=await response.json().catch(()=>({})) as {deleted?:boolean;code?:string};
   if(!response.ok||!payload.deleted){setError(errorText(payload.code));setConfirmDelete(false);return;}
   setConfirmDelete(false);setDetail(null);await refresh();
  }catch{setError(errorText(undefined));}
  finally{setBusy(false)}
 };
 // The draft asset of an approved line was cancelled: it is registered again from the line, with the same cost and without another entry.
 const registerAsset=async(invoice:Invoice,lineId:string)=>{
  setBusy(true);setError(null);
  try{const response=await fetch('/api/assets/from-invoice-line',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({invoice_line_id:lineId})});if(response.status===401){unauthorized();return;}if(!response.ok){setError(errorText(((await response.json().catch(()=>({}))) as {code?:string}).code));return;}}
  catch{setError(errorText(undefined));return;}finally{setBusy(false)}
  await open(invoice.id);
 };
 // Posting is an explicit, separate accounting act through the authorized journal API. The invoice is re-read afterwards so every figure comes from the server.
 const postJournal=async(invoice:Invoice)=>{
  if(!invoice.journal)return;
  setBusy(true);setError(null);
  try{
   const response=await fetch(`/api/journals/${invoice.journal.id}/post`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
   if(response.status===401){unauthorized();return;}
   if(!response.ok){const payload=await response.json().catch(()=>({})) as {code?:string};const key=`invoiceWorkspace.postErrors.${payload.code}`,shared=`errors.${payload.code}`;const text=t(key),sharedText=t(shared);setError(payload.code&&text!==key?text:payload.code&&sharedText!==shared?sharedText:t('invoiceWorkspace.postErrors.generic'));setConfirmPost(false);return;}
   setConfirmPost(false);
  }catch{setError(t('invoiceWorkspace.postErrors.generic'));setConfirmPost(false);return;}
  finally{setBusy(false)}
  await refresh();await open(invoice.id);
 };
 const setValue=(patch:Partial<FormValues>)=>setForm(current=>current&&{...current,values:{...current.values,...patch}});
 const setLine=(index:number,patch:Partial<FormLine>)=>setForm(current=>current&&{...current,values:{...current.values,lines:current.values.lines.map((line,i)=>i===index?{...line,...patch}:line)}});

 const changeFilter=(patch:Partial<Filters>)=>{
  setFilters(current=>({...current,...patch}));setOffset(0);
  writeQueryParameters({...Object.fromEntries(Object.entries(patch).map(([k,v])=>[`${prefix}${k==='party'?'Party':k==='status'?'Status':k==='from'?'From':'To'}`,v||null])),[`${prefix}Page`]:null});
 };
 const resetFilters=()=>{setFilters({q:'',status:'',party:'',from:'',to:''});setSearchText('');setOffset(0);clearQueryParameters(['Q','Status','Party','From','To','Page'].map(k=>`${prefix}${k}`))};
 const goToPage=(page:number)=>{setOffset((page-1)*PAGE_SIZE);writeQueryParameters({[`${prefix}Page`]:page>1?String(page):null})};

 if(!canView&&!canCreate)return null;
 const saveBlocked=!!form&&form.values.lines.some(l=>{const st=lineRateState(l);return st==='pending'||st==='loading'||(!!form.values.tax_point_date&&(st==='mismatch'||st==='missing'||st==='error'))});
 const statusLabel=(status:string)=>t(`salesInvoice.statuses.${status}`);
 const stageLabel=(invoice:Invoice)=>invoice.actionable_status?t(`invoiceWorkspace.stages.${invoice.actionable_status}`):statusLabel(invoice.status);
 const numberOf=(i:Invoice)=>i.internal_number??i.external_reference??t('salesInvoice.draftNumber');
 const page=Math.floor(offset/PAGE_SIZE)+1,pages=Math.max(1,Math.ceil(total/PAGE_SIZE));
 const rows=list??[];
 const eligibleDocuments=documents.filter(x=>x.status!=='rejected'&&(isPurchase?(x.document_type==='purchase'||x.document_type==='expense'):x.document_type==='sale'));
 const linkTo=(label:string,page:string,parameters:Record<string,string>)=><button type="button" className="sales-invoices__link" onClick={()=>onNavigate?.(page,parameters)}>{label}</button>;

 // Settlement stays the obligation workflow: open the exact linked obligation with the settlement dialog and a way back to this invoice.
 const openSettlement=(invoice:Invoice)=>{
  if(!invoice.obligation||!onNavigate)return;
  const keep=new URLSearchParams();for(const[k,v]of new URLSearchParams(window.location.search))if(k.startsWith(prefix))keep.set(k,v);
  onNavigate('obligations',{obligationId:invoice.obligation.id,settle:'1',returnPage:isPurchase?'purchases':'sales',returnInvoice:invoice.id,...(keep.size?{returnQuery:keep.toString()}:{})});
 };
 const renderActions=(invoice:Invoice)=>{
  const action=nextAction({status:invoice.status,created_by_user_id:invoice.created_by_user_id,obligation:invoice.obligation,journal:invoice.journal},caps);
  const settle=invoice.status==='approved'?settlementAction({status:invoice.status,obligation:invoice.obligation,journal:invoice.journal,outstanding_amount:invoice.outstanding_amount},caps):null;
  const reason=action.reason?t(`invoiceWorkspace.reasons.${action.reason}`):null;
  const del=deleteAction(invoice,caps);
  const deleteReason=del.reason?t(`invoiceWorkspace.deleteReasons.${del.reason}`):null;
  const settleReason=settle?.reason?t(`invoiceWorkspace.reasons.${settle.reason}`):null;
  const primaryLabel=action.kind==='submit'?t('salesInvoice.submit'):action.kind==='approve'?t('invoiceWorkspace.approve'):action.kind==='post'?t('invoiceWorkspace.postJournal'):null;
  const onPrimary=()=>{if(action.kind==='submit')void transition(invoice,'submit');else if(action.kind==='approve')void transition(invoice,'approve');else if(action.kind==='post')setConfirmPost(true)};
  // Sensitive actions keep their exact visibility and enablement; they only move into the "More" menu and still open the same confirmation step.
  const sensitive:MoreItem[]=[
   ...((invoice.status==='draft'||invoice.status==='submitted')&&canCancel?[{key:'cancel',label:t('salesInvoice.cancelInvoice'),enabled:!busy,onSelect:()=>setCancelReason('')}]:[]),
   // When deletion is shown but not allowed for this status, its reason sits under the disabled item inside the menu.
   ...(del.visible?[{key:'delete',label:t('invoiceWorkspace.deleteInvoice'),enabled:!busy&&del.enabled,onSelect:()=>setConfirmDelete(true),note:deleteReason?<span className="sales-invoices__menu-note" data-testid="delete-note">{deleteReason}</span>:undefined}]:[]),
  ];
  return <>
   {settleReason&&settle&&!settle.enabled&&<p className="sales-invoices__hint sales-invoices__next sales-invoices__next--blocked" data-testid="settle-note">{settleReason}</p>}
   {reason&&<p className={`sales-invoices__hint sales-invoices__next${action.kind==='none'?'':' sales-invoices__next--blocked'}`} data-testid="next-action-note">{reason}</p>}
   {deleteReason&&del.reason==='noDelete'&&<p className="sales-invoices__hint sales-invoices__next sales-invoices__next--blocked" data-testid="delete-note">{deleteReason}</p>}
   <div className="modal-actions sales-invoices__actions"><button type="button" onClick={()=>setDetail(null)} disabled={busy}>{t('common.close')}</button>
    {sensitive.length>0&&<MoreMenu label={t('invoiceWorkspace.more')} menuLabel={t('invoiceWorkspace.moreLabel')} items={sensitive} disabled={busy} triggerRef={moreRef} onOpenChange={setMoreOpen}/>}
    <span className="sales-invoices__actions-gap" aria-hidden="true"/>
    {invoice.status==='draft'&&canEdit&&<button type="button" onClick={()=>startEdit(invoice)} disabled={busy}>{t('salesInvoice.edit')}</button>}
    {invoice.status==='submitted'&&canSubmit&&<button type="button" onClick={()=>void transition(invoice,'return')} disabled={busy}>{t('salesInvoice.return')}</button>}
    {settle&&settle.reason!=='cancelled'&&<button type="button" className={primaryLabel?undefined:'primary'} onClick={()=>openSettlement(invoice)} disabled={busy||!settle.enabled}>{t(isPurchase?'invoiceWorkspace.recordPayment':'invoiceWorkspace.recordCollection')}</button>}
    {primaryLabel&&<button type="button" className="primary" onClick={onPrimary} disabled={busy||!action.enabled}>{primaryLabel}</button>}</div>
  </>;
 };
 // Leaving a confirmation step returns focus to the "More" trigger (or stays in the dialog), never to the page behind it.
 const backToActions=(reset:()=>void)=>{reset();requestAnimationFrame(()=>moreRef.current?.focus())};
 const amount=(value:string|null|undefined,currency:string)=>value!=null?<bdi className="sales-invoices__amount" dir="ltr">{money(value)} {currency}</bdi>:'—';
 const titleNumber=(i:Invoice)=>i.internal_number??t(`invoiceWorkspace.noNumber.${i.status}`);

 return <section className="sales-invoices" aria-labelledby={`${prefix}-title`}>
  <div className="sales-invoices__head"><div><h2 id={`${prefix}-title`}>{d('title')}</h2><p>{d('intro')}</p></div>{canCreate&&<button type="button" className="primary" onClick={startNew}>{d('add')}</button>}</div>
  <IndependentScopeNote page={direction==='sales'?'sales':'purchases'}/>
  {loadError&&<p role="alert" className="sales-invoices__error">{d('loadError')}</p>}
  {canView&&<div className="sales-invoices__filters" role="search" aria-label={t('invoiceWorkspace.filters.label')}>
   <label>{t('invoiceWorkspace.filters.search')}<input type="search" value={searchText} maxLength={100} placeholder={t('invoiceWorkspace.filters.searchPlaceholder')} onChange={e=>setSearchText(e.target.value)}/></label>
   <label>{d('counterparty')}<select value={filters.party} onChange={e=>changeFilter({party:e.target.value})}><option value="">{d('allCounterparties')}</option>{parties.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
   <label>{t('salesInvoice.status')}<select value={filters.status} onChange={e=>changeFilter({status:e.target.value})}><option value="">{t('invoiceWorkspace.filters.allStatuses')}</option>{INVOICE_STATUSES.map(s=><option key={s} value={s}>{statusLabel(s)}</option>)}</select></label>
   <label>{t('invoiceWorkspace.filters.from')}<DateInput value={filters.from} onChange={(iso)=>changeFilter({from:iso})}/></label>
   <label>{t('invoiceWorkspace.filters.to')}<DateInput value={filters.to} onChange={(iso)=>changeFilter({to:iso})}/></label>
   {filtersActive&&<button type="button" className="sales-invoices__reset" onClick={resetFilters}>{t('invoiceWorkspace.filters.reset')}</button>}
  </div>}
  {rangeInvalid&&<p role="alert" className="sales-invoices__error">{t('invoiceWorkspace.filters.rangeInvalid')}</p>}
  {canView&&list&&(list.length===0?<div className="sales-invoices__empty">{filtersActive?<><p>{t('invoiceWorkspace.filters.noMatch')}</p><button type="button" onClick={resetFilters}>{t('invoiceWorkspace.filters.reset')}</button></>:<p>{d('empty')}</p>}</div>:<>
   <p className="sales-invoices__summary" aria-live="polite">{t('invoiceWorkspace.summary',{count:total,subtotal:isolateLtrText(money(sumDecimalStrings(rows.map(i=>i.total_amount))))})}</p>
   <div className="sales-invoices__scroll"><table><thead><tr><th>{t('salesInvoice.number')}</th><th>{d('counterparty')}</th><th>{t('salesInvoice.issueDate')}</th><th>{t('salesInvoice.dueDate')}</th><th>{t('salesInvoice.total')}</th><th>{t('invoiceWorkspace.outstanding')}</th><th>{t('salesInvoice.status')}</th></tr></thead><tbody>{rows.map(i=><tr key={i.id} tabIndex={0} onClick={()=>void open(i.id)} onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==='Enter'||e.key===' ')){e.preventDefault();void open(i.id)}}}><td>{numberOf(i)}</td><td>{i.counterparty_name}</td><td>{displayDate(i.issue_date)}</td><td>{displayDate(i.due_date)}</td><td className="sales-invoices__amount"><LtrValue>{money(i.total_amount)}</LtrValue></td><td className="sales-invoices__amount"><LtrValue>{i.outstanding_amount!=null?money(i.outstanding_amount):'—'}</LtrValue></td><td><span className={`sales-invoices__status sales-invoices__status--${i.status}`}>{stageLabel(i)}</span></td></tr>)}</tbody></table></div>
   {pages>1&&<nav className="sales-invoices__pager" aria-label={t('invoiceWorkspace.pagination.label')}><button type="button" disabled={page<=1} onClick={()=>goToPage(page-1)}>{t('invoiceWorkspace.pagination.previous')}</button><span>{t('invoiceWorkspace.pagination.page',{page,pages})}</span><button type="button" disabled={page>=pages} onClick={()=>goToPage(page+1)}>{t('invoiceWorkspace.pagination.next')}</button></nav>}</>)}
  {canView&&<RecurringInvoices direction={direction} canManage={canRecurring} canGenerate={canRecurring&&canCreate} onChanged={()=>void load()} onUnauthorized={unauthorized}/>}
  {detail&&<Dialog size="wide" className="sales-invoices__detail" title={`${t('salesInvoice.detail')} | ${titleNumber(detail)}`} busy={busy} onClose={()=>setDetail(null)}>
   <div className="sales-invoices__summary-head" role="group" aria-label={t('invoiceWorkspace.detailSummary')}>
    <p className="sales-invoices__meta"><span className={`sales-invoices__status sales-invoices__status--${detail.status}`}>{stageLabel(detail)}</span><span>{d('counterparty')}: <strong>{detail.counterparty_name}</strong></span><span>{t('salesInvoice.issueDate')}: {displayDate(detail.issue_date)}</span></p>
    {/* Every figure is the server's own value (total, paid, outstanding, adjusted); nothing is derived here. */}
    <dl className="sales-invoices__kpis">
     <div><dt>{t('salesInvoice.total')}</dt><dd>{amount(detail.total_amount,detail.currency)}</dd></div>
     <div><dt>{t('invoiceWorkspace.paid')}</dt><dd>{amount(detail.paid_amount,detail.currency)}</dd></div>
     <div className="sales-invoices__kpi--outstanding"><dt>{t('invoiceWorkspace.outstanding')}</dt><dd>{amount(detail.outstanding_amount,detail.currency)}</dd></div>
     {detail.adjusted_amount!=null&&detail.adjusted_amount!==detail.total_amount&&<div><dt>{t('invoiceNotes.adjustedAmount')}</dt><dd>{amount(detail.adjusted_amount,detail.currency)}</dd></div>}
    </dl>
   </div>
   {/* tabIndex makes the section toggles part of the dialog's focus trap, so the dialog opens focused on the first section (top) instead of a link further down. */}
   <details className="sales-invoices__section" open><summary tabIndex={0}>{t('invoiceWorkspace.sections.overview')}</summary><div className="sales-invoices__section-body">
    <dl className="sales-invoices__facts"><div><dt>{d('counterparty')}</dt><dd>{detail.counterparty_name}</dd></div><div><dt>{t('salesInvoice.status')}</dt><dd>{stageLabel(detail)}</dd></div><div><dt>{t('salesInvoice.issueDate')}</dt><dd>{displayDate(detail.issue_date)}</dd></div><div><dt>{t('salesInvoice.dueDate')}</dt><dd>{displayDate(detail.due_date)}</dd></div><div><dt>{t('salesInvoice.taxPointDate')}</dt><dd>{displayDate(detail.tax_point_date)}</dd></div>{detail.external_reference&&<div><dt>{t('salesInvoice.reference')}</dt><dd>{detail.external_reference}</dd></div>}</dl>
    {detail.source_document_id&&canViewDocuments&&<p className="sales-invoices__hint">{t('invoiceWorkspace.evidence')}: <a href={`/api/documents/${detail.source_document_id}/file`} target="_blank" rel="noreferrer">{t('invoiceWorkspace.openDocument')}</a></p>}
    <div className="sales-invoices__scroll"><table className="sales-invoices__lines"><thead><tr>{(['description','quantity','unitPrice','discount','vatTreatment','vatRate','net','vat','lineTotal'] as const).map(k=><th key={k} className={k==='description'||k==='vatTreatment'?undefined:'sales-invoices__num'}>{t(`salesInvoice.${k}`)}</th>)}</tr></thead><tbody>{(detail.lines??[]).map(l=><tr key={l.line_number}>
     <td data-label={t('salesInvoice.description')}>{l.description}{isPurchase&&l.vat_recoverability&&<span className="sales-invoices__line-note">{t('purchaseInvoice.recoverability')}: {t(`purchaseInvoice.recoverabilities.${l.vat_recoverability}`)}{l.vat_recoverability==='partially_recoverable'&&l.vat_recoverable_percent?<> (<LtrValue>{formatPercentage(l.vat_recoverable_percent)}</LtrValue>)</>:null}</span>}
      {l.self_vat_amount&&<span className="sales-invoices__line-note">{t('purchaseLine.selfVat',{amount:isolateLtrText(money(l.self_vat_amount)),rate:Number(l.self_vat_rate)})}</span>}{l.vat_base_amount&&<span className="sales-invoices__line-note">{t('purchaseLine.importOn',{amount:isolateLtrText(money(l.vat_base_amount))})}</span>}
      {l.account&&<span className="sales-invoices__line-note">{t('purchaseLine.account')}: <bdi>{l.account.code} — {localizedAccountName(l.account,i18n.language)}</bdi></span>}{l.asset_category_id&&<span className="sales-invoices__line-note">{l.asset?t('purchaseLine.assetLink',{number:isolateLtrText(l.asset.asset_number)}):detail.status==='approved'?<button type="button" className="sales-invoices__link" disabled={busy} onClick={()=>void registerAsset(detail,l.id!)}>{t('purchaseLine.registerAsset')}</button>:t('purchaseLine.assetPending')}</span>}</td>
     <td className="sales-invoices__num" data-label={t('salesInvoice.quantity')}><LtrValue>{l.quantity}</LtrValue></td>
     <td className="sales-invoices__num" data-label={t('salesInvoice.unitPrice')}><LtrValue>{money(l.unit_price)}</LtrValue></td>
     <td className="sales-invoices__num" data-label={t('salesInvoice.discount')}><LtrValue>{l.discount_amount&&!/^0+(?:\.0+)?$/.test(l.discount_amount)?money(l.discount_amount):'—'}</LtrValue></td>
     <td data-label={t('salesInvoice.vatTreatment')}>{l.vat_treatment?t(`salesInvoice.treatments.${l.vat_treatment}`):'—'}</td>
     <td className="sales-invoices__num" data-label={t('salesInvoice.vatRate')}><LtrValue>{formatPercentage(l.vat_rate)}</LtrValue></td>
     <td className="sales-invoices__num" data-label={t('salesInvoice.net')}><LtrValue>{money(l.net_amount??'0')}</LtrValue></td>
     <td className="sales-invoices__num" data-label={t('salesInvoice.vat')}><LtrValue>{money(l.vat_amount??'0')}</LtrValue></td>
     <td className="sales-invoices__num sales-invoices__line-total" data-label={t('salesInvoice.lineTotal')}><LtrValue>{money(l.total_amount??'0')}</LtrValue></td></tr>)}</tbody></table></div>
    <dl className="sales-invoices__totals"><div><dt>{t('salesInvoice.subtotal')}</dt><dd><LtrValue>{money(detail.subtotal_amount)}</LtrValue></dd></div><div><dt>{t('salesInvoice.vatTotal')}</dt><dd><LtrValue>{money(detail.vat_amount)}</LtrValue></dd></div><div><dt>{t('salesInvoice.total')}</dt><dd><strong><LtrValue>{money(detail.total_amount)} {detail.currency}</LtrValue></strong></dd></div></dl>
   </div></details>
   <details className="sales-invoices__section" open><summary tabIndex={0}>{t('invoiceWorkspace.sections.financial')}</summary><div className="sales-invoices__section-body">
    {(detail.status==='approved'||detail.status==='cancelled')?<section className="sales-invoices__finance" aria-label={t('invoiceWorkspace.financeTitle')}>
     <dl className="sales-invoices__facts">
      <div><dt>{t('invoiceWorkspace.invoiceNumber')}</dt><dd>{detail.internal_number??'—'}</dd></div>
      <div><dt>{t('invoiceWorkspace.obligation')}</dt><dd>{detail.obligation?(<>{detail.obligation.is_cancelled?t('invoiceWorkspace.obligationCancelled'):t('invoiceWorkspace.obligationLinked')}{caps.canViewObligations&&onNavigate&&<> {linkTo(t('invoiceWorkspace.openObligation'),'obligations',{obligationId:detail.obligation.id})}</>}</>):'—'}</dd></div>
      <div><dt>{t('invoiceWorkspace.journal')}</dt><dd>{detail.journal?(<>{t(`invoiceWorkspace.journalStatuses.${detail.journal.status}`)}{caps.canViewAccounting&&onNavigate&&<> {linkTo(t('invoiceWorkspace.openJournal'),'accounting',{accountingTab:'journals',journalId:detail.journal.id})}</>}</>):t('invoiceWorkspace.journalStatuses.none')}</dd></div>
      <div><dt>{t('invoiceWorkspace.vat')}</dt><dd>{t(`invoiceWorkspace.vatStatuses.${detail.vat?.status??'pending'}`)}{detail.vat?.status==='reviewed'&&caps.canViewVat&&onNavigate&&<> {linkTo(t('invoiceWorkspace.openVat'),'vat',{})}</>}</dd></div>
      <div><dt>{t('invoiceWorkspace.paid')}</dt><dd>{detail.paid_amount!=null?<LtrValue>{money(detail.paid_amount)} {detail.currency}</LtrValue>:'—'}</dd></div>
      {detail.adjusted_amount!=null&&detail.adjusted_amount!==detail.total_amount&&<div><dt>{t('invoiceNotes.adjustedAmount')}</dt><dd><LtrValue>{money(detail.adjusted_amount)} {detail.currency}</LtrValue></dd></div>}
      <div><dt>{t('invoiceWorkspace.outstanding')}</dt><dd>{detail.outstanding_amount!=null?<LtrValue>{money(detail.outstanding_amount)} {detail.currency}</LtrValue>:'—'}</dd></div>
     </dl>
     {(detail.settlements?.length??0)>0&&<><h5>{t('invoiceWorkspace.settlementHistory')}</h5><ul className="sales-invoices__settlements" data-testid="invoice-settlements">{detail.settlements!.map(x=><li key={x.id}><span>{displayDate(x.transaction_date)}</span><span>{x.description??x.note??'—'}</span><strong><LtrValue>{money(x.amount)} {detail.currency}</LtrValue></strong></li>)}</ul></>}
    </section>:<p className="sales-invoices__hint">{t('invoiceWorkspace.financePending')}</p>}
   </div></details>
   <details className="sales-invoices__section" open><summary tabIndex={0}>{t('invoiceWorkspace.sections.corrections')}</summary><div className="sales-invoices__section-body">
    {detail.status==='approved'&&<p className="sales-invoices__hint" data-testid="correction-hint">{t('invoiceWorkspace.correctionApprovedHint')}</p>}
    {/* An approved invoice's notes are listed once, by InvoiceNotes, together with their permitted actions. */}
    {detail.status==='approved'&&canView&&<InvoiceNotes invoiceId={detail.id} lines={detail.lines} purchase={isPurchase} currency={detail.currency} canAdjust={canAdjust} canApprove={canAdjustApprove} canVoid={canAdjustVoid} onChanged={()=>void open(detail.id)} onUnauthorized={unauthorized}/>}
    {(detail.cancellation||(detail.status!=='approved'&&(detail.adjustments?.length??0)>0))&&<section className="sales-invoices__finance" aria-label={t('invoiceWorkspace.correctionTitle')} data-testid="correction-history"><h4>{t('invoiceWorkspace.correctionTitle')}</h4>
     {detail.cancellation&&<dl className="sales-invoices__facts"><div><dt>{t('invoiceWorkspace.cancelledOn')}</dt><dd>{displayDate(detail.cancellation.cancelled_at.slice(0,10))}</dd></div><div><dt>{t('invoiceWorkspace.cancellationReason')}</dt><dd>{detail.cancellation.reason}</dd></div></dl>}
     {detail.status!=='approved'&&(detail.adjustments?.length??0)>0&&<ul className="sales-invoices__settlements" data-testid="invoice-adjustments">{detail.adjustments!.map(x=><li key={x.id}><span>{t(`invoiceWorkspace.adjustmentTypes.${x.adjustment_type}`)} | {t(`invoiceWorkspace.adjustmentStatuses.${x.status}`)}</span><span>{displayDate(x.adjustment_date)} | {x.reason}</span><strong><LtrValue>{money(x.total_amount)} {detail.currency}</LtrValue></strong></li>)}</ul>}
    </section>}
    {detail.status!=='approved'&&!detail.cancellation&&<p className="sales-invoices__hint">{t('invoiceWorkspace.correctionsPending')}</p>}
   </div></details>
   {/* The action area stays reachable at the bottom of the dialog; blocking errors are shown right above the buttons that caused them. */}
   <div className={`sales-invoices__footer${moreOpen?' sales-invoices__footer--menu-open':''}`}>
    {error&&<p role="alert" ref={node=>node?.scrollIntoView?.({block:'nearest'})} className="sales-invoices__error sales-invoices__alert">{error}</p>}
    {error&&missingKeys.length>0&&<div className="sales-invoices__mapping-hint" data-testid="mapping-missing"><p>{t('invoiceMappings.missingList',{keys:missingKeys.map(k=>t(`invoiceMappings.keys.${k}`,{defaultValue:k})).join(t('invoiceMappings.listSeparator'))})}</p>{caps.canViewMappings&&onNavigate?<button type="button" onClick={()=>onNavigate('invoiceMappings',{})}>{t('invoiceMappings.goToPage')}</button>:<p>{t('invoiceMappings.askAdmin')}</p>}</div>}
    {confirmDelete&&detail.status==='draft'?<ConfirmStep label={t('invoiceWorkspace.confirmDeleteTitle')}><p><strong>{t('invoiceWorkspace.confirmDeleteTitle')}</strong></p><p>{t('invoiceWorkspace.confirmDeleteBody')}</p>
      <div className="modal-actions"><button type="button" onClick={()=>backToActions(()=>setConfirmDelete(false))} disabled={busy}>{t('common.cancel')}</button><button type="button" className="primary sales-invoices__danger" onClick={()=>void deleteInvoice(detail)} disabled={busy}>{t('invoiceWorkspace.confirmDelete')}</button></div></ConfirmStep>
     :cancelReason!==null?<ConfirmStep label={t('invoiceWorkspace.confirmCancelTitle')}><p><strong>{t('invoiceWorkspace.confirmCancelTitle')}</strong></p><p>{t('invoiceWorkspace.confirmCancelBody')}</p>
      <label>{t('invoiceWorkspace.cancellationReason')}<textarea value={cancelReason} maxLength={500} onChange={e=>setCancelReason(e.target.value)} required/></label>
      <div className="modal-actions"><button type="button" onClick={()=>backToActions(()=>setCancelReason(null))} disabled={busy}>{t('common.cancel')}</button><button type="button" className="primary sales-invoices__danger" onClick={()=>void cancelInvoice(detail)} disabled={busy||cancelReason.trim()===''}>{t('invoiceWorkspace.confirmCancel')}</button></div></ConfirmStep>
     :confirmPost?<ConfirmStep label={t('invoiceWorkspace.confirmPostTitle')}><p><strong>{t('invoiceWorkspace.confirmPostTitle')}</strong></p><p>{t('invoiceWorkspace.confirmPostBody')}</p>
      <div className="modal-actions"><button type="button" onClick={()=>setConfirmPost(false)} disabled={busy}>{t('common.cancel')}</button><button type="button" className="primary" onClick={()=>void postJournal(detail)} disabled={busy}>{t('invoiceWorkspace.confirmPost')}</button></div></ConfirmStep>
     :renderActions(detail)}
   </div>
  </Dialog>}
  {form&&<Dialog size="wide" title={form.id?t('salesInvoice.editTitle'):d('newTitle')} busy={busy} onClose={()=>setForm(null)}>
   <form className="sales-invoices__form" onSubmit={e=>void save(e)}>
    <label>{d('counterparty')}<select required value={form.values.counterparty_id} onChange={e=>setValue({counterparty_id:e.target.value})}><option value="">{d('chooseCounterparty')}</option>{parties.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <div className="sales-invoices__row"><label>{t('salesInvoice.issueDate')}<DateInput required value={form.values.issue_date} onChange={(iso)=>setValue({issue_date:iso})}/></label><label>{t('salesInvoice.dueDate')}<DateInput value={form.values.due_date} onChange={(iso)=>setValue({due_date:iso})}/></label></div>
    <div className="sales-invoices__row"><label>{t('salesInvoice.supplyDate')}<DateInput value={form.values.supply_date} onChange={(iso)=>setValue({supply_date:iso})}/></label><label>{t('salesInvoice.taxPointDate')}<DateInput value={form.values.tax_point_date} onChange={(iso)=>setValue({tax_point_date:iso})}/></label></div>
    {!isPurchase&&!form.values.tax_point_date&&<p className="sales-invoices__hint">{t('salesInvoice.rateProvisional')}</p>}
    {isPurchase&&!form.values.tax_point_date&&<p className="sales-invoices__hint">{t('purchaseInvoice.taxPointRequired')}</p>}
    <label>{t('salesInvoice.reference')}<input maxLength={100} value={form.values.external_reference} onChange={e=>setValue({external_reference:e.target.value})}/></label>
    {canViewDocuments&&<label>{t('invoiceWorkspace.evidenceDocument')}<select value={form.values.source_document_id} onChange={e=>setValue({source_document_id:e.target.value})}><option value="">{t('invoiceWorkspace.noEvidence')}</option>{form.values.source_document_id&&!eligibleDocuments.some(x=>x.id===form.values.source_document_id)&&<option value={form.values.source_document_id}>{t('invoiceWorkspace.currentEvidence')}</option>}{eligibleDocuments.map(x=><option key={x.id} value={x.id}>{x.reference_number??x.original_filename}{x.document_date?` · ${x.document_date}`:''}</option>)}</select><span className="sales-invoices__hint">{t('invoiceWorkspace.evidenceHint')}</span></label>}
    <fieldset><legend>{t('salesInvoice.lines')}</legend>{form.values.lines.map((line,index)=><div className="sales-invoices__line" key={index} role="group" aria-label={t('salesInvoice.lineN',{n:index+1})}>
     <label>{t('salesInvoice.description')}<input required maxLength={500} value={line.description} onChange={e=>setLine(index,{description:e.target.value})}/></label>
     {line.vat_treatment!=='import'&&<><label>{t('salesInvoice.quantity')}<input required inputMode="decimal" value={line.quantity} onChange={e=>setLine(index,{quantity:e.target.value})}/></label>
     <label>{t('salesInvoice.unitPrice')}<input required inputMode="decimal" value={line.unit_price} onChange={e=>setLine(index,{unit_price:e.target.value})}/></label>
     <label>{t('salesInvoice.discount')}<input inputMode="decimal" value={line.discount_amount} onChange={e=>setLine(index,{discount_amount:e.target.value})}/></label></>}
     <label>{t('salesInvoice.vatTreatment')}<select value={line.vat_treatment} onChange={e=>setLine(index,{vat_treatment:e.target.value,...(!carriesVat(e.target.value)?{vat_recoverability:'',vat_recoverable_percent:''}:{}),...(carriesVat(e.target.value)?(isPurchase?{vat_rate:carriesVat(line.vat_treatment)?line.vat_rate:rate?.status==='ok'?rate.value??'':'',rate_source:carriesVat(line.vat_treatment)?line.rate_source:'auto' as const}:{vat_rate:rate?.status==='ok'?rate.value??'':'',rate_source:'auto' as const}):e.target.value?{vat_rate:'0'}:{})})}><option value="">{t('salesInvoice.chooseTreatment')}</option>{treatmentsFor(isPurchase).map(x=><option key={x} value={x}>{t(`salesInvoice.treatments.${x}`)}</option>)}</select></label>
     {isPurchase&&<PurchaseAccountField options={purchaseOptions.options} failed={purchaseOptions.failed} accountId={line.account_id} categoryId={line.asset_category_id} onChange={value=>setLine(index,value)}/>}
     {line.vat_treatment==='import'&&<label>{t('purchaseLine.importBase')}<input required inputMode="decimal" value={line.vat_base_amount} onChange={e=>setLine(index,{vat_base_amount:e.target.value})}/><span className="sales-invoices__hint">{t('purchaseLine.importHint')}</span></label>}
     {line.vat_treatment==='reverse_charge'&&<p className="sales-invoices__hint sales-invoices__line-wide">{t('purchaseLine.reverseHint')}</p>}
     {isPurchase&&carriesVat(line.vat_treatment)?<>
      <label>{t('salesInvoice.vatRate')}<input required inputMode="decimal" dir="ltr" value={line.vat_rate} onChange={e=>setLine(index,{vat_rate:e.target.value,rate_source:'saved'})}/></label>{(()=>{const state=lineRateState(line);return <>
       {state==='mismatch'&&<span role="alert" className="sales-invoices__error sales-invoices__rate-note">{t('purchaseLine.rateBlocked',{entered:line.vat_rate,rate:rate?.value})} <button type="button" onClick={()=>setLine(index,{vat_rate:rate?.value??'',rate_source:'auto'})}>{t('salesInvoice.applyRate',{rate:rate?.value})}</button></span>}
       {(state==='missing'||state==='error')&&<span role="alert" className="sales-invoices__error sales-invoices__rate-note">{t('purchaseLine.rateUnknown')}</span>}</>})()}
      <label>{t('purchaseInvoice.recoverability')}<select required value={line.vat_recoverability} onChange={e=>setLine(index,{vat_recoverability:e.target.value,...(e.target.value!=='partially_recoverable'?{vat_recoverable_percent:''}:{})})}><option value="">{t('purchaseInvoice.chooseRecoverability')}</option>{['fully_recoverable','partially_recoverable','non_recoverable'].map(x=><option key={x} value={x}>{t(`purchaseInvoice.recoverabilities.${x}`)}</option>)}</select><span className="sales-invoices__hint">{t('purchaseInvoice.recoverabilityHint')}</span></label>
      {line.vat_recoverability==='partially_recoverable'&&<label>{t('purchaseInvoice.recoverablePercent')}<input required inputMode="decimal" dir="ltr" value={line.vat_recoverable_percent} onChange={e=>setLine(index,{vat_recoverable_percent:e.target.value})}/></label>}</>
     :(()=>{const state=lineRateState(line);const shown=line.vat_treatment==='standard'?(line.vat_rate?formatPercentage(line.vat_rate):'—'):line.vat_treatment?formatPercentage('0'):'—';
      return <div className="sales-invoices__rate-field"><span className="sales-invoices__rate-label">{t('salesInvoice.vatRate')}</span><output className="sales-invoices__rate" dir="ltr" aria-label={t('salesInvoice.vatRate')}><LtrValue>{shown}</LtrValue></output>
       {state==='mismatch'&&<p role="alert" className="sales-invoices__error sales-invoices__rate-note">{t('salesInvoice.rateMismatch',{saved:line.vat_rate,rate:rate?.value})} <button type="button" onClick={()=>setLine(index,{vat_rate:rate?.value??'',rate_source:'auto'})}>{t('salesInvoice.applyRate',{rate:rate?.value})}</button></p>}
       {state==='missing'&&<p role="alert" className="sales-invoices__error sales-invoices__rate-note">{t('salesInvoice.rateMissing')}</p>}
       {state==='error'&&<p role="alert" className="sales-invoices__error sales-invoices__rate-note">{t('salesInvoice.rateError')}</p>}</div>})()}
     {form.values.lines.length>1&&<button type="button" onClick={()=>setValue({lines:form.values.lines.filter((_,i)=>i!==index)})}>{t('salesInvoice.removeLine')}</button>}
    </div>)}<button type="button" onClick={()=>setValue({lines:[...form.values.lines,emptyLine()]})}>{t('salesInvoice.addLine')}</button></fieldset>
    <p className="sales-invoices__hint">{t('salesInvoice.totalsHint')}</p>{!isPurchase&&<p className="sales-invoices__hint">{t('salesInvoice.rateScopeNote')}</p>}
    <label>{t('salesInvoice.notes')}<textarea maxLength={2000} value={form.values.notes} onChange={e=>setValue({notes:e.target.value})}/></label>
    {error&&<p role="alert" className="sales-invoices__error">{error}</p>}
    <div className="modal-actions"><button type="button" onClick={()=>setForm(null)} disabled={busy}>{t('common.cancel')}</button><button className="primary" disabled={busy||saveBlocked}>{t('salesInvoice.saveDraft')}</button></div>
   </form>
  </Dialog>}
 </section>;
}

/** Original export name, kept so existing imports (the Sales page) keep working. */
export const SalesInvoices=InvoiceWorkspace;
