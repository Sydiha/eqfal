import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney } from '../money-format';
import { Dialog } from './Dialog';
import { SectionCard, WorkspaceState } from './SharedUI';
import { PayrollMonth, payrollMonthLabel } from './payroll-month';

type Liability={liability_line_id:string;period_month:string;category:string;original_amount:string;settled_amount:string;remaining_amount:string};
type Bank={id:string;transaction_date:string;bank_reference:string|null;remaining_amount:string};
type History={id:string;bank_transaction_id:string;bank_reference:string|null;journal_entry_id:string;journal_reference:string|null;category:string;amount:string;transaction_date:string;reconciliation_status:string;bank_amount:string;bank_allocated_amount:string};
type SodException={id:string;payroll_draft_id:string;liability_line_id:string;intended_actor_id:string;request_reason:string;requested_at:string;status:'pending'|'approved'|'rejected'|'consumed';approval_expires_at:string|null;intended_for_current_user:boolean};
const cents=(s:string):bigint|null=>{if(!/^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/.test(s))return null;const [a,b='']=s.split('.');return BigInt(a)*100n+BigInt(b.padEnd(2,'0'));};
const money=(s:string)=><bdi className="payroll-amount" dir="ltr">{formatMoney(s,'0.00')} SAR</bdi>;
export function PayrollSettlement({capabilities,onUnauthorized}:{capabilities:string[];onUnauthorized:()=>void}){
 const {t,i18n}=useTranslation();const lang=i18n.language;const l=(key?:string|null)=>key&&i18n.exists(`payrollSettlement.${key}`)?t(`payrollSettlement.${key}`):key?String(key):'—';
 const visible=capabilities.includes('payroll.view')&&capabilities.includes('payroll.settlement.view');
 const bankVisible=visible&&capabilities.includes('bank.view');
 const canCreate=bankVisible&&capabilities.includes('payroll.settlement.create');
 const [liabilities,setLiabilities]=useState<Liability[]>([]),[banks,setBanks]=useState<Bank[]>([]),[history,setHistory]=useState<History[]>([]);
 const [exceptions,setExceptions]=useState<SodException[]>([]),[liability,setLiability]=useState(''),[bank,setBank]=useState(''),[amount,setAmount]=useState(''),[exceptionReason,setExceptionReason]=useState(''),[approvalReason,setApprovalReason]=useState(''),[error,setError]=useState(''),[success,setSuccess]=useState(''),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[confirmSettlement,setConfirmSettlement]=useState(false),[exceptionDecision,setExceptionDecision]=useState<{id:string;decision:'approve'|'reject'}|null>(null);
 const key=useRef<string|null>(null), sequence=useRef(0), submissionPending=useRef(false);
 const load=useCallback(async()=>{if(!visible)return;const n=++sequence.current;setLoading(true);setError('');try{
  const urls=['/api/payroll/settlements/liabilities',...(bankVisible?['/api/payroll/settlements/bank-transactions','/api/payroll/settlements']:[]),'/api/payroll/settlements/sod-exceptions'];
  const responses=await Promise.all(urls.map(url=>fetch(url,{credentials:'same-origin'})));
  if(responses.some(r=>r.status===401)){onUnauthorized();return;}if(responses.some(r=>!r.ok))throw Error();
  const data=await Promise.all(responses.map(r=>r.json()));if(n!==sequence.current)return;
  setLiabilities(data[0].liabilities);if(bankVisible){setBanks(data[1].bank_transactions);setHistory(data[2].settlements);}setExceptions(data[data.length-1].exceptions);
 }catch{if(n===sequence.current)setError('loadError');}finally{if(n===sequence.current)setLoading(false);}},[visible,bankVisible,onUnauthorized]);
 useEffect(()=>{void load();return()=>{sequence.current++;};},[load]);
 const change=(fn:()=>void)=>{key.current=null;setError('');setSuccess('');fn();};
 const chosenLiability=liabilities.find(x=>x.liability_line_id===liability),chosenBank=banks.find(x=>x.id===bank);
 const approvedException=exceptions.find(x=>x.liability_line_id===liability&&x.status==='approved'&&x.intended_for_current_user);
 const canApproveException=capabilities.includes('payroll.settlement.exception.approve');
 const submit=async(e:FormEvent)=>{e.preventDefault();if(busy||submissionPending.current)return;setError('');setSuccess('');
  if(!chosenLiability){setError('chooseLiability');return;}if(!chosenBank){setError('chooseBank');return;}
  const value=cents(amount),remaining=cents(chosenLiability.remaining_amount),available=cents(chosenBank.remaining_amount);
  if(value===null||value<=0n){setError('invalidAmount');return;}
  if(remaining===null||value>remaining){setError('liabilityLimit');return;}if(available===null||value>available){setError('bankLimit');return;}
  setConfirmSettlement(true);
 };
 const confirmSubmit=async()=>{if(busy||submissionPending.current)return;if(!chosenLiability||!chosenBank)return;const value=cents(amount),remaining=cents(chosenLiability.remaining_amount),available=cents(chosenBank.remaining_amount);if(value===null||value<=0n||remaining===null||value>remaining||available===null||value>available){setConfirmSettlement(false);setError(value===null||value<=0n?'invalidAmount':remaining===null||value>remaining?'liabilityLimit':'bankLimit');return;}
  key.current??=crypto.randomUUID();submissionPending.current=true;setBusy(true);
  try{const response=await fetch('/api/payroll/settlements',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({bank_transaction_id:bank,liability_line_id:liability,amount,idempotency_key:key.current,...(approvedException?{sod_exception_id:approvedException.id}:{})})});
   if(response.status===401){onUnauthorized();return;}if(!response.ok){const body=await response.json().catch(()=>({}));throw Error(body.code||'server');}
   key.current=null;setConfirmSettlement(false);setSuccess('created');setAmount('');await load();
  }catch(e){const code=(e as Error).message;setConfirmSettlement(false);setError(({PAYROLL_SETTLEMENT_CONFLICT:'conflict',PAYROLL_SETTLEMENT_BANK_CLAIMED:'bankClaimed',PAYROLL_SETTLEMENT_BANK_INELIGIBLE:'bankIneligible',PAYROLL_SETTLEMENT_BANK_UNLINKED:'bankUnlinked',PAYROLL_SETTLEMENT_PERIOD_INELIGIBLE:'periodClosed',PAYROLL_SETTLEMENT_POST_BLOCKED:'periodClosed',PAYROLL_SETTLEMENT_IDEMPOTENCY_CONFLICT:'conflict',PAYROLL_SETTLEMENT_NOT_FOUND:'notFound',PAYROLL_SETTLEMENT_SOD_REQUIRED:'sodRequired',PAYROLL_SETTLEMENT_SOD_EXCEPTION_EXPIRED:'sodExpired',PAYROLL_SETTLEMENT_SOD_EXCEPTION_STALE:'sodStale'} as Record<string,string>)[code]??'saveError');}finally{submissionPending.current=false;setBusy(false);}
 };
 const requestException=async()=>{if(!chosenLiability||exceptionReason.trim().length<8||busy)return;setBusy(true);setError('');setSuccess('');try{const r=await fetch('/api/payroll/settlements/sod-exceptions',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({liability_line_id:chosenLiability.liability_line_id,reason:exceptionReason.trim()})});if(r.status===401){onUnauthorized();return;}if(!r.ok){const b=await r.json().catch(()=>({}));throw Error(b.code||'server');}const result=await r.json();setExceptionReason('');setSuccess(result.status==='approved'?'exceptionApproved':'exceptionRequested');await load();}catch(e){setError((e as Error).message==='PAYROLL_SETTLEMENT_SOD_EXCEPTION_EXISTS'?'exceptionExists':'saveError');}finally{setBusy(false);}};
 const decideException=async(id:string,decision:'approve'|'reject')=>{if(approvalReason.trim().length<8||busy)return;setBusy(true);setError('');try{const r=await fetch(`/api/payroll/settlements/sod-exceptions/${id}/decision`,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({decision,reason:approvalReason.trim()})});if(r.status===401){onUnauthorized();return;}if(!r.ok){const b=await r.json().catch(()=>({}));throw Error(b.code||'server');}setExceptionDecision(null);setApprovalReason('');setSuccess(decision==='approve'?'exceptionApproved':'exceptionRejected');await load();}catch(e){setExceptionDecision(null);setError((e as Error).message==='PAYROLL_SETTLEMENT_SOD_EXCEPTION_CONFLICTED_APPROVER'?'conflictedApprover':'saveError');}finally{setBusy(false);}};
 const exceptionLiability=(item:SodException)=>liabilities.find(x=>x.liability_line_id===item.liability_line_id);
 const liabilityDescription=(item:SodException)=>{const linked=exceptionLiability(item);return linked?`${l(linked.category)} · ${payrollMonthLabel(linked.period_month,lang)}`:l('exceptionLiabilityUnavailable');};
 if(!visible)return null;
 return <>{loading?<SectionCard className="payroll-settlement"><h3>{l('title')}</h3><WorkspaceState>{l('loading')}</WorkspaceState></SectionCard>:<>
 <SectionCard className="payroll-settlement"><h3>{l('title')}</h3><p>{l('intro')}</p>

 {error&&<p id="payroll-settlement-error" role="alert" className="form-validation-error">{l(error)} {['loadError','conflict','bankClaimed','bankIneligible','notFound'].includes(error)&&<button type="button" onClick={()=>void load()}>{l('retry')}</button>}</p>}{success&&<p role="status">{l(success)}</p>}
 {liabilities.length===0?<WorkspaceState kind="empty">{l('noLiabilities')}</WorkspaceState>:<div className="payroll-table-wrap"><table><thead><tr><th>{l('liability')}</th><th>{l('original')}</th><th>{l('settled')}</th><th>{l('remaining')}</th></tr></thead><tbody>{liabilities.map(x=><tr key={x.liability_line_id}><td>{l(x.category)} · <PayrollMonth value={x.period_month} language={lang}/></td><td>{money(x.original_amount)}</td><td>{money(x.settled_amount)}</td><td>{money(x.remaining_amount)}</td></tr>)}</tbody></table></div>}
 {!bankVisible&&<p>{l('bankPermission')}</p>}
 </SectionCard>
 {canCreate&&<SectionCard className="payroll-settlement"><h4>{l('formTitle')}</h4><form className="payroll-settlement-form" onSubmit={e=>void submit(e)}>
  <div className="payroll-form-grid">
  <label>{l('liability')}<select value={liability} aria-invalid={error==='chooseLiability'||undefined} aria-describedby={error==='chooseLiability'?'payroll-settlement-error':undefined} onChange={e=>change(()=>setLiability(e.target.value))}><option value="">{l('select')}</option>{liabilities.filter(x=>(cents(x.remaining_amount)??0n)>0n).map(x=><option key={x.liability_line_id} value={x.liability_line_id}>{l(x.category)} · {payrollMonthLabel(x.period_month,lang)} · {x.remaining_amount} SAR</option>)}</select></label>
  <label>{l('bank')}<select value={bank} aria-invalid={error==='chooseBank'||undefined} aria-describedby={error==='chooseBank'?'payroll-settlement-error':undefined} onChange={e=>change(()=>setBank(e.target.value))}><option value="">{l('select')}</option>{banks.filter(x=>(cents(x.remaining_amount)??0n)>0n).map(x=><option key={x.id} value={x.id}>{x.transaction_date} · {x.bank_reference||x.id} · {x.remaining_amount} SAR</option>)}</select></label>
  <label>{l('amount')}<input value={amount} onChange={e=>change(()=>setAmount(e.target.value))} inputMode="decimal" dir="ltr" aria-invalid={['invalidAmount','liabilityLimit','bankLimit'].includes(error)||undefined} aria-describedby={['invalidAmount','liabilityLimit','bankLimit'].includes(error)?'payroll-settlement-error':undefined}/></label>
  </div>
  {!banks.some(x=>(cents(x.remaining_amount)??0n)>0n)&&<p className="payroll-notice">{l('noBanks')}</p>}
  <div className="payroll-form-actions"><button className="primary" disabled={busy}>{busy?l('saving'):l('submit')}</button></div>
 </form></SectionCard>}
 {(canCreate&&chosenLiability||canApproveException)&&<div className="payroll-settlement-pair">
 {canCreate&&chosenLiability&&<SectionCard className="payroll-settlement"><h4>{l('exceptionQueue')}</h4><div className="payroll-settlement-form"><label>{l('exceptionRequestReason')}<textarea value={exceptionReason} onChange={e=>setExceptionReason(e.target.value)} maxLength={1000}/></label><button type="button" disabled={busy||exceptionReason.trim().length<8} onClick={()=>void requestException()}>{l('requestException')}</button>{approvedException&&<p role="status">{l('exceptionApprovedForYou')}</p>}</div></SectionCard>}
 {canApproveException&&<SectionCard className="payroll-settlement"><section aria-label={l('exceptionQueue')}><label>{l('exceptionDecisionReason')}<textarea value={approvalReason} onChange={e=>setApprovalReason(e.target.value)} maxLength={1000}/></label>{exceptions.filter(x=>x.status==='pending'&&!x.intended_for_current_user).map(x=><article className="payroll-settlement-item" key={x.id}><div>{l('exceptionRequest')} · {liabilityDescription(x)}</div><p>{x.request_reason}</p><button type="button" disabled={busy||approvalReason.trim().length<8} onClick={()=>setExceptionDecision({id:x.id,decision:'approve'})}>{l('approveException')}</button><button type="button" disabled={busy||approvalReason.trim().length<8} onClick={()=>setExceptionDecision({id:x.id,decision:'reject'})}>{l('rejectException')}</button></article>)}</section></SectionCard>}
 </div>}
 {bankVisible&&<SectionCard className="payroll-settlement"><><h4 className="payroll-subhead">{l('history')}</h4>{history.length===0?<p>{l('noHistory')}</p>:<div className="payroll-table-wrap"><table><thead><tr><th>{l('liability')}</th><th>{l('amount')}</th><th>{l('bankReference')}</th><th>{l('journalReference')}</th><th>{l('status')}</th></tr></thead><tbody>{history.map(x=><tr key={x.id}><td>{l(x.category)}</td><td>{money(x.amount)}</td><td><bdi>{x.bank_reference||x.bank_transaction_id}</bdi> · <bdi>{x.transaction_date}</bdi></td><td><bdi>{x.journal_reference||x.journal_entry_id}</bdi></td><td>{l((cents(x.bank_allocated_amount)??0n)<(cents(x.bank_amount.replace(/^-/,''))??0n)?'partial':x.reconciliation_status==='reconciled'?'reconciled':'fullyAllocated')}</td></tr>)}</tbody></table></div>}</></SectionCard>}
 </>}
 {confirmSettlement&&chosenLiability&&chosenBank&&<Dialog title={l('confirmSettlementTitle')} size="wide" className="payroll-settlement-dialog" busy={busy} onClose={()=>setConfirmSettlement(false)}><dl className="fin-summary"><div><dt>{l('liability')}</dt><dd>{l(chosenLiability.category)} · <PayrollMonth value={chosenLiability.period_month} language={lang}/></dd></div><div><dt>{l('bank')}</dt><dd><bdi>{chosenBank.bank_reference||chosenBank.id}</bdi> · <bdi>{chosenBank.transaction_date}</bdi></dd></div><div className="is-total"><dt>{l('amount')}</dt><dd>{money(amount)}</dd></div></dl><div className="modal-actions"><button type="button" disabled={busy} onClick={()=>setConfirmSettlement(false)}>{l('cancel')}</button><button type="button" className="primary" disabled={busy} onClick={()=>void confirmSubmit()}>{busy?l('saving'):l('submit')}</button></div></Dialog>}
 {exceptionDecision&&(()=>{const item=exceptions.find(x=>x.id===exceptionDecision.id);if(!item)return null;return <Dialog title={exceptionDecision.decision==='approve'?l('approveException'):l('rejectException')} size="wide" className="payroll-settlement-dialog" busy={busy} onClose={()=>setExceptionDecision(null)}><p>{liabilityDescription(item)}</p><p>{l('exceptionRequest')}: {item.request_reason}</p><p>{l('exceptionDecisionReason')}: {approvalReason.trim()}</p><div className="modal-actions"><button type="button" disabled={busy} onClick={()=>setExceptionDecision(null)}>{l('cancel')}</button><button type="button" className="primary" disabled={busy||approvalReason.trim().length<8} onClick={()=>void decideException(item.id,exceptionDecision.decision)}>{exceptionDecision.decision==='approve'?l('approveException'):l('rejectException')}</button></div></Dialog>;})()}
 </>;
}
