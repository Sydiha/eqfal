import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MonthlyPayroll, normalizeAmount } from '../components/MonthlyPayroll';
import '../i18n';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const response=(data:unknown)=>({ok:true,status:200,json:async()=>data});
// These suites use 2026-11 fixtures; pin only Date so the component's "current month" does not depend on the wall clock.
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-11-15T09:00:00Z'));sessionStorage.clear();});
afterEach(()=>{vi.useRealTimers();});
describe('Monthly Payroll draft visibility',()=>{
 beforeEach(()=>{vi.stubGlobal('fetch',vi.fn(async()=>response({draft:{id:'d1',period_month:'2026-11-01',currency_code:'SAR',version:1,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'100.00',employee_deductions:'10.00',employer_contributions:'5.00',net_payable:'90.00'},employees:[{id:'x1',employee_id:'e1',employee_number:'001',display_name:'Ali',version:1,salary:'100.00',allowances:'0.00',legacy_allowances:'0.00',housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.00',overtime:'0.00',deductions:'10.00',employer_contributions:'5.00',gross_earnings:'100.00',net_payable:'90.00'}],available_employees:[{id:'e1',employee_number:'001',display_name:'Ali',is_active:true}]})));});
 afterEach(()=>vi.unstubAllGlobals());
 it('shows accounting readiness and explains restricted reads for payroll viewers',async()=>{const {fireEvent}=await import('@testing-library/react');render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);await waitFor(()=>expect(screen.getAllByText(/90\.00/).length).toBeGreaterThan(0));fireEvent.click(screen.getByRole('tab',{name:/Accounting & posting|المحاسبة والترحيل/}));expect(screen.getByText('جاهزية المحاسبة')).toBeInTheDocument();expect(screen.getByText(/عرض ربط الحسابات يتطلب/)).toBeInTheDocument();expect(screen.getByText(/معاينة قيد الرواتب وحالة ترحيله/)).toBeInTheDocument();expect(screen.queryByRole('button',{name:/تعديل|Edit|ترحيل القيد|Post journal/})).toBeNull();});
 it('warns in English and Arabic when the period is ineligible while leaving draft creation available',async()=>{
  const {default:i18n}=await import('../i18n');const original=i18n.language;await i18n.changeLanguage('en');
  vi.stubGlobal('fetch',vi.fn(async()=>response({draft:null,employees:[],available_employees:[],period_eligibility:{eligible:false}})));
  try{
   render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit']} onUnauthorized={()=>{}}/>);
   expect(await screen.findByText(/This month is closed.*you can still prepare and edit a draft/)).toBeInTheDocument();
   expect(screen.getByRole('button',{name:'Create draft'})).toBeEnabled();
   await act(async()=>{await i18n.changeLanguage('ar');});
   expect(screen.getByText(/هذا الشهر مغلق.*يمكنك إعداد المسودة وتعديلها/)).toBeInTheDocument();
   expect(screen.getByRole('button',{name:'إنشاء مسودة'})).toBeEnabled();
  }finally{await i18n.changeLanguage(original);}
 });
});

it('explains recovery load 404, 403, and server errors distinctly',async()=>{
 const {default:i18n}=await import('../i18n');const original=i18n.language;await i18n.changeLanguage('en');
 const status=vi.fn(()=>404);
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url==='/api/payroll/drafts?month=2026-11-01'?response({draft:{id:'d1',period_month:'2026-11-01',currency_code:'SAR',version:1,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'100.00',employee_deductions:'10.00',employer_contributions:'5.00',net_payable:'90.00'},employees:[],available_employees:[{id:'e1',employee_number:'001',display_name:'Ali',is_active:true}]}):({ok:false,status:status(),json:async()=>({code:'ERROR'})})));
 try{
  let rendered=render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']} onUnauthorized={()=>{}}/>);
  fireEvent.change(await screen.findByLabelText('Add employee to draft'),{target:{value:'e1'}});
  expect(await screen.findByText('The payroll draft or employee could not be found in this company.')).toBeInTheDocument();
  rendered.unmount();status.mockReturnValue(403);
  rendered=render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']} onUnauthorized={()=>{}}/>);
  fireEvent.change(await screen.findByLabelText('Add employee to draft'),{target:{value:'e1'}});
  expect(await screen.findByText('You do not have permission to view salary advance recoveries.')).toBeInTheDocument();
  rendered.unmount();status.mockReturnValue(500);
  rendered=render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']} onUnauthorized={()=>{}}/>);
  fireEvent.change(await screen.findByLabelText('Add employee to draft'),{target:{value:'e1'}});
  expect(await screen.findByText('The server could not load salary advance recoveries. Try again later.')).toBeInTheDocument();
 }finally{await i18n.changeLanguage(original);}
});

it('shows authoritative fiscal-year dates and period eligibility without inventing an unavailable reason',async()=>{
 const {default:i18n}=await import('../i18n');const original=i18n.language;await i18n.changeLanguage('en');
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url==='/api/fiscal-years'?response({fiscalYears:[{id:'fy-2026',name:'FY 2026',start_date:'2026-01-01',end_date:'2026-12-31',status:'open'}]}):response({draft:null,employees:[],available_employees:[],period_eligibility:{eligible:false}})));
 try{render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','fiscal_year.view']} onUnauthorized={()=>{}}/>);expect(await screen.findByText(/FY 2026/)).toBeInTheDocument();expect(screen.getByText(/2026-01-01 – 2026-12-31/)).toBeInTheDocument();expect(screen.getByText(/Not eligible for payroll approval or posting/)).toBeInTheDocument();expect(screen.getByText(/did not provide a more specific reason/)).toBeInTheDocument();await act(async()=>{await i18n.changeLanguage('ar');});expect(screen.getByText(/السياق المالي/)).toBeInTheDocument();expect(screen.getByText(/لا توفر واجهة الرواتب سبباً أكثر تحديداً/)).toBeInTheDocument();}finally{await i18n.changeLanguage(original);}
});

it('ignores an older month response after rapid period switching',async()=>{
 const pending=new Map<string,(x:unknown)=>void>();
 vi.stubGlobal('fetch',vi.fn((url:string)=>new Promise(resolve=>pending.set(url,resolve))));
 const ui=render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);
 const input=document.querySelector('input[type="month"]') as HTMLInputElement;
 const first=input.value;
 const second=first==='2026-01'?'2026-02':'2026-01';
 const {fireEvent}=await import('@testing-library/react');
 fireEvent.change(input,{target:{value:second}});
 await waitFor(()=>expect(pending.size).toBe(2));
 pending.get(`/api/payroll/drafts?month=${second}-01`)!(response({draft:null,employees:[],available_employees:[]}));
 await screen.findByText(/لا توجد مسودة|No draft exists/);
 pending.get(`/api/payroll/drafts?month=${first}-01`)!(response({draft:{id:'old',gross_earnings:'999.00'},employees:[],available_employees:[]}));
 await waitFor(()=>expect(screen.queryByText(/999\.00/)).toBeNull());
 expect((document.querySelector('input[type=month]') as HTMLInputElement).value).toBe(second);
 ui.unmount();
});

it('persists the selected payroll month after navigation and remount',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const ui=render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);
 const input=document.querySelector('input[type="month"]') as HTMLInputElement;
 fireEvent.change(input,{target:{value:'2027-01'}});
 await screen.findByText(/No draft exists|لا توجد مسودة/);
 ui.unmount();
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);
 await waitFor(()=>expect((document.querySelector('input[type="month"]') as HTMLInputElement).value).toBe('2027-01'));
});

