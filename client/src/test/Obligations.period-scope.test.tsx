import{render,screen,waitFor}from'./test-utils';
import{beforeEach,describe,expect,it,vi}from'vitest';
import'../i18n';import i18n from'../i18n';import{Obligations}from'../components/Obligations';

const base={id:'OB-OPEN',direction:'receivable' as const,counterparty_id:'c1',counterparty_name:'Acme العربية',source_type:'document' as const,original_amount:'100.00',settled_amount:'0.00',remaining_amount:'100.00',recognized_on:'2026-01-01',due_on:'2026-01-15',verification_status:'unconfirmed' as const,state:'open' as const,is_overdue:true,is_cancelled:false,document_id:'DOC-15',source_note:'January invoice',version:1,settlement_history:[]};
const partial={...base,id:'OB-PARTIAL',direction:'payable' as const,counterparty_id:'c2',counterparty_name:'Beta',source_type:'manual' as const,document_id:null,due_on:'2026-01-31',verification_status:'confirmed' as const,state:'partial' as const,settled_amount:'25.00',remaining_amount:'75.00',is_overdue:false,source_note:'Office rent'};
const settled={...base,id:'OB-SETTLED',due_on:'2025-12-31',verification_status:'confirmed' as const,state:'settled' as const,settled_amount:'100.00',remaining_amount:'0.00',is_overdue:true};
const cancelled={...base,id:'OB-CANCELLED',due_on:'2025-12-30',is_cancelled:true,is_overdue:true};
const data=(obligations:any[]= [base,partial,settled,cancelled])=>({obligations,eligible_documents:[],summary:{open_receivables:'100.00',open_payables:'75.00',unconfirmed_receivables:'100.00',unconfirmed_payables:'0.00',unconfirmed_count:2,partially_settled_count:1,overdue_count:1}});
const parties={counterparties:[{id:'c1',name:'Acme العربية',type:'customer',is_active:false,version:1},{id:'c2',name:'Beta',type:'supplier',is_active:true,version:1}]};
const ctx=(over:any={}):any=>({companyId:'c',selectedFiscalYearId:'fy',availableFiscalYears:[{id:'fy',company_id:'c',name:'FY2026',start_date:'2026-01-01',end_date:'2026-12-31',status:'open'}],selectedPeriodId:'jan',availablePeriodsForSelectedYear:[{id:'jan',fiscal_year_id:'fy',period_start:'2026-01-01',period_end:'2026-01-31',status:'open'},{id:'jun',fiscal_year_id:'fy',period_start:'2026-06-01',period_end:'2026-06-30',status:'open'}],periodMode:'specific',isLoading:false,error:null,onSelectFiscalYear:async()=>{},onSelectPeriod:()=>{},loadFiscalYears:async()=>{},loadPeriodsForYear:async()=>[],...over});
const mount=(c:any)=>{vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(data()))).mockResolvedValueOnce(new Response(JSON.stringify(parties))));return render(<Obligations canView onUnauthorized={vi.fn()}/>,{dateContextValue:c})};
beforeEach(async()=>{await i18n.changeLanguage('en');vi.restoreAllMocks();window.localStorage.clear();window.history.replaceState(null,'','/?page=obligations')});

describe('Obligations period scope comes only from the global DateContext',()=>{
 it('title names the DateContext period and rows are filtered by that same period',async()=>{
  mount(ctx());
  expect(await screen.findByText(/January 2026/)).toBeInTheDocument();
  expect(screen.queryByText(/June 2026/)).not.toBeInTheDocument();
  await waitFor(()=>expect(screen.getAllByRole('cell',{name:/^Beta/}).length).toBeGreaterThan(0));
 });
 it('a legacy selectedPeriodId in localStorage never changes the title',async()=>{
  window.localStorage.setItem('selectedPeriodId','jun');
  mount(ctx());
  expect(await screen.findByText(/January 2026/)).toBeInTheDocument();
  expect(screen.queryByText(/June 2026/)).not.toBeInTheDocument();
 });
 it('title follows the context when another period is selected (rows leave the January window)',async()=>{
  mount(ctx({selectedPeriodId:'jun'}));
  expect(await screen.findByText(/June 2026/)).toBeInTheDocument();
  expect(await screen.findByText('0 obligations')).toBeInTheDocument();
 });
 it('all-period mode labels the fiscal year, not a single month, and does not filter by one month',async()=>{
  mount(ctx({periodMode:'all',selectedPeriodId:null}));
  expect(await screen.findByText(/FY2026 — All periods/)).toBeInTheDocument();
  expect(screen.queryByText(/January 2026/)).not.toBeInTheDocument();
  await waitFor(()=>expect(screen.getAllByRole('cell',{name:/^Beta/}).length).toBeGreaterThan(0));
 });
 it('Arabic all-period label',async()=>{
  await i18n.changeLanguage('ar');
  mount(ctx({periodMode:'all',selectedPeriodId:null}));
  expect(await screen.findByText(/FY2026 — كل الفترات/)).toBeInTheDocument();
  await i18n.changeLanguage('en');
 });
 it('shows no period suffix while no period is available',async()=>{
  mount(ctx({selectedFiscalYearId:null,availableFiscalYears:[],selectedPeriodId:null,availablePeriodsForSelectedYear:[]}));
  await screen.findByText('Track receivables and payables, collections and settlements');
 });
});
