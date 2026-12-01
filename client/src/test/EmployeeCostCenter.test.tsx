import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '../i18n';
import i18n from '../i18n';
import { EmployeeCostCenter } from '../components/EmployeeCostCenter';
import { EmployeeCostPayments } from '../components/EmployeeCostPayments';

// These suites use 2026-11 fixtures; pin only Date so the component's "current month" does not depend on the wall clock.
beforeEach(async()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-11-15T09:00:00Z'));await i18n.changeLanguage('en');vi.restoreAllMocks();});
afterEach(()=>{vi.useRealTimers();});
const onUnauthorized=vi.fn();
const openTab=(name:string)=>fireEvent.click(screen.getByRole('tab',{name}));

const employee={id:'e1',employee_number:'E1',display_name:'Employee One',employment_start:'2025-01-01',employment_end:null,is_active:true,version:1};
const fiscalYear={id:'fy1',name:'FY 2026',start_date:'2026-01-01',end_date:'2026-12-31',status:'open'};
const cost=(id:string,status:'draft'|'approved')=>({id,employee_id:'e1',employee_number:'E1',display_name:'Employee One',category:'salary',nature:'earning' as const,currency_code:'SAR',total_amount:'100.00',service_period_start:'2026-01-01',service_period_end:'2026-01-31',description:'January salary',status,version:1,supersedes_id:null,correction_reason:null,allocations:[{id:`${id}-allocation`,fiscal_year_id:'fy1',allocation_month:'2026-01-01',amount:'100.00'}]});
function mockApi(records:unknown[]=[],failure:{path:string;status:number;body:Record<string,unknown>}|null=null, year=fiscalYear){
  const writes:Array<{url:string;method:string;body:Record<string,unknown>}> = [];
  vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{
    const url=String(input),method=init?.method??'GET';
    let body:unknown={};
    if(method!=='GET'){
      const data=JSON.parse(String(init?.body??'{}')) as Record<string,unknown>;
      writes.push({url,method,body:data});
      body={record:{id:'new-cost'}};
    }else if(url==='/api/employees')body={employees:[employee]};
    else if(url==='/api/employee-costs/fiscal-years')body={fiscal_years:[year]};
    else if(url==='/api/employee-costs')body={records};
    else if(url.includes('/reports/'))body={rows:[]};
    const failed=method!=='GET'&&failure?.path===url;
    return new Response(JSON.stringify(failed?failure.body:body),{status:failed?failure.status:method==='GET'?200:201});
  }));
  return writes;
}