it('keeps saved payroll months separate when switching companies',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const companyA=render(<MonthlyPayroll companyId="company-a" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);
 const monthInput=()=>document.querySelector('input[type="month"]') as HTMLInputElement;
 fireEvent.change(monthInput(),{target:{value:'2027-01'}});
 await waitFor(()=>expect(monthInput().value).toBe('2027-01'));
 companyA.unmount();
 const companyB=render(<MonthlyPayroll companyId="company-b" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);
 await waitFor(()=>expect(monthInput().value).not.toBe('2027-01'));
 fireEvent.change(monthInput(),{target:{value:'2026-08'}});
 await waitFor(()=>expect(monthInput().value).toBe('2026-08'));
 companyB.unmount();
 render(<MonthlyPayroll companyId="company-a" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);
 await waitFor(()=>expect(monthInput().value).toBe('2027-01'));
});

it('ignores an accounting preview response after switching approved payroll drafts',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const pending=new Map<string,(value:unknown)=>void>();
 vi.stubGlobal('fetch',vi.fn((url:string)=>{
  if(url==='/api/payroll/account-mappings')return Promise.resolve(response({mappings:[],accounts:[]}));
  if(url.includes('/accounting-preview'))return new Promise(resolve=>pending.set(url,resolve));
  const period=new URL(url,'http://local').searchParams.get('month')!;
  const id=period.startsWith('2026-01')?'draft-january':'draft-february';
  return Promise.resolve(response({draft:{id,period_month:period,currency_code:'SAR',version:1,status:'approved',approved_at:'2026-01-31T00:00:00Z',approved_by_email:'approver@example.test',gross_earnings:'1.00',employee_deductions:'0.00',employer_contributions:'0.00',net_payable:'1.00'},employees:[{id:`line-${id}`,employee_id:'e1',employee_number:'001',display_name:'Ali',version:1,salary:'1.00',allowances:'0.00',legacy_allowances:'0.00',housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.00',overtime:'0.00',deductions:'0.00',employer_contributions:'0.00',gross_earnings:'1.00',net_payable:'1.00'}],available_employees:[]}));
 }));
 const ui=render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.accounting.mapping.view','payroll.accounting.preview']} onUnauthorized={()=>{}}/>);
 const monthInput=document.querySelector('input[type="month"]') as HTMLInputElement;
 const first=monthInput.value,second=first==='2026-01'?'2026-02':'2026-01';
 const oldUrl=`/api/payroll/drafts/draft-${first.endsWith('01')?'january':'february'}/accounting-preview`;
 await waitFor(()=>expect(pending.has(oldUrl)).toBe(true));
 fireEvent.change(monthInput,{target:{value:second}});
 await waitFor(()=>expect(pending.has(`/api/payroll/drafts/draft-${second.endsWith('01')?'january':'february'}/accounting-preview`)).toBe(true));
 const newUrl=`/api/payroll/drafts/draft-${second.endsWith('01')?'january':'february'}/accounting-preview`;
 const makePreview=(name:string)=>response({totals:{earnings:'1.00',employee_deductions:'0.00',net_payable:'1.00',employer_contributions:'0.00',debit_total:'1.00',credit_total:'1.00'},mappings:[{mapping_key:'earnings_expense',account_id:name,code:name,name,name_ar:null,account_type:'expense',is_active:true}],lines:[{mapping_key:'earnings_expense',account_id:name,debit:'1.00',credit:'0.00'}],blockers:[],warnings:[],balanced:true,can_preview:true,authority:'informational_only',posting_revalidation_required:true,side_effects:false});
 pending.get(newUrl)!(makePreview('CURRENT-DRAFT-ACCOUNT'));
 fireEvent.click(await screen.findByRole('tab',{name:/Accounting & posting|المحاسبة والترحيل/})); await screen.findByText(/CURRENT-DRAFT-ACCOUNT/);
 pending.get(oldUrl)!(makePreview('STALE-DRAFT-ACCOUNT'));
 await waitFor(()=>expect(screen.queryByText(/STALE-DRAFT-ACCOUNT/)).toBeNull());
 expect(screen.getByText(/CURRENT-DRAFT-ACCOUNT/)).toBeInTheDocument();
 ui.unmount();
});

it('keeps confirmation focus inside one dialog and restores focus on discard',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 vi.stubGlobal('fetch',vi.fn(async()=>response({draft:{id:'d1',period_month:'2026-11-01',currency_code:'SAR',version:1,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'100.00',employee_deductions:'10.00',employer_contributions:'5.00',net_payable:'90.00'},employees:[{id:'x1',employee_id:'e1',employee_number:'001',display_name:'Ali',version:1,salary:'100.00',allowances:'0.00',legacy_allowances:'0.00',housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.00',overtime:'0.00',deductions:'10.00',employer_contributions:'5.00',gross_earnings:'100.00',net_payable:'90.00'}],available_employees:[{id:'e1',employee_number:'001',display_name:'Ali',is_active:true}]})));
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit']} onUnauthorized={()=>{}}/>);
 await screen.findAllByText(/90\.00/);
 const trigger=screen.getAllByRole('button',{name:/تعديل|Edit/})[0]!;
 trigger.focus();fireEvent.click(trigger);
 const salary=screen.getByLabelText(/الراتب الأساسي|Base salary/);
 fireEvent.change(salary,{target:{value:'101.00'}});
 fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:/^(إلغاء|Cancel)$/}));
 expect(screen.getAllByRole('dialog')).toHaveLength(1);
 const confirm=screen.getByRole('dialog');
 fireEvent.keyDown(document,{key:'Tab'});
 expect(confirm.contains(document.activeElement)).toBe(true);
 fireEvent.keyDown(document,{key:'Escape'});
 expect(screen.getAllByRole('dialog')).toHaveLength(1);
 expect(screen.getByLabelText(/الراتب الأساسي|Base salary/)).toHaveValue('101.00');
 fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:/^(إلغاء|Cancel)$/}));
 fireEvent.click(screen.getByRole('button',{name:/تجاهل التغييرات|Discard changes/}));
 expect(screen.queryByRole('dialog')).toBeNull();
 expect(document.activeElement).toBe(trigger);
});

afterEach(()=>vi.unstubAllGlobals());

it('accepts grouped positive amounts and submits canonical decimals',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const sent:unknown[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{if(options?.body)sent.push(JSON.parse(String(options.body)));return response({draft:{id:'d1',period_month:'2026-11-01',currency_code:'SAR',version:1,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'6700.00',employee_deductions:'300.00',employer_contributions:'600.00',net_payable:'6400.00'},employees:[{id:'x1',employee_id:'e1',employee_number:'001',display_name:'Ali',version:1,salary:'5000.00',allowances:'1000.00',legacy_allowances:'0.00',housing_allowance:'1000.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'500.00',overtime:'200.00',deductions:'300.00',employer_contributions:'600.00',gross_earnings:'6700.00',net_payable:'6400.00'}],available_employees:[{id:'e1',employee_number:'001',display_name:'Ali',is_active:true}]});}));
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit']} onUnauthorized={()=>{}}/>);
 await screen.findAllByText(/6,400\.00/);
 fireEvent.click(screen.getAllByRole('button',{name:/تعديل|Edit/})[0]!);
 for(const [label,value] of [[/الراتب الأساسي|Base salary/,'5,000'],[/بدل السكن|Housing allowance/,'1,000'],[/المكافآت|Bonus/,'500'],[/العمل الإضافي|Overtime/,'200'],[/استقطاعات الموظف|Employee deductions/,'300'],[/مساهمات صاحب العمل|Employer contributions/,'600']] as const)fireEvent.change(screen.getByLabelText(label),{target:{value}});
 expect(screen.getByRole('dialog').textContent).toMatch(/6,700\.00/);
 expect(screen.getByRole('dialog').textContent).toMatch(/6,400\.00/);
 fireEvent.click(screen.getByRole('button',{name:/حفظ المسودة|Save draft/}));
 await waitFor(()=>expect(sent).toHaveLength(1));
 expect(sent[0]).toMatchObject({salary:'5000',housing_allowance:'1000',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'500',overtime:'200',deductions:'300',employer_contributions:'600'});
});

it('keeps decimal precision and rejects malformed or negative amounts',()=>{
 expect(normalizeAmount('1,234.56')).toBe('1234.56');
 expect(normalizeAmount('0.01')).toBe('0.01');
 for(const value of ['1,00','1,234.567','-1','1.234','1,23,456','abc'])expect(normalizeAmount(value)).toBeNull();
});

it('reopens legacy allowances without assigning them to a category or changing totals',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const sent:Record<string,string>[]=[];
 const data={draft:{id:'d1',period_month:'2026-11-01',currency_code:'SAR',version:1,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'1123.47',employee_deductions:'0.02',employer_contributions:'0.03',net_payable:'1123.45'},employees:[{id:'x1',employee_id:'e1',employee_number:'001',display_name:'Ali',version:1,salary:'1000.01',allowances:'123.45',legacy_allowances:'123.45',housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.01',overtime:'0.00',deductions:'0.02',employer_contributions:'0.03',gross_earnings:'1123.47',net_payable:'1123.45'}],available_employees:[{id:'e1',employee_number:'001',display_name:'Ali',is_active:true}]};
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{if(options?.body)sent.push(JSON.parse(String(options.body)));return response(data);}));
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit']} onUnauthorized={()=>{}}/>);
 await screen.findAllByText(/1,123\.45/);
 fireEvent.click(screen.getAllByRole('button',{name:/تعديل|Edit/})[0]!);
 expect(screen.getByText(/Legacy allowances \(unclassified\)|بدلات سابقة غير مصنفة/)).toBeInTheDocument();
 expect(screen.getByLabelText(/Housing allowance|بدل السكن/)).toHaveValue('0.00');
 expect(screen.getByRole('dialog').textContent).toMatch(/1,123\.47/);
 fireEvent.click(screen.getByRole('button',{name:/حفظ المسودة|Save draft/}));
 await waitFor(()=>expect(sent).toHaveLength(1));
 expect(sent[0]).not.toHaveProperty('allowances');
 expect(sent[0]).not.toHaveProperty('legacy_allowances');
 expect(sent[0]).toMatchObject({housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00'});
 await screen.findAllByText(/1,123\.45/);
 fireEvent.click(screen.getAllByRole('button',{name:/تعديل|Edit/})[0]!);
 expect(screen.getByLabelText(/Housing allowance|بدل السكن/)).toHaveValue('0.00');
 expect(screen.getByRole('dialog').textContent).toMatch(/1,123\.47/);
});

it('shows approval confirmation, then locks the approved payroll in English and Arabic',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const {default:i18n}=await import('../i18n');
 const original=i18n.language;
 await i18n.changeLanguage('en');
 const draft={id:'d1',period_month:'2026-11-01',currency_code:'SAR',version:2,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'100.00',employee_deductions:'10.00',employer_contributions:'5.00',net_payable:'90.00'};
  const approved={...draft,version:3,status:'approved',approved_at:'2026-11-11T12:00:00.000Z',approved_by_email:'approver@example.test'};
 const line={id:'x1',employee_id:'e1',employee_number:'001',display_name:'Ali',version:1,salary:'100.00',allowances:'0.00',legacy_allowances:'0.00',housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.00',overtime:'0.00',deductions:'10.00',employer_contributions:'5.00',gross_earnings:'100.00',net_payable:'90.00'};
 const sent:unknown[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>{if(options?.method==='POST'){sent.push(JSON.parse(String(options.body)));return response({draft:approved,employees:[line],available_employees:[]});}return response({draft,employees:[line],available_employees:[]});}));
 try{
  render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit','payroll.approve']} onUnauthorized={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:'Approve payroll'}));
  expect(screen.getByRole('dialog')).toHaveTextContent('lock');
  expect(screen.getByRole('dialog')).toHaveTextContent('2026-11');
  expect(screen.getByRole('dialog')).not.toHaveTextContent('d1');
  expect(sent).toHaveLength(0);
  fireEvent.click(screen.getByRole('dialog').querySelector('button.primary')!);
  await screen.findByText('Approved');expect(screen.getByText('Read only')).toBeInTheDocument();
  expect(sent).toEqual([{version:2}]);
  expect(screen.getByText('approver@example.test')).toBeInTheDocument();
  expect(screen.queryByRole('button',{name:'Edit'})).toBeNull();
  await i18n.changeLanguage('ar');
  expect(screen.getByText('معتمد')).toBeInTheDocument();expect(screen.getByText('للقراءة فقط')).toBeInTheDocument();
 }finally{await i18n.changeLanguage(original);}
});

it('closes approval confirmation when the selected period changes and does not submit another draft',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const {default:i18n}=await import('../i18n');const original=i18n.language;await i18n.changeLanguage('en');
 const sent:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(url:string,options?:RequestInit)=>{
  if(url==='/api/fiscal-years')return response({fiscalYears:[{id:'fy27',name:'FY 2027',start_date:'2027-01-01',end_date:'2027-12-31',status:'open'}]});
  if(options?.method==='POST'){sent.push(url);return response({});}
  const month=new URL(url,'http://local').searchParams.get('month')!;
  const draft={id:month.startsWith('2027')?'january-draft':'november-draft',period_month:month,currency_code:'SAR',version:1,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'100.00',employee_deductions:'0.00',employer_contributions:'0.00',net_payable:'100.00'};
  return response({draft,employees:[{id:'line',employee_id:'e1',employee_number:'001',display_name:'Ali',version:1,salary:'100.00',allowances:'0.00',legacy_allowances:'0.00',housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.00',overtime:'0.00',deductions:'0.00',employer_contributions:'0.00',gross_earnings:'100.00',net_payable:'100.00'}],available_employees:[]});
 }));
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.approve','fiscal_year.view']} onUnauthorized={()=>{}}/>);
 const input=document.querySelector('input[type="month"]') as HTMLInputElement;
 await waitFor(()=>expect(input).toBeInTheDocument());
 fireEvent.change(input,{target:{value:'2027-01'}});
 fireEvent.click(await screen.findByRole('button',{name:'Approve payroll'}));
 expect(screen.getByRole('dialog')).toHaveTextContent('2027-01');expect(screen.getByRole('dialog')).not.toHaveTextContent('january-draft');
 fireEvent.change(input,{target:{value:'2026-11'}});
 expect(screen.queryByRole('dialog')).toBeNull();
 expect(sent).toHaveLength(0);
 await i18n.changeLanguage(original);
});

it('shows read-only mapped preview, blockers and manual-journal warning in English and Arabic with responsive RTL styles',async()=>{
 const {fireEvent}=await import('@testing-library/react');const {default:i18n}=await import('../i18n');const original=i18n.language;await i18n.changeLanguage('en');
 const draft={id:'d1',period_month:'2026-03-01',currency_code:'SAR',version:3,status:'approved',approved_at:'2026-03-31T12:00:00.000Z',approved_by_email:'approver@example.test',gross_earnings:'101.00',employee_deductions:'0.50',employer_contributions:'0.60',net_payable:'100.50'};
 const mapping={mapping_key:'earnings_expense',account_id:'a1',account_code:'5000',account_name:'Salaries',account_name_ar:'رواتب',account_type:'expense',account_active:true};
 const preview={totals:{earnings:'101.00',employee_deductions:'0.50',net_payable:'100.50',employer_contributions:'0.60',debit_total:'101.60',credit_total:'101.60'},mappings:[{mapping_key:'earnings_expense',account_id:'a1',code:'5000',name:'Salaries',name_ar:'رواتب',account_type:'expense',is_active:true}],lines:[{mapping_key:'earnings_expense',account_id:'a1',debit:'101.00',credit:'0.00'}],blockers:[{code:'ecc_overlap',count:1,details:[{employee_number:'001',display_name:'Ali',category:'salary',amount:'100.00'}]}],warnings:[{code:'manual_journal_review',count:1}],balanced:true,can_preview:false,side_effects:false};
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url==='/api/payroll/account-mappings'?response({mappings:[mapping],accounts:[{id:'a1',code:'5000',name:'Salaries',name_ar:'رواتب',account_type:'expense',is_active:true}],requirements:[]}):url.endsWith('/accounting-preview')?response(preview):url.endsWith('/accounting-post-status')?response({journal:null,eligible:false,blockers:[{code:'separation_of_duties'}],warnings:[{code:'manual_journal_review',count:1}]}):response({draft,employees:[],available_employees:[]})));
 try{
  render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.accounting.mapping.view','payroll.accounting.mapping.manage','payroll.accounting.preview']} onUnauthorized={()=>{}}/>);
  fireEvent.click(await screen.findByRole('tab',{name:/Accounting & posting|المحاسبة والترحيل/}));
  expect(await screen.findByText('Read-only journal preview')).toBeInTheDocument();
  expect(screen.getByText(/Approved Employee Cost Center allocations overlap/)).toBeInTheDocument();
  expect(screen.getAllByText(/Source-less journals exist in this month/)).toHaveLength(2);
  expect(screen.getAllByRole('option',{name:/5000.*Salaries/}).length).toBeGreaterThan(0);
  expect(screen.getByText(/Informational preview only; no journal or ledger changes were made/)).toBeInTheDocument();
  await act(async()=>{await i18n.changeLanguage('ar');});
  expect(screen.getByText('معاينة قيد للقراءة فقط')).toBeInTheDocument();
  expect(screen.getByText(/تتداخل تخصيصات معتمدة من مركز تكاليف الموظفين/)).toBeInTheDocument();
  expect(screen.getAllByRole('option',{name:/5000.*رواتب/}).length).toBeGreaterThan(0);
  const css=readFileSync(resolve(__dirname,'../components/MonthlyPayroll.css'),'utf8');
  expect(css).toContain('@media(max-width:48em)');
  expect(css).toContain('margin-inline-start');
  expect(css).toContain('grid-template-columns:1fr');
 }finally{await i18n.changeLanguage(original);}
});

it('confirms posting and shows the existing journal reference',async()=>{
 const {fireEvent}=await import('@testing-library/react'); let posted=false;
 vi.stubGlobal('fetch',vi.fn(async(url:string,options?:RequestInit)=>{
  if(url.endsWith('/accounting-post-status'))return response(posted?{journal:{id:'journal-123',reference:'PAYROLL 2026-03'},eligible:false,blockers:[],warnings:[]}:{journal:null,eligible:true,blockers:[],warnings:[]});
  if(url.endsWith('/accounting-post')&&options?.method==='POST'){posted=true;return response({journal:{id:'journal-123'},existing:false});}
  return response({draft:{id:'d1',period_month:'2026-03-01',currency_code:'SAR',version:3,status:'approved',approved_at:'2026-03-31T00:00:00Z',approved_by_email:'approver@example.test',gross_earnings:'100.00',employee_deductions:'0.00',employer_contributions:'0.00',net_payable:'100.00'},employees:[],available_employees:[]});
 }));
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.accounting.post']} onUnauthorized={()=>{}}/>);
 fireEvent.click(await screen.findByRole('tab',{name:/Accounting & posting|المحاسبة والترحيل/}));const button=await screen.findByRole('button',{name:/ترحيل القيد|Post journal/}); fireEvent.click(button);
 expect(screen.getByRole('dialog')).toBeInTheDocument();
 fireEvent.click(screen.getByRole('dialog').querySelector('button.primary')!);
 expect(await screen.findByText(/PAYROLL 2026-03/)).toBeInTheDocument();
 expect(screen.queryByText(/journal-123/)).toBeNull();
});

it('shows posting blockers to preview readers without a posting action',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const draft={id:'d1',period_month:'2026-03-01',currency_code:'SAR',version:3,status:'approved',approved_at:'2026-03-31T00:00:00Z',approved_by_email:'approver@example.test',gross_earnings:'100.00',employee_deductions:'0.00',employer_contributions:'0.00',net_payable:'100.00'};
 const fetcher=vi.fn(async(url:string)=>url.endsWith('/accounting-post-status')?response({journal:null,eligible:false,blockers:[{code:'separation_of_duties'}],warnings:[]}):url.endsWith('/accounting-preview')?response({totals:{earnings:'100.00',employee_deductions:'0.00',net_payable:'100.00',employer_contributions:'0.00',debit_total:'100.00',credit_total:'100.00'},mappings:[],lines:[],blockers:[],warnings:[],balanced:true,can_preview:true,side_effects:false}):url==='/api/payroll/account-mappings'?response({mappings:[],accounts:[]}):response({draft,employees:[],available_employees:[]}));
 vi.stubGlobal('fetch',fetcher);
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.accounting.mapping.view','payroll.accounting.preview']} onUnauthorized={()=>{}}/>);
 fireEvent.click(await screen.findByRole('tab',{name:/Accounting & posting|المحاسبة والترحيل/}));
 expect(await screen.findByText(/لا يمكن لمُعد المسير أو معتمده ترحيله/)).toBeInTheDocument();
 expect(screen.getByText(/ترحيل القيد يتطلب صلاحية/)).toBeInTheDocument();
 expect(screen.queryByRole('button',{name:/ترحيل القيد|Post journal/})).toBeNull();
 expect(fetcher.mock.calls.some(([url])=>url.endsWith('/accounting-post-status'))).toBe(true);
});

it('shows posted advance balances and saves a linked recovery separately from generic deductions',async()=>{
 const {default:i18n}=await import('../i18n');await i18n.changeLanguage('en');
 const line={id:'line1',employee_id:'e1',employee_number:'E1',display_name:'Employee',version:1,salary:'100.00',allowances:'0.00',legacy_allowances:'0.00',housing_allowance:'0.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.00',overtime:'0.00',deductions:'5.00',employer_contributions:'0.00',gross_earnings:'100.00',net_payable:'95.00',recovery_total:'0.00'};
 const draft={id:'d1',period_month:'2026-11-01',currency_code:'SAR',version:1,status:'draft',approved_at:null,approved_by_email:null,gross_earnings:'100.00',employee_deductions:'5.00',employer_contributions:'0.00',net_payable:'95.00'};
 const requests:Array<{url:string;method:string;body:any}> = [];
 vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request,options?:RequestInit)=>{const url=String(input),method=options?.method??'GET',body=options?.body?JSON.parse(String(options.body)):null;requests.push({url,method,body});if(url==='/api/payroll/drafts?month=2026-11-01')return response({draft,employees:[line],available_employees:[{id:'e1',employee_number:'E1',display_name:'Employee',is_active:true}]});if(url==='/api/payroll/drafts/d1/employees/e1/advance-recoveries')return response({advances:[{advance_id:'a1',original_amount:'50.00',issue_date:'2026-01-10',description:'Emergency advance',recovered_amount:'10.00',reversed_amount:'0.00',recognized_balance:'10.00',reserved_balance:'0.00',available_balance:'40.00',current_recovery_id:null,current_amount:null,current_status:null,reservation_expires_at:null}]});if(url==='/api/payroll/drafts/d1/employees/e1'&&method==='PUT')return response({draft,employees:[{...line,version:2}],available_employees:[]});if(url==='/api/payroll/drafts/d1/employees/e1/advance-recoveries'&&method==='PUT')return response({recoveries:body.recoveries});if(url==='/api/payroll/advance-recoveries')return response({recoveries:[]});if(url==='/api/payroll/recovery-corrections')return response({corrections:[]});if(url==='/api/payroll/recovery-settings')return response({lease_days:30,correction_approval_days:30});if(url==='/api/payroll/settlements/liabilities')return response({liabilities:[]});return response({});}));
 render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.edit','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']} onUnauthorized={()=>{}}/>);
 await screen.findAllByText('100.00');fireEvent.click(screen.getAllByRole('button',{name:'Edit'})[0]!);expect(await screen.findByText(/Available:/)).toBeInTheDocument();expect(screen.getByText(/Recovered \(posted\):/)).toBeInTheDocument();fireEvent.change(screen.getByLabelText('Recovery amount (partial or full)'),{target:{value:'10.00'}});fireEvent.click(screen.getByRole('button',{name:'Save draft'}));
 await waitFor(()=>expect(requests.some(r=>r.url==='/api/payroll/drafts/d1/employees/e1/advance-recoveries'&&r.method==='PUT')).toBe(true));
 expect(requests.find(r=>r.url==='/api/payroll/drafts/d1/employees/e1/advance-recoveries'&&r.method==='PUT')?.body).toEqual({version:2,recoveries:[{advance_id:'a1',amount:'10.00'}]});expect(requests.find(r=>r.url==='/api/payroll/drafts/d1/employees/e1'&&r.method==='PUT')?.body.deductions).toBe('5.00');
});

it('shows payroll sections (including PR-D deduction policies) only for the permissions the user holds and keeps one active tab',async()=>{
 const {fireEvent}=await import('@testing-library/react');
 const {default:i18n}=await import('../i18n');const original=i18n.language;await i18n.changeLanguage('en');
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url.startsWith('/api/payroll/drafts?')?response({draft:null,employees:[],available_employees:[]}):response({liabilities:[],bank_transactions:[],settlements:[],exceptions:[],recoveries:[],corrections:[],lease_days:30,correction_approval_days:30})));
 try{
  const first=render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view']} onUnauthorized={()=>{}}/>);
  expect(await screen.findAllByRole('tab')).toHaveLength(3);
  expect(screen.getByRole('tab',{name:'Payroll & employees'})).toHaveAttribute('aria-selected','true');
  first.unmount();
  render(<MonthlyPayroll companyId="company-1" capabilities={['payroll.view','payroll.settlement.view','payroll.employee_advance_recovery.view']} onUnauthorized={()=>{}}/>);
  const tabs=await screen.findAllByRole('tab');expect(tabs).toHaveLength(5);
  expect(document.querySelectorAll('input[type="month"]')).toHaveLength(1);
  fireEvent.click(screen.getByRole('tab',{name:'Liability settlement'}));
  expect(document.querySelectorAll('input[type="month"]')).toHaveLength(1);
  expect(screen.getByRole('tab',{name:'Liability settlement'})).toHaveAttribute('aria-selected','true');
  await waitFor(()=>expect(screen.getByRole('tabpanel').textContent).not.toBe(''));expect(await screen.findByRole('heading',{name:'Payroll liability settlements'})).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab',{name:'Advance recovery corrections'}));
  expect(await screen.findByRole('heading',{name:'Salary advance recovery and corrections'})).toBeInTheDocument();
  expect(screen.queryByRole('heading',{name:'Payroll liability settlements'})).toBeNull();
 }finally{await i18n.changeLanguage(original);}
});
