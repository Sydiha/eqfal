import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { MembershipRepository } from '../src/modules/memberships/membership.repository';

// ADVANCE-PLAN-01 / PR-A: migration 138 schema rules only (no API exists yet).
const db = process.env['DATABASE_URL'] ? describe : describe.skip;
const keys = ['earnings_expense','employer_contribution_expense','net_payroll_liability','employee_deduction_liability','employer_contribution_liability'];
// Gross 101.00, deductions 0.50, net available 100.50.
const values = {version:0,salary:'100.40',housing_allowance:'0.10',transportation_allowance:'0.05',other_allowance:'0.05',bonus:'0.00',overtime:'0.40',deductions:'0.50',employer_contributions:'0.60'};
const NEW_CAPS = ['employee_salary_advance.installment.manage','employee_salary_advance.installment.approve','payroll.deduction_policy.manage','payroll.deduction_policy.approve'];

db('advance installments migration 138 (PostgreSQL)',()=>{
 let h:Awaited<ReturnType<typeof startHarness>>;
 beforeAll(async()=>{h=await startHarness();}); afterAll(()=>h.close());

 async function fixture(label:string){
  const owner=await h.user(`${label}-owner`),editor=await h.user(`${label}-editor`),approver=await h.user(`${label}-approver`),poster=await h.user(`${label}-poster`);
  const co=await h.company(label,owner.id);
  await h.member(co,editor.id,['payroll.view','payroll.edit','payroll.accounting.post','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.select']);
  await h.member(co,approver.id,['payroll.view','payroll.approve','payroll.accounting.post','employee.view','employee_salary_advance.approve']);
  await h.member(co,poster.id,['payroll.view','payroll.accounting.post','accounting.view','employee.view']);
  for(const u of [owner,editor,approver,poster]) await u.client.login();
  await h.fiscalYear(co,'FY2026','2026-01-01','2026-12-31');
  const employee=(await h.q<{id:string}>("INSERT INTO employees(company_id,employee_number,display_name,created_by) VALUES($1,'E1','Employee',$2) RETURNING id",[co,owner.id]))[0]!.id;
  const accounts:string[]=[];for(let i=0;i<5;i++) accounts.push(await h.account(co,`A${i}`,i<2?'expense':'liability',i<2?'operating_expense':'current_liability'));
  for(let i=0;i<5;i++) await h.q('INSERT INTO payroll_account_mappings(company_id,mapping_key,account_id,created_by,updated_by) VALUES($1,$2,$3,$4,$4)',[co,keys[i],accounts[i],owner.id]);
  const draft=await makeDraft({co,editor,employee},'2026-03-01');
  return {owner,editor,approver,poster,co,employee,accounts,draft};
 }
 type X=Awaited<ReturnType<typeof fixture>>;
 async function makeDraft(x:{co:string;editor:any;employee:string},month:string){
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
  const created=await x.owner.client.req('POST','/employee-salary-advances',{employee_id:x.employee,amount,issue_date:issueDate,description:'Installment test'});expect(created.status,JSON.stringify(created.json)).toBe(201);
  const id=created.json.advance.id as string;
  expect((await x.approver.client.req('POST',`/employee-salary-advances/${id}/approve`,{version:1})).status).toBe(200);
  const queued=await x.owner.client.req('POST',`/employee-salary-advances/${id}/issue`,{version:2,bank_transaction_id:bankTx});expect(queued.status,JSON.stringify(queued.json)).toBe(201);
  expect((await x.owner.client.req('POST',`/journals/${queued.json.journal.id}/post`,{})).status).toBe(200);
  return id;
 }
 async function policy(x:X,effective='2026-01-01',pct='10.00'){
  const id=(await h.q<{id:string}>("INSERT INTO payroll_deduction_policies(company_id,jurisdiction_code,wage_base,advance_recovery_max_pct,effective_from,legal_basis_reference,created_by) VALUES($1,'SA','basic_plus_fixed_allowances',$2,$3,'Owner-entered reference, not system verified',$4) RETURNING id",[x.co,pct,effective,x.owner.id]))[0]!.id;
  await h.q("UPDATE payroll_deduction_policies SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1",[id,x.approver.id]);
  return id;
 }
 async function plan(x:X,advance:string,opts:{method?:'fixed'|'percentage';amount?:string;pct?:string;first?:string;supersedes?:string|null;agreement?:boolean}={}){
  const m=opts.method??'fixed';
  return (await h.q<{id:string}>(`INSERT INTO employee_advance_installment_plans(company_id,advance_id,employee_id,method,fixed_amount,percentage,first_month,agreement_date,agreement_reference,supersedes_plan_id,idempotency_key,created_by)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,[x.co,advance,x.employee,m,m==='fixed'?(opts.amount??'60.00'):null,m==='percentage'?(opts.pct??'6.00'):null,opts.first??'2026-03-01',
   opts.agreement===false?null:'2026-03-10',opts.agreement===false?null:'Signed employee agreement EA-1',opts.supersedes??null,randomUUID(),x.owner.id]))[0]!.id;
 }
 const approvePlan=(id:string,by:string)=>h.q("UPDATE employee_advance_installment_plans SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1",[id,by]);
 const endPlan=(id:string,by:string,status='superseded')=>h.q("UPDATE employee_advance_installment_plans SET status=$3,ended_by=$2,ended_at=now(),end_reason='Rescheduled at employee request' WHERE id=$1",[id,by,status]);
 async function installment(x:X,planId:string,advance:string,month:string,o:{policyId?:string|null;proposed?:string;cap?:string;status?:string}={}){
  return (await h.q<{id:string}>(`INSERT INTO employee_advance_installments(company_id,plan_id,advance_id,employee_id,due_month,status,wage_base_amount,agreed_amount,policy_id,policy_cap_amount,net_available_amount,proposed_amount,limited_by,reason,created_by,updated_by)
   VALUES($1,$2,$3,$4,$5,$6,'100.60','60.00',$7,$8,'100.50',$9,'none',$10,$11,$11) RETURNING id`,[x.co,planId,advance,x.employee,month,o.status??'due',o.policyId??null,o.policyId?(o.cap??'10.06'):null,o.proposed??'10.06',
   o.status==='deferred'?'Deferred at employee request for hardship':null,x.owner.id]))[0]!.id;
 }
 const link=(x:X,draft:string,advance:string,inst:string,amount='10.06',origin='installment',client:{query:(s:string,p:unknown[])=>Promise<unknown>}=h.db)=>
  client.query("INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,installment_id,origin) VALUES($1,$2,$3,$4,$5,'selected',$6,$7,$8)",[x.co,draft,x.employee,advance,amount,x.editor.id,inst,origin]);
 async function approveDraft(x:X,draft=x.draft){
  const version=(await h.q<{version:number}>('SELECT version FROM payroll_drafts WHERE company_id=$1 AND id=$2',[x.co,draft]))[0]!.version;
  return x.approver.client.req('POST',`/payroll/drafts/${draft}/approve`,{version});
 }
 const balance=async(advance:string)=>(await h.q<{b:string}>(`SELECT (a.amount-COALESCE((SELECT sum(r.amount) FROM payroll_employee_advance_recoveries r WHERE r.advance_id=a.id AND r.status='posted'),0)
   +COALESCE((SELECT sum(c.amount) FROM payroll_recovery_corrections c JOIN payroll_employee_advance_recoveries r ON r.id=c.recovery_id WHERE r.advance_id=a.id AND c.status='posted'),0))::text b FROM employee_salary_advances a WHERE a.id=$1`,[advance]))[0]!.b;
 /** Grants a privileged finance_manager membership (non Full Access) in the company. */
 async function financeManager(co:string,label:string){
  const u=await h.user(label);const role=(await h.q<{id:string}>("SELECT id FROM roles WHERE company_id=$1 AND authorization_policy_key='finance_manager'",[co]))[0]!.id;
  await h.q('INSERT INTO memberships(user_id,company_id,role_id) VALUES($1,$2,$3)',[u.id,co,role]);return u;
 }

 it('applies 138 once with four Full Access capabilities and keeps legacy recoveries manual',async()=>{
  expect(await h.count("SELECT count(*)::text n FROM _schema_migrations WHERE filename='138_employee_advance_installments.sql'")).toBe(1);
  expect(await h.q('SELECT id,implicit_full_access FROM capabilities WHERE id=ANY($1) ORDER BY id',[NEW_CAPS])).toEqual(NEW_CAPS.slice().sort().map(id=>({id,implicit_full_access:true})));
  const x=await fixture('inst-caps');
  const active=await new MembershipRepository(h.db).getActiveCapabilities(x.owner.id,x.co);
  for(const c of NEW_CAPS) expect(active,c).toContain(c);
  expect(await h.count("SELECT count(*)::text n FROM payroll_employee_advance_recoveries WHERE origin<>'manual' AND installment_id IS NULL")).toBe(0);
 });

 it('requires an independent or privileged approver for deduction policies and keeps approved terms immutable',async()=>{
  const x=await fixture('inst-policy');
  const draft=async(by:string,eff='2026-02-01')=>(await h.q<{id:string}>("INSERT INTO payroll_deduction_policies(company_id,jurisdiction_code,wage_base,advance_recovery_max_pct,effective_from,legal_basis_reference,created_by) VALUES($1,'SA','basic',10,$2,'Reference text',$3) RETURNING id",[x.co,eff,by]))[0]!.id;
  const own=await draft(x.owner.id);
  // Full Access creator is not privileged financial authority.
  await expect(h.q("UPDATE payroll_deduction_policies SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1",[own,x.owner.id])).rejects.toThrow(/independent approver/);
  const fm=await financeManager(x.co,'inst-policy-fm');const fmDraft=await draft(fm.id,'2026-03-01');
  await h.q("UPDATE payroll_deduction_policies SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1",[fmDraft,fm.id]);
  await h.q("UPDATE payroll_deduction_policies SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1",[own,x.approver.id]);
  await expect(h.q('UPDATE payroll_deduction_policies SET advance_recovery_max_pct=50 WHERE id=$1',[own])).rejects.toThrow(/immutable/);
  await expect(h.q('DELETE FROM payroll_deduction_policies WHERE id=$1',[own])).rejects.toThrow(/immutable/);
  await expect(h.q("INSERT INTO payroll_deduction_policies(company_id,jurisdiction_code,wage_base,advance_recovery_max_pct,effective_from,legal_basis_reference,created_by,status) VALUES($1,'SA','basic',10,'2026-05-01','Ref',$2,'approved')",[x.co,x.owner.id])).rejects.toThrow();
  const dup=await draft(x.owner.id);
  await expect(h.q("UPDATE payroll_deduction_policies SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1",[dup,x.approver.id])).rejects.toThrow(/payroll_deduction_policies_effective_uidx/);
  await expect(h.q("UPDATE payroll_deduction_policies SET status='retired',retired_by=$2,retired_at=now(),retire_reason='short' WHERE id=$1",[own,x.approver.id])).rejects.toThrow();
  await h.q("UPDATE payroll_deduction_policies SET status='retired',retired_by=$2,retired_at=now(),retire_reason='Superseded by a newer approved policy' WHERE id=$1",[own,x.approver.id]);
  await expect(h.q("UPDATE payroll_deduction_policies SET status='approved' WHERE id=$1",[own])).rejects.toThrow();
 });

 it('validates plan terms, agreement evidence, issued advance, policy and separation of duties',async()=>{
  const x=await fixture('inst-plan');const advance=await issueAdvance(x);
  await expect(h.q("INSERT INTO employee_advance_installment_plans(company_id,advance_id,employee_id,method,fixed_amount,percentage,first_month,idempotency_key,created_by) VALUES($1,$2,$3,'fixed',10,5,'2026-03-01',$4,$5)",[x.co,advance,x.employee,randomUUID(),x.owner.id])).rejects.toThrow(/check/);
  await expect(h.q("INSERT INTO employee_advance_installment_plans(company_id,advance_id,employee_id,method,percentage,first_month,idempotency_key,created_by) VALUES($1,$2,$3,'percentage',100.01,'2026-03-01',$4,$5)",[x.co,advance,x.employee,randomUUID(),x.owner.id])).rejects.toThrow();
  const noPolicy=await plan(x,advance);
  await expect(approvePlan(noPolicy,x.approver.id)).rejects.toThrow(/deduction policy is required/);
  await policy(x);
  await expect(approvePlan(await plan(x,advance,{agreement:false}),x.approver.id)).rejects.toThrow(/check/);
  await expect(approvePlan(await plan(x,advance,{first:'2026-02-01'}),x.approver.id)).rejects.toThrow(/precedes the advance issue month/);
  await expect(approvePlan(noPolicy,x.owner.id)).rejects.toThrow(/independent approver/);
  const fm=await financeManager(x.co,'inst-plan-fm');
  const fmPlan=(await h.q<{id:string}>("INSERT INTO employee_advance_installment_plans(company_id,advance_id,employee_id,method,percentage,first_month,agreement_date,agreement_reference,idempotency_key,created_by) VALUES($1,$2,$3,'percentage',50,'2026-04-01','2026-03-10','EA-2',$4,$5) RETURNING id",[x.co,advance,x.employee,randomUUID(),fm.id]))[0]!.id;
  await approvePlan(fmPlan,fm.id);
  await expect(approvePlan(noPolicy,x.approver.id)).rejects.toThrow(/approved_uidx/);
  await expect(h.q('UPDATE employee_advance_installment_plans SET percentage=10 WHERE id=$1',[fmPlan])).rejects.toThrow(/immutable/);
  await expect(h.q('DELETE FROM employee_advance_installment_plans WHERE id=$1',[fmPlan])).rejects.toThrow(/immutable/);
  // Draft (not issued) advance cannot carry an approved plan.
  const pending=await x.owner.client.req('POST','/employee-salary-advances',{employee_id:x.employee,amount:'10.00',issue_date:'2026-03-10',description:'Not issued'});
  await expect(approvePlan(await plan(x,pending.json.advance.id),x.approver.id)).rejects.toThrow(/issued advance/);
 });

 it('allows one installment per advance and month, bound to the approved plan and the policy in force',async()=>{
  const x=await fixture('inst-rows');const advance=await issueAdvance(x);const pol=await policy(x);
  const p1=await plan(x,advance);
  await expect(installment(x,p1,advance,'2026-03-01')).rejects.toThrow(/approved plan/);
  await approvePlan(p1,x.approver.id);
  await expect(installment(x,p1,advance,'2026-02-01')).rejects.toThrow(/approved plan/);
  const newer=await policy(x,'2026-03-01','5.00');
  await expect(installment(x,p1,advance,'2026-03-01',{policyId:pol})).rejects.toThrow(/policy in force/);
  await expect(installment(x,p1,advance,'2026-03-01',{policyId:newer,cap:'5.03',proposed:'5.04'})).rejects.toThrow(/check/);
  await installment(x,p1,advance,'2026-03-01',{policyId:newer,cap:'5.03',proposed:'5.03'});
  await endPlan(p1,x.approver.id);
  const p2=await plan(x,advance,{supersedes:p1});await approvePlan(p2,x.approver.id);
  await expect(installment(x,p2,advance,'2026-03-01')).rejects.toThrow(/employee_advance_installments_month_uidx/);
  await expect(h.q("INSERT INTO employee_advance_installments(company_id,plan_id,advance_id,employee_id,due_month,status,created_by,updated_by) VALUES($1,$2,$3,$4,'2026-05-01','deferred',$5,$5)",[x.co,p2,advance,x.employee,x.owner.id])).rejects.toThrow(/check/);
 });

 it('links recoveries only to the matching due month and never to deferred installments, within proposal and cap',async()=>{
  const x=await fixture('inst-link');const advance=await issueAdvance(x);const pol=await policy(x);
  const p=await plan(x,advance);await approvePlan(p,x.approver.id);
  const april=await installment(x,p,advance,'2026-04-01');
  await expect(link(x,x.draft,advance,april)).rejects.toThrow(/installment link invalid/);
  const march=await installment(x,p,advance,'2026-03-01',{policyId:pol});
  await expect(link(x,x.draft,advance,march,'10.07')).rejects.toThrow(/exceeds proposed amount/);
  await expect(link(x,x.draft,advance,march,'10.07','manual')).rejects.toThrow(/deduction policy cap/);
  await expect(h.q("INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,origin) VALUES($1,$2,$3,$4,1,'selected',$5,'installment')",[x.co,x.draft,x.employee,advance,x.editor.id])).rejects.toThrow(/origin_link_check/);
  await link(x,x.draft,advance,march);
  await expect(h.q("UPDATE employee_advance_installments SET status='deferred',reason='Deferred at employee request now' WHERE id=$1",[march])).rejects.toThrow(/release the selected recovery/);
  await h.q("UPDATE payroll_employee_advance_recoveries SET status='released',ended_at=clock_timestamp(),end_reason='selection_replaced' WHERE installment_id=$1",[march]);
  await h.q("UPDATE employee_advance_installments SET status='deferred',reason='Deferred at employee request now' WHERE id=$1",[march]);
  await expect(link(x,x.draft,advance,march)).rejects.toThrow(/installment link invalid/);
 });

 it('serializes concurrent links to the same installment so only one deduction is selected',async()=>{
  const x=await fixture('inst-race');const advance=await issueAdvance(x);await policy(x);
  const p=await plan(x,advance);await approvePlan(p,x.approver.id);const march=await installment(x,p,advance,'2026-03-01');
  const a=await h.db.connect(),b=await h.db.connect();
  try{
   await a.query('BEGIN');await b.query('BEGIN');
   await link(x,x.draft,advance,march,'10.06','installment',a);
   const second=link(x,x.draft,advance,march,'10.06','installment',b).then(()=>'ok',(e:Error)=>e.message);
   await new Promise(r=>setTimeout(r,200));await a.query('COMMIT');
   expect(await second).toMatch(/duplicate key/);await b.query('ROLLBACK');
  }finally{a.release();b.release();}
  expect(await h.count("SELECT count(*)::text n FROM payroll_employee_advance_recoveries WHERE installment_id=$1 AND status IN('selected','reserved','posted')",[march])).toBe(1);
  expect((await h.q<{d:string}>("SELECT indexdef d FROM pg_indexes WHERE indexname='payroll_recovery_installment_uidx'"))[0]!.d).toMatch(/WHERE \(\(installment_id IS NOT NULL\) AND \(status = ANY \(ARRAY\['selected'::text, 'reserved'::text, 'posted'::text\]\)\)\)/);
 });

 it('keeps the existing reserve, post and correction path unchanged for installment-linked recoveries',async()=>{
  const x=await fixture('inst-post');const advance=await issueAdvance(x);const pol=await policy(x);
  // PR-C: payroll approval requires the installment snapshot to use the policy in force.
  const p=await plan(x,advance);await approvePlan(p,x.approver.id);const march=await installment(x,p,advance,'2026-03-01',{policyId:pol});
  await link(x,x.draft,advance,march);
  const rec=(await h.q<{id:string}>('SELECT id FROM payroll_employee_advance_recoveries WHERE installment_id=$1',[march]))[0]!.id;
  await expect(h.q("UPDATE payroll_employee_advance_recoveries SET origin='manual' WHERE id=$1",[rec])).rejects.toThrow(/immutable/);
  await expect(h.q('UPDATE payroll_employee_advance_recoveries SET reviewed_by=NULL,reviewed_at=NULL WHERE id=$1',[rec])).rejects.toThrow(/immutable/);
  await h.q('UPDATE payroll_employee_advance_recoveries SET reviewed_by=$2,reviewed_at=now() WHERE id=$1',[rec,x.editor.id]);
  const firstReview=(await h.q('SELECT reviewed_by,reviewed_at FROM payroll_employee_advance_recoveries WHERE id=$1',[rec]))[0];
  // Review evidence is recorded once: no re-review, no change of reviewer, no clearing while still selected.
  await expect(h.q('UPDATE payroll_employee_advance_recoveries SET reviewed_at=now() WHERE id=$1',[rec])).rejects.toThrow(/immutable/);
  await expect(h.q('UPDATE payroll_employee_advance_recoveries SET reviewed_by=$2 WHERE id=$1',[rec,x.approver.id])).rejects.toThrow(/immutable/);
  await expect(h.q('UPDATE payroll_employee_advance_recoveries SET reviewed_by=NULL,reviewed_at=NULL WHERE id=$1',[rec])).rejects.toThrow(/immutable|review_pair/);
  expect((await h.q('SELECT reviewed_by,reviewed_at FROM payroll_employee_advance_recoveries WHERE id=$1',[rec]))[0]).toEqual(firstReview);
  const approved=await approveDraft(x);expect(approved.status,JSON.stringify(approved.json)).toBe(200);
  await expect(h.q('UPDATE payroll_employee_advance_recoveries SET reviewed_at=now() WHERE id=$1',[rec])).rejects.toThrow(/immutable/);
  await expect(h.q("UPDATE employee_advance_installments SET proposed_amount=1 WHERE id=$1",[march])).rejects.toThrow(/frozen/);
  // A plan cannot be superseded or cancelled while an installment recovery is reserved.
  await expect(endPlan(p,x.approver.id)).rejects.toThrow(/release selected or reserved/);
  await expect(endPlan(p,x.approver.id,'cancelled')).rejects.toThrow(/release selected or reserved/);
  const posted=await x.poster.client.req('POST',`/payroll/drafts/${x.draft}/accounting-post`,{});expect(posted.status,JSON.stringify(posted.json)).toBe(201);
  // Once posted (history), rescheduling future months is allowed.
  await endPlan(p,x.approver.id);const p2=await plan(x,advance,{supersedes:p,first:'2026-04-01',amount:'40.00'});await approvePlan(p2,x.approver.id);
  const row=(await h.q('SELECT status,installment_id,origin,amount::text,reviewed_by FROM payroll_employee_advance_recoveries WHERE id=$1',[rec]))[0]!;
  expect(row).toEqual({status:'posted',installment_id:march,origin:'installment',amount:'10.06',reviewed_by:x.editor.id});
  expect(await h.count("SELECT count(*)::text n FROM journal_lines WHERE journal_entry_id=$1 AND memo='employee_salary_advance_receivable' AND credit=10.06",[posted.json.journal.id])).toBe(1);
  expect(await balance(advance)).toBe('239.94');
  // Correction: recovery row untouched, balance restored, installment cannot be recovered again.
  const req=await h.user('inst-post-req'),appr=await h.user('inst-post-appr'),pst=await h.user('inst-post-pst');
  await h.member(x.co,req.id,['payroll.view','payroll.employee_advance_recovery.correct']);
  await h.member(x.co,appr.id,['payroll.view','payroll.employee_advance_recovery.view','payroll.employee_advance_recovery.correct.approve']);
  await h.member(x.co,pst.id,['payroll.view','payroll.employee_advance_recovery.correct','payroll.accounting.post']);
  for(const u of [req,appr,pst]) await u.client.login();
  const before=(await h.q('SELECT * FROM payroll_employee_advance_recoveries WHERE id=$1',[rec]))[0];
  const c=await req.client.req('POST','/payroll/recovery-corrections',{recovery_id:rec,amount:'10.06',reason:'Reverse a verified installment recovery',accounting_date:'2026-03-15',idempotency_key:randomUUID()});expect(c.status,JSON.stringify(c.json)).toBe(201);
  expect((await appr.client.req('POST',`/payroll/recovery-corrections/${c.json.id}/decision`,{decision:'approve',reason:'Evidence confirms this correction is required'})).status).toBe(200);
  expect((await pst.client.req('POST',`/payroll/recovery-corrections/${c.json.id}/post`,{})).status).toBe(201);
  expect((await h.q('SELECT * FROM payroll_employee_advance_recoveries WHERE id=$1',[rec]))[0]).toEqual(before);
  expect(await balance(advance)).toBe('250.00');
  await expect(link(x,x.draft,advance,march)).rejects.toThrow();
 });

 it('never duplicates a month or loses outstanding balance across deferral, partial recovery and rescheduling',async()=>{
  const x=await fixture('inst-resched');const advance=await issueAdvance(x);const pol=await policy(x);
  const p1=await plan(x,advance);await approvePlan(p1,x.approver.id);
  const march=await installment(x,p1,advance,'2026-03-01',{policyId:pol});
  await installment(x,p1,advance,'2026-04-01',{status:'deferred'});
  const may=await installment(x,p1,advance,'2026-05-01');
  await link(x,x.draft,advance,march,'5.00','manual'); // partial: below the agreed 60.00, no catch-up row exists
  expect((await approveDraft(x)).status).toBe(200);
  expect((await x.poster.client.req('POST',`/payroll/drafts/${x.draft}/accounting-post`,{})).status).toBe(201);
  // May draft open with a selected installment blocks ending the plan until released.
  // PR-C: saving the May payroll line proposes the May installment automatically (no manual link needed).
  const mayDraft=await makeDraft(x,'2026-05-01');
  expect(await h.count("SELECT count(*)::text n FROM payroll_employee_advance_recoveries WHERE installment_id=$1 AND status='selected' AND origin='installment'",[may])).toBe(1);
  await expect(endPlan(p1,x.approver.id)).rejects.toThrow(/release selected/);
  await h.q("UPDATE payroll_employee_advance_recoveries SET status='released',ended_at=clock_timestamp(),end_reason='plan_superseded' WHERE installment_id=$1 AND status='selected'",[may]);
  await endPlan(p1,x.approver.id);
  const p2=await plan(x,advance,{supersedes:p1,first:'2026-04-01',amount:'40.00'});await approvePlan(p2,x.approver.id);
  await expect(installment(x,p2,advance,'2026-04-01')).rejects.toThrow(/employee_advance_installments_month_uidx/);
  await expect(installment(x,p2,advance,'2026-05-01')).rejects.toThrow(/employee_advance_installments_month_uidx/);
  await expect(link(x,mayDraft,advance,may)).rejects.toThrow(/installment link invalid/); // still on the superseded plan
  await h.q("UPDATE employee_advance_installments SET plan_id=$2,agreed_amount='40.00',updated_by=$3 WHERE id=$1",[may,p2,x.owner.id]);
  await expect(h.q("UPDATE employee_advance_installments SET plan_id=$2 WHERE id=$1",[march,p2])).rejects.toThrow(/frozen/);
  await link(x,mayDraft,advance,may);
  expect(await h.count('SELECT count(*)::text n FROM employee_advance_installments WHERE advance_id=$1',[advance])).toBe(3);
  expect(await balance(advance)).toBe('245.00');
  const totals=(await h.q<{principal:string;posted:string}>("SELECT a.amount::text principal,(SELECT COALESCE(sum(amount),0) FROM payroll_employee_advance_recoveries WHERE advance_id=a.id AND status='posted')::text posted FROM employee_salary_advances a WHERE a.id=$1",[advance]))[0]!;
  expect(Number(totals.posted)+Number(await balance(advance))).toBe(Number(totals.principal));
  await expect(h.q('DELETE FROM employee_advance_installments WHERE id=$1',[march])).rejects.toThrow(/immutable/);
 });

 it('rejects first months whose payroll is not editable or whose accounting period is closed, but not open future months',async()=>{
  const x=await fixture('inst-first');const advance=await issueAdvance(x);await policy(x);
  const fy=(await h.q<{id:string}>('SELECT id FROM fiscal_years WHERE company_id=$1',[x.co]))[0]!.id;
  const tryFirst=async(first:string)=>{const p=await plan(x,advance,{first});try{await approvePlan(p,x.approver.id);return 'approved';}
   catch(e){await endPlan(p,x.owner.id,'cancelled');return (e as Error).message;}};
  // March draft approved (not yet posted).
  expect((await approveDraft(x)).status).toBe(200);
  expect(await tryFirst('2026-03-01')).toMatch(/no longer editable/);
  // March posted.
  expect((await x.poster.client.req('POST',`/payroll/drafts/${x.draft}/accounting-post`,{})).status).toBe(201);
  expect(await tryFirst('2026-03-01')).toMatch(/no longer editable/);
  // April draft cancelled: the month can never carry payroll again.
  const april=await makeDraft(x,'2026-04-01');
  const canceller=await h.user('inst-first-cancel');await h.member(x.co,canceller.id,['payroll.view','payroll.edit']);await canceller.client.login();
  expect((await canceller.client.req('POST',`/payroll/drafts/${april}/lifecycle`,{action:'cancel',reason:'Draft created for the wrong month'})).status).toBe(200);
  expect(await tryFirst('2026-04-01')).toMatch(/no longer editable/);
  // May: closed monthly period.
  await h.q("INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,'2026-05-01','2026-05-31','closed') ON CONFLICT(company_id,period_start,period_end) DO UPDATE SET status='closed'",[x.co,fy]);
  expect(await tryFirst('2026-05-01')).toMatch(/closed accounting period/);
  // 2027: closed fiscal year.
  await h.fiscalYear(x.co,'FY2027','2027-01-01','2027-12-31','closed');
  expect(await tryFirst('2027-03-01')).toMatch(/closed accounting period/);
  // June: open draft month is allowed; 2028 has no fiscal year yet and is not restricted.
  await makeDraft(x,'2026-06-01');
  expect(await tryFirst('2026-06-01')).toBe('approved');
  await endPlan((await h.q<{id:string}>("SELECT id FROM employee_advance_installment_plans WHERE advance_id=$1 AND status='approved'",[advance]))[0]!.id,x.approver.id);
  expect(await tryFirst('2028-01-01')).toBe('approved');
 });

 it('isolates companies and writes no journal for policies, plans and installments',async()=>{
  const x=await fixture('inst-iso'),y=await fixture('inst-iso-other');
  const ax=await issueAdvance(x),ay=await issueAdvance(y);const px=await policy(x);await policy(y);
  const journals=async()=>h.count('SELECT count(*)::text n FROM journal_lines WHERE company_id=$1',[x.co]);
  const before=await journals();
  const p=await plan(x,ax);await approvePlan(p,x.approver.id);const mx=await installment(x,p,ax,'2026-03-01',{policyId:px});
  expect(await journals()).toBe(before);
  await expect(h.q(`INSERT INTO employee_advance_installment_plans(company_id,advance_id,employee_id,method,fixed_amount,first_month,idempotency_key,created_by) VALUES($1,$2,$3,'fixed',1,'2026-03-01',$4,$5)`,[x.co,ay,y.employee,randomUUID(),x.owner.id])).rejects.toThrow(/foreign key|must own the advance/);
  await expect(h.q(`INSERT INTO employee_advance_installments(company_id,plan_id,advance_id,employee_id,due_month,created_by,updated_by) VALUES($1,$2,$3,$4,'2026-04-01',$5,$5)`,[y.co,p,ay,y.employee,y.owner.id])).rejects.toThrow(/foreign key|approved plan|link invalid|ownership or lifecycle|policy in force/);
  await expect(h.q("INSERT INTO payroll_employee_advance_recoveries(company_id,draft_id,employee_id,advance_id,amount,status,created_by,installment_id,origin) VALUES($1,$2,$3,$4,1,'selected',$5,$6,'installment')",[y.co,y.draft,y.employee,ay,y.editor.id,mx])).rejects.toThrow(/foreign key|approved plan|link invalid|ownership or lifecycle|policy in force/);
  await expect(h.q("UPDATE employee_advance_installments SET policy_id=(SELECT id FROM payroll_deduction_policies WHERE company_id=$2 LIMIT 1) WHERE id=$1",[mx,y.co])).rejects.toThrow(/foreign key|approved plan|link invalid|ownership or lifecycle|policy in force/);
 });
});
