import { act, fireEvent, screen, waitFor, within } from './test-utils';
import { render } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpeningBalanceReview } from '../components/OpeningBalanceReview';
import i18n from '../i18n';

const year={id:'11111111-1111-4111-8111-111111111111',name:'FY 2026',start_date:'2026-01-01',end_date:'2026-12-31',status:'open'};
const cash={id:'22222222-2222-4222-8222-222222222222',code:'1000',name:'Cash',account_type:'asset',is_active:true};
const equity={id:'33333333-3333-4333-8333-333333333333',code:'3000',name:'Opening equity',account_type:'equity',is_active:true};
const response=(body:unknown,status=200)=>Promise.resolve(new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}}));

function loadMock(review:unknown,items:unknown[],difference='0.00',accounts:unknown[]=[cash,equity]){
 return vi.fn().mockImplementation((url:string)=>{
  if(url==='/api/fiscal-years')return response({fiscalYears:[year]});
  if(url==='/api/accounts')return response({accounts});
  if(url.endsWith('/suggestions'))return response({suggestions:[]});
  if(url.endsWith('/reconciliation'))return response({status:'verified',blocking:false,issues:[]});
  if(url.endsWith('/exceptions'))return response({required_count:0,accepted_unverified_count:0,stale_count:0,issues:[],exceptions:[]});
  if(url.includes('/api/opening-balances/'))return response({year,review,items,summary:{debit:'100.00',credit:difference==='0.00'?'100.00':'0.00',difference,confidence:{high:1,medium:0,low:1}}});
  return response({});
 });
}

