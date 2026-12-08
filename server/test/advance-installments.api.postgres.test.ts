import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// ADVANCE-PLAN-01 / PR-B: deduction policy and installment plan APIs over real HTTP + PostgreSQL.
const db = process.env['DATABASE_URL'] ? describe : describe.skip;
const keys = ['earnings_expense','employer_contribution_expense','net_payroll_liability','employee_deduction_liability','employer_contribution_liability'];
const values = {version:0,salary:'100.40',housing_allowance:'0.10',transportation_allowance:'0.05',other_allowance:'0.05',bonus:'0.00',overtime:'0.40',deductions:'0.50',employer_contributions:'0.60'};
const policyBody = (o:Record<string,unknown>={})=>({jurisdiction_code:'SA',wage_base:'basic_plus_fixed_allowances',advance_recovery_max_pct:'10.00',effective_from:'2026-01-01',legal_basis_reference:'Owner-entered reference, not system verified',...o});

db('advance installment APIs (PostgreSQL)',()=>{
 let h:Awaited<ReturnType<typeof startHarness>>;
 beforeAll(async()=>{h=await startHarness();}); afterAll(()=>h.close());

 async function fixture(label:string){
  const owner=await h.user(`${label}-owner`),clerk=await h.user(`${label}-clerk`),approver=await h.user(`${label}-approver`),viewer=await h.user(`${label}-viewer`),editor=await h.user(`${label}-editor`);
  const co=await h.company(label,owner.id);
  await h.member(co,clerk.id,['payroll.view','employee.view','employee_salary_advance.view','payroll.deduction_policy.manage','employee_salary_advance.installment.manage']);
  await h.member(co,approver.id,['payroll.view','employee.view','employee_salary_advance.view','employee_salary_advance.approve','payroll.deduction_policy.approve','employee_salary_advance.installment.approve','employee_salary_advance.installment.manage']);
  await h.member(co,viewer.id,['payroll.view','employee.view','employee_salary_advance.view']);
  await h.member(co,editor.id,['payroll.view','payroll.edit','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']);
  for(const u of [owner,clerk,approver,viewer,editor]) await u.client.login();
  await h.fiscalYear(co,'FY2026','2026-01-01','2026-12-31');
  const employee=(await h.q<{id:string}>("INSERT INTO employees(company_id,employee_number,display_name,created_by) VALUES($1,'E1','Employee',$2) RETURNING id",[co,owner.id]))[0]!.id;
  const accounts:string[]=[];for(let i=0;i<5;i++) accounts.push(await h.account(co,`A${i}`,i<2?'expense':'liability',i<2?'operating_expense':'current_liability'));
  for(let i=0;i<5;i++) await h.q('INSERT INTO payroll_account_mappings(company_id,mapping_key,account_id,created_by,updated_by) VALUES($1,$2,$3,$4,$4)',[co,keys[i],accounts[i],owner.id]);
  return {owner,clerk,approver,viewer,editor,co,employee};
 }
 type X=Awaited<ReturnType<typeof fixture>>;
 async function makeDraft(x:X,month:string){
  const draft=(await x.editor.client.req('POST','/payroll/drafts',{month})).json.draft;
  const saved=await x.editor.client.req('PUT',`/payroll/drafts/${draft.id}/employees/${x.employee}`,values);expect(saved.status,JSON.stringify(saved.json)).toBe(200);
  return draft.id as string;
 }
 async function issueAdvance(x:X,amount='250.00',issueDate='2026-03-10'){
  const tag=randomUUID().slice(0,8);
  const receivable=await h.account(x.co,`AR-${tag}`,'asset','current_asset'),bankGl=await h.account(x.co,`BK-${tag}`,'asset','current_asset');
  await h.q("INSERT INTO employee_salary_advance_account_mappings(company_id,account_id,updated_by) VALUES($1,$2,$3) ON CONFLICT(company_id) DO NOTHING",[x.co,receivable,x.owner.id]);
  const bank=(await h.q<{id:string}>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,$2,'SAR',$3) RETURNING id",[x.co,`Advance ${tag}`,x.owner.id]))[0]!.id;
  await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1",[bankGl]);
  await h.q("INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,'2026-01-01',$4)",[x.co,bank,bankGl,x.owner.id]);
  const bankTx=(await h.q<{id:string}>(`INSERT INTO bank_transactions(company_id,bank_account_id,transaction_date,amount,currency_code,description,bank_reference,fingerprint,fingerprint_strength,source_kind,manual_category,created_by_user_id)
    VALUES($1,$2,$3,$4,'SAR','Salary advance funding',$5,$6,'strong','manual','other',$7) RETURNING id`,[x.co,bank,issueDate,`-${amount}`,`inst-${randomUUID()}`,randomUUID().replaceAll('-',''),x.owner.id]))[0]!.id;
  const created=await x.owner.client.req('POST','/employee-salary-advances',{employee_id:x.employee,amount,issue_date:issueDate,description:'Installment API test'});expect(created.status,JSON.stringify(created.json)).toBe(201);
  const id=created.json.advance.id as string;
  expect((await x.approver.client.req('POST',`/employee-salary-advances/${id}/approve`,{version:1})).status).toBe(200);
  const queued=await x.owner.client.req('POST',`/employee-salary-advances/${id}/issue`,{version:2,bank_transaction_id:bankTx});expect(queued.status,JSON.stringify(queued.json)).toBe(201);
  expect((await x.owner.client.req('POST',`/journals/${queued.json.journal.id}/post`,{})).status).toBe(200);
  return id;
 }
 async function approvedPolicy(x:X,o:Record<string,unknown>={}){
  const created=await x.clerk.client.req('POST','/payroll/deduction-policies',policyBody(o));expect(created.status,JSON.stringify(created.json)).toBe(201);
  const ok=await x.approver.client.req('POST',`/payroll/deduction-policies/${created.json.policy.id}/approve`,{row_version:created.json.policy.row_version});expect(ok.status,JSON.stringify(ok.json)).toBe(200);
  return ok.json.policy;
 }
 const planBody=(o:Record<string,unknown>={})=>({idempotency_key:randomUUID(),method:'fixed',fixed_amount:'60.00',first_month:'2026-03-01',agreement_date:'2026-03-10',agreement_reference:'Signed employee agreement EA-1',...o});
 async function approvedPlan(x:X,advance:string,o:Record<string,unknown>={}){
  const c=await x.clerk.client.req('POST',`/employee-salary-advances/${advance}/installment-plans`,planBody(o));expect(c.status,JSON.stringify(c.json)).toBe(201);
  const a=await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${c.json.plan.id}/approve`,{row_version:c.json.plan.row_version});expect(a.status,JSON.stringify(a.json)).toBe(200);
  return a.json;
 }
 const financial=async(co:string)=>(await h.q<{n:string}>(`SELECT ((SELECT count(*) FROM journal_entries WHERE company_id=$1)+(SELECT count(*) FROM payroll_employee_advance_recoveries WHERE company_id=$1)
   +(SELECT count(*) FROM bank_transaction_matches WHERE company_id=$1))::text n`,[co]))[0]!.n;
 const audits=async(co:string,prefix:string)=>(await h.q<{action:string}>("SELECT action FROM audit_log WHERE company_id=$1 AND action LIKE $2 ORDER BY created_at,id",[co,`${prefix}%`])).map(r=>r.action);

 it('manages deduction policy drafts, independent approval, immutability, retirement and capabilities',async()=>{
  const x=await fixture('pol-api');
  expect((await x.viewer.client.req('POST','/payroll/deduction-policies',policyBody())).status).toBe(403);
  expect((await x.clerk.client.req('POST','/payroll/deduction-policies',policyBody({effective_from:'2026-01-15'}))).json.code).toBe('PAYROLL_DEDUCTION_POLICY_INVALID');
  expect((await x.clerk.client.req('POST','/payroll/deduction-policies',policyBody({advance_recovery_max_pct:'100.01'}))).status).toBe(400);
  expect((await x.clerk.client.req('POST','/payroll/deduction-policies',{...policyBody(),extra:1})).status).toBe(400);
  const draft=(await x.clerk.client.req('POST','/payroll/deduction-policies',policyBody({total_deductions_max_pct:'50'}))).json.policy;
  expect(draft).toMatchObject({status:'draft',advance_recovery_max_pct:'10.00',total_deductions_max_pct:'50.00'});
  const edited=await x.clerk.client.req('PUT',`/payroll/deduction-policies/${draft.id}`,{...policyBody({advance_recovery_max_pct:'12.5'}),row_version:draft.row_version});
  expect(edited.status,JSON.stringify(edited.json)).toBe(200);expect(edited.json.policy.advance_recovery_max_pct).toBe('12.50');
  // Stale version is refused.
  expect((await x.clerk.client.req('PUT',`/payroll/deduction-policies/${draft.id}`,{...policyBody(),row_version:draft.row_version})).json.code).toBe('PAYROLL_DEDUCTION_POLICY_CONFLICT');
  expect((await x.clerk.client.req('POST',`/payroll/deduction-policies/${draft.id}/approve`,{row_version:edited.json.policy.row_version})).status).toBe(403); // missing approve capability
  // Full Access creator is not an independent approver.
  const own=(await x.owner.client.req('POST','/payroll/deduction-policies',policyBody({effective_from:'2026-02-01'}))).json.policy;
  const self=await x.owner.client.req('POST',`/payroll/deduction-policies/${own.id}/approve`,{row_version:own.row_version});
  expect([self.status,self.json.code]).toEqual([403,'PAYROLL_DEDUCTION_POLICY_SELF_APPROVAL']);
  const approved=await x.approver.client.req('POST',`/payroll/deduction-policies/${draft.id}/approve`,{row_version:edited.json.policy.row_version});
  expect(approved.status,JSON.stringify(approved.json)).toBe(200);expect(approved.json.policy).toMatchObject({status:'approved',approved_by:x.approver.id});
  expect((await x.clerk.client.req('PUT',`/payroll/deduction-policies/${draft.id}`,{...policyBody(),row_version:approved.json.policy.row_version})).json.code).toBe('PAYROLL_DEDUCTION_POLICY_IMMUTABLE');
  const dup=(await x.clerk.client.req('POST','/payroll/deduction-policies',policyBody())).json.policy;
  expect((await x.approver.client.req('POST',`/payroll/deduction-policies/${dup.id}/approve`,{row_version:dup.row_version})).json.code).toBe('PAYROLL_DEDUCTION_POLICY_EFFECTIVE_EXISTS');
  expect((await x.approver.client.req('POST',`/payroll/deduction-policies/${draft.id}/retire`,{row_version:approved.json.policy.row_version,reason:'short'})).status).toBe(400);
  const retired=await x.approver.client.req('POST',`/payroll/deduction-policies/${draft.id}/retire`,{row_version:approved.json.policy.row_version,reason:'Replaced by a newer approved version'});
  expect(retired.json.policy.status).toBe('retired');
  const list=await x.viewer.client.req('GET','/payroll/deduction-policies');
  expect(list.json.policies.map((p:any)=>p.status).sort()).toEqual(['draft','draft','retired']);
  // Company isolation.
  const other=await fixture('pol-api-other');
  expect((await other.viewer.client.req('GET',`/payroll/deduction-policies/${draft.id}`)).status).toBe(404);
  expect((await other.owner.client.req('POST',`/payroll/deduction-policies/${dup.id}/approve`,{row_version:dup.row_version})).status).toBe(404);
  expect(await audits(x.co,'payroll.deduction_policy.')).toEqual(['payroll.deduction_policy.create','payroll.deduction_policy.update','payroll.deduction_policy.create','payroll.deduction_policy.approve','payroll.deduction_policy.create','payroll.deduction_policy.retire']);
 });

 it('creates idempotent plans that need an issued advance, a policy, agreement evidence and an independent approver',async()=>{
  const x=await fixture('plan-api');const advance=await issueAdvance(x);
  const url=`/employee-salary-advances/${advance}/installment-plans`;
  expect((await x.clerk.client.req('POST',url,planBody())).json.code).toBe('ADVANCE_INSTALLMENT_POLICY_REQUIRED');
  await approvedPolicy(x);
  expect((await x.viewer.client.req('POST',url,planBody())).status).toBe(403);
  expect((await x.clerk.client.req('POST',url,planBody({percentage:'5'}))).status).toBe(400);
  expect((await x.clerk.client.req('POST',url,planBody({first_month:'2026-02-01'}))).json.code).toBe('ADVANCE_INSTALLMENT_FIRST_MONTH_BEFORE_ISSUE');
  expect((await x.clerk.client.req('POST',url,planBody({agreement_document_id:randomUUID()}))).json.code).toBe('ADVANCE_INSTALLMENT_AGREEMENT_DOCUMENT_NOT_FOUND');
  const key=randomUUID();
  const first=await x.clerk.client.req('POST',url,planBody({idempotency_key:key,agreement_date:null,agreement_reference:null}));expect(first.status,JSON.stringify(first.json)).toBe(201);
  const replay=await x.clerk.client.req('POST',url,planBody({idempotency_key:key,agreement_date:null,agreement_reference:null}));
  expect([replay.status,replay.json.replayed,replay.json.plan.id]).toEqual([200,true,first.json.plan.id]);
  expect((await x.clerk.client.req('POST',url,planBody({idempotency_key:key,fixed_amount:'70.00'}))).json.code).toBe('ADVANCE_INSTALLMENT_IDEMPOTENCY_CONFLICT');
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${first.json.plan.id}/approve`,{row_version:first.json.plan.row_version})).json.code).toBe('ADVANCE_INSTALLMENT_AGREEMENT_REQUIRED');
  // Creator cannot approve own plan (Full Access is not a bypass).
  const own=(await x.owner.client.req('POST',url,planBody())).json.plan;
  const self=await x.owner.client.req('POST',`/employee-salary-advance-installment-plans/${own.id}/approve`,{row_version:own.row_version});
  expect([self.status,self.json.code]).toEqual([403,'ADVANCE_INSTALLMENT_PLAN_SELF_APPROVAL']);
  // Percentage above the policy cap is approved with a warning (enforcement is PR-C).
  const pct=(await x.clerk.client.req('POST',url,planBody({method:'percentage',fixed_amount:undefined,percentage:'50'}))).json.plan;
  const ok=await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${pct.id}/approve`,{row_version:pct.row_version});
  expect(ok.status,JSON.stringify(ok.json)).toBe(200);expect(ok.json.warnings).toEqual(['ADVANCE_INSTALLMENT_EXCEEDS_POLICY_CAP']);
  expect((await x.clerk.client.req('POST',url,planBody())).json.code).toBe('ADVANCE_INSTALLMENT_PLAN_ACTIVE_EXISTS');
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${own.id}/approve`,{row_version:own.row_version})).json.code).toBe('ADVANCE_INSTALLMENT_PLAN_ACTIVE_EXISTS');
  const other=await fixture('plan-api-other');
  expect((await other.owner.client.req('GET',`/employee-salary-advance-installment-plans/${pct.id}`)).status).toBe(404);
  expect((await other.owner.client.req('GET',`${url}`)).status).toBe(404);
  const view=await x.viewer.client.req('GET',url);
  expect(view.json.plans.map((p:any)=>p.status).sort()).toEqual(['approved','draft','draft']);expect(view.json.outstanding_amount).toBe('250.00');
 });

 it('serializes concurrent approvals so only one plan version becomes approved',async()=>{
  const x=await fixture('plan-race');const advance=await issueAdvance(x);await approvedPolicy(x);
  const p=(await x.clerk.client.req('POST',`/employee-salary-advances/${advance}/installment-plans`,planBody())).json.plan;
  const q=(await x.clerk.client.req('POST',`/employee-salary-advances/${advance}/installment-plans`,planBody({fixed_amount:'50.00'}))).json.plan;
  const results=await Promise.all([p,q,p].map(plan=>x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${plan.id}/approve`,{row_version:plan.row_version})));
  expect(results.filter(r=>r.status===200)).toHaveLength(1);
  for(const r of results.filter(r=>r.status!==200)) expect(r.status).toBe(409);
  expect(await h.count("SELECT count(*)::text n FROM employee_advance_installment_plans WHERE company_id=$1 AND status='approved'",[x.co])).toBe(1);
 });

 it('schedules, defers and reschedules as intent only, guarding selected and reserved payroll recoveries',async()=>{
  const x=await fixture('sched-api');const advance=await issueAdvance(x);await approvedPolicy(x);
  const marchDraft=await makeDraft(x,'2026-03-01');
  const plan=(await approvedPlan(x,advance)).plan;
  const before=await financial(x.co);
  const P=`/employee-salary-advance-installment-plans/${plan.id}`;
  expect((await x.clerk.client.req('POST',`${P}/schedule`,{through_month:'2031-03-01'})).json.code).toBe('ADVANCE_INSTALLMENT_SCHEDULE_RANGE_INVALID');
  const s=await x.clerk.client.req('POST',`${P}/schedule`,{through_month:'2026-07-01'});
  expect(s.status,JSON.stringify(s.json)).toBe(200);
  expect(s.json).toMatchObject({created_months:['2026-03-01','2026-04-01','2026-05-01','2026-06-01','2026-07-01'],outstanding_amount:'250.00',estimated_due_months_for_fixed:5});
  expect(s.json.installments.every((i:any)=>i.status==='due'&&i.agreed_amount==='60.00'&&i.proposed_amount===null)).toBe(true);
  const again=await x.clerk.client.req('POST',`${P}/schedule`,{through_month:'2026-08-01'});
  expect(again.json.created_months).toEqual(['2026-08-01']);expect(again.json.skipped_existing_months).toHaveLength(5);
  // Defer April, idempotently; deferral needs a reason and does not double May.
  expect((await x.clerk.client.req('POST',`${P}/installments/defer`,{due_month:'2026-04-01',reason:'short'})).status).toBe(400);
  const d=await x.clerk.client.req('POST',`${P}/installments/defer`,{due_month:'2026-04-01',reason:'Employee requested a hardship deferral'});
  expect(d.status,JSON.stringify(d.json)).toBe(200);expect(d.json.installment.status).toBe('deferred');
  expect((await x.clerk.client.req('POST',`${P}/installments/defer`,{due_month:'2026-04-01',reason:'Employee requested a hardship deferral'})).json.replayed).toBe(true);
  expect((await h.q<{a:string}>("SELECT agreed_amount::text a FROM employee_advance_installments WHERE company_id=$1 AND due_month='2026-05-01'",[x.co]))[0]!.a).toBe('60.00');
  expect(await financial(x.co)).toBe(before);
  // A selected payroll recovery on March blocks deferral and rescheduling.
  const march=(await h.q<{id:string}>("SELECT id FROM employee_advance_installments WHERE company_id=$1 AND due_month='2026-03-01'",[x.co]))[0]!.id;
  await h.q("INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,installment_id,origin) VALUES($1,$2,$3,$4,'5.00','selected',$5,$6,'manual')",[x.co,marchDraft,x.employee,advance,x.editor.id,march]);
  expect((await x.clerk.client.req('POST',`${P}/installments/defer`,{due_month:'2026-03-01',reason:'Employee requested a hardship deferral'})).json.code).toBe('ADVANCE_INSTALLMENT_RECOVERY_SELECTED');
  const next=(await x.clerk.client.req('POST',`/employee-salary-advances/${advance}/installment-plans`,planBody({fixed_amount:'40.00',first_month:'2026-05-01',supersedes_plan_id:plan.id}))).json.plan;
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${next.id}/approve`,{row_version:next.row_version})).json.code).toBe('ADVANCE_INSTALLMENT_RECOVERY_ACTIVE');
  expect((await x.approver.client.req('POST',`${P}/cancel`,{row_version:plan.row_version,reason:'Employee left the company early'})).json.code).toBe('ADVANCE_INSTALLMENT_RECOVERY_ACTIVE');
  // Release through the existing recovery lifecycle, then reschedule atomically.
  await h.q("UPDATE payroll_employee_advance_recoveries SET status='released',ended_at=clock_timestamp(),end_reason='selection_replaced' WHERE installment_id=$1",[march]);
  const r=await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${next.id}/approve`,{row_version:next.row_version});
  expect(r.status,JSON.stringify(r.json)).toBe(200);
  expect(r.json.superseded_plan.status).toBe('superseded');expect(r.json.moved_months).toEqual(['2026-05-01','2026-06-01','2026-07-01','2026-08-01']);
  const rows=await h.q<{due_month:string;plan_id:string;agreed:string;status:string}>("SELECT due_month::text,plan_id,agreed_amount::text agreed,status FROM employee_advance_installments WHERE company_id=$1 ORDER BY due_month",[x.co]);
  expect(rows.map(i=>[i.due_month,i.plan_id===next.id?'new':'old',i.agreed,i.status])).toEqual([
   ['2026-03-01','old','60.00','due'],['2026-04-01','old','60.00','deferred'],['2026-05-01','new','40.00','due'],['2026-06-01','new','40.00','due'],['2026-07-01','new','40.00','due'],['2026-08-01','new','40.00','due']]);
  // Old plan is no longer schedulable; the posted/released recovery history is untouched.
  expect((await x.clerk.client.req('POST',`${P}/schedule`,{through_month:'2026-09-01'})).json.code).toBe('ADVANCE_INSTALLMENT_PLAN_NOT_APPROVED');
  expect(await h.count("SELECT count(*)::text n FROM payroll_employee_advance_recoveries WHERE company_id=$1 AND status='released'",[x.co])).toBe(1);
  expect(await h.count("SELECT count(*)::text n FROM journal_entries WHERE company_id=$1 AND source_type='payroll'",[x.co])).toBe(0);
  // Cancelling an approved plan needs the approve capability.
  const latest=(await x.viewer.client.req('GET',`/employee-salary-advance-installment-plans/${next.id}`)).json.plan;
  expect((await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${next.id}/cancel`,{row_version:latest.row_version,reason:'Employee left the company early'})).json.code).toBe('ADVANCE_INSTALLMENT_CANCEL_REQUIRES_APPROVER');
  const cancelled=await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${next.id}/cancel`,{row_version:latest.row_version,reason:'Employee left the company early'});
  expect(cancelled.json.plan.status).toBe('cancelled');
  expect(await audits(x.co,'employee_salary_advance.installment')).toEqual(expect.arrayContaining(['employee_salary_advance.installment_plan.create','employee_salary_advance.installment_plan.approve','employee_salary_advance.installment.schedule','employee_salary_advance.installment.defer','employee_salary_advance.installment_plan.supersede','employee_salary_advance.installment_plan.cancel']));
 });

 it('refuses deferral once payroll for the month left draft',async()=>{
  const x=await fixture('defer-frozen');const advance=await issueAdvance(x);await approvedPolicy(x);
  const plan=(await approvedPlan(x,advance,{first_month:'2026-04-01'})).plan;
  const april=await makeDraft(x,'2026-04-01');
  const canceller=await h.user('defer-frozen-cancel');await h.member(x.co,canceller.id,['payroll.view','payroll.edit']);await canceller.client.login();
  expect((await canceller.client.req('POST',`/payroll/drafts/${april}/lifecycle`,{action:'cancel',reason:'Draft created for the wrong month'})).status).toBe(200);
  const res=await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${plan.id}/installments/defer`,{due_month:'2026-04-01',reason:'Employee requested a hardship deferral'});
  expect(res.json.code).toBe('ADVANCE_INSTALLMENT_FROZEN');
  const s=await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${plan.id}/schedule`,{through_month:'2026-05-01'});
  expect([s.json.created_months,s.json.skipped_locked_months]).toEqual([['2026-05-01'],['2026-04-01']]);
 });
 it('lets a replacement plan adopt unused months of a cancelled or superseded plan, keeping frozen and recovered history',async()=>{
  const x=await fixture('adopt-api');const advance=await issueAdvance(x);await approvedPolicy(x);
  const marchDraft=await makeDraft(x,'2026-03-01');
  const old=(await approvedPlan(x,advance)).plan;
  expect((await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/schedule`,{through_month:'2026-06-01'})).json.created_months).toHaveLength(4);
  await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/installments/defer`,{due_month:'2026-05-01',reason:'Employee requested a hardship deferral'});
  // April: payroll month cancelled, so it is frozen and stays with the cancelled plan.
  const id=async(m:string)=>(await h.q<{id:string}>('SELECT id FROM employee_advance_installments WHERE company_id=$1 AND due_month=$2',[x.co,m]))[0]!.id;
  const aprilDraft=await makeDraft(x,'2026-04-01');
  const canceller=await h.user('adopt-cancel');await h.member(x.co,canceller.id,['payroll.view','payroll.edit']);await canceller.client.login();
  expect((await canceller.client.req('POST',`/payroll/drafts/${aprilDraft}/lifecycle`,{action:'cancel',reason:'Draft created for the wrong month'})).status).toBe(200);
  const latest=(await x.viewer.client.req('GET',`/employee-salary-advance-installment-plans/${old.id}`)).json.plan;
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/cancel`,{row_version:latest.row_version,reason:'Terms renegotiated with the employee'})).json.plan.status).toBe('cancelled');
  // Replacement without supersedes_plan_id.
  const repl=(await approvedPlan(x,advance,{fixed_amount:'45.00'})).plan;
  const s=await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${repl.id}/schedule`,{through_month:'2026-07-01',acknowledge_deferred_reset_months:['2026-05-01']});
  expect(s.status,JSON.stringify(s.json)).toBe(200);
  expect(s.json).toMatchObject({created_months:['2026-07-01'],adopted_months:['2026-03-01','2026-05-01','2026-06-01'],skipped_locked_months:['2026-04-01']});
  const rows=await h.q<{m:string;p:string;s:string;a:string;r:string|null}>('SELECT due_month::text m,plan_id p,status s,agreed_amount::text a,reason r FROM employee_advance_installments WHERE company_id=$1 ORDER BY due_month',[x.co]);
  expect(rows.map(r=>[r.m,r.p===repl.id?'new':'old',r.s,r.a,r.r])).toEqual([
   ['2026-03-01','new','due','45.00',null],['2026-04-01','old','due','60.00',null],['2026-05-01','new','due','45.00',null],['2026-06-01','new','due','45.00',null],['2026-07-01','new','due','45.00',null]]);
  // Adopted month is now eligible for recovery under the replacement plan; repeat schedule is a no-op.
  await h.q("INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,installment_id,origin) VALUES($1,$2,$3,$4,'5.00','selected',$5,$6,'manual')",[x.co,marchDraft,x.employee,advance,x.editor.id,await id('2026-03-01')]);
  const again=await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${repl.id}/schedule`,{through_month:'2026-07-01'});
  expect([again.json.created_months,again.json.adopted_months]).toEqual([[],[]]);
  expect(await h.count('SELECT count(*)::text n FROM employee_advance_installments WHERE company_id=$1',[x.co])).toBe(5);
 });

 it('adopts a superseded plan month that payroll released back to editable, but not months before the new first month',async()=>{
  const x=await fixture('adopt-sup');const advance=await issueAdvance(x);await approvedPolicy(x);
  const old=(await approvedPlan(x,advance)).plan;
  await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/schedule`,{through_month:'2026-06-01'});
  // May payroll approved through the real flow: May is frozen while the reschedule is approved.
  const may=await makeDraft(x,'2026-05-01');
  const payApprover=await h.user('adopt-sup-pay');await h.member(x.co,payApprover.id,['payroll.view','payroll.approve']);await payApprover.client.login();
  const reopener=await h.user('adopt-sup-reopen');await h.member(x.co,reopener.id,['payroll.view','payroll.approve','payroll.edit']);await reopener.client.login();
  // PR-C: saving the May line proposed the installment automatically; this scenario needs May
  // approved without a recovery, so the proposal is explicitly released first.
  const rel=await x.editor.client.req('PUT',`/payroll/drafts/${may}/employees/${x.employee}/advance-recoveries`,{version:1,recoveries:[],confirm_replace_proposals:true});expect(rel.status,JSON.stringify(rel.json)).toBe(200);
  const v=(await h.q<{version:number}>('SELECT version FROM payroll_drafts WHERE id=$1',[may]))[0]!.version;
  const ap=await payApprover.client.req('POST',`/payroll/drafts/${may}/approve`,{version:v});expect(ap.status,JSON.stringify(ap.json)).toBe(200);
  const next=(await approvedPlan(x,advance,{fixed_amount:'40.00',first_month:'2026-04-01',supersedes_plan_id:old.id})).plan;
  expect((await h.q<{p:string}>("SELECT plan_id p FROM employee_advance_installments WHERE company_id=$1 AND due_month='2026-05-01'",[x.co]))[0]!.p).toBe(old.id);
  const frozenSchedule=await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${next.id}/schedule`,{through_month:'2026-06-01'});
  expect([frozenSchedule.json.adopted_months,frozenSchedule.json.skipped_locked_months]).toEqual([[],['2026-05-01']]);
  // Payroll returned to draft: May is unused again and the approved plan adopts it.
  expect((await reopener.client.req('POST',`/payroll/drafts/${may}/lifecycle`,{action:'return_to_draft',reason:'Correct the May payroll figures'})).status).toBe(200);
  const s=await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${next.id}/schedule`,{through_month:'2026-06-01'});
  expect(s.status,JSON.stringify(s.json)).toBe(200);expect(s.json.adopted_months).toEqual(['2026-05-01']);
  const rows=await h.q<{m:string;p:string}>('SELECT due_month::text m,plan_id p FROM employee_advance_installments WHERE company_id=$1 ORDER BY due_month',[x.co]);
  expect(rows.map(r=>[r.m,r.p===next.id?'new':'old'])).toEqual([['2026-03-01','old'],['2026-04-01','new'],['2026-05-01','new'],['2026-06-01','new']]);
 });

 // ── Server-side acknowledgment of deferred-month resets ──
 const SCHED=(id:string)=>`/employee-salary-advance-installment-plans/${id}/schedule`;
 /** Old plan scheduled through June with May deferred, then cancelled; a fresh approved plan is returned. */
 async function endedPlanWithDeferredMay(x:X,advance:string){
  const old=(await approvedPlan(x,advance)).plan;
  expect((await x.clerk.client.req('POST',SCHED(old.id),{through_month:'2026-06-01'})).status).toBe(200);
  expect((await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/installments/defer`,{due_month:'2026-05-01',reason:'Employee requested a hardship deferral'})).status).toBe(200);
  const cur=(await x.viewer.client.req('GET',`/employee-salary-advance-installment-plans/${old.id}`)).json.plan;
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/cancel`,{row_version:cur.row_version,reason:'Terms renegotiated with the employee'})).status).toBe(200);
  return (await approvedPlan(x,advance,{fixed_amount:'45.00'})).plan;
 }
 const snapshot=(x:X)=>h.q<Record<string,unknown>>('SELECT id,plan_id,due_month::text m,status,reason,agreed_amount::text a,xmin::text v FROM employee_advance_installments WHERE company_id=$1 ORDER BY due_month',[x.co]);
 const auditCount=(x:X)=>h.count("SELECT count(*)::text n FROM audit_log WHERE company_id=$1 AND action='employee_salary_advance.installment.schedule'",[x.co]);
 const stateOf=async(x:X)=>JSON.stringify([await snapshot(x),await auditCount(x)]);

 it('rejects a schedule that would reset a deferred month without acknowledgment (409, zero changes), then resets it with a separate acknowledged request',async()=>{
  const x=await fixture('ack-reset');const advance=await issueAdvance(x);await approvedPolicy(x);
  const repl=await endedPlanWithDeferredMay(x,advance);
  const before=await stateOf(x);
  const rejected=await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01'});
  expect(rejected.status,JSON.stringify(rejected.json)).toBe(409);
  expect(rejected.json).toMatchObject({code:'ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET',reset_deferred_months:['2026-05-01']});
  // Empty, wrong-month and malformed acknowledgments are no acknowledgment at all.
  expect((await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:[]})).json.code).toBe('ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET');
  expect((await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:['2026-06-01']})).json.code).toBe('ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET');
  expect((await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:'2026-05-01'})).status).toBe(400);
  expect((await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:['2026-05-15']})).status).toBe(400);
  expect(await stateOf(x)).toBe(before);
  expect((await h.q<{status:string}>("SELECT status FROM employee_advance_installments WHERE company_id=$1 AND due_month='2026-05-01'",[x.co]))[0]!.status).toBe('deferred');
  // A separate, acknowledged request (not a replay of the rejected one) performs the reset.
  const ok=await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:['2026-05-01']});
  expect(ok.status,JSON.stringify(ok.json)).toBe(200);
  expect(ok.json).toMatchObject({reset_deferred_months:['2026-05-01'],warnings:['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET']});
  const may=(await snapshot(x)).find(r=>r.m==='2026-05-01')!;
  expect([may['status'],may['plan_id'],may['a']]).toEqual(['due',repl.id,'45.00']);
  expect(await auditCount(x)).toBe(2);
 });

 it('schedules without acknowledgment when no deferred month will be reset',async()=>{
  const x=await fixture('ack-none');const advance=await issueAdvance(x);await approvedPolicy(x);
  const plan=(await approvedPlan(x,advance)).plan;
  const s=await x.clerk.client.req('POST',SCHED(plan.id),{through_month:'2026-05-01'});
  expect(s.status,JSON.stringify(s.json)).toBe(200);expect(s.json).toMatchObject({created_months:['2026-03-01','2026-04-01','2026-05-01'],reset_deferred_months:[],warnings:[]});
  // A deferred month of the CURRENT approved plan is kept, not reset, so it needs no acknowledgment either.
  await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${plan.id}/installments/defer`,{due_month:'2026-04-01',reason:'Employee requested a hardship deferral'});
  const again=await x.clerk.client.req('POST',SCHED(plan.id),{through_month:'2026-06-01'});
  expect(again.status,JSON.stringify(again.json)).toBe(200);expect(again.json.created_months).toEqual(['2026-06-01']);
  expect((await snapshot(x)).find(r=>r.m==='2026-04-01')!['status']).toBe('deferred');
 });

 it('enforces the acknowledgment against the locked state, not the earlier preview (concurrent change cannot bypass it)',async()=>{
  const x=await fixture('ack-race');const advance=await issueAdvance(x);await approvedPolicy(x);
  const old=(await approvedPlan(x,advance)).plan;
  await x.clerk.client.req('POST',SCHED(old.id),{through_month:'2026-06-01'});
  // May payroll approved through the real flow, so May is frozen; then May is deferred? No: defer May first, payroll freezes it afterwards.
  await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/installments/defer`,{due_month:'2026-05-01',reason:'Employee requested a hardship deferral'});
  const may=await makeDraft(x,'2026-05-01');
  const payApprover=await h.user('ack-race-pay');await h.member(x.co,payApprover.id,['payroll.view','payroll.approve']);await payApprover.client.login();
  const reopener=await h.user('ack-race-reopen');await h.member(x.co,reopener.id,['payroll.view','payroll.approve','payroll.edit']);await reopener.client.login();
  const v=(await h.q<{version:number}>('SELECT version FROM payroll_drafts WHERE id=$1',[may]))[0]!.version;
  expect((await payApprover.client.req('POST',`/payroll/drafts/${may}/approve`,{version:v})).status).toBe(200);
  const cur=(await x.viewer.client.req('GET',`/employee-salary-advance-installment-plans/${old.id}`)).json.plan;
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/cancel`,{row_version:cur.row_version,reason:'Terms renegotiated with the employee'})).status).toBe(200);
  const repl=(await approvedPlan(x,advance,{fixed_amount:'45.00'})).plan;
  // Preview while May payroll is approved (frozen): nothing would be reset, so a UI would send no acknowledgment.
  const preview=await x.clerk.client.req('GET',`${SCHED(repl.id).replace('/schedule','')}/schedule-preview?through_month=2026-07-01`);
  expect(preview.json.reset_deferred_months).toEqual([]);
  const before=await stateOf(x);
  // A concurrent transaction holds the installment locks; the schedule request queues behind them.
  const holder=await h.db.connect();
  try{
   await holder.query('BEGIN');
   await holder.query('SELECT 1 FROM employee_advance_installments WHERE company_id=$1 AND advance_id=$2 FOR UPDATE',[x.co,advance]);
   let settled=false;
   const pending=x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01'}).then(r=>{settled=true;return r;});
   await new Promise(r=>setTimeout(r,500));
   expect(settled,'the schedule request must still be waiting on the lock').toBe(false);
   // While it waits, payroll for May returns to draft, which makes the deferred May month resettable.
   await holder.query("UPDATE payroll_drafts SET status='draft',approved_by=NULL,approved_at=NULL WHERE id=$1",[may]);
   await holder.query('COMMIT');
   const res=await pending;
   expect(res.status,JSON.stringify(res.json)).toBe(409);
   expect(res.json).toMatchObject({code:'ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET',reset_deferred_months:['2026-05-01']});
  }finally{await holder.query('ROLLBACK').catch(()=>undefined);holder.release();}
  expect(await stateOf(x)).toBe(before);
  expect((await snapshot(x)).find(r=>r.m==='2026-05-01')!['status']).toBe('deferred');
  // Only an acknowledgment that names the month now at risk succeeds.
  const ok=await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:['2026-05-01']});
  expect(ok.status,JSON.stringify(ok.json)).toBe(200);expect(ok.json.reset_deferred_months).toEqual(['2026-05-01']);
 });

 it('keeps frozen-month and company-isolation protections when an acknowledgment is supplied',async()=>{
  const x=await fixture('ack-guard');const advance=await issueAdvance(x);await approvedPolicy(x);
  const old=(await approvedPlan(x,advance)).plan;
  expect((await x.clerk.client.req('POST',SCHED(old.id),{through_month:'2026-06-01'})).status).toBe(200);
  for(const m of ['2026-05-01','2026-06-01']) expect((await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/installments/defer`,{due_month:m,reason:'Employee requested a hardship deferral'})).status).toBe(200);
  // June payroll is approved (frozen through the real flow): its deferred month must stay untouched even if acknowledged.
  const june=await makeDraft(x,'2026-06-01');
  const payApprover=await h.user('ack-guard-pay');await h.member(x.co,payApprover.id,['payroll.view','payroll.approve']);await payApprover.client.login();
  const jv=(await h.q<{version:number}>('SELECT version FROM payroll_drafts WHERE id=$1',[june]))[0]!.version;
  expect((await payApprover.client.req('POST',`/payroll/drafts/${june}/approve`,{version:jv})).status).toBe(200);
  const cur=(await x.viewer.client.req('GET',`/employee-salary-advance-installment-plans/${old.id}`)).json.plan;
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/cancel`,{row_version:cur.row_version,reason:'Terms renegotiated with the employee'})).status).toBe(200);
  const repl=(await approvedPlan(x,advance,{fixed_amount:'45.00'})).plan;
  const guarded=await x.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:['2026-05-01','2026-06-01']});
  expect(guarded.status,JSON.stringify(guarded.json)).toBe(200);
  expect([guarded.json.reset_deferred_months,guarded.json.skipped_locked_months]).toEqual([['2026-05-01'],['2026-06-01']]);
  const rows=await snapshot(x);
  expect([rows.find(r=>r['m']==='2026-05-01')!['plan_id'],rows.find(r=>r['m']==='2026-05-01')!['status']]).toEqual([repl.id,'due']);
  expect([rows.find(r=>r['m']==='2026-06-01')!['plan_id'],rows.find(r=>r['m']==='2026-06-01')!['status']]).toEqual([old.id,'deferred']);
  // Another company cannot schedule (or acknowledge) this plan.
  const other=await fixture('ack-guard-other');
  const cross=await other.clerk.client.req('POST',SCHED(repl.id),{through_month:'2026-07-01',acknowledge_deferred_reset_months:['2026-05-01']});
  expect(cross.status).toBe(404);
  expect(cross.json.reset_deferred_months).toBeUndefined();
 });

 it('edits a draft plan in place with optimistic locking, and refuses approved plans, viewers and other companies',async()=>{
  const x=await fixture('edit-draft');const advance=await issueAdvance(x);await approvedPolicy(x);
  const url=`/employee-salary-advances/${advance}/installment-plans`;
  const draft=(await x.clerk.client.req('POST',url,planBody({fixed_amount:'60.00'}))).json.plan;
  const P=`/employee-salary-advance-installment-plans/${draft.id}`;
  const patch={row_version:draft.row_version,method:'fixed',fixed_amount:'75.00',first_month:'2026-04-01',agreement_date:'2026-03-12',agreement_reference:'EA-2'};
  expect((await x.viewer.client.req('PATCH',P,patch)).status).toBe(403);
  expect((await x.clerk.client.req('PATCH',P,{...patch,fixed_amount:'0'})).status).toBe(400);
  expect((await x.clerk.client.req('PATCH',P,{...patch,first_month:'2026-02-01'})).json.code).toBe('ADVANCE_INSTALLMENT_FIRST_MONTH_BEFORE_ISSUE');
  const before=await financial(x.co);
  const ok=await x.clerk.client.req('PATCH',P,patch);expect(ok.status,JSON.stringify(ok.json)).toBe(200);
  expect([ok.json.plan.status,ok.json.plan.fixed_amount,ok.json.plan.first_month,ok.json.plan.id]).toEqual(['draft','75.00','2026-04-01',draft.id]);
  expect(await financial(x.co)).toBe(before);
  // the old row_version is stale now
  expect((await x.clerk.client.req('PATCH',P,patch)).json.code).toBe('ADVANCE_INSTALLMENT_PLAN_CONFLICT');
  expect(await audits(x.co,'employee_salary_advance.installment_plan.update_draft')).toEqual(['employee_salary_advance.installment_plan.update_draft']);
  const other=await fixture('edit-draft-other');
  expect((await other.owner.client.req('PATCH',P,{...patch,row_version:ok.json.plan.row_version})).status).toBe(404);
  // approved plans are changed by rescheduling, never by editing
  const approved=await x.approver.client.req('POST',`${P}/approve`,{row_version:ok.json.plan.row_version});expect(approved.status,JSON.stringify(approved.json)).toBe(200);
  expect((await x.clerk.client.req('PATCH',P,{...patch,row_version:approved.json.plan.row_version})).json.code).toBe('ADVANCE_INSTALLMENT_PLAN_CONFLICT');
 });

 it('shows the payroll recovery state of each installment and refuses to defer a month already recovered',async()=>{
  const x=await fixture('recovery-state');const advance=await issueAdvance(x);await approvedPolicy(x);
  const marchDraft=await makeDraft(x,'2026-03-01');
  const plan=(await approvedPlan(x,advance)).plan;
  const P=`/employee-salary-advance-installment-plans/${plan.id}`;
  await x.clerk.client.req('POST',`${P}/schedule`,{through_month:'2026-05-01'});
  const march=(await h.q<{id:string}>("SELECT id FROM employee_advance_installments WHERE company_id=$1 AND due_month='2026-03-01'",[x.co]))[0]!.id;
  await h.q("INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,installment_id,origin) VALUES($1,$2,$3,$4,'60.00','selected',$5,$6,'manual')",[x.co,marchDraft,x.employee,advance,x.editor.id,march]);
  const list=(await x.viewer.client.req('GET',`/employee-salary-advances/${advance}/installment-plans`)).json.installments as Array<{due_month:string;recovery_status:string|null;recovery_amount:string|null}>;
  expect(list.map(i=>[i.due_month,i.recovery_status,i.recovery_amount])).toEqual([['2026-03-01','selected','60.00'],['2026-04-01',null,null],['2026-05-01',null,null]]);
 });

 it('rejects deferring an installment whose recovery was already posted, and leaves it unchanged',async()=>{
  const x=await fixture('defer-posted');const advance=await issueAdvance(x);await approvedPolicy(x);
  const marchDraft=await makeDraft(x,'2026-03-01');
  const plan=(await approvedPlan(x,advance)).plan;
  const P=`/employee-salary-advance-installment-plans/${plan.id}`;
  await x.clerk.client.req('POST',`${P}/schedule`,{through_month:'2026-05-01'});
  const march=(await h.q<{id:string}>("SELECT id FROM employee_advance_installments WHERE company_id=$1 AND due_month='2026-03-01'",[x.co]))[0]!.id;
  const jl=(await h.q<{jid:string;lid:string}>("SELECT l.journal_entry_id jid,l.id lid FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND j.status='posted' LIMIT 1",[x.co]))[0]!;
  // Fixture only: a posted recovery normally needs the full payroll posting flow, so insert it with user triggers off for this statement.
  const c=await (await import('../src/db/pool')).default!.connect();
  try{
   await c.query('ALTER TABLE payroll_employee_advance_recoveries DISABLE TRIGGER USER');
   await c.query("INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,installment_id,origin,journal_entry_id,journal_line_id) VALUES($1,$2,$3,$4,'60.00','posted',$5,$6,'manual',$7,$8)",[x.co,marchDraft,x.employee,advance,x.editor.id,march,jl.jid,jl.lid]);
  }finally{await c.query('ALTER TABLE payroll_employee_advance_recoveries ENABLE TRIGGER USER');c.release();}
  const before=await financial(x.co);
  const res=await x.clerk.client.req('POST',`${P}/installments/defer`,{due_month:'2026-03-01',reason:'Employee requested a hardship deferral'});
  expect([res.status,res.json.code]).toEqual([409,'ADVANCE_INSTALLMENT_ALREADY_RECOVERED']);
  expect((await h.q<{status:string}>("SELECT status FROM employee_advance_installments WHERE id=$1",[march]))[0]!.status).toBe('due');
  expect(await financial(x.co)).toBe(before);
  const list=(await x.viewer.client.req('GET',`/employee-salary-advances/${advance}/installment-plans`)).json.installments as Array<{due_month:string;recovery_status:string|null}>;
  expect(list.find(i=>i.due_month==='2026-03-01')!.recovery_status).toBe('posted');
  // other months stay deferrable
  expect((await x.clerk.client.req('POST',`${P}/installments/defer`,{due_month:'2026-04-01',reason:'Employee requested a hardship deferral'})).status).toBe(200);
 });
});
