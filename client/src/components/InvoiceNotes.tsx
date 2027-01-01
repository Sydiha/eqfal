import {FormEvent,useCallback,useEffect,useState} from 'react';
import {useTranslation} from 'react-i18next';
import {formatDisplayDate} from '../date-format';
import { formatMoney, normalizeMoneyInput, parseMoneyInput } from '../money-format';
import { DateInput } from './DateInput';
import { localizedAccountName } from './accounting-contracts';
import { carriesVat, enteredRate, treatmentsFor } from './purchaseLines';

type CreditChoice={note:Note;excess:string;account:string;options:Array<{id:string;code:string;name:string;name_ar:string|null;name_en:string|null}>};

/**
 * External credit / debit notes registered against one approved invoice. EQFAL registers notes issued elsewhere; it never issues them.
 * Amounts, VAT, period rules and caps are decided by the server; this only collects raw inputs and shows the stored result.
 */
type Note={id:string;adjustment_type:'credit'|'debit';status:'draft'|'approved'|'cancelled';adjustment_date:string;external_number:string;internal_number?:string|null;reason:string;subtotal_amount:string;vat_amount:string;total_amount:string;version:number;journal_id:string|null;journal_status:string|null};
type FormLine={description:string;vat_treatment:string;vat_rate:string;net_amount:string;vat_recoverability:string;vat_recoverable_percent:string;invoice_line_id:string;result_account_id?:string;eligible?:EligibleAccount[]};
/** Accounts the server accepts for a note on an asset that left without gain or loss. */
type EligibleAccount={id:string;code:string;name:string;name_ar:string|null};
/** The lines of the invoice, so that a note of a purchase can name the line it corrects. */
export type NoteInvoiceLine={id?:string;line_number?:number;description:string;vat_treatment:string|null;vat_rate:string;self_vat_rate?:string|null;vat_recoverability?:string|null;vat_recoverable_percent?:string|null};
type Form={adjustment_type:'credit'|'debit';external_number:string;adjustment_date:string;reason:string;lines:FormLine[]};
const emptyLine=():FormLine=>({description:'',vat_treatment:'standard',vat_rate:'15',net_amount:'',vat_recoverability:'',vat_recoverable_percent:'',invoice_line_id:''});
const emptyForm=():Form=>({adjustment_type:'credit',external_number:'',adjustment_date:'',reason:'',lines:[emptyLine()]});
const toPayload=(f:Form,purchase:boolean)=>({adjustment_type:f.adjustment_type,external_number:f.external_number.trim(),adjustment_date:f.adjustment_date,reason:f.reason.trim(),lines:f.lines.map(l=>({description:l.description.trim(),vat_treatment:l.vat_treatment,vat_rate:carriesVat(l.vat_treatment)?l.vat_rate:'0',[l.vat_treatment==='import'?'vat_base_amount':'net_amount']:normalizeMoneyInput(l.net_amount,{allowZero:false})!,...(l.invoice_line_id?{invoice_line_id:l.invoice_line_id,...(l.result_account_id?{result_account_id:l.result_account_id}:{})}:{}),...(purchase&&carriesVat(l.vat_treatment)?{vat_recoverability:l.vat_recoverability,...(l.vat_recoverability==='partially_recoverable'?{vat_recoverable_percent:l.vat_recoverable_percent}:{})}:{})}))});

