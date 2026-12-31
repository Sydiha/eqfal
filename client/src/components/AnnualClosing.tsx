import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseApiError, screenErrorMessage, toApiError } from '../api/apiError';
import { Dialog } from './Dialog';
import { MonthlyClosePolicyCard } from './MonthlyClosePolicyCard';
import { TaxWorkpaper } from './TaxWorkpaper';
import { ZakatWorksheet } from './ZakatWorksheet';
import { WhtReviews } from './WhtReviews';
import { IndependentScopeNote } from './IndependentScopeNote';
import { SubledgerReconciliation } from './SubledgerReconciliation';
import { useDateContext } from '../context/DateContext';
import { ExportButtons } from './ExportButtons';
import { useActiveCompanyName } from '../context/CompanyContext';
import { annualClosingExport, annualPackageExport, generatedStamp, packageCutoverLines } from '../export/reportExport';
import { formatDisplayDate } from '../date-format';
import { readQueryParameter, writeQueryParameters } from '../navigation/queryState';
import './AnnualClosing.css';

type FiscalYear = { id: string; name: string; start_date: string; end_date: string };
type Domain = { ready: boolean; blocker_count: number; status: string; summary: Record<string, string | number | boolean> };
type Result = {
  fiscal_year: FiscalYear & { status: string; monthly_close_policy: 'required' | 'optional' }; ready: boolean; blocker_count: number; domains: Record<string, Domain>;
  financial_statements_readiness: { status: string; label: string; label_ar: string };
  zakat_readiness: { status: string };
  cash_flow_statement?: { status: string; blocker_count: number; blockers: string[] };
  package_manifest: Array<{ section: string; status: string; blocker_count?: number; version_no?: number|null }>;
};
type ManifestSection={section:string;status:string;blocker_count:number;blockers:string[];source:string;summary:Record<string,string|number|boolean>};
type Snapshot={id:string;snapshot_no:number;snapshot_type:'preview'|'final';manifest:ManifestSection[];source_fingerprint:string;created_at:string};
type Package={id:string;status:'draft'|'finalized'|'handed_off'|'reviewed'|'approved';version:number;final_snapshot_id:string|null;finalized_at:string|null;handed_off_at:string|null;handoff_note:string|null;handoff_reference:string|null;reviewed_by_user_id:string|null;reviewed_by_display_name?:string|null;reviewed_at:string|null;review_note:string|null;approved_by_user_id:string|null;approved_by_display_name?:string|null;approved_at:string|null;approval_note:string|null;snapshots:Snapshot[]};
type PackageResult={package:Package|null;live:{manifest:ManifestSection[];source_fingerprint:string}|null;drift:boolean;fingerprint_version?:1|2|null;financial_coverage?:boolean|null;legacy_fingerprint?:boolean};

export type AnnualNavPage = 'monthlyClose' | 'accounting' | 'vat' | 'banks' | 'documents' | 'obligations' | 'partners' | 'assets' | 'periodicAdjustments' | 'openingBalances' | 'monthlyPayroll';
// Domain -> existing page. Permission is supplied by the caller (canNavigate); monthlyClose stays allowed when the caller omits the map.
const domainPage: Partial<Record<string, AnnualNavPage>> = { monthly_close: 'monthlyClose', ledger: 'accounting', vat: 'vat', banking: 'banks', documents: 'documents', receivables_payables: 'obligations', partners: 'partners', assets: 'assets', adjustments: 'periodicAdjustments', opening_balances: 'openingBalances', payroll: 'monthlyPayroll' };
// Server counts of what the year still needs, in the words of the year-close blockers. A count is present only when it is above zero.
const domainFindings: Record<string, Record<string, string>> = {
  monthly_close: { months_to_revalidate: 'monthly_revalidation_pending' }, documents: { undated_documents: 'undated_documents', submitted_invoices: 'submitted_invoices' },
  payroll: { unposted_payroll_runs: 'unposted_payroll_runs', pending_payroll_corrections: 'pending_payroll_corrections' },
  vat: { missing_periods: 'vat_periods_missing', crossing_periods_incomplete: 'vat_incomplete', ledger_differences: 'vat_ledger_difference', vat_accounts_missing: 'vat_accounts_missing', vat_status_needs_review: 'vat_status_needs_review' },
};
const financialStatementDomainKeys = ['monthly_close', 'ledger', 'documents', 'assets', 'adjustments', 'opening_balances', 'pre_cutover_history'] as const;

