import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001 / G-17: a company manager or a finance manager may confirm a bank entry they posted themselves; others still need a second person. The opening cash
// count has the same rule in opening-balance-reconciliation.http.postgres. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('confirming your own manual bank entry (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  const lineOf = async (journal: string, account: string) => (await h.q<{ id: string }>('SELECT id FROM journal_lines WHERE journal_entry_id=$1 AND account_id=$2', [journal, account]))[0]!.id;
  const body = (bank: string) => ({ bank_account_id: bank, evidence_reference: 'statement:1', rationale: 'Checked against the bank statement of the month' });

  it.each(['company_manager', 'finance_manager'] as const)('%s confirms their own entry, and the audit record says it was a self review', async (role) => {
    const co = await vatCompany(h, `self-${role.slice(0, 3)}`), user = await co.workAs(role);
    const journal = await co.journal('2025-02-01', [[co.a.bank, '500.00', '0'], [co.a.capital, '0', '500.00']]), line = await lineOf(journal, co.a.bank), url = `/accounting/bank-journal-uncertainties/${line}/clear`;
    const other = await vatCompany(h, `self-x-${role.slice(0, 3)}`); await other.workAs(role); expect((await other.req('POST', url, body(co.bank))).json.code, 'another company').toBe('ACCOUNTING_UNCERTAINTY_NOT_OPEN');
    ok(await co.req('POST', url, body(co.bank)));
    expect((await h.q<{ after_data: any }>("SELECT after_data FROM audit_log WHERE company_id=$1 AND action='accounting.manual_bank_uncertainty.clear' AND actor_user_id=$2", [co.id, user.id]))[0]!.after_data).toMatchObject({ self_review: true, privileged_role_override: true });
    expect((await co.req('POST', url, body(co.bank))).json.code).toBe('ACCOUNTING_UNCERTAINTY_NOT_OPEN');
  });

  it('a user without the role, and a Full Access member, still need another person; the database refuses it too', async () => {
    const co = await vatCompany(h, 'self-no'), clerk = await h.user('self-clerk');
    await h.member(co.id, clerk.id, ['accounting.view', 'accounting.journal.create', 'accounting.journal.edit', 'accounting.journal.post']); await clerk.client.login();
    const second = await h.user('self-second'); await h.member(co.id, second.id, ['accounting.view', 'accounting.journal.post']); await second.client.login();
    for (const [name, client, id] of [['clerk', clerk.client, clerk.id], ['full access', co.owner.client, co.owner.id]] as const) {
      co.as(client); const line = await lineOf(await co.journal('2025-02-01', [[co.a.bank, '500.00', '0'], [co.a.capital, '0', '500.00']]), co.a.bank), url = `/accounting/bank-journal-uncertainties/${line}/clear`;
      expect((await co.req('POST', url, body(co.bank))).json.code, name).toBe('ACCOUNTING_UNCERTAINTY_SELF_REVIEW');
      await expect(h.q(`INSERT INTO manual_bank_journal_uncertainty_reviews(company_id,journal_line_id,journal_entry_id,bank_account_id,bank_ledger_account_id,reviewed_by,evidence_reference,rationale)
        SELECT company_id,id,journal_entry_id,$2,account_id,$3,'statement:1','Checked against the bank statement' FROM journal_lines WHERE id=$1`, [line, co.bank, id]), name).rejects.toThrow();
      co.as(second.client); ok(await co.req('POST', url, body(co.bank)));
    }
    expect(await h.count("SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action='accounting.manual_bank_uncertainty.clear' AND after_data->>'self_review'='false'", [co.id])).toBe(2);
  });
});
