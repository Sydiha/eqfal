import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// ADVANCE-PLAN-01 / PR-C: installment proposals inside monthly payroll, over real HTTP + PostgreSQL.
const db = process.env['DATABASE_URL'] ? describe : describe.skip;
const keys = ['earnings_expense','employer_contribution_expense','net_payroll_liability','employee_deduction_liability','employer_contribution_liability'];
// Base for basic_plus_fixed_allowances = 4,000 + 1,000 = 5,000.00 (design examples).
const lineBody = (o:Record<string,string>={})=>({salary:'4000.00',housing_allowance:'1000.00',transportation_allowance:'0.00',other_allowance:'0.00',bonus:'0.00',overtime:'0.00',deductions:'0.00',employer_contributions:'0.00',...o});

db('advance installment payroll integration (PostgreSQL)',()=>{
 let h:Awaited<ReturnType<typeof startHarness>>;
 beforeAll(async()=>{h=await startHarness();}); afterAll(()=>h.close());

 async function fixture(label:string){
  const owner=await h.user(`${label}-owner`),clerk=await h.user(`${label}-clerk`),approver=await h.user(`${label}-approver`),editor=await h.user(`${label}-editor`),
   payApprover=await h.user(`${label}-pay`),reviewerApprover=await h.user(`${label}-rev`),poster=await h.user(`${label}-poster`),lineOnly=await h.user(`${label}-line`);
  const co=await h.company(label,owner.id);
  await h.member(co,clerk.id,['payroll.view','employee.view','employee_salary_advance.view','payroll.deduction_policy.manage','employee_salary_advance.installment.manage']);
  await h.member(co,approver.id,['payroll.view','employee.view','employee_salary_advance.view','employee_salary_advance.approve','payroll.deduction_policy.approve','employee_salary_advance.installment.approve','employee_salary_advance.installment.manage']);
  await h.member(co,editor.id,['payroll.view','payroll.edit','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']);
  await h.member(co,payApprover.id,['payroll.view','payroll.approve']);
  await h.member(co,reviewerApprover.id,['payroll.view','payroll.edit','payroll.approve','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']);
  await h.member(co,poster.id,['payroll.view','payroll.accounting.post','accounting.view','employee.view']);
  await h.member(co,lineOnly.id,['payroll.view','payroll.edit']);
  for(const u of [owner,clerk,approver,editor,payApprover,reviewerApprover,poster,lineOnly]) await u.client.login();
  await h.fiscalYear(co,'FY2026','2026-01-01','2026-12-31');
  const employee=(await h.q<{id:string}>("INSERT INTO employees(company_id,employee_number,display_name,created_by) VALUES($1,'E1','Employee',$2) RETURNING id",[co,owner.id]))[0]!.id;
  const accounts:string[]=[];for(let i=0;i<5;i++) accounts.push(await h.account(co,`A${i}`,i<2?'expense':'liability',i<2?'operating_expense':'current_liability'));
  for(let i=0;i<5;i++) await h.q('INSERT INTO payroll_account_mappings(company_id,mapping_key,account_id,created_by,updated_by) VALUES($1,$2,$3,$4,$4)',[co,keys[i],accounts[i],owner.id]);
  return {owner,clerk,approver,editor,payApprover,reviewerApprover,poster,lineOnly,co,employee};
 }
 type X=Awaited<ReturnType<typeof fixture>>;
 async function issueAdvance(x:X,amount:string,issueDate:string){
  const tag=randomUUID().slice(0,8);
  const receivable=await h.account(x.co,`AR-${tag}`,'asset','current_asset'),bankGl=await h.account(x.co,`BK-${tag}`,'asset','current_asset');
  await h.q("INSERT INTO employee_salary_advance_account_mappings(company_id,account_id,updated_by) VALUES($1,$2,$3) ON CONFLICT(company_id) DO NOTHING",[x.co,receivable,x.owner.id]);
  const bank=(await h.q<{id:string}>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,$2,'SAR',$3) RETURNING id",[x.co,`Advance ${tag}`,x.owner.id]))[0]!.id;
  await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1",[bankGl]);
  await h.q("INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,'2026-01-01',$4)",[x.co,bank,bankGl,x.owner.id]);
  const bankTx=(await h.q<{id:string}>(`INSERT INTO bank_transactions(company_id,bank_account_id,transaction_date,amount,currency_code,description,bank_reference,fingerprint,fingerprint_strength,source_kind,manual_category,created_by_user_id)
    VALUES($1,$2,$3,$4,'SAR','Salary advance funding',$5,$6,'strong','manual','other',$7) RETURNING id`,[x.co,bank,issueDate,`-${amount}`,`pc-${randomUUID()}`,randomUUID().replaceAll('-',''),x.owner.id]))[0]!.id;
  const created=await x.owner.client.req('POST','/employee-salary-advances',{employee_id:x.employee,amount,issue_date:issueDate,description:'PR-C payroll test'});expect(created.status,JSON.stringify(created.json)).toBe(201);
  const id=created.json.advance.id as string;
  expect((await x.approver.client.req('POST',`/employee-salary-advances/${id}/approve`,{version:1})).status).toBe(200);
  const queued=await x.owner.client.req('POST',`/employee-salary-advances/${id}/issue`,{version:2,bank_transaction_id:bankTx});expect(queued.status,JSON.stringify(queued.json)).toBe(201);
  expect((await x.owner.client.req('POST',`/journals/${queued.json.journal.id}/post`,{})).status).toBe(200);
  return id;
 }
 async function approvedPolicy(x:X,o:Record<string,unknown>={}){
  const created=await x.clerk.client.req('POST','/payroll/deduction-policies',{jurisdiction_code:'SA',wage_base:'basic_plus_fixed_allowances',advance_recovery_max_pct:'10.00',effective_from:'2026-01-01',legal_basis_reference:'Owner-entered reference, not system verified',...o});
  expect(created.status,JSON.stringify(created.json)).toBe(201);
  const ok=await x.approver.client.req('POST',`/payroll/deduction-policies/${created.json.policy.id}/approve`,{row_version:created.json.policy.row_version});expect(ok.status,JSON.stringify(ok.json)).toBe(200);
  return ok.json.policy as {id:string;row_version:string};
 }
 async function approvedPlan(x:X,advance:string,o:Record<string,unknown>={}){
  const c=await x.clerk.client.req('POST',`/employee-salary-advances/${advance}/installment-plans`,{idempotency_key:randomUUID(),method:'fixed',fixed_amount:'300.00',first_month:'2026-03-01',agreement_date:'2026-03-10',agreement_reference:'Signed employee agreement',...o});
  expect(c.status,JSON.stringify(c.json)).toBe(201);
  const a=await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${c.json.plan.id}/approve`,{row_version:c.json.plan.row_version});expect(a.status,JSON.stringify(a.json)).toBe(200);
  return a.json;
 }
 const draft=async(x:X,month:string)=>{const r=await x.editor.client.req('POST','/payroll/drafts',{month});expect(r.status,JSON.stringify(r.json)).toBe(201);return r.json.draft.id as string;};
 const lineVersion=async(d:string,e:string)=>(await h.q<{version:number}>('SELECT version FROM payroll_draft_employees WHERE draft_id=$1 AND employee_id=$2',[d,e]))[0]?.version??0;
 async function saveLine(x:X,d:string,o:Record<string,string>={},who=x.editor){
  const r=await who.client.req('PUT',`/payroll/drafts/${d}/employees/${x.employee}`,{...lineBody(o),version:await lineVersion(d,x.employee)});expect(r.status,JSON.stringify(r.json)).toBe(200);return r;
 }
 const recs=(d:string)=>h.q<{id:string;advance_id:string;amount:string;status:string;origin:string;reviewed_by:string|null;installment_id:string|null;end_reason:string|null}>(
  'SELECT id,advance_id,amount::text,status,origin,reviewed_by,installment_id,end_reason FROM payroll_employee_advance_recoveries WHERE draft_id=$1 ORDER BY created_at,id',[d]);
 const active=async(d:string)=>(await recs(d)).filter(r=>['selected','reserved','posted'].includes(r.status));
 const draftVersion=async(d:string)=>(await h.q<{version:number}>('SELECT version FROM payroll_drafts WHERE id=$1',[d]))[0]!.version;
 const approve=async(x:X,d:string,who=x.payApprover)=>who.client.req('POST',`/payroll/drafts/${d}/approve`,{version:await draftVersion(d)});
 const propose=async(x:X,d:string,refresh=false,who=x.editor)=>who.client.req('POST',`/payroll/drafts/${d}/employees/${x.employee}/advance-installments/propose`,{version:await lineVersion(d,x.employee),refresh});
 const confirm=async(x:X,d:string,ids:string[],who=x.editor)=>who.client.req('POST',`/payroll/drafts/${d}/employees/${x.employee}/advance-recoveries/confirm`,{version:await lineVersion(d,x.employee),recovery_ids:ids});
 const pending=async(d:string)=>(await recs(d)).filter(r=>r.status==='selected'&&r.origin==='installment'&&!r.reviewed_by).map(r=>r.id);
 const outstanding=async(x:X,advance:string)=>(await x.clerk.client.req('GET',`/employee-salary-advances/${advance}/installment-plans`)).json.outstanding_amount as string;
 const installment=async(advance:string,month:string)=>(await h.q('SELECT plan_id,status,wage_base_amount::text,agreed_amount::text,policy_id,policy_cap_amount::text,net_available_amount::text,proposed_amount::text,limited_by FROM employee_advance_installments WHERE advance_id=$1 AND due_month=$2',[advance,month]))[0];

 it('creates the month installment and an unreviewed proposal on line save, gates approval on review, and keeps the reserve and post path',async()=>{
  const x=await fixture('pc-flow');const advance=await issueAdvance(x,'700.00','2026-03-10');const pol=await approvedPolicy(x);await approvedPlan(x,advance);
  expect(await h.count('SELECT count(*)::text n FROM employee_advance_installments WHERE advance_id=$1',[advance])).toBe(0); // no manual schedule
  const march=await draft(x,'2026-03-01');
  // A payroll editor without recovery selection ensures the installment but proposes nothing.
  await saveLine(x,march,{},x.lineOnly);
  expect(await installment(advance,'2026-03-01')).toMatchObject({status:'due',agreed_amount:'300.00',proposed_amount:null});
  expect(await recs(march)).toEqual([]);
  await saveLine(x,march);
  expect(await installment(advance,'2026-03-01')).toEqual(expect.objectContaining({wage_base_amount:'5000.00',agreed_amount:'300.00',policy_id:pol.id,policy_cap_amount:'500.00',net_available_amount:'5000.00',proposed_amount:'300.00',limited_by:'none'}));
  const [rec]=await recs(march);expect(rec).toMatchObject({advance_id:advance,amount:'300.00',status:'selected',origin:'installment',reviewed_by:null});
  const view=await x.editor.client.req('GET',`/payroll/drafts/${march}/advance-installments`);expect(view.status).toBe(200);
  expect(view.json.review_required).toBe(true);expect(view.json.installments[0]).toMatchObject({recovery_id:rec!.id,proposed_amount:'300.00',shortfall_amount:'0.00',review_required:true});
  const blocked=await approve(x,march);expect(blocked.status).toBe(409);expect(blocked.json).toMatchObject({code:'PAYROLL_RECOVERY_PROPOSAL_UNREVIEWED',details:{recovery_ids:[rec!.id]}});
  expect((await confirm(x,march,[randomUUID()],x.reviewerApprover)).json.code).toBe('PAYROLL_RECOVERY_REVIEW_MISMATCH');
  const ok=await confirm(x,march,[rec!.id],x.reviewerApprover);expect(ok.status,JSON.stringify(ok.json)).toBe(200);
  expect((await confirm(x,march,[rec!.id])).json.code).toBe('PAYROLL_RECOVERY_NOTHING_TO_REVIEW');
  // The reviewer is a contributor: separation of duties forbids approving their own review.
  expect((await approve(x,march,x.reviewerApprover)).json.code).toBe('PAYROLL_SELF_APPROVAL');
  const approved=await approve(x,march);expect(approved.status,JSON.stringify(approved.json)).toBe(200);
  expect((await recs(march))[0]).toMatchObject({status:'reserved',reviewed_by:x.reviewerApprover.id});
  const posted=await x.poster.client.req('POST',`/payroll/drafts/${march}/accounting-post`,{});expect(posted.status,JSON.stringify(posted.json)).toBe(201);
  expect((await recs(march))[0]!.status).toBe('posted');
  expect(await h.count("SELECT count(*)::text n FROM journal_lines WHERE journal_entry_id=$1 AND memo='employee_salary_advance_receivable' AND credit=300",[posted.json.journal.id])).toBe(1);
  expect(await outstanding(x,advance)).toBe('400.00');
  // Posted history is immutable: the March snapshot and recovery cannot change.
  await expect(h.q("UPDATE employee_advance_installments SET proposed_amount=1 WHERE advance_id=$1 AND due_month='2026-03-01'",[advance])).rejects.toThrow(/frozen/);
  expect(await h.count("SELECT count(*)::text n FROM audit_log WHERE company_id=$1 AND action IN('payroll.advance_recovery.propose','payroll.advance_recovery.confirm')",[x.co])).toBe(2);
  // G-08: the reversed run gives the recovery back to the advance; the run prepared again proposes the installment of the month once more.
  const corrector=await h.user(`corrector-${randomUUID().slice(0,8)}`);await h.member(x.co,corrector.id,['payroll.view','payroll.accounting.post','accounting.view','accounting.journal.reverse']);await corrector.client.login();
  const back=await corrector.client.req('POST',`/journals/${posted.json.journal.id}/correct-source`,{reason:'Salary of March was wrong',replace:true});
  expect(back.status,JSON.stringify(back.json)).toBe(201);expect((await recs(march))[0]!.status).toBe('reversed');expect(await outstanding(x,advance)).toBe('700.00');
  const again=back.json.replacement_payroll_draft_id as string;expect(await recs(again)).toEqual([]);
  await saveLine(x,again);const [next]=await recs(again);expect(next).toMatchObject({amount:'300.00',status:'selected',reviewed_by:null});
  expect((await confirm(x,again,[next!.id])).status).toBe(200);const ready=await approve(x,again);expect(ready.status,JSON.stringify(ready.json)).toBe(200);
  const second=await x.poster.client.req('POST',`/payroll/drafts/${again}/accounting-post`,{});expect(second.status,JSON.stringify(second.json)).toBe(201);
  expect(await outstanding(x,advance)).toBe('400.00');
 });

 it('applies the policy cap, the total deduction cap and advance priority by issue date',async()=>{
  const x=await fixture('pc-caps');
  const newer=await issueAdvance(x,'3000.00','2026-03-05'),older=await issueAdvance(x,'3000.00','2026-02-10');
  await approvedPolicy(x,{total_deductions_max_pct:'50.00'});
  await approvedPlan(x,newer,{method:'percentage',fixed_amount:undefined,percentage:'10.00'});
  await approvedPlan(x,older,{first_month:'2026-03-01',agreement_date:'2026-02-10'});
  const march=await draft(x,'2026-03-01');await saveLine(x,march);
  const m=await active(march);
  expect(m.map(r=>[r.advance_id===older?'older':'newer',r.amount]).sort()).toEqual([['newer','200.00'],['older','300.00']]); // example 7
  expect(await installment(newer,'2026-03-01')).toMatchObject({agreed_amount:'500.00',policy_cap_amount:'200.00',proposed_amount:'200.00',limited_by:'policy'});
  const april=await draft(x,'2026-04-01');await saveLine(x,april,{deductions:'2400.00'});
  // Example 8: total cap 2,500 - 2,400 other deductions leaves 100 for both advances.
  expect((await active(april)).map(r=>[r.advance_id===older?'older':'newer',r.amount])).toEqual([['older','100.00']]);
  expect(await installment(newer,'2026-04-01')).toMatchObject({proposed_amount:'0.00',policy_cap_amount:'0.00',limited_by:'policy'});
  // Manual selection is held to the same cap; within it, it is accepted after explicit replacement.
  const put=async(recoveries:unknown[],confirm?:boolean)=>x.editor.client.req('PUT',`/payroll/drafts/${april}/employees/${x.employee}/advance-recoveries`,{version:await lineVersion(april,x.employee),recoveries,...(confirm===undefined?{}:{confirm_replace_proposals:confirm})});
  expect((await put([{advance_id:older,amount:'100.00'}])).json.code).toBe('PAYROLL_RECOVERY_PROPOSAL_REPLACE_CONFIRM_REQUIRED');
  const over=await put([{advance_id:older,amount:'60.00'},{advance_id:newer,amount:'40.01'}],true);
  expect(over.status).toBe(409);expect(over.json).toMatchObject({code:'PAYROLL_DEDUCTION_LIMIT_EXCEEDED',details:{policy_cap_amount:'100.00',requested_amount:'100.01'}});
  expect(await active(april)).toHaveLength(1); // refused request changed nothing
  expect((await put([{advance_id:older,amount:'60.00'},{advance_id:newer,amount:'40.00'}],true)).status).toBe(200);
  const after=await recs(april);
  expect(after.filter(r=>r.status==='released').map(r=>[r.origin,r.end_reason])).toEqual([['installment','selection_replaced']]);
  expect(after.filter(r=>r.status==='selected').every(r=>r.origin==='manual'&&r.installment_id===null)).toBe(true);
  // Manual-only selections need no proposal review, but approval revalidates the cap.
  await saveLine(x,april,{deductions:'2450.00'});
  expect((await approve(x,april)).json.code).toBe('PAYROLL_DEDUCTION_LIMIT_EXCEEDED');
 });

 it('preserves missed, partial and deferred months without catch-up',async()=>{
  const x=await fixture('pc-catchup');const advance=await issueAdvance(x,'700.00','2026-03-10');await approvedPolicy(x);const {plan}=await approvedPlan(x,advance);
  // March: other deductions leave only 100 net (example 5) - partial recovery.
  const march=await draft(x,'2026-03-01');await saveLine(x,march,{deductions:'4900.00'});
  expect((await active(march)).map(r=>r.amount)).toEqual(['100.00']);
  expect(await installment(advance,'2026-03-01')).toMatchObject({limited_by:'net',net_available_amount:'100.00'});
  await confirm(x,march,await pending(march));expect((await approve(x,march)).status).toBe(200);
  expect((await x.poster.client.req('POST',`/payroll/drafts/${march}/accounting-post`,{})).status).toBe(201);
  // April deferred by agreement: no proposal.
  expect((await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${plan.id}/installments/defer`,{due_month:'2026-04-01',reason:'Employee requested a hardship deferral'})).status).toBe(200);
  const april=await draft(x,'2026-04-01');await saveLine(x,april);
  expect(await recs(april)).toEqual([]);
  const p=await propose(x,april);expect(p.json.outcomes).toEqual([expect.objectContaining({status:'skipped',reason:'deferred'})]);
  // May: employee missing from payroll in May is simply missed; June proposes the agreed 300 only (no 200 shortfall, no April).
  const june=await draft(x,'2026-06-01');await saveLine(x,june);
  expect((await active(june)).map(r=>r.amount)).toEqual(['300.00']);
  expect(await installment(advance,'2026-05-01')).toBeUndefined();
  expect(await outstanding(x,advance)).toBe('600.00');
 });

 it('fails safe without an approved policy and requires re-proposal after a policy change',async()=>{
  const x=await fixture('pc-policy');
  const legacy=await issueAdvance(x,'500.00','2026-02-10');
  // No policy at all: legacy manual recovery is unchanged.
  const feb=await draft(x,'2026-02-01');await saveLine(x,feb);
  expect((await x.editor.client.req('PUT',`/payroll/drafts/${feb}/employees/${x.employee}/advance-recoveries`,{version:1,recoveries:[{advance_id:legacy,amount:'450.00'}]})).status).toBe(200);
  const pol=await approvedPolicy(x);const planned=await issueAdvance(x,'900.00','2026-03-10');await approvedPlan(x,planned);
  const march=await draft(x,'2026-03-01');await saveLine(x,march);
  const [rec]=await active(march);await confirm(x,march,[rec!.id]);
  // Policy retired and replaced with a lower cap after review: approval refuses the stale proposal.
  expect((await x.approver.client.req('POST',`/payroll/deduction-policies/${pol.id}/retire`,{row_version:pol.row_version,reason:'Replaced by the corrected policy'})).status).toBe(200);
  // Without any policy in force a planned advance cannot be recovered, automatically or manually.
  expect((await approve(x,march)).json.code).toBe('PAYROLL_RECOVERY_PROPOSAL_STALE');
  const none=await propose(x,march,true);expect(none.status,JSON.stringify(none.json)).toBe(200);
  expect(none.json).toMatchObject({warnings:['PAYROLL_DEDUCTION_POLICY_REQUIRED'],released:[expect.objectContaining({id:rec!.id,reviewed:true})],outcomes:[expect.objectContaining({reason:'policy_required'})]});
  expect((await x.editor.client.req('PUT',`/payroll/drafts/${march}/employees/${x.employee}/advance-recoveries`,{version:1,recoveries:[{advance_id:planned,amount:'10.00'}]})).json.code).toBe('PAYROLL_DEDUCTION_POLICY_REQUIRED');
  const lower=await approvedPolicy(x,{advance_recovery_max_pct:'5.00'});
  const again=await propose(x,march,false);expect(again.json.outcomes[0]).toMatchObject({status:'proposed',proposed_amount:'250.00',limited_by:'policy'});
  expect(await installment(planned,'2026-03-01')).toMatchObject({policy_id:lower.id,policy_cap_amount:'250.00'});
  // The released, reviewed proposal stays as evidence.
  expect((await recs(march)).find(r=>r.id===rec!.id)).toMatchObject({status:'released',end_reason:'installment_proposal_refreshed',reviewed_by:x.editor.id,amount:'300.00'});
  await confirm(x,march,await pending(march));
  expect((await approve(x,march)).status).toBe(200);
  // Line edited after review below the cap: approval re-validates under lock.
  const april=await draft(x,'2026-04-01');await saveLine(x,april);await confirm(x,april,await pending(april));
  await saveLine(x,april,{salary:'1000.00',housing_allowance:'0.00'});
  // The reviewed proposal no longer matches the line: stale (refresh and review), not silently capped.
  expect((await approve(x,april)).json).toMatchObject({code:'PAYROLL_RECOVERY_PROPOSAL_STALE',details:{proposals:[expect.objectContaining({reasons:expect.arrayContaining(['WAGE_BASE_CHANGED','POLICY_CAP_CHANGED','AMOUNT_EXCEEDS_CURRENT_PROPOSAL'])})]}});
 });

 it('is idempotent and concurrency safe, and isolates companies',async()=>{
  const x=await fixture('pc-conc');const advance=await issueAdvance(x,'700.00','2026-03-10');await approvedPolicy(x);await approvedPlan(x,advance);
  const march=await draft(x,'2026-03-01');await saveLine(x,march);
  const second=await propose(x,march);expect(second.json.outcomes).toEqual([expect.objectContaining({status:'skipped',reason:'existing_selection'})]);
  // Parallel proposals, refreshes and line saves never produce two active recoveries for the installment.
  const results=await Promise.all([...Array(4)].map((_,i)=>propose(x,march,i%2===1)));
  expect(results.every(r=>[200,409].includes(r.status))).toBe(true);
  expect((await active(march)).length).toBe(1);
  expect(await h.count("SELECT count(*)::text n FROM employee_advance_installments WHERE advance_id=$1",[advance])).toBe(1);
  // Parallel reviews: exactly one records review evidence.
  const ids=await pending(march);
  const both=await Promise.all([confirm(x,march,ids),confirm(x,march,ids,x.reviewerApprover)]);
  expect(both.map(r=>r.status).sort()).toEqual([200,409]);
  // Another company sees and changes nothing.
  const y=await fixture('pc-conc-other');
  expect((await y.editor.client.req('GET',`/payroll/drafts/${march}/advance-installments`)).status).toBe(404);
  expect((await y.editor.client.req('POST',`/payroll/drafts/${march}/employees/${x.employee}/advance-installments/propose`,{version:1,refresh:true})).status).toBe(404);
  expect((await y.editor.client.req('POST',`/payroll/drafts/${march}/employees/${x.employee}/advance-recoveries/confirm`,{version:1,recovery_ids:ids})).status).toBe(404);
  expect((await active(march)).length).toBe(1);
  // Return to draft (payroll correction) releases explicitly; a new proposal needs a new review.
  expect((await approve(x,march)).status).toBe(200);
  const reopener=await h.user('pc-conc-reopen');await h.member(x.co,reopener.id,['payroll.view','payroll.edit','payroll.approve']);await reopener.client.login();
  expect((await reopener.client.req('POST',`/payroll/drafts/${march}/lifecycle`,{action:'return_to_draft',reason:'Correct the March payroll figures'})).status).toBe(200);
  expect(await active(march)).toEqual([]);
  const re=await propose(x,march);expect(re.json.outcomes[0]).toMatchObject({status:'proposed',proposed_amount:'300.00'});
  expect((await approve(x,march)).json.code).toBe('PAYROLL_RECOVERY_PROPOSAL_UNREVIEWED');
 });

 it('exposes rescheduling warnings, including deferred months reset to due',async()=>{
  const x=await fixture('pc-resched');const advance=await issueAdvance(x,'700.00','2026-03-10');await approvedPolicy(x);
  const old=(await approvedPlan(x,advance)).plan;
  expect((await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/schedule`,{through_month:'2026-06-01'})).status).toBe(200);
  expect((await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${old.id}/installments/defer`,{due_month:'2026-05-01',reason:'Employee requested a hardship deferral'})).status).toBe(200);
  // Superseding keeps the deferral and says so.
  const next=await approvedPlan(x,advance,{fixed_amount:'200.00',first_month:'2026-04-01',supersedes_plan_id:old.id});
  expect(next).toMatchObject({carried_deferred_months:['2026-05-01'],warnings:expect.arrayContaining(['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_CARRIED'])});
  const cur=(await x.clerk.client.req('GET',`/employee-salary-advance-installment-plans/${next.plan.id}`)).json.plan;
  expect((await x.approver.client.req('POST',`/employee-salary-advance-installment-plans/${next.plan.id}/cancel`,{row_version:cur.row_version,reason:'Plan cancelled for a new agreement'})).status).toBe(200);
  const fresh=(await approvedPlan(x,advance,{fixed_amount:'150.00',first_month:'2026-04-01'})).plan;
  // Payroll never resets the deferral silently.
  const may=await draft(x,'2026-05-01');await saveLine(x,may);
  expect(await recs(may)).toEqual([]);
  expect((await propose(x,may)).json).toMatchObject({warnings:['ADVANCE_INSTALLMENT_DEFERRED_ON_ENDED_PLAN'],outcomes:[expect.objectContaining({reason:'deferred_on_ended_plan'})]});
  const preview=await x.clerk.client.req('GET',`/employee-salary-advance-installment-plans/${fresh.id}/schedule-preview?through_month=2026-06-01`);
  expect(preview.status,JSON.stringify(preview.json)).toBe(200);
  expect(preview.json).toMatchObject({warnings:['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET'],reset_deferred_months:['2026-05-01'],would_adopt_months:['2026-04-01','2026-05-01','2026-06-01']});
  const s=await x.clerk.client.req('POST',`/employee-salary-advance-installment-plans/${fresh.id}/schedule`,{through_month:'2026-06-01',acknowledge_deferred_reset_months:['2026-05-01']});
  expect(s.json).toMatchObject({warnings:['ADVANCE_INSTALLMENT_DEFERRED_MONTHS_RESET'],reset_deferred_months:['2026-05-01']});
  expect((await propose(x,may)).json.outcomes[0]).toMatchObject({status:'proposed',proposed_amount:'150.00'});
 });

 it('treats reviewed proposals as stale when the payroll line changes their calculation evidence (6% plan, 5,000 then 4,000)',async()=>{
  const x=await fixture('pc-stale-pct');const advance=await issueAdvance(x,'3000.00','2026-03-10');await approvedPolicy(x);
  await approvedPlan(x,advance,{method:'percentage',fixed_amount:undefined,percentage:'6.00'});
  const march=await draft(x,'2026-03-01');await saveLine(x,march);
  const [rec]=await active(march);expect(rec).toMatchObject({amount:'300.00',origin:'installment'});
  expect((await confirm(x,march,[rec!.id])).status).toBe(200);
  // Wage base drops to 4,000: agreed is now 240, yet the old 300 still fits the 10% cap of 400.
  await saveLine(x,march,{salary:'3000.00'});
  expect(await active(march)).toEqual([expect.objectContaining({id:rec!.id,amount:'300.00',status:'selected',reviewed_by:x.editor.id})]); // nothing replaced silently
  const view=(await x.editor.client.req('GET',`/payroll/drafts/${march}/advance-installments`)).json;
  expect(view.refresh_required).toBe(true);
  expect(view.installments[0]).toMatchObject({recovery_id:rec!.id,stale:true,stale_reasons:expect.arrayContaining(['WAGE_BASE_CHANGED','AGREED_AMOUNT_CHANGED','POLICY_CAP_CHANGED','NET_AVAILABLE_CHANGED','AMOUNT_EXCEEDS_CURRENT_PROPOSAL'])});
  const blocked=await approve(x,march);expect(blocked.status).toBe(409);
  expect(blocked.json).toMatchObject({code:'PAYROLL_RECOVERY_PROPOSAL_STALE',details:{required_action:'refresh_and_review',employee_ids:[x.employee],recovery_ids:[rec!.id],proposals:[expect.objectContaining({employee_id:x.employee,advance_id:advance})]}});
  expect((await recs(march)).find(r=>r.id===rec!.id)!.status).toBe('selected');
  // Explicit refresh releases the reviewed proposal (kept as history) and needs a fresh review.
  const refreshed=await propose(x,march,true);expect(refreshed.status).toBe(200);
  expect(refreshed.json.released).toEqual([expect.objectContaining({id:rec!.id,reviewed:true,amount:'300.00'})]);
  expect(refreshed.json.outcomes[0]).toMatchObject({status:'proposed',agreed_amount:'240.00',proposed_amount:'240.00',policy_cap_amount:'400.00'});
  expect((await approve(x,march)).json.code).toBe('PAYROLL_RECOVERY_PROPOSAL_UNREVIEWED');
  await confirm(x,march,await pending(march));
  expect((await approve(x,march)).status).toBe(200);
  expect((await recs(march)).map(r=>[r.amount,r.status,r.end_reason])).toEqual(expect.arrayContaining([['300.00','released','installment_proposal_refreshed'],['240.00','reserved',null]]));
 });

 it('detects stale fixed-amount proposals, refuses reviewing them, and accepts unchanged lines',async()=>{
  const x=await fixture('pc-stale-fixed');const advance=await issueAdvance(x,'3000.00','2026-03-10');await approvedPolicy(x);await approvedPlan(x,advance);
  // Unchanged payroll values: re-saving the same line keeps the proposal current.
  const march=await draft(x,'2026-03-01');await saveLine(x,march);await saveLine(x,march);
  expect((await x.editor.client.req('GET',`/payroll/drafts/${march}/advance-installments`)).json.refresh_required).toBe(false);
  await confirm(x,march,await pending(march));expect((await approve(x,march)).status).toBe(200);
  // Fixed 300 stays below the new cap, but cap and net evidence changed: stale until refreshed.
  const april=await draft(x,'2026-04-01');await saveLine(x,april);
  await saveLine(x,april,{deductions:'4600.00'}); // net 400: the 300 still fits, but the evidence changed
  const ids=await pending(april);
  const r=await confirm(x,april,ids);expect(r.status).toBe(409);
  expect(r.json).toMatchObject({code:'PAYROLL_RECOVERY_PROPOSAL_STALE',details:{required_action:'refresh_and_review',employee_ids:[x.employee],recovery_ids:ids}});
  expect((await approve(x,april)).json.code).toBe('PAYROLL_RECOVERY_PROPOSAL_UNREVIEWED');
  const again=await propose(x,april,true);expect(again.json.outcomes[0]).toMatchObject({proposed_amount:'300.00',net_available_amount:'400.00',limited_by:'none'});
  await confirm(x,april,await pending(april));expect((await approve(x,april)).status).toBe(200);
 });

 it('marks proposals stale after a policy change even when the amount still fits',async()=>{
  const x=await fixture('pc-stale-policy');const advance=await issueAdvance(x,'3000.00','2026-03-10');const pol=await approvedPolicy(x);await approvedPlan(x,advance);
  const march=await draft(x,'2026-03-01');await saveLine(x,march);await confirm(x,march,await pending(march));
  expect((await x.approver.client.req('POST',`/payroll/deduction-policies/${pol.id}/retire`,{row_version:pol.row_version,reason:'Replaced by an updated policy'})).status).toBe(200);
  await approvedPolicy(x,{advance_recovery_max_pct:'20.00'}); // 300 still fits the new 1,000 cap
  const res=await approve(x,march);
  expect(res.json).toMatchObject({code:'PAYROLL_RECOVERY_PROPOSAL_STALE',details:{proposals:[expect.objectContaining({reasons:expect.arrayContaining(['POLICY_CHANGED','POLICY_CAP_CHANGED'])})]}});
 });
});
