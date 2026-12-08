import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// ADVANCE-PLAN-01 / PR-B: static contracts for the policy and installment plan APIs.
const read=(p:string)=>readFileSync(new URL(p,import.meta.url),'utf8');
const plan=read('../src/modules/employee-advances/advance-installment-plan.service.ts');
const policy=read('../src/modules/payroll/deduction-policy.service.ts');
const router=read('../src/modules/employee-advances/advance-installment.router.ts');
const app=read('../src/app.ts');

describe('advance installment API contracts',()=>{
 it('keeps scheduling as intent: no journal, bank or payroll recovery writes',()=>{
  for(const src of [plan,policy]){
   expect(src).not.toMatch(/INSERT INTO (journal_entries|journal_lines|bank_transaction_matches|payroll_employee_advance_recoveries|payroll_drafts)/);
   expect(src).not.toMatch(/UPDATE (journal_entries|bank_transactions|payroll_employee_advance_recoveries|payroll_drafts|employee_salary_advances)\b/);
  }
 });
 it('guards every write with capabilities, same-origin, company scope and independent approval',()=>{
  expect(router.match(/\.(post|put|patch)\('/g)!.length).toBe(10);
  expect(router.match(/\.\.\.write/g)!.length).toBe(10);
  for(const cap of ['payroll.deduction_policy.manage','payroll.deduction_policy.approve','employee_salary_advance.installment.manage','employee_salary_advance.installment.approve']) expect(router).toContain(`requireCapability('${cap}')`);
  expect(plan).toContain('hasPrivilegedFinancialAuthority');expect(policy).toContain('hasPrivilegedFinancialAuthority');
  expect(plan).not.toMatch(/WHERE id=\$1(?! AND company_id)/);
  expect(app).toContain("app.use('/api', advanceInstallmentRouter)");
 });
 it('uses optimistic row versions, transactional audit and stable error codes',()=>{
  expect(plan).toContain('xmin::text row_version');expect(policy).toContain('xmin::text row_version');
  for(const a of ['installment_plan.create','installment_plan.approve','installment_plan.supersede','installment_plan.cancel','installment.schedule','installment.defer']) expect(plan).toContain(`'employee_salary_advance.${a}'`);
  for(const a of ['create','update','approve','retire']) expect(policy).toContain(`'payroll.deduction_policy.${a}'`);
  expect(plan).toContain("'ADVANCE_INSTALLMENT_RECOVERY_SELECTED'");expect(plan).toContain("'ADVANCE_INSTALLMENT_RECOVERY_ACTIVE'");
 });
});