const reviewTab=async()=>{fireEvent.click(await screen.findByRole('tab',{name:/Review & Approval/}));};
describe('OpeningBalanceReview',()=>{
 it('restores a fiscal-year context supplied by Monthly Close drill-through',async()=>{window.history.replaceState(null,'',`/?page=openingBalances&fiscalYear=${year.id}`);vi.stubGlobal('fetch',loadMock({id:'r1',status:'draft',journal_entry_id:null},[]));render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove={false} onUnauthorized={vi.fn()}/>);await waitFor(()=>expect(screen.getByRole('combobox',{name:'Fiscal year'})).toHaveValue(year.id));});
 beforeEach(async()=>{await i18n.changeLanguage('en');vi.restoreAllMocks();});
 it('shows no-access state without reading APIs',()=>{const fetchMock=vi.fn();vi.stubGlobal('fetch',fetchMock);render(<OpeningBalanceReview canView={false} canCreate={false} canEdit={false} canDelete={false} canSubmit={false} canReview={false} canApprove={false} onUnauthorized={vi.fn()}/>);expect(screen.getByText(/do not have permission/i)).toBeInTheDocument();expect(fetchMock).not.toHaveBeenCalled();});
 it('formats the opening balance as-of date for display',async()=>{vi.stubGlobal('fetch',loadMock({id:'r1',status:'draft',journal_entry_id:null},[]));render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove={false} onUnauthorized={vi.fn()}/>);expect(await screen.findByText('01/01/2026')).toBeInTheDocument();expect(screen.queryByText('2026-01-01')).not.toBeInTheDocument();});
 it('shows draft controls and the inventory category to managers',async()=>{vi.stubGlobal('fetch',loadMock({id:'r1',status:'draft',journal_entry_id:null},[]));render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove={false} onUnauthorized={vi.fn()}/>);await waitFor(()=>{expect(screen.getByRole('button',{name:'Add item'})).toBeInTheDocument();expect(screen.getByRole('option',{name:'Inventory'})).toBeInTheDocument();expect(screen.getByRole('option',{name:'Cash on hand'})).toBeInTheDocument();});});
 it('gates create, delete, and submit independently',async()=>{const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit' as const,source_type:'bank_statement',source_reference:'statement',confidence:'high' as const,note:null}];vi.stubGlobal('fetch',loadMock({id:'r1',status:'draft',journal_entry_id:null},items));const view=render(<OpeningBalanceReview canView canCreate={false} canEdit={false} canDelete canSubmit={false} canReview={false} canApprove={false} onUnauthorized={vi.fn()}/>);expect(await screen.findByRole('button',{name:'Remove'})).toBeInTheDocument();expect(screen.queryByRole('button',{name:'Add item'})).not.toBeInTheDocument();expect(screen.queryByRole('button',{name:'Submit for review'})).not.toBeInTheDocument();view.unmount();});
 it('requires a partner selector for partner categories and sends partner_id',async()=>{
  const partner={id:'55555555-5555-4555-8555-555555555555',name:'Partner A',is_active:true};
  const inactive={id:'66666666-6666-4666-8666-666666666666',name:'Old Partner',is_active:false};
  const base=loadMock({id:'r1',status:'draft',journal_entry_id:null},[]);
  const fetchMock=vi.fn().mockImplementation((url:string,init?:RequestInit)=>url==='/api/partners'?response({partners:[partner,inactive]}):base(url,init));
  vi.stubGlobal('fetch',fetchMock);
  render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove={false} onUnauthorized={()=>undefined}/>);
  await screen.findByText('No opening balance items yet.');
  const category=await screen.findByLabelText('Category');
  expect(screen.queryByLabelText('Partner')).toBeNull();
  fireEvent.change(category,{target:{value:'bank'}});
  expect(screen.queryByLabelText('Partner')).toBeNull();
  fireEvent.change(category,{target:{value:'partner_current'}});
  const select=await screen.findByLabelText('Partner') as HTMLSelectElement;
  expect(select.required).toBe(true);
  expect(Array.from(select.options).map(o=>o.textContent)).toEqual(['Select…','Partner A']);
  fireEvent.change(select,{target:{value:partner.id}});
  fireEvent.change(screen.getByLabelText('Account'),{target:{value:cash.id}});
  fireEvent.change(screen.getByLabelText('Amount'),{target:{value:'100.00'}});
  fireEvent.click(screen.getAllByRole('button',{name:'Add item'}).at(-1)!);
  await waitFor(()=>{const call=fetchMock.mock.calls.find(([u,i])=>String(u).endsWith('/items')&&i?.method==='POST');expect(call).toBeTruthy();expect(JSON.parse(call![1].body)).toMatchObject({category:'partner_current',partner_id:partner.id})});
 });
 it('shows submit independently of review permission',async()=>{const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit' as const,source_type:'bank_statement',source_reference:'statement',confidence:'high' as const,note:null}];vi.stubGlobal('fetch',loadMock({id:'r1',status:'draft',journal_entry_id:null},items));render(<OpeningBalanceReview canView canCreate={false} canEdit={false} canDelete={false} canSubmit canReview={false} canApprove={false} onUnauthorized={vi.fn()}/>);await reviewTab();expect(await screen.findByRole('button',{name:'Submit for review'})).toBeInTheDocument();expect(screen.queryByRole('button',{name:'Return to draft'})).not.toBeInTheDocument();});
 it('blocks approval while review is unbalanced',async()=>{const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit',source_type:'bank_statement',source_reference:'statement',confidence:'high',note:null}];vi.stubGlobal('fetch',loadMock({id:'r1',status:'in_review',journal_entry_id:null},items,'100.00'));render(<OpeningBalanceReview canView canCreate={false} canEdit={false} canDelete={false} canSubmit={false} canReview canApprove onUnauthorized={vi.fn()}/>);await reviewTab();const approve=await screen.findByRole('button',{name:'Approve opening balance'});expect(approve).toBeDisabled();expect(screen.getAllByText(/Debit does not equal credit/).length).toBeGreaterThan(0);});
 it('requires and sends a return-to-draft reason',async()=>{const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit',source_type:'bank_statement',source_reference:'statement',confidence:'high',note:null}];const fetchMock=loadMock({id:'r1',status:'in_review',journal_entry_id:null},items,'100.00');vi.stubGlobal('fetch',fetchMock);render(<OpeningBalanceReview canView canCreate={false} canEdit={false} canDelete={false} canSubmit={false} canReview canApprove={false} onUnauthorized={vi.fn()}/>);await reviewTab();const button=await screen.findByRole('button',{name:'Return to draft'});expect(button).toBeDisabled();fireEvent.change(screen.getByLabelText('Reason for returning to draft'),{target:{value:'Need supplier reconciliation'}});expect(button).toBeEnabled();fireEvent.click(button);await waitFor(()=>{const call=fetchMock.mock.calls.find(([url,options])=>String(url).endsWith('/return-to-draft')&&(options as RequestInit|undefined)?.method==='POST');expect(call).toBeTruthy();expect(JSON.parse(String((call?.[1] as RequestInit).body))).toEqual({reason:'Need supplier reconciliation'});});});
 it('calls the approve endpoint only when balanced',async()=>{const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit',source_type:'bank_statement',source_reference:'statement',confidence:'high',note:null},{id:'i2',category:'equity',account_id:equity.id,amount:'100.00',balance_side:'credit',source_type:'manual_unverified',source_reference:null,confidence:'low',note:null}];const fetchMock=loadMock({id:'r1',status:'in_review',journal_entry_id:null},items);vi.stubGlobal('fetch',fetchMock);render(<OpeningBalanceReview canView canCreate={false} canEdit={false} canDelete={false} canSubmit={false} canReview canApprove onUnauthorized={vi.fn()}/>);await reviewTab();const approve=await screen.findByRole('button',{name:'Approve opening balance'});await waitFor(()=>expect(approve).toBeEnabled());fireEvent.click(approve);await waitFor(()=>expect(fetchMock.mock.calls.some(([url,options])=>String(url).endsWith('/approve')&&(options as RequestInit|undefined)?.method==='POST')).toBe(true));});

 it('renders the Figma register: balanced badge, unverified source, account code/name instead of raw ids',async()=>{const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit' as const,source_type:'manual_unverified',source_reference:'REF-1',confidence:'low' as const,note:null},{id:'i2',category:'equity',account_id:'99999999-9999-4999-8999-999999999999',amount:'100.00',balance_side:'credit' as const,source_type:'bank_statement',source_reference:null,confidence:'high' as const,note:null}];vi.stubGlobal('fetch',loadMock({id:'r1',status:'approved',journal_entry_id:null},items));render(<OpeningBalanceReview canView canCreate={false} canEdit={false} canDelete={false} canSubmit={false} canReview={false} canApprove={false} onUnauthorized={vi.fn()}/>);expect(await screen.findByText('Balanced')).toBeInTheDocument();expect(screen.getByText('Unverified')).toBeInTheDocument();expect(screen.getByText('Unknown account')).toBeInTheDocument();expect(screen.queryByText(/99999999-9999/)).not.toBeInTheDocument();expect(screen.getByText('Cash',{exact:false})).toBeInTheDocument();expect(screen.getByText('REF-1')).toBeInTheDocument();});

 it('uses localized account names in the register and selector with the shared language fallback',async()=>{
  const localizedAccounts=[
   {...cash,name:'Legacy cash',name_ar:'النقدية',name_en:'Cash account'},
   {...equity,name:'Legacy equity',name_ar:'حقوق الملكية',name_en:null},
  ];
  const items=[
   {id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit' as const,source_type:'bank_statement',source_reference:null,confidence:'high' as const,note:null},
   {id:'i2',category:'equity',account_id:equity.id,amount:'100.00',balance_side:'credit' as const,source_type:'manual_unverified',source_reference:null,confidence:'low' as const,note:null},
  ];
  for(const [language,cashName,equityName] of [['ar','النقدية','حقوق الملكية'],['en','Cash account','حقوق الملكية']] as const){
   window.history.replaceState(null,'','/');
   await i18n.changeLanguage(language);
   vi.stubGlobal('fetch',loadMock({id:'r1',status:'draft',journal_entry_id:null},items,'0.00',localizedAccounts));
   const view=render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove={false} onUnauthorized={vi.fn()}/>);
   const register=await screen.findByRole('table');
   const bankRow=within(register).getByText('1000',{selector:'bdi'}).closest('tr')!;
   const equityRow=within(register).getByText('3000',{selector:'bdi'}).closest('tr')!;
   expect(bankRow.cells[1]).toHaveTextContent(cashName);
   expect(equityRow.cells[1]).toHaveTextContent(equityName);
   fireEvent.click(screen.getByText(language==='ar'?'إضافة بند':'Add item',{selector:'h3'}));
   expect(screen.getByRole('option',{name:`1000 — ${cashName}`})).toBeInTheDocument();
   expect(screen.getByRole('option',{name:`3000 — ${equityName}`})).toBeInTheDocument();
   view.unmount();
  }
 });

 it('groups thousands for display only and shows a short manual source beside the unverified badge',async()=>{const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'12500.00',balance_side:'debit' as const,source_type:'manual_unverified',source_reference:null,confidence:'low' as const,note:null}];vi.stubGlobal('fetch',loadMock({id:'r1',status:'draft',journal_entry_id:null},items));render(<OpeningBalanceReview canView canCreate={false} canEdit={false} canDelete={false} canSubmit={false} canReview={false} canApprove={false} onUnauthorized={vi.fn()}/>);expect(await screen.findByText('12,500.00')).toBeInTheDocument();expect(screen.getByText('Manual')).toBeInTheDocument();expect(screen.getByText('Unverified')).toBeInTheDocument();expect(screen.queryByText('Manual / unverified',{selector:'td *'})).not.toBeInTheDocument();});

 it('ignores a late response from a previously selected fiscal year',async()=>{
  const year2={...year,id:'44444444-4444-4444-8444-444444444444',name:'FY 2027',start_date:'2027-01-01',end_date:'2027-12-31'};
  const item=(id:string,ref:string)=>({id,category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit',source_type:'bank_statement',source_reference:ref,confidence:'high',note:null});
  const summary={debit:'100.00',credit:'0.00',difference:'100.00',confidence:{high:1,medium:0,low:0}};
  let releaseFirst:(r:Response)=>void=()=>undefined;
  let firstRequested=false;
  vi.stubGlobal('fetch',vi.fn().mockImplementation((url:string)=>{
   if(url==='/api/fiscal-years')return response({fiscalYears:[year,year2]});
   if(url==='/api/accounts')return response({accounts:[cash,equity]});
   if(url.endsWith('/suggestions'))return response({suggestions:[]});
   if(url===`/api/opening-balances/${year.id}`)return new Promise<Response>(resolve=>{firstRequested=true;releaseFirst=resolve;});
   if(url===`/api/opening-balances/${year2.id}`)return response({year:year2,review:{id:'r2',status:'draft',journal_entry_id:null},items:[item('i2','SECOND-YEAR')],summary});
   return response({});
  }));
  render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove onUnauthorized={vi.fn()}/>);
  await waitFor(()=>expect(screen.getByRole('combobox',{name:'Fiscal year'})).toBeInTheDocument());
  // Ensure the first-year request is genuinely in flight (and releaseFirst is bound) before switching years.
  await waitFor(()=>expect(firstRequested).toBe(true));
  fireEvent.change(screen.getByRole('combobox',{name:'Fiscal year'}),{target:{value:year2.id}});
  expect(await screen.findByText('SECOND-YEAR')).toBeInTheDocument();
  // Resolve the stale response, then wait until the component has actually consumed its body.
  const stale=new Response(JSON.stringify({year,review:{id:'r1',status:'draft',journal_entry_id:null},items:[item('i1','FIRST-YEAR')],summary}),{status:200});
  const staleBodyRead=new Promise<void>(done=>{const json=stale.json.bind(stale);stale.json=()=>json().finally(done);});
  releaseFirst(stale);
  await staleBodyRead;
  await act(async()=>{await Promise.resolve();});
  expect(screen.queryByText('FIRST-YEAR')).not.toBeInTheDocument();
  expect(screen.getByText('SECOND-YEAR')).toBeInTheDocument();
 });
 it('shows the error and reloads authoritative state when a mutation conflicts',async()=>{
  const items=[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit',source_type:'bank_statement',source_reference:'statement',confidence:'high',note:null},{id:'i2',category:'equity',account_id:equity.id,amount:'100.00',balance_side:'credit',source_type:'bank_statement',source_reference:'statement',confidence:'high',note:null}];
  const base=loadMock({id:'r1',status:'in_review',journal_entry_id:null},items);
  const fetchMock=vi.fn().mockImplementation((url:string,init?:RequestInit)=>init?.method==='POST'?response({error:'Only in-review opening balance can be approved'},409):base(url));
  vi.stubGlobal('fetch',fetchMock);
  render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove onUnauthorized={vi.fn()}/>);await reviewTab();
  const yearGets=()=>fetchMock.mock.calls.filter(([u,i])=>u===`/api/opening-balances/${year.id}`&&i?.method!=='POST').length;
  const approve=await screen.findByRole('button',{name:'Approve opening balance'});
  await waitFor(()=>expect(approve).toBeEnabled());
  fireEvent.click(approve);
  expect((await screen.findAllByText('Unable to load or update opening balances.')).length).toBeGreaterThan(0);
  await waitFor(()=>expect(yearGets()).toBe(2));
  expect(screen.getAllByText('Unable to load or update opening balances.').length).toBeGreaterThan(0);
  expect(screen.queryByText('Only in-review opening balance can be approved')).not.toBeInTheDocument();
 });

 it('invalidates the in-flight request synchronously when the fiscal year changes',async()=>{
  const year2={...year,id:'44444444-4444-4444-8444-444444444444',name:'FY 2027',start_date:'2027-01-01',end_date:'2027-12-31'};
  const summary={debit:'100.00',credit:'0.00',difference:'100.00',confidence:{high:1,medium:0,low:0}};
  const old={year,review:{id:'r1',status:'draft',journal_entry_id:null},items:[{id:'i1',category:'bank',account_id:cash.id,amount:'100.00',balance_side:'debit',source_type:'bank_statement',source_reference:'OLD-YEAR',confidence:'high',note:null}],summary};
  let releaseOld:(r:Response)=>void=()=>undefined;
  vi.stubGlobal('fetch',vi.fn().mockImplementation((url:string)=>{
   if(url==='/api/fiscal-years')return response({fiscalYears:[year,year2]});
   if(url==='/api/accounts')return response({accounts:[cash,equity]});
   if(url.endsWith('/suggestions'))return response({suggestions:[]});
   if(url===`/api/opening-balances/${year.id}`)return new Promise<Response>(resolve=>{releaseOld=resolve;});
   if(url===`/api/opening-balances/${year2.id}`)return new Promise<Response>(()=>undefined);
   return response({});
  }));
  render(<OpeningBalanceReview canView canCreate canEdit canDelete canSubmit canReview canApprove onUnauthorized={vi.fn()}/>);
  const select=await screen.findByRole('combobox',{name:'Fiscal year'});
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith(`/api/opening-balances/${year.id}`,expect.anything()));
  fireEvent.change(select,{target:{value:year2.id}});
  releaseOld(new Response(JSON.stringify(old),{status:200}));
  await new Promise(resolve=>setTimeout(resolve,20));
  expect(screen.queryByText('OLD-YEAR')).not.toBeInTheDocument();
 });
});