describe('Employee Cost Center',()=>{
  it('requests both overlapping boundary months in each monthly report', async () => {
    mockApi([], null, { ...fiscalYear, start_date: '2031-12-16', end_date: '2032-02-15' });
    render(<EmployeeCostCenter capabilities={['employee.view', 'employee_cost.view', 'employee_cost.payment.view']} onUnauthorized={onUnauthorized}/>);
    const checkMonths = async (report: 'reports' | 'reconciliation') => {
      await waitFor(() => expect(screen.getByLabelText('Fiscal year')).toHaveValue(fiscalYear.id));
      const input = screen.getByLabelText('Allocation month');
      for (const month of ['2031-12', '2032-02', '2031-11', '2032-03']) {
        fireEvent.change(input, { target: { value: month } });
        const url = `/api/employee-costs/${report}/monthly?fiscal_year_id=fy1&month=${month}-01`;
        const requested = vi.mocked(fetch).mock.calls.some(([path]) => path === url);
        expect(requested, url).toBe(month === '2031-12' || month === '2032-02');
      }
    };
    await screen.findByRole('tab', { name: 'Reports' });
    openTab('Reports');
    await checkMonths('reports');
    openTab('Payments and settlements');
    await checkMonths('reconciliation');
  });

  it('ignores an older monthly report response after the user changes the report month',async()=>{
    const pending:Array<(response:Response)=>void>=[];
    vi.stubGlobal('fetch',vi.fn((input:string|URL|Request)=>{
      const url=String(input);
      if(url==='/api/employees')return Promise.resolve(new Response(JSON.stringify({employees:[employee]})));
      if(url==='/api/employee-costs/fiscal-years')return Promise.resolve(new Response(JSON.stringify({fiscal_years:[fiscalYear]})));
      if(url==='/api/employee-costs')return Promise.resolve(new Response(JSON.stringify({records:[]})));
      if(url.includes('/reports/monthly'))return new Promise<Response>(resolve=>pending.push(resolve));
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view']} onUnauthorized={onUnauthorized}/>);
    await waitFor(()=>expect(pending).toHaveLength(1));
    openTab('Reports');
    fireEvent.change(screen.getByLabelText('Allocation month'),{target:{value:'2026-12'}});
    await waitFor(()=>expect(pending).toHaveLength(2));
    const row=(category:string,amount:string)=>({employee_id:'e1',employee_number:'E1',display_name:'Employee One',category,nature:'employer_cost',allocation_month:'2026-12-01',currency_code:'SAR',amount});
    pending[1]!(new Response(JSON.stringify({rows:[row('bonus','22.00')]})));
    expect(await screen.findByText('Bonus')).toBeInTheDocument();
    pending[0]!(new Response(JSON.stringify({rows:[row('employer_gosi','11.00')]})));
    await waitFor(()=>expect(screen.getByText('Bonus')).toBeInTheDocument());
    expect(screen.queryByText('Employer GOSI')).toBeNull();
  });

  it('does not show bank payment reconciliation to users holding only allocation authority',async()=>{
    mockApi([cost('approved-1','approved')]);
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.payment.allocate','employee_cost.salary.view','bank.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    expect(screen.queryByRole('tab',{name:'Payments and settlements'})).toBeNull();
    expect(screen.queryByRole('heading',{name:'Bank payment reconciliation'})).toBeNull();
  });

  it('shows bank payment reconciliation to read-only users without settlement controls',async()=>{
    mockApi([cost('approved-1','approved')]);
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.payment.view','employee_cost.salary.view','bank.view']} onUnauthorized={onUnauthorized}/>);
    fireEvent.click(await screen.findByRole('tab',{name:'Payments and settlements'}));
    expect(await screen.findByRole('heading',{name:'Bank payment reconciliation'})).toBeInTheDocument();
    expect(screen.queryByRole('button',{name:'Save payment allocation'})).toBeNull();
    expect(screen.queryByRole('button',{name:'Save reversal'})).toBeNull();
  });
  it('labels report values as recorded costs and excludes salary data without its dedicated capability',async()=>{
    const responses:Record<string,unknown>={
      '/api/employees':{employees:[{id:'e1',employee_number:'E1',display_name:'Employee One',employment_start:null,employment_end:null,is_active:true,version:1}]},
      '/api/employee-costs/fiscal-years':{fiscal_years:[{id:'fy1',name:'FY 2026',start_date:'2026-01-01',end_date:'2026-12-31',status:'open'}]},
      '/api/employee-costs':{records:[]},
    };
    vi.stubGlobal('fetch',vi.fn((url:string)=>Promise.resolve(new Response(JSON.stringify(url.includes('/reports/')?{rows:[{employee_id:'e1',employee_number:'E1',display_name:'Employee One',category:'employer_gosi',nature:'employer_cost',allocation_month:'2026-11-01',currency_code:'SAR',amount:'50.00'}]}:responses[url]),{status:200}))));
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view']} onUnauthorized={onUnauthorized}/>);
    expect(await screen.findByRole('heading',{name:'Employee Cost Center'})).toBeInTheDocument();
    openTab('Reports');
    expect(await screen.findByText('Employer GOSI')).toBeInTheDocument();
    expect(screen.getAllByText('Approved recorded costs').length).toBeGreaterThan(0);
    expect(screen.getByText('Not verified bank payments')).toBeInTheDocument();
    expect(screen.getByText('Not posted accounting expenses')).toBeInTheDocument();
    expect(screen.getByText('Earnings and deductions require the dedicated salary visibility permission.')).toBeInTheDocument();
    expect(screen.queryByText('Salary')).not.toBeInTheDocument();
  });

  it('renders the employee workspace in Arabic',async()=>{
    await i18n.changeLanguage('ar');
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify({employees:[]}),{status:200})));
    render(<EmployeeCostCenter capabilities={['employee.view']} onUnauthorized={onUnauthorized}/>);
    expect(await screen.findByRole('heading',{name:'مركز تكاليف الموظفين'})).toBeInTheDocument();
    expect(screen.getByText('تكاليف مسجلة ومعتمدة')).toBeInTheDocument();
    expect(screen.getByText('ليست مدفوعات بنكية مؤكدة')).toBeInTheDocument();
  });

  it('accepts a SAR 100 cost with an equal monthly allocation and keeps nature derived from category',async()=>{
    const writes=mockApi();
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.create','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    openTab('Costs');
    fireEvent.click(screen.getByRole('button',{name:'Record cost'}));
    const total=await screen.findByLabelText('Total amount');
    expect(total).not.toHaveAttribute('readonly');
    expect(screen.getByLabelText('Cost type')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Cost type')).toHaveValue('Employee earnings');
    fireEvent.change(total,{target:{value:'100'}});
    fireEvent.change(screen.getByLabelText('Month amount'),{target:{value:'100'}});
    fireEvent.change(screen.getByLabelText('Description'),{target:{value:'January salary'}});
    fireEvent.click(screen.getByRole('button',{name:'Save draft'}));
    await waitFor(()=>expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({url:'/api/employee-costs',method:'POST',body:{employee_id:'e1',record:{total_amount:'100.00',nature:'earning',allocations:[{fiscal_year_id:'fy1',allocation_month:expect.any(String),amount:'100'}]}}});
  });

  it('rejects mismatched total and monthly allocations before submission with a bilingual message',async()=>{
    let writes=mockApi();
    const first=render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.create','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    openTab('Costs');
    fireEvent.click(screen.getByRole('button',{name:'Record cost'}));
    fireEvent.change(await screen.findByLabelText('Total amount'),{target:{value:'100'}});
    fireEvent.change(screen.getByLabelText('Month amount'),{target:{value:'99.99'}});
    fireEvent.change(screen.getByLabelText('Description'),{target:{value:'January salary'}});
    fireEvent.click(screen.getByRole('button',{name:'Save draft'}));
    expect(await within(screen.getByRole('dialog')).findByText('Total Amount must equal the sum of monthly allocations.')).toBeInTheDocument();
    expect(writes).toHaveLength(0);

    first.unmount();
    await i18n.changeLanguage('ar');
    writes=mockApi();
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.create','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'مركز تكاليف الموظفين'});
    openTab('التكاليف');
    fireEvent.click(screen.getByRole('button',{name:'تسجيل تكلفة'}));
    fireEvent.change(await screen.findByLabelText('إجمالي المبلغ'),{target:{value:'100'}});
    fireEvent.change(screen.getByLabelText('مبلغ الشهر'),{target:{value:'99.99'}});
    fireEvent.change(screen.getByLabelText('الوصف'),{target:{value:'راتب يناير'}});
    fireEvent.click(screen.getByRole('button',{name:'حفظ المسودة'}));
    expect(await within(screen.getByRole('dialog')).findByText('يجب أن يساوي إجمالي المبلغ مجموع التوزيعات الشهرية.')).toBeInTheDocument();
    expect(writes).toHaveLength(0);
  });

  it('preserves total and monthly allocation when editing and correcting existing costs',async()=>{
    const writes=mockApi([cost('draft-1','draft'),cost('approved-1','approved')]);
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.create','employee_cost.approve','employee_cost.correct','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    openTab('Costs');
    const draftRow=screen.getByRole('row',{name:/Draft/});
    fireEvent.click(within(draftRow).getByRole('button',{name:'Edit'}));
    const editDialog=screen.getByRole('dialog');
    expect(within(editDialog).getByLabelText('Total amount')).toHaveValue(100);
    expect(within(editDialog).getByLabelText('Month amount')).toHaveValue(100);
    fireEvent.click(within(editDialog).getByRole('button',{name:'Save draft'}));
    await waitFor(()=>expect(writes.some(w=>w.method==='PATCH')).toBe(true));
    expect(writes.find(w=>w.method==='PATCH')?.body.record).toMatchObject({total_amount:'100.00',allocations:[{fiscal_year_id:'fy1',allocation_month:'2026-01-01',amount:'100.00'}]});

    fireEvent.click(screen.getByRole('button',{name:'Correct approved cost'}));
    const correctionDialog=screen.getByRole('dialog');
    expect(within(correctionDialog).getByLabelText('Total amount')).toHaveValue(100);
    expect(within(correctionDialog).getByLabelText('Month amount')).toHaveValue(100);
    fireEvent.change(within(correctionDialog).getByLabelText('Correction reason'),{target:{value:'Retain allocation amounts'}});
    fireEvent.click(within(correctionDialog).getByRole('button',{name:'Correct approved cost'}));
    await waitFor(()=>expect(writes.some(w=>w.url==='/api/employee-costs/approved-1/corrections')).toBe(true));
    expect(writes.find(w=>w.url==='/api/employee-costs/approved-1/corrections')?.body.record).toMatchObject({total_amount:'100.00',allocations:[{fiscal_year_id:'fy1',allocation_month:'2026-01-01',amount:'100.00'}]});
  });

  it('uses translated actions, automatic report filters, and current cost guidance',async()=>{
    const writes=mockApi([cost('approved-1','approved')]);
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    openTab('Costs');
    expect(screen.getByText(/Current approved costs are listed here/)).toBeInTheDocument();
    expect(screen.getByRole('button',{name:'Correction history'})).toBeInTheDocument();
    expect(screen.queryByRole('button',{name:'personalPayments.history'})).not.toBeInTheDocument();
    openTab('Reports');
    expect(screen.getByLabelText('Fiscal year')).toBeInTheDocument();
    expect(screen.queryByRole('button',{name:'Show report'})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'Fiscal year'}));
    expect(screen.queryByLabelText('Allocation month')).not.toBeInTheDocument();
    expect(writes).toHaveLength(0);
  });

  it('labels current and superseded correction history in Arabic',async()=>{
    await i18n.changeLanguage('ar');
    vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request)=>{
      const url=String(input);
      const body=url==='/api/employees'?{employees:[employee]}:url==='/api/employee-costs/fiscal-years'?{fiscal_years:[fiscalYear]}:url==='/api/employee-costs'?{records:[cost('current','approved')]}:url.endsWith('/history')?{history:[{...cost('old','approved'),supersedes_id:null},{...cost('current','approved'),supersedes_id:'old'}]}:{rows:[]};
      return new Response(JSON.stringify(body),{status:200});
    }));
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'مركز تكاليف الموظفين'});
    openTab('التكاليف');
    fireEvent.click(screen.getByRole('button',{name:'سجل التصحيحات'}));
    expect(await screen.findByText('تصحيح مستبدل')).toBeInTheDocument();
    expect(screen.getByText('التكلفة المعتمدة الحالية')).toBeInTheDocument();
    expect(screen.queryByText('personalPayments.history')).not.toBeInTheDocument();
  });

  it('keeps correction actions outside the scrolling fields with multiple allocations',async()=>{
    mockApi([cost('approved-1','approved')]);
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.approve','employee_cost.correct','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    openTab('Costs');
    fireEvent.click(screen.getByRole('button',{name:'Correct approved cost'}));
    const dialog=screen.getByRole('dialog');
    for(let i=0;i<3;i++)fireEvent.click(within(dialog).getByRole('button',{name:'Add month'}));
    const form=dialog.querySelector('.ecc-dialog-form');
    const body=form?.querySelector('.ecc-dialog-body');
    const footer=form?.querySelector('.ecc-dialog-actions');
    expect(body).toBeInTheDocument();
    expect(footer).toBeInTheDocument();
    expect(body?.parentElement).toBe(form);
    expect(footer?.parentElement).toBe(form);
    expect(body).toContainElement(within(dialog).getByLabelText('Correction reason'));
    expect(body?.querySelectorAll('.ecc-allocation')).toHaveLength(4);
    expect(footer).toContainElement(within(dialog).getByRole('button',{name:'Cancel'}));
    expect(footer).toContainElement(within(dialog).getByRole('button',{name:'Correct approved cost'}));
  });

  it('keeps payment history actions inside a native table cell',async()=>{
    vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request)=>{
      const url=String(input);
      const body=url.endsWith('/payments')?{payments:[{id:'p1',allocation_type:'payment',cost_allocation_id:'a1',bank_transaction_id:'b1',transaction_date:'2026-01-01',amount:'20.00',beneficiary_type:'employee',counterparty_name:null,bank_reference:null,bank_description:null,reason:null,note:null,reverses_allocation_id:null,reversible_amount:'20.00'}]}:url.includes('/reconciliation/')?{rows:[],paid_as_of:'2026-01-31'}:{bank_transactions:[],refund_transactions:[],counterparties:[]};
      return new Response(JSON.stringify(body),{status:200});
    }));
    render(<EmployeeCostPayments records={[cost('approved-1','approved')]} years={[fiscalYear]} capabilities={['employee_cost.view','employee_cost.payment.view','employee_cost.payment.reverse','employee_cost.salary.view','bank.view']} onUnauthorized={onUnauthorized}/>);
    const reverse=await screen.findByRole('button',{name:'Record refund / reversal'});
    const cell=reverse.closest('td');
    expect(cell).toHaveClass('ecc-action-cell');
    expect(cell).not.toHaveClass('ecc-actions');
    expect(cell?.querySelector('.ecc-actions')).toContainElement(reverse);
  });

  it('shows the active-payment correction rejection inside the open modal in English and Arabic',async()=>{
    const path='/api/employee-costs/approved-1/corrections';
    const failure={path,status:409,body:{code:'EMPLOYEE_COST_PAYMENT_ACTIVE'}};
    const capabilities=['employee.view','employee_cost.view','employee_cost.approve','employee_cost.correct','employee_cost.salary.view'];
    const februaryCost={...cost('approved-1','approved'),service_period_start:'2026-02-01',service_period_end:'2026-02-28',allocations:[{id:'approved-feb-allocation',fiscal_year_id:'fy1',allocation_month:'2026-02-01',amount:'100.00'}]};
    const englishWrites=mockApi([februaryCost],failure);
    const english=render(<EmployeeCostCenter capabilities={capabilities} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    openTab('Costs');
    fireEvent.click(screen.getByRole('button',{name:'Correct approved cost'}));
    let dialog=screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Total amount'),{target:{value:'110'}});
    fireEvent.change(within(dialog).getByLabelText('Month amount'),{target:{value:'110'}});
    fireEvent.change(within(dialog).getByLabelText('Correction reason'),{target:{value:'Correct amount after full payment'}});
    fireEvent.click(within(dialog).getByRole('button',{name:'Correct approved cost'}));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This cost has active payments. Record full reversals for all payments before submitting the correction.');
    expect(englishWrites.some(w=>w.url===path&&w.method==='POST')).toBe(true);
    expect(englishWrites.find(w=>w.url===path)?.body.record).toMatchObject({total_amount:'110.00',allocations:[{allocation_month:'2026-02-01',amount:'110'}]});
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    english.unmount();
    await i18n.changeLanguage('ar');
    const arabicWrites=mockApi([februaryCost],failure);
    render(<EmployeeCostCenter capabilities={capabilities} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'مركز تكاليف الموظفين'});
    openTab('التكاليف');
    fireEvent.click(screen.getByRole('button',{name:'تصحيح تكلفة معتمدة'}));
    dialog=screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('إجمالي المبلغ'),{target:{value:'110'}});
    fireEvent.change(within(dialog).getByLabelText('مبلغ الشهر'),{target:{value:'110'}});
    fireEvent.change(within(dialog).getByLabelText('سبب التصحيح'),{target:{value:'تصحيح المبلغ بعد السداد'}});
    fireEvent.click(within(dialog).getByRole('button',{name:'تصحيح تكلفة معتمدة'}));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('لدى هذه التكلفة مدفوعات نشطة. سجّل عمليات عكس كاملة لجميع المدفوعات قبل إرسال التصحيح.');
    expect(arabicWrites.some(w=>w.url===path&&w.method==='POST')).toBe(true);
    expect(arabicWrites.find(w=>w.url===path)?.body.record).toMatchObject({total_amount:'110.00',allocations:[{allocation_month:'2026-02-01',amount:'110'}]});
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('Employee Cost Center six-section layout',()=>{
  it('shows only the sections the user is permitted to see',async()=>{
    mockApi();
    const full=render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.salary.view','employee_cost.payment.view','employee_salary_advance.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    expect(screen.getAllByRole('tab').map(t=>t.textContent)).toEqual(['Employees','Costs','Bonuses','Payments and settlements','Advances','Reports']);
    full.unmount();
    mockApi();
    render(<EmployeeCostCenter capabilities={['employee.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    expect(screen.getAllByRole('tab').map(t=>t.textContent)).toEqual(['Employees']);
  });
  it('shows the selected employee details and the salary confidentiality note, with Arabic tab names',async()=>{
    mockApi();
    render(<EmployeeCostCenter capabilities={['employee.view','employee.manage']} onUnauthorized={onUnauthorized}/>);
    expect(await screen.findByRole('heading',{name:'Employee One'})).toBeInTheDocument();
    expect(screen.getByText('Salary and bank details are shown only according to your permissions.')).toBeInTheDocument();
    expect(screen.getByRole('button',{name:'Create employee'})).toBeInTheDocument();
    expect(screen.queryByLabelText('Employee number')).not.toBeInTheDocument();
    expect(screen.getAllByRole('columnheader').map(h=>h.textContent)).toEqual(['Name','Reference','Latest approved cost','Status','Actions']);
  });
  it('opens employee creation in a dialog from the header action',async()=>{
    mockApi();
    render(<EmployeeCostCenter capabilities={['employee.view','employee.manage']} onUnauthorized={onUnauthorized}/>);
    fireEvent.click(await screen.findByRole('button',{name:'Create employee'}));
    const dialog=screen.getByRole('dialog',{name:'Create employee'});
    expect(within(dialog).getByLabelText('Employee number')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button',{name:'Cancel'}));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  it('renders Arabic tab labels in RTL',async()=>{
    await i18n.changeLanguage('ar');
    mockApi();
    const {container}=render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'مركز تكاليف الموظفين'});
    expect(screen.getAllByRole('tab').map(t=>t.textContent)).toEqual(['الموظفون','التكاليف','التقارير']);
    expect(container.querySelector('[dir=rtl]')).toBeInTheDocument();
  });
  it('labels summary metrics by their real scope per tab',async()=>{
    mockApi([cost('d1','draft'),cost('a1','approved'),cost('a2','approved')]);
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    expect(screen.getByText('Employees (all)').nextSibling).toHaveTextContent('1');
    openTab('Costs');
    expect(screen.getByText('Current cost records (all years)').nextSibling).toHaveTextContent('3');
    expect(screen.getByText('Drafts').nextSibling).toHaveTextContent('1');
    expect(screen.getByText('Approved',{selector:'.ecc-summary-card span'}).nextSibling).toHaveTextContent('2');
    openTab('Reports');
    expect(screen.getByText('Recorded costs, not payments')).toBeInTheDocument();
    expect(screen.getByText('Report scope')).toBeInTheDocument();
  });
  it('shows a live allocation match indicator in the cost dialog',async()=>{
    mockApi();
    render(<EmployeeCostCenter capabilities={['employee.view','employee_cost.view','employee_cost.create','employee_cost.salary.view']} onUnauthorized={onUnauthorized}/>);
    await screen.findByRole('heading',{name:'Employee Cost Center'});
    openTab('Costs');
    fireEvent.click(screen.getByRole('button',{name:'Record cost'}));
    const dialog=await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Total amount'),{target:{value:'100'}});
    fireEvent.change(within(dialog).getByLabelText('Month amount'),{target:{value:'60'}});
    expect(within(dialog).getByText(/Does not match/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Month amount'),{target:{value:'100'}});
    expect(within(dialog).getByText(/Matches/)).toBeInTheDocument();
  });
});