export function AnnualClosing({ canView, canViewPackage=false, canCreatePackage=false, canCreatePackageSnapshot=false, canFinalizePackage=false, canHandoffPackage=false, canReviewPackage=false, canApprovePackage=false, canViewWorkpaper=false, canCreateWorkpaper=false, canEditWorkpaper=false, canCreateWorkpaperAdjustment=false, canEditWorkpaperAdjustment=false, canDeleteWorkpaperAdjustment=false, canSubmitWorkpaper=false, canReview=false, canApprove=false, canViewWht=false, canManageMonthlyPolicy=false, canCreateWht=false, canEditWht=false, canSubmitWht=false, canReviewWht=false, zakatOwnership, canViewDocuments=false, canViewSubledger=false, onUnauthorized, onNavigate, canNavigate }: { canView: boolean; canViewPackage?:boolean; canCreatePackage?:boolean; canCreatePackageSnapshot?:boolean; canFinalizePackage?:boolean;canHandoffPackage?:boolean; canReviewPackage?:boolean; canApprovePackage?:boolean; canViewWorkpaper?: boolean; canCreateWorkpaper?:boolean; canEditWorkpaper?:boolean; canCreateWorkpaperAdjustment?:boolean; canEditWorkpaperAdjustment?:boolean; canDeleteWorkpaperAdjustment?:boolean; canSubmitWorkpaper?:boolean; canReview?: boolean; canApprove?: boolean; canViewWht?:boolean; canManageMonthlyPolicy?:boolean; canCreateWht?:boolean; canEditWht?:boolean; canSubmitWht?:boolean; canReviewWht?:boolean; zakatOwnership?:{create:boolean;confirm:boolean;edit:boolean}; canViewDocuments?:boolean; canViewSubledger?:boolean; onUnauthorized: () => void; onNavigate?: (page: AnnualNavPage) => void; canNavigate?: Partial<Record<AnnualNavPage, boolean>> }) {
  const { t, i18n } = useTranslation();
  const { selectedFiscalYearId } = useDateContext();
  const company = useActiveCompanyName() ?? '';
  const [years, setYears] = useState<FiscalYear[]>([]);
  const [yearId, setYearId] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [packageResult,setPackageResult]=useState<PackageResult|null>(null);
  const [packageError,setPackageError]=useState('');
  const [finalizationBlockers,setFinalizationBlockers]=useState<string[]>([]);
  const [professionalAction,setProfessionalAction]=useState<'review'|'approve'|null>(null);
  const [professionalNote,setProfessionalNote]=useState('');
  const [packageBusy,setPackageBusy]=useState(false);
  const explicitYearSelection=useRef(false);
  const mutatingRef=useRef(false);
  const [tab,setTab]=useState<'readiness'|'package'|'wht'>(()=>{const requested=readQueryParameter('annualCloseTab',{allowedValues:['readiness','package','wht']});return requested==='package'&&canViewPackage||requested==='wht'&&canViewWht?requested:'readiness'});
  const selectTab=(next:'readiness'|'package'|'wht')=>{if(next==='package'&&!canViewPackage||next==='wht'&&!canViewWht)return;setTab(next);writeQueryParameters({annualCloseTab:next});};
  useEffect(()=>{const restore=()=>{const requested=readQueryParameter('annualCloseTab',{allowedValues:['readiness','package','wht']});setTab(requested==='package'&&canViewPackage||requested==='wht'&&canViewWht?requested:'readiness')};window.addEventListener('popstate',restore);return()=>window.removeEventListener('popstate',restore)},[canViewPackage,canViewWht]);
  useEffect(() => {
    if (!canView) return;
    let cancelled = false;
    void fetch('/api/fiscal-years').catch(e => { throw toApiError(e); }).then(async response => {
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) throw await parseApiError(response);
      const data = await response.json() as { fiscalYears: FiscalYear[] };
      if (cancelled) return;
      setYears(data.fiscalYears);
      // The global year is the initial/default context; a year explicitly chosen here remains independent.
      setYearId(current => explicitYearSelection.current ? current : selectedFiscalYearId || current || data.fiscalYears[0]?.id || '');
    }).catch(e => { if (!cancelled) setError(screenErrorMessage(e, t, t('annualClosing.error'))); });
    return () => { cancelled = true; };
  }, [canView, onUnauthorized, selectedFiscalYearId]);
  useEffect(() => {
    if (!canView || !yearId) { setResult(null); return; }
    let cancelled = false;
    setLoading(true); setError(''); setResult(null);
    void fetch(`/api/annual-closing/${encodeURIComponent(yearId)}`).catch(e => { throw toApiError(e); }).then(async response => {
      if (response.status === 401) { onUnauthorized(); return null; }
      if (!response.ok) throw await parseApiError(response);
      return response.json() as Promise<Result>;
    }).then(data => { if (data && !cancelled) setResult(data); }).catch(e => { if (!cancelled) setError(screenErrorMessage(e, t, t('annualClosing.error'))); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [canView, onUnauthorized, yearId, refresh]);
  useEffect(()=>{if(!canViewPackage||!yearId){setPackageResult(null);return;}let cancelled=false;setPackageResult(null);void fetch(`/api/annual-closing/${encodeURIComponent(yearId)}/package`).catch(e=>{throw toApiError(e);}).then(async response=>{if(response.status===401){onUnauthorized();return null;}if(!response.ok)throw await parseApiError(response);return response.json() as Promise<PackageResult>;}).then(data=>{if(data&&!cancelled)setPackageResult(data);}).catch(e=>{if(!cancelled){setPackageResult(null);setPackageError(screenErrorMessage(e,t,t('annualClosing.packageLoadError')));}});return()=>{cancelled=true;};},[canViewPackage,onUnauthorized,refresh,t,yearId]);
  const domainName=(key:string)=>key==='payroll'?t('closingYear.payroll'):t(`annualClosing.domainNames.${key}`);
  const isArabic=i18n.language.startsWith('ar');
  const sourceLabel=(source:string)=>isArabic?t(`annualClosing.package.sources.${source}`,{defaultValue:t('annualClosing.package.unknownSource')}):source;
  const blockerCode=(blocker:string)=>blocker.split(':').at(-1)??blocker;
  const blockerLabel=(blocker:string)=>t(`annualClosing.package.blockerMessages.${blockerCode(blocker)}`,{defaultValue:t('annualClosing.package.unknownBlocker')});
  const genericBlockerCodes=new Set(['blocked','needs_review','not_started','not_applicable']);
  const snapshotTypeLabel=(type:Snapshot['snapshot_type'])=>t(`annualClosing.package.snapshotTypes.${type}`);
  const formatDateTime=(value:string)=>{const date=new Date(value);return Number.isNaN(date.getTime())?'—':new Intl.DateTimeFormat(i18n.language,{dateStyle:'medium',timeStyle:'short'}).format(date);};
  const blockedFinancialDomainCount=result?financialStatementDomainKeys.filter(key=>(result.domains[key]?.blocker_count??0)>0).length:0;
  const mutate=async(path:string,body:Record<string,unknown>)=>{if(mutatingRef.current)return;mutatingRef.current=true;setPackageBusy(true);try{await runMutate(path,body);}finally{mutatingRef.current=false;setPackageBusy(false);}};
  const runMutate=async(path:string,body:Record<string,unknown>)=>{setPackageError('');setFinalizationBlockers([]);const response=await fetch(`/api/annual-closing/${encodeURIComponent(yearId)}/package${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).catch(e=>e instanceof Error?e:null);if(!response||response instanceof Error){setPackageError(screenErrorMessage(response,t,t('annualClosing.packageActionError')));setRefresh(value=>value+1);return;}if(response.status===401){onUnauthorized();return;}if(!response.ok){const data=await response.clone().json().catch(()=>({})) as {blockers?:string[]};if(path==='/finalize'&&data.blockers?.length){setFinalizationBlockers(data.blockers);}else{const apiError=await parseApiError(response);setPackageError(apiError.code==='ANNUAL_PACKAGE_FISCAL_YEAR_NOT_CLOSED'?t('annualClosing.package.yearNotClosed'):apiError.code==='ANNUAL_PACKAGE_CASH_FLOW_UNAVAILABLE'?t('annualClosing.package.cashFlowUnavailable'):screenErrorMessage(apiError,t,t('annualClosing.packageActionError')));if(response.status===409)setRefresh(value=>value+1);}return;}setRefresh(value=>value+1);};
  const openProfessionalDialog=(action:'review'|'approve')=>{setProfessionalNote('');setProfessionalAction(action);};
  const confirmProfessionalAction=()=>{if(!professionalAction||!packageResult?.package)return;const action=professionalAction;setProfessionalAction(null);void mutate(`/${action}`,{version:packageResult.package.version,note:professionalNote.trim()||null});};
  if (!canView) return <section className="panel"><p>{t('annualClosing.noAccess')}</p></section>;
  const status = (value: string) => t(`annualClosing.status.${value}`);
  const selectedYear=years.find(year=>year.id===yearId);
  // Only blocked / needs-review / not-started domains with a real, permitted destination are links; ready and not-applicable stay plain text.
  const actionable=(state:string)=>state==='blocked'||state==='needs_review'||state==='not_started';
  const nextActionTarget=(key:string,state:string):{page:AnnualNavPage}|{tab:'package'|'wht'}|null=>{
    if(!actionable(state))return null;
    const page=domainPage[key];
    if(page)return onNavigate&&(canNavigate?canNavigate[page]===true:page==='monthlyClose')?{page}:null;
    if(key==='zakat')return canViewPackage||canViewWorkpaper?{tab:'package'}:null;
    if(key==='pre_cutover_history')return canViewPackage?{tab:'package'}:null;
    if(key==='wht')return canViewWht?{tab:'wht'}:null;
    return null;
  };
  const blockerActionDomain:Record<string,string>={monthly_close:'monthly_close',trial_balance:'ledger',general_ledger:'ledger',statement_of_financial_position:'ledger',profit_or_loss:'ledger',changes_in_equity:'ledger',cash_flow:'ledger',vat_periods_returns:'vat',bank_reconciliation:'banking',receivables_payables:'receivables_payables',document_exceptions:'documents',partners_ownership:'partners',fixed_assets_depreciation:'assets',periodic_adjustments:'adjustments',opening_balances:'opening_balances'};
  const finalizationBlockerGroups=Array.from(finalizationBlockers.reduce((groups,raw)=>{const [section,...codeParts]=raw.split(':');const code=codeParts.join(':')||'missing';const group=groups.get(section!)??{section:section!,codes:[]};if(!group.codes.includes(code))group.codes.push(code);groups.set(section!,group);return groups;},new Map<string,{section:string;codes:string[]}>()).values());
  const sectionName=(item:ManifestSection)=>t(`annualClosing.package.sections.${item.section}`,{defaultValue:t('annualClosing.package.unknownSection')});
  const blockerAction=(section:string):{label:string;target:AnnualNavPage|null;href:string|null}=>{
    if(section==='tax_zakat_working_paper')return {label:t('annualClosing.nextAction.zakat'),target:null,href:canViewWorkpaper?'#tax-workpaper-title':null};
    if(section==='pre_cutover_history')return {label:t('annualClosing.nextAction.pre_cutover_history'),target:null,href:cutoverLines.length?'#annual-cutover':null};
    const domain=blockerActionDomain[section];
    if(!domain)return {label:t('annualClosing.package.reviewSourceRecords'),target:null,href:null};
    const label=t(`annualClosing.nextAction.${domain}`);
    const target=nextActionTarget(domain,'blocked');
    return {label,target:target&&'page'in target?target.page:null,href:null};
  };
  const ledgerNavigation=nextActionTarget('ledger','blocked');
  const ledgerTarget=ledgerNavigation&&'page'in ledgerNavigation?ledgerNavigation.page:null;
  const actorHistory=(key:'reviewedAt'|'approvedAt',id:string|null,name:string|null,date:string,note:string|null)=>{
    const marker={actor:'__EQFAL_ACTOR__',date:'__EQFAL_DATE__',note:'__EQFAL_NOTE__'};
    const template=t(`annualClosing.package.${key}`,{actor:marker.actor,date:marker.date,note:marker.note});
    return template.split(/(__EQFAL_ACTOR__|__EQFAL_DATE__|__EQFAL_NOTE__)/g).map((part,index)=>{
      if(part===marker.actor)return <span key={index}><bdi dir="auto">{name||t('annualClosing.package.actorNameUnavailable')}</bdi>{' '}<bdi dir="ltr" className="ac-actor-id">({id||'—'})</bdi></span>;
      if(part===marker.date)return <bdi key={index} dir="auto">{formatDateTime(date)}</bdi>;
      if(part===marker.note)return <bdi key={index} dir="auto">{note||'—'}</bdi>;
      return part;
    });
  };
  const badgeClass=(value:string)=>`ac-badge ac-badge--${value==='ready'||value==='approved'?'ok':value==='blocked'?'bad':value==='needs_review'||value==='draft'?'warn':'neutral'}`;
  const tabs=[['readiness','annualClosing.tabs.readiness'],['package','annualClosing.tabs.package'],['wht','annualClosing.tabs.wht']] as const;
  const fyName=selectedYear?.name??result?.fiscal_year.name??'';
  const readinessExport=result&&!loading?annualClosingExport({ar:isArabic,company,generatedAt:generatedStamp(),fiscalYear:fyName,startDate:selectedYear?.start_date??result.fiscal_year.start_date,endDate:selectedYear?.end_date??result.fiscal_year.end_date,
    labels:{title:t('annualClosing.title'),fiscalYear:t('annualClosing.fiscalYear'),range:isArabic?'الفترة':'Period',overall:t('annualClosing.overallStatus'),unresolved:t('annualClosing.blockerCount'),fsReadiness:isArabic?result.financial_statements_readiness.label_ar:result.financial_statements_readiness.label,zakat:t('annualClosing.zakat'),domains:t('annualClosing.domains'),domainsNote:t('annualClosing.domainsNote'),manifest:t('annualClosing.manifest'),manifestNote:t('annualClosing.manifestNote'),domain:t('annualClosing.domain'),section:t('annualClosing.section'),state:t('annualClosing.state'),items:t('annualClosing.blockerCount'),total:t('annualClosing.statusTotal')},
    overall:result.ready?t('annualClosing.ready'):t('annualClosing.notReady'),unresolvedTotal:result.blocker_count,fsReadinessState:status(result.financial_statements_readiness.status),zakatState:status(result.zakat_readiness.status),
    domains:Object.entries(result.domains).map(([key,value])=>({name:domainName(key),state:status(value.status),items:value.blocker_count})),
    manifest:result.package_manifest.map(item=>({name:t(`annualClosing.manifestNames.${item.section}`)+(item.version_no?` — ${t('annualClosing.package.approvedVersion',{number:item.version_no})}`:''),state:status(item.status),items:item.section==='financial_statements_readiness'?t('annualClosing.blockedDomains',{count:blockedFinancialDomainCount}):item.blocker_count??null}))}):null;
  const shownManifest=packageResult?.package?(packageResult.package.snapshots.at(-1)?.manifest??packageResult.live?.manifest??[]):[];
  const cutoverLines=packageCutoverLines(t,shownManifest.find(item=>item.section==='pre_cutover_history')?.summary,{cash_flow:t('annualClosing.package.sections.pre_cutover_cash_flow'),equity:t('annualClosing.package.sections.pre_cutover_equity')});
  const packageExport=result&&!loading&&packageResult?.package?annualPackageExport({ar:isArabic,company,generatedAt:generatedStamp(),fiscalYear:fyName,startDate:selectedYear?.start_date??result.fiscal_year.start_date,endDate:selectedYear?.end_date??result.fiscal_year.end_date,title:t('annualClosing.package.title'),
    labels:{fiscalYear:t('annualClosing.fiscalYear'),range:isArabic?'الفترة':'Period',packageState:t('annualClosing.package.state'),section:t('annualClosing.section'),state:t('annualClosing.state'),source:t('annualClosing.package.source'),blockers:t('annualClosing.package.blockers'),snapshot:''},packageState:status(packageResult.package.status),
    snapshotLines:packageResult.package.snapshots.map(snapshot=>t('annualClosing.package.snapshot',{number:snapshot.snapshot_no,type:snapshotTypeLabel(snapshot.snapshot_type),date:formatDateTime(snapshot.created_at)})),
    rows:shownManifest.map(item=>({name:sectionName(item),state:status(item.status),source:sourceLabel(item.source),blockers:item.blockers.map(blockerLabel).join(isArabic?'، ':', ')})),cutover:cutoverLines}):null;
  return <section className="panel annual-closing-view" aria-labelledby="annual-closing-title">
    <header className="ac-header"><h1 id="annual-closing-title">{t('annualClosing.title')}</h1><p>{t('annualClosing.description')}</p></header>
    <IndependentScopeNote page="annualClosing"/>
    <div className="ac-card ac-context"><label className="ac-context__year"><span className="ac-muted">{t('annualClosing.fiscalYear')}</span><select value={yearId} disabled={packageBusy} onChange={event => { explicitYearSelection.current=true; setPackageResult(null); setPackageError(''); setFinalizationBlockers([]); setResult(null); setYearId(event.target.value); }}><option value="">{t('annualClosing.selectYear')}</option>{years.map(year => <option key={year.id} value={year.id}>{year.name}</option>)}</select></label>{selectedYear&&<span className="ac-muted ac-context__range"><bdi dir="ltr">{formatDisplayDate(selectedYear.start_date,i18n.language).replace(/\u200f/g,'')} – {formatDisplayDate(selectedYear.end_date,i18n.language).replace(/\u200f/g,'')}</bdi></span>}</div>
    {loading && <p role="status">{t('annualClosing.loading')}</p>}{error && <p role="alert">{error}</p>}
    {result && <>
      <div className="ac-tabs" role="tablist" aria-label={t('annualClosing.title')}>{tabs.map(([key,label])=><button key={key} type="button" role="tab" id={`ac-tab-${key}`} aria-selected={tab===key} aria-controls={`ac-panel-${key}`} className={tab===key?'ac-tab ac-tab--active':'ac-tab'} onClick={()=>selectTab(key)}>{t(label)}</button>)}</div>
      <div role="tabpanel" id="ac-panel-readiness" aria-labelledby="ac-tab-readiness" hidden={tab!=='readiness'} className="ac-panel">
      <div className="ac-card ac-summary"><article><span className="ac-muted">{t('annualClosing.overallStatus')}</span><span className={`ac-badge ${result.ready?'ac-badge--ok':'ac-badge--bad'}`}>{result.ready ? t('annualClosing.ready') : t('annualClosing.notReady')}</span></article><article><strong className={result.blocker_count>0?'ac-count ac-count--blocked':'ac-count'}>{result.blocker_count}</strong><span className="ac-muted">{t('annualClosing.blockers', { count: result.blocker_count })}</span></article><article><span className="ac-muted">{i18n.language === 'ar' ? result.financial_statements_readiness.label_ar : result.financial_statements_readiness.label}</span><span className={badgeClass(result.financial_statements_readiness.status)}>{status(result.financial_statements_readiness.status)}</span></article><article><span className="ac-muted">{t('annualClosing.zakat')}</span><span className={badgeClass(result.zakat_readiness.status)}>{status(result.zakat_readiness.status)}</span></article></div>
      {result.cash_flow_statement?.status==='blocked'&&<div className="warning-alert" role="status" data-testid="cash-flow-unavailable"><strong>{t('annualClosing.cashFlowBlocked.title')}</strong><p>{t('annualClosing.cashFlowBlocked.body')}</p><ul>{result.cash_flow_statement.blockers.map(code=><li key={code}>{blockerLabel(code)}</li>)}</ul>{ledgerTarget&&<button type="button" className="ac-link" onClick={()=>onNavigate!(ledgerTarget)}>{t('annualClosing.cashFlowBlocked.action')}</button>}</div>}
      <ExportButtons language={i18n.language} document={readinessExport} landscape={false}/>
      {result.domains.monthly_close&&<MonthlyClosePolicyCard fiscalYearId={yearId} policy={result.fiscal_year?.monthly_close_policy??'required'} yearStatus={result.fiscal_year?.status??'open'} summary={result.domains.monthly_close.summary} canManage={canManageMonthlyPolicy} onChanged={()=>setRefresh(value=>value+1)} onUnauthorized={onUnauthorized}/>}
      <div className="ac-card"><h2>{t('annualClosing.domains')}</h2><p className="ac-note">{t('annualClosing.domainsNote')}</p><div className="table-wrap ac-stack"><table className="ac-table"><thead><tr><th>{t('annualClosing.domain')}</th><th>{t('annualClosing.state')}</th><th>{t('annualClosing.blockerCount')}</th><th>{t('annualClosing.nextAction.title')}</th></tr></thead><tbody>{Object.entries(result.domains).map(([key, value]) => <tr key={key} className={value.status!=='ready'&&value.blocker_count>0?'ac-row--blocked':undefined}><td data-label={t('annualClosing.domain')}><div>{domainName(key)}{Object.entries(domainFindings[key]??{}).filter(([count])=>Number(value.summary?.[count]??0)>0).map(([count,code])=><small key={count} className="ac-finding">{t(`errors.blockers.${code}`,{count:Number(value.summary[count])})}</small>)}</div></td><td data-label={t('annualClosing.state')}><span className={badgeClass(value.status)}>{status(value.status)}</span></td><td data-label={t('annualClosing.blockerCount')}>{value.blocker_count}</td><td className="ac-next" data-label={t('annualClosing.nextAction.title')}>{(()=>{const target=nextActionTarget(key,value.status),label=key==='payroll'?t('closingYear.openPayroll'):t(`annualClosing.nextAction.${key}`,{defaultValue:'—'});return target?<button type="button" className="ac-link" onClick={()=>'page' in target?onNavigate!(target.page):selectTab(target.tab)}>{label}</button>:label;})()}</td></tr>)}</tbody></table></div></div>
      {canViewSubledger&&<SubledgerReconciliation asOf={result.fiscal_year.end_date.slice(0,10)} onUnauthorized={onUnauthorized}/>}
      <details className="ac-card ac-collapsible"><summary><h2>{t('annualClosing.manifest')}</h2></summary><p className="ac-note">{t('annualClosing.manifestNote')}</p><div className="table-wrap ac-stack"><table className="ac-table"><thead><tr><th>{t('annualClosing.section')}</th><th>{t('annualClosing.state')}</th><th>{t('annualClosing.blockerCount')}</th></tr></thead><tbody>{result.package_manifest.map(item => <tr key={item.section}><td data-label={t('annualClosing.section')}>{t(`annualClosing.manifestNames.${item.section}`)}</td><td data-label={t('annualClosing.state')}><span className={badgeClass(item.status)}>{status(item.status)}</span></td><td data-label={t('annualClosing.blockerCount')}>{item.section==='financial_statements_readiness'?t('annualClosing.blockedDomains',{count:blockedFinancialDomainCount}):item.blocker_count ?? '—'}</td></tr>)}</tbody></table></div></details>
      </div>
      <div role="tabpanel" id="ac-panel-package" aria-labelledby="ac-tab-package" hidden={tab!=='package'} className="ac-panel">
      {canViewPackage&&<section className="ac-card ac-package" aria-labelledby="annual-package-title">
        <div className="ac-package-head">
          <div className="ac-package-title"><h2 id="annual-package-title">{t('annualClosing.package.title')}</h2>{packageResult?.package&&<span className="ac-package-state"><span className="ac-muted">{t('annualClosing.package.state')}:</span> <span className={badgeClass(packageResult.package.status)}>{status(packageResult.package.status)}</span></span>}</div>
          <div className="ac-actions">
            {packageResult&&!packageResult.package&&canCreatePackage&&<button type="button" className="ac-btn ac-btn--primary" disabled={packageBusy} onClick={()=>void mutate('',{})}>{t('annualClosing.package.create')}</button>}
            {packageResult?.package?.status==='draft'&&canCreatePackageSnapshot&&<button type="button" className="ac-btn ac-btn--primary" disabled={packageBusy} onClick={()=>void mutate('/snapshots',{version:packageResult.package!.version})}>{t('annualClosing.package.preview')}</button>}
            {packageResult?.package?.status==='draft'&&canFinalizePackage&&<button type="button" className="ac-btn" disabled={packageBusy} onClick={()=>void mutate('/finalize',{version:packageResult.package!.version})}>{t('annualClosing.package.finalize')}</button>}
            {packageResult?.package?.status==='finalized'&&canHandoffPackage&&<button type="button" className="ac-btn ac-btn--primary" disabled={packageBusy} onClick={()=>void mutate('/handoff',{version:packageResult.package!.version,note:null,reference:null})}>{t('annualClosing.package.handoff')}</button>}
            {packageResult?.package?.status==='handed_off'&&canReviewPackage&&<button type="button" className="ac-btn ac-btn--primary" disabled={packageResult.drift||packageBusy} onClick={()=>openProfessionalDialog('review')}>{t('annualClosing.package.review')}</button>}
            {packageResult?.package?.status==='reviewed'&&canApprovePackage&&<button type="button" className="ac-btn ac-btn--primary" disabled={packageResult.drift||packageBusy} onClick={()=>openProfessionalDialog('approve')}>{t('annualClosing.package.approve')}</button>}
          </div>
        </div>
        {packageError&&<p role="alert">{packageError}</p>}
        {finalizationBlockers.length>0&&<div className="warning-alert" role="alert"><strong>{t('annualClosing.package.finalizationWarningTitle')}</strong><ul>{finalizationBlockerGroups.map(group=>{const status=group.codes.find(code=>genericBlockerCodes.has(code));const details=group.codes.filter(code=>!genericBlockerCodes.has(code));const action=blockerAction(group.section);return <li key={group.section}><strong>{t(`annualClosing.package.sections.${group.section}`,{defaultValue:t('annualClosing.package.unknownSection')})}</strong>{details.length>0?<ul>{details.map((code,index)=><li key={`${code}-${index}`}>{blockerLabel(code)}</li>)}</ul>:<span>: {status?t(`annualClosing.status.${status}`,{defaultValue:blockerLabel(status)}):t('annualClosing.package.unknownBlocker')}</span>}<div className="ac-blocker-action"><span>{t('annualClosing.package.nextAction')}: </span>{action.target&&onNavigate?<button type="button" className="ac-link" onClick={()=>onNavigate(action.target!)}>{action.label}</button>:action.href?<a className="ac-link" href={action.href}>{action.label}</a>:<span>{action.label}</span>}</div></li>;})}</ul></div>}
        {packageResult&&!packageResult.package&&<p>{t('annualClosing.package.notCreated')}</p>}
        {packageResult?.package&&<>
          {packageResult.drift&&<p role="status" className="ac-drift">{t('annualClosing.package.drift')}</p>}
          {packageResult.legacy_fingerprint&&<p role="status" className="ac-drift">{t('annualClosing.package.legacyFingerprint')}</p>}
          {(()=>{const m=shownManifest.find(item=>item.section==='monthly_close')?.summary;if(!m)return null;const num=(k:string)=>Number(m[k]??0);return <p className="ac-note" data-testid="package-monthly-policy">{t('annualClosing.monthlyPolicy.packageLine',{policy:t(`annualClosing.monthlyPolicy.${m.monthly_close_policy==='optional'?'optional':'required'}Short`),closed:num('closed_periods'),open:num('open_periods'),missing:num('missing_periods'),expected:num('expected_periods')})}</p>;})()}
          <p className="ac-note">{t('annualClosing.package.notFiling')}</p>
          <ExportButtons language={i18n.language} document={packageExport} landscape/>
          {cutoverLines.length>0&&<div id="annual-cutover" role="note" className="ac-note ac-cutover" aria-label={cutoverLines[0]![0]}><p><strong>{cutoverLines[0]![0]}: </strong>{cutoverLines[0]![1]}</p><dl>{cutoverLines.slice(1).map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></div>}
          <div className="table-wrap ac-stack ac-package-manifest"><table className="ac-table"><thead><tr><th>{t('annualClosing.section')}</th><th>{t('annualClosing.state')}</th><th>{t('annualClosing.package.source')}</th><th>{t('annualClosing.package.blockers')}</th></tr></thead><tbody>{(packageResult.package.snapshots.at(-1)?.manifest??packageResult.live?.manifest??[]).map(item=><tr key={item.section}><td data-label={t('annualClosing.section')}>{sectionName(item)}</td><td data-label={t('annualClosing.state')}><span className={badgeClass(item.status)}>{status(item.status)}</span></td><td data-label={t('annualClosing.package.source')}>{sourceLabel(item.source)}</td><td data-label={t('annualClosing.package.blockers')}>{item.blockers.map(blockerLabel).join(isArabic?'، ':', ')||'—'}</td></tr>)}</tbody></table></div>
          <div className="ac-meta">{packageResult.package.snapshots.map(snapshot=><p key={snapshot.id}>{t('annualClosing.package.snapshot',{number:snapshot.snapshot_no,type:snapshotTypeLabel(snapshot.snapshot_type),date:formatDateTime(snapshot.created_at)})}</p>)}{packageResult.package.finalized_at&&<p>{t('annualClosing.package.finalizedAt',{date:formatDateTime(packageResult.package.finalized_at)})}</p>}{packageResult.package.handed_off_at&&<p>{t('annualClosing.package.handedOffAt',{date:formatDateTime(packageResult.package.handed_off_at)})}</p>}{packageResult.package.reviewed_at&&<p>{actorHistory('reviewedAt',packageResult.package.reviewed_by_user_id,packageResult.package.reviewed_by_display_name??null,packageResult.package.reviewed_at,packageResult.package.review_note)}</p>}{packageResult.package.approved_at&&<p>{actorHistory('approvedAt',packageResult.package.approved_by_user_id,packageResult.package.approved_by_display_name??null,packageResult.package.approved_at,packageResult.package.approval_note)}</p>}</div>
        </>}
      </section>}
      {professionalAction&&<Dialog title={t(`annualClosing.package.${professionalAction}DialogTitle`)} onClose={()=>setProfessionalAction(null)}><div className="form-grid"><label>{t('annualClosing.package.professionalNote')}<textarea value={professionalNote} onChange={event=>setProfessionalNote(event.currentTarget.value)} maxLength={2000}/></label><div className="modal-actions"><button type="button" onClick={()=>setProfessionalAction(null)}>{t('common.cancel')}</button><button type="button" className="primary" onClick={confirmProfessionalAction}>{t(`annualClosing.package.${professionalAction}Confirm`)}</button></div></div></Dialog>}
      <div className="ac-card"><TaxWorkpaper yearId={yearId} canView={canViewWorkpaper} canCreate={canCreateWorkpaper} canEdit={canEditWorkpaper} canCreateAdjustment={canCreateWorkpaperAdjustment} canEditAdjustment={canEditWorkpaperAdjustment} canDeleteAdjustment={canDeleteWorkpaperAdjustment} canSubmit={canSubmitWorkpaper} canReview={canReview} canApprove={canApprove} onUnauthorized={onUnauthorized} onChanged={() => setRefresh(value => value + 1)}/>
        {zakatOwnership && canViewWorkpaper && <ZakatWorksheet yearId={yearId} canCreate={canCreateWorkpaper} canEdit={canEditWorkpaper} canCreateAdjustment={canCreateWorkpaperAdjustment} canEditAdjustment={canEditWorkpaperAdjustment} canDeleteAdjustment={canDeleteWorkpaperAdjustment} canSubmit={canSubmitWorkpaper} canReview={canReview} canApprove={canApprove} canCreateOwnership={zakatOwnership.create} canConfirmOwnership={zakatOwnership.confirm} canEditOwnership={zakatOwnership.edit} canViewDocuments={canViewDocuments} onUnauthorized={onUnauthorized} onChanged={() => setRefresh(value => value + 1)}/>}</div>
      </div>
      <div role="tabpanel" id="ac-panel-wht" aria-labelledby="ac-tab-wht" hidden={tab!=='wht'} className="ac-panel">
      <div className="ac-card"><WhtReviews fiscalYearId={yearId} canView={canViewWht} canCreate={canCreateWht} canEdit={canEditWht} canSubmit={canSubmitWht} canReview={canReviewWht} onUnauthorized={onUnauthorized} onChanged={() => setRefresh(value => value + 1)}/></div>
      </div>
    </>}
  </section>;
}
