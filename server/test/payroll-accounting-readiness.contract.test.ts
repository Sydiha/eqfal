import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(new URL('../migrations/117_payroll_accounting_readiness.sql', import.meta.url), 'utf8');
const service = readFileSync(new URL('../src/modules/payroll/payroll-accounting.ts', import.meta.url), 'utf8');
const router = readFileSync(new URL('../src/modules/payroll/payroll.router.ts', import.meta.url), 'utf8');

describe('PAYROLL-02 accounting readiness contract', () => {
  it('adds tenant-scoped mappings with exact account identities and no default grants or data backfill', () => {
    expect(migration).toContain('UNIQUE (company_id, mapping_key)');
    expect(migration).toContain('FOREIGN KEY (account_id, company_id) REFERENCES accounts(id, company_id)');
    for (const key of ['earnings_expense','employer_contribution_expense','net_payroll_liability','employee_deduction_liability','employer_contribution_liability']) expect(migration).toContain(`'${key}'`);
    for (const cap of ['payroll.accounting.mapping.view','payroll.accounting.mapping.manage','payroll.accounting.preview']) expect(migration).toContain(`('${cap}', FALSE)`);
    expect(migration).not.toMatch(/INSERT INTO role_capabilities/i);
    expect(migration).not.toMatch(/INSERT INTO payroll_account_mappings/i);
    expect(service).toContain("account_type !== required.type");
    expect(service).toContain('!account.is_active');
  });

  it('requires explicit payroll/mapping permissions and keeps preview reads informational', () => {
    expect(router).toContain("requireCapability('payroll.accounting.mapping.view')");
    expect(router).toContain("requireCapability('payroll.accounting.mapping.manage')");
    expect(router).toContain("requireCapability('payroll.accounting.preview')");
    expect(router).toContain("'/payroll/drafts/:id/accounting-preview'");
    expect(service).toContain('side_effects: false');
    expect(service).toContain("authority: 'informational_only'");
    expect(service).toContain('posting_revalidation_required: true');
    expect(service).toContain('ecc_employee_deduction_overlap');
    const readiness = service.slice(service.indexOf('  private async calculateReadiness'));
    expect(readiness).not.toContain('INSERT INTO journal_entries');
    expect(readiness).not.toContain('postJournalInTransaction');
  });

  it('lets preview readers inspect posting blockers while leaving posting behind its explicit capability', () => {
    expect(router).toContain("capabilities.includes('payroll.accounting.preview')||capabilities.includes('payroll.accounting.post')");
    expect(router).toContain("'/payroll/drafts/:id/accounting-post-status',...read,requirePostingStatusRead");
    expect(router).toContain("'/payroll/drafts/:id/accounting-post',requireSameOrigin,...read,requireCapability('payroll.accounting.post')");
    expect(router).toContain("'/payroll/settlements',requireSameOrigin,...read,requireCapability('payroll.settlement.create'),requireCapability('bank.view')");
    const status = service.slice(service.indexOf('  async postingStatus('), service.indexOf('  async post('));
    expect(status).toContain('this.preview(companyId, draftId)');
    expect(status).toContain('WHERE d.company_id=$1 AND d.id=$2');
    expect(status).not.toMatch(/\b(INSERT|UPDATE|DELETE|postJournalInTransaction)\b/);
  });

  it('does not delegate accounting readiness capabilities through access.full_access.grant alone', () => {
    const memberships = readFileSync(new URL('../src/modules/memberships/membership.service.ts', import.meta.url), 'utf8');
    expect(memberships).toContain("new Set(['payroll.approve'])");
    expect(memberships).not.toContain("'payroll.accounting.mapping.view','payroll.accounting.mapping.manage','payroll.accounting.preview'");
  });

  it('uses decimal-safe arithmetic and identifies supported ECC overlaps and source-less journal ambiguity', () => {
    // The shared halala arithmetic of payroll: integers only, never a float.
    expect(service).toMatch(/import \{ cents, decimal as money \} from '\.\/advance-recovery-proposal'/);
    expect(readFileSync(new URL('../src/modules/payroll/advance-recovery-proposal.ts', import.meta.url), 'utf8')).toContain('BigInt(');
    expect(service).not.toContain('parseFloat');
    expect(service).toContain("r.status='approved'");
    expect(service).toContain('a.allocation_month=$2::date');
    expect(service).toContain('journal_entries WHERE company_id=$1 AND source_type IS NULL');
    expect(service).toContain("code: 'manual_journal_review'");
  });
});