export function InvoiceNotes({invoiceId,lines=[],purchase,currency,canAdjust,canApprove,canVoid=false,onChanged,onUnauthorized}:{invoiceId:string;lines?:NoteInvoiceLine[];purchase:boolean;currency:string;canAdjust:boolean;canApprove:boolean;canVoid?:boolean;onChanged:()=>void;onUnauthorized:()=>void}){
 const{t,i18n}=useTranslation();
 const[notes,setNotes]=useState<Note[]|null>(null),[loadError,setLoadError]=useState(false),[form,setForm]=useState<Form|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null),[cancelling,setCancelling]=useState<{id:string;reason:string}|null>(null),[voiding,setVoiding]=useState<{id:string;reason:string}|null>(null),[credit,setCredit]=useState<CreditChoice|null>(null);
 const money=(v:string)=>formatMoney(v,'0.00');
 const errorText=(code?:string,status?:number)=>{if(!code&&status===403)code='INVOICE_FORBIDDEN';for(const key of code?[`invoiceNotes.errors.${code}`,`errors.${code}`]:[]){const text=t(key);if(text!==key)return text;}return t('invoiceNotes.errors.generic')};
 const chooseLine=(index:number,id:string)=>{const from=lines.find(x=>x.id===id);setLine(index,{invoice_line_id:id,result_account_id:'',eligible:undefined,...(from?{description:from.description,vat_treatment:from.vat_treatment??'standard',vat_rate:enteredRate(from),vat_recoverability:from.vat_recoverability??'',vat_recoverable_percent:from.vat_recoverable_percent??''}:{})})};
 const load=useCallback(async()=>{
  try{const response=await fetch(`/api/invoices/${invoiceId}/adjustments`);if(response.status===401){onUnauthorized();return;}if(!response.ok)throw new Error();const payload=await response.json() as {adjustments:Note[]};setNotes(payload.adjustments);setLoadError(false);}catch{setLoadError(true);}
 },[invoiceId,onUnauthorized]);
 useEffect(()=>{void load()},[load]);
 // A credit above what is still owed leaves a balance: the user names the account that carries it, then approves again.
 const askCreditAccount=async(note:Note,excess:string,type:string)=>{const response=await fetch('/api/accounts');if(response.status===401){onUnauthorized();return;}if(!response.ok)throw new Error();const list=(await response.json() as {accounts:Array<CreditChoice['options'][number]&{account_type:string;is_active:boolean;cash_role?:string}>}).accounts;setCredit({note,excess,account:'',options:list.filter(a=>a.is_active&&a.account_type===type&&(a.cash_role??'non_cash')==='non_cash')});};
 const send=async(url:string,method:'POST'|'PUT',body:unknown,noteToApprove?:Note):Promise<boolean>=>{
  setBusy(true);setError(null);
  try{
   const response=await fetch(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   if(response.status===401){onUnauthorized();return false;}
   if(!response.ok){const payload=await response.json().catch(()=>({})) as {code?:string;details?:{excess_amount?:string;account_type?:string;line_number?:number;accounts?:EligibleAccount[]}};if(payload.code==='INVOICE_ADJUSTMENT_CREDIT_ACCOUNT_REQUIRED'&&noteToApprove&&payload.details?.excess_amount){await askCreditAccount(noteToApprove,payload.details.excess_amount,payload.details.account_type??'liability');return false;}if(payload.code==='INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_REQUIRED'&&payload.details?.line_number&&payload.details.accounts?.length)setLine(payload.details.line_number-1,{eligible:payload.details.accounts,result_account_id:''});setError(errorText(payload.code==='INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_REQUIRED'&&payload.details?.accounts?.length===0?'INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_MISSING':payload.code,response.status));return false;}
   await load();onChanged();return true;
  }catch{setError(errorText(undefined));return false;}finally{setBusy(false);}
 };
 const submit=async(event:FormEvent)=>{event.preventDefault();if(!form)return;if(form.lines.some(line=>parseMoneyInput(line.net_amount,{maxWholeDigits:16,allowZero:false})===null)){setError(i18n.language.startsWith('ar')?'أدخل صافي مبلغ صحيحاً أكبر من صفر وبحد أقصى منزلتين عشريتين.':'Enter a valid net amount greater than zero with at most two decimal places.');return;}if(await send(`/api/invoices/${invoiceId}/adjustments`,'POST',toPayload(form,purchase)))setForm(null);};
 const setLine=(i:number,patch:Partial<FormLine>)=>setForm(f=>f&&{...f,lines:f.lines.map((l,x)=>x===i?{...l,...patch}:l)});
 return <section className="sales-invoices__finance" aria-label={t('invoiceNotes.title')} data-testid="invoice-notes"><h4>{t('invoiceNotes.title')}</h4>
  <p className="sales-invoices__hint">{t('invoiceNotes.hint')}</p>
  {loadError&&<p className="sales-invoices__error">{t('invoiceNotes.loadError')}</p>}
  {notes&&notes.length===0&&<p className="sales-invoices__hint">{t('invoiceNotes.empty')}</p>}
  {notes&&notes.length>0&&<ul className="sales-invoices__settlements" data-testid="invoice-notes-list">{notes.map(n=><li key={n.id}>
   <span>{t(`invoiceWorkspace.adjustmentTypes.${n.adjustment_type}`)} {n.external_number}{n.internal_number&&<> | {t('invoiceNotes.internalNumber')}: <bdi dir="ltr" data-testid="note-internal-number">{n.internal_number}</bdi></>} | {t(`invoiceWorkspace.adjustmentStatuses.${n.status}`)}</span>
   <span>{formatDisplayDate(n.adjustment_date,'en')} | {n.reason}</span>
   <strong>{money(n.total_amount)} {currency}</strong>
   {n.status==='draft'&&<span className="modal-actions">
    {canApprove&&<button type="button" disabled={busy} onClick={()=>void send(`/api/invoice-adjustments/${n.id}/approve`,'POST',{version:n.version},n)}>{t('invoiceNotes.approve')}</button>}
    {canAdjust&&<button type="button" disabled={busy} onClick={()=>setCancelling({id:n.id,reason:''})}>{t('invoiceNotes.cancel')}</button>}
   </span>}
   {n.status==='approved'&&n.journal_status==='draft'&&canVoid&&<span className="modal-actions"><button type="button" disabled={busy} onClick={()=>{setError(null);setVoiding({id:n.id,reason:''})}}>{t('invoiceNotes.voidAction')}</button></span>}
   {(n.status==='approved'||n.status==='cancelled')&&n.journal_status&&<span>{t('invoiceNotes.journal',{status:t(`invoiceWorkspace.journalStatuses.${n.journal_status}`)})}</span>}
  </li>)}</ul>}
  {error&&<p role="alert" className="sales-invoices__error">{error}</p>}
  {credit&&<div className="sales-invoices__confirm" role="group" aria-label={t(purchase?'paymentCorrections.creditAccountTitlePurchase':'paymentCorrections.creditAccountTitle')}><p>{t('paymentCorrections.creditAccountHelp',{amount:money(credit.excess)})}</p>
   <label>{t(purchase?'paymentCorrections.creditAccountTitlePurchase':'paymentCorrections.creditAccountTitle')}<select value={credit.account} onChange={e=>setCredit({...credit,account:e.target.value})}><option value="">{t('paymentCorrections.choose')}</option>{credit.options.map(a=><option key={a.id} value={a.id}>{a.code} — {localizedAccountName(a,i18n.language)}</option>)}</select></label>
   <div className="modal-actions"><button type="button" disabled={busy} onClick={()=>setCredit(null)}>{t('common.cancel')}</button>
    <button type="button" className="primary" disabled={busy||!credit.account} onClick={()=>void send(`/api/invoice-adjustments/${credit.note.id}/approve`,'POST',{version:credit.note.version,credit_account_id:credit.account}).then(ok=>{if(ok)setCredit(null)})}>{t('invoiceNotes.approve')}</button></div></div>}
  {voiding&&<div className="sales-invoices__confirm" role="group" aria-label={t('invoiceNotes.voidTitle')}><p><strong>{t('invoiceNotes.voidTitle')}</strong></p><p className="sales-invoices__hint">{t('invoiceNotes.voidBody')}</p>
   <label>{t('invoiceNotes.voidReason')}<textarea value={voiding.reason} maxLength={500} onChange={e=>setVoiding({...voiding,reason:e.target.value})}/></label>
   <div className="modal-actions"><button type="button" disabled={busy} onClick={()=>setVoiding(null)}>{t('invoiceNotes.voidKeep')}</button>
    <button type="button" className="primary" disabled={busy||voiding.reason.trim()===''} onClick={()=>{const n=notes?.find(x=>x.id===voiding.id);if(n)void send(`/api/invoice-adjustments/${n.id}/void`,'POST',{version:n.version,reason:voiding.reason.trim()}).then(ok=>{if(ok)setVoiding(null)})}}>{t('invoiceNotes.voidConfirm')}</button></div></div>}
  {cancelling&&<div className="sales-invoices__confirm" role="group" aria-label={t('invoiceNotes.cancelTitle')}><p><strong>{t('invoiceNotes.cancelTitle')}</strong></p>
   <label>{t('invoiceNotes.cancelReason')}<textarea value={cancelling.reason} maxLength={500} onChange={e=>setCancelling({...cancelling,reason:e.target.value})}/></label>
   <div className="modal-actions"><button type="button" disabled={busy} onClick={()=>setCancelling(null)}>{t('common.cancel')}</button>
    <button type="button" className="primary" disabled={busy||cancelling.reason.trim()===''} onClick={()=>{const n=notes?.find(x=>x.id===cancelling.id);if(n)void send(`/api/invoice-adjustments/${n.id}/cancel`,'POST',{version:n.version,reason:cancelling.reason.trim()}).then(ok=>{if(ok)setCancelling(null)})}}>{t('invoiceNotes.confirmCancel')}</button></div></div>}
  {canAdjust&&!form&&<button type="button" onClick={()=>{setError(null);setForm(emptyForm())}} disabled={busy}>{t('invoiceNotes.register')}</button>}
  {canAdjust&&form&&<form className="sales-invoices__form" onSubmit={e=>void submit(e)}>
   <div className="sales-invoices__row">
    <label>{t('invoiceNotes.type')}<select value={form.adjustment_type} onChange={e=>setForm({...form,adjustment_type:e.target.value as 'credit'|'debit',lines:form.lines.map(l=>({...l,result_account_id:'',eligible:undefined}))})}><option value="credit">{t('invoiceWorkspace.adjustmentTypes.credit')}</option><option value="debit">{t('invoiceWorkspace.adjustmentTypes.debit')}</option></select></label>
    <label>{t('invoiceNotes.externalNumber')}<input required maxLength={100} dir="ltr" value={form.external_number} onChange={e=>setForm({...form,external_number:e.target.value})}/></label>
    <label>{t('invoiceNotes.date')}<DateInput required value={form.adjustment_date} onChange={(iso)=>setForm({...form,adjustment_date:iso})}/></label>
   </div>
   <label>{t('invoiceNotes.reason')}<input required maxLength={500} value={form.reason} onChange={e=>setForm({...form,reason:e.target.value})}/></label>
   <fieldset><legend>{t('salesInvoice.lines')}</legend>{form.lines.map((l,i)=><div className="sales-invoices__line" key={i} role="group" aria-label={t('salesInvoice.lineN',{n:i+1})}>
    {purchase&&lines.some(x=>x.id)&&<label>{t('purchaseLine.noteLine')}<select value={l.invoice_line_id} onChange={e=>chooseLine(i,e.target.value)}><option value="">{t('purchaseLine.noteLineAny')}</option>{lines.map(x=><option key={x.id} value={x.id}>{x.line_number}. {x.description}</option>)}</select><span className="sales-invoices__hint">{t('purchaseLine.noteLineHint')}</span></label>}
    {l.eligible&&<label>{t('purchaseLine.noteResultAccount')}<select required value={l.result_account_id} onChange={e=>setLine(i,{result_account_id:e.target.value})}><option value="">{t('paymentCorrections.choose')}</option>{l.eligible.map(x=><option key={x.id} value={x.id}>{x.code} — {localizedAccountName(x,i18n.language)}</option>)}</select><span className="sales-invoices__hint">{t('purchaseLine.noteResultHint')}</span></label>}
    <label>{t('salesInvoice.description')}<input required maxLength={500} value={l.description} onChange={e=>setLine(i,{description:e.target.value})}/></label>
    <label>{t('salesInvoice.vatTreatment')}<select value={l.vat_treatment} onChange={e=>setLine(i,{vat_treatment:e.target.value,invoice_line_id:'',result_account_id:'',eligible:undefined,...(!carriesVat(e.target.value)?{vat_recoverability:'',vat_recoverable_percent:''}:{})})}>{treatmentsFor(purchase).map(x=><option key={x} value={x}>{t(`salesInvoice.treatments.${x}`)}</option>)}</select></label>
    {carriesVat(l.vat_treatment)&&<label>{t('salesInvoice.vatRate')}<input required inputMode="decimal" dir="ltr" value={l.vat_rate} onChange={e=>setLine(i,{vat_rate:e.target.value})}/></label>}
    <label>{t(l.vat_treatment==='import'?'purchaseLine.importBase':'invoiceNotes.net')}<input required inputMode="decimal" dir="ltr" value={l.net_amount} onChange={e=>setLine(i,{net_amount:e.target.value})}/></label>
    {purchase&&carriesVat(l.vat_treatment)&&<><label>{t('purchaseInvoice.recoverability')}<select required value={l.vat_recoverability} onChange={e=>setLine(i,{vat_recoverability:e.target.value,...(e.target.value!=='partially_recoverable'?{vat_recoverable_percent:''}:{})})}><option value="">{t('purchaseInvoice.chooseRecoverability')}</option>{['fully_recoverable','partially_recoverable','non_recoverable'].map(x=><option key={x} value={x}>{t(`purchaseInvoice.recoverabilities.${x}`)}</option>)}</select></label>
     {l.vat_recoverability==='partially_recoverable'&&<label>{t('purchaseInvoice.recoverablePercent')}<input required inputMode="decimal" dir="ltr" value={l.vat_recoverable_percent} onChange={e=>setLine(i,{vat_recoverable_percent:e.target.value})}/></label>}</>}
    {form.lines.length>1&&<button type="button" onClick={()=>setForm({...form,lines:form.lines.filter((_,x)=>x!==i)})}>{t('salesInvoice.removeLine')}</button>}
   </div>)}<button type="button" onClick={()=>setForm({...form,lines:[...form.lines,emptyLine()]})}>{t('salesInvoice.addLine')}</button></fieldset>
   <p className="sales-invoices__hint">{t('invoiceNotes.serverComputes')}</p>
   <div className="modal-actions"><button type="button" onClick={()=>setForm(null)} disabled={busy}>{t('common.cancel')}</button><button type="submit" className="primary" disabled={busy}>{t('invoiceNotes.save')}</button></div>
  </form>}
 </section>;
}
