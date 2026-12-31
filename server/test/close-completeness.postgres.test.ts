import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany, type VatCompany } from './helpers/vat-company';

// EQFAL-REMEDIATION-001 / G-06 and G-15: payroll and unfinished records block the month and the year, every blocker has a way out, and cancelled runs never block.
// Before migration 152 a month and a year closed over an unposted payroll run. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('closing completeness: payroll and unfinished records (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  const payrollMonth = async (co: VatCompany, first: string) => (await co.monthState(first)).blockers.payroll;

  it.each(['company_manager', 'finance_manager'] as const)('an unposted payroll run blocks the month and the year until it is posted, cancelled or invalidated (%s)', async (role) => {
    const co = await vatCompany(h, `pay-${role.slice(0, 3)}`, { liveFrom: '2024-01-01' }); await co.workAs(role); ok(await co.fileVat('2025-01-01', '2025-03-31'), 200);
    const employee = await co.payrollSetup('2025-01-01'), draft = await co.payrollDraft('2025-01-01', employee);
    expect(await payrollMonth(co, '2025-01-01'), 'draft').toBe(1);
    expect((await co.closeMonth('2025-01-01')).json.code).toBe('MONTHLY_CLOSE_BLOCKED');
    expect((await co.yearFindings()).blocker('unposted_payroll_runs')?.count).toBe(1);
    ok(await co.payrollApprove(draft), 200);
    expect(await payrollMonth(co, '2025-01-01'), 'approved, not posted').toBe(1);
    ok(await co.payrollPost(draft));
    expect(await payrollMonth(co, '2025-01-01'), 'posted').toBeUndefined();
    ok(await co.closeMonth('2025-01-01'), 200);

    // Cancelled: out of the books, so it does not block; restored while the month is open: blocks again; invalidated: does not block.
    const second = await co.payrollDraft('2025-02-01', employee);
    ok(await co.payrollLifecycle(second, 'cancel'), 200); expect(await payrollMonth(co, '2025-02-01'), 'cancelled').toBeUndefined();
    ok(await co.payrollLifecycle(second, 'restore'), 200); expect(await payrollMonth(co, '2025-02-01'), 'restored').toBe(1);
    expect((await co.payrollLifecycle(second, 'restore')).json.code, 'restoring an active run').toBe('PAYROLL_CONFLICT');
    ok(await co.payrollApprove(second), 200); ok(await co.payrollLifecycle(second, 'invalidate'), 200); expect(await payrollMonth(co, '2025-02-01'), 'invalidated').toBeUndefined();
    expect((await co.monthState('2025-02-01')).warnings).toMatchObject({ employees_without_payroll: 1 });
    ok(await co.payrollLifecycle(second, 'restore'), 200); ok(await co.payrollApprove(second), 200); ok(await co.payrollPost(second)); ok(await co.closeMonth('2025-02-01'), 200);

    // A cancelled run of a closed month stays cancelled.
    const third = await co.payrollDraft('2025-03-01', employee); ok(await co.payrollLifecycle(third, 'cancel'), 200); ok(await co.closeMonth('2025-03-01'), 200);
    expect(await co.payrollLifecycle(third, 'restore')).toMatchObject({ status: 409, json: { code: 'PAYROLL_PERIOD_INELIGIBLE' } });
    expect((await co.yearFindings()).blocker('unposted_payroll_runs')).toBeUndefined();
    expect(await h.count("SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action='payroll.draft.restore'", [co.id])).toBe(2);
  });

  it('restoring needs payroll.edit, and undoing an invalidation needs payroll.approve and another person', async () => {
    const co = await vatCompany(h, 'pay-sod'), employee = await co.payrollSetup('2025-01-01');
    const user = async (name: string, caps: string[]) => { const u = await h.user(`pay-sod-${name}`); await h.member(co.id, u.id, caps); await u.client.login(); return u; };
    const editor = await user('e', ['payroll.view', 'payroll.edit']), approver = await user('a', ['payroll.view', 'payroll.edit', 'payroll.approve']), second = await user('s', ['payroll.view', 'payroll.edit', 'payroll.approve']), viewer = await user('v', ['payroll.view']);
    co.as(editor.client); const draft = await co.payrollDraft('2025-01-01', employee);
    ok(await co.payrollLifecycle(draft, 'cancel'), 200);
    co.as(viewer.client); expect((await co.payrollLifecycle(draft, 'restore')).status).toBe(403);
    const other = await vatCompany(h, 'pay-other'); expect((await other.payrollLifecycle(draft, 'restore')).status).toBe(404);
    co.as(editor.client); ok(await co.payrollLifecycle(draft, 'restore'), 200);
    co.as(approver.client); ok(await co.payrollApprove(draft), 200);
    co.as(second.client); ok(await co.payrollLifecycle(draft, 'invalidate'), 200);
    co.as(editor.client); expect((await co.payrollLifecycle(draft, 'restore')).status, 'no payroll.approve').toBe(403);
    co.as(approver.client); expect((await co.payrollLifecycle(draft, 'restore')).json.code).toBe('PAYROLL_LIFECYCLE_SEPARATION_OF_DUTIES');
    co.as(second.client); ok(await co.payrollLifecycle(draft, 'restore'), 200);
  });

  it('a requested recovery correction blocks its month until it is withdrawn', async () => {
    const co = await vatCompany(h, 'pay-corr'); await co.workAs('finance_manager');
    const employee = await co.payrollSetup('2025-01-01'), draft = await co.payrollDraft('2025-01-01', employee);
    const user = (await h.q<{ id: string }>("SELECT user_id id FROM memberships WHERE company_id=$1 AND role_id IN (SELECT id FROM roles WHERE company_id=$1 AND authorization_policy_key='finance_manager')", [co.id]))[0]!.id;
    // A posted recovery needs a whole advance cycle; its own rules are tested in payroll-posting. Here only the pending request matters, so the evidence rows are inserted directly.
    ok(await co.payrollApprove(draft), 200); ok(await co.payrollPost(draft));
    const c = await h.db.connect();
    try {
      await c.query("SET session_replication_role='replica'");
      const advance = '11111111-1111-4111-8111-111111111111', recovery = '22222222-2222-4222-8222-222222222222', journal = (await c.query("SELECT j.id,l.id line FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id WHERE j.company_id=$1 AND j.source_type='payroll' LIMIT 1", [co.id])).rows[0];
      await c.query("INSERT INTO payroll_employee_advance_recoveries(id,company_id,draft_id,employee_id,advance_id,amount,status,journal_entry_id,journal_line_id,created_by) VALUES($1,$2,$3,$4,$5,100,'posted',$6,$7,$8)", [recovery, co.id, draft, employee, advance, journal.id, journal.line, user]);
      await c.query("INSERT INTO payroll_recovery_corrections(id,company_id,recovery_id,amount,reason,requested_by,accounting_date) VALUES('33333333-3333-4333-8333-333333333333',$1,$2,50,'Wrong amount recovered',$3,'2025-02-10')", [co.id, recovery, user]);
    } finally { await c.query("SET session_replication_role='origin'"); c.release(); }
    expect(await payrollMonth(co, '2025-01-01')).toBeUndefined(); expect(await payrollMonth(co, '2025-02-01')).toBe(1);
    expect((await co.yearFindings()).blocker('pending_payroll_corrections')?.count).toBe(1);
    ok(await co.req('POST', '/payroll/recovery-corrections/33333333-3333-4333-8333-333333333333/withdraw', { reason: 'Not needed after all' }), 200);
    expect(await payrollMonth(co, '2025-02-01')).toBeUndefined(); expect((await co.yearFindings()).blocker('pending_payroll_corrections')).toBeUndefined();
  });

  it('a submitted invoice blocks also a company that is not registered for VAT; a draft invoice and an undated document are notices for the month', async () => {
    const co = await vatCompany(h, 'fin-inv', { profile: false, mapVat: false });
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
      VALUES($1,1,'approved','IFRS','SAR','SAR','2024-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2024-01-01',$2,$2,NOW())`, [co.id, co.owner.id]);
    const invoice = ok(await co.req('POST', '/invoices', { direction: 'sales', counterparty_id: co.customer, issue_date: '2025-03-10', due_date: null, supply_date: null, tax_point_date: '2025-03-10', external_reference: null, notes: null, source_document_id: null, lines: [{ description: 'Service', quantity: '1', unit_price: '100.00', vat_rate: '0', vat_treatment: 'out_of_scope' }] })).invoice;
    expect(await co.monthState('2025-03-01')).toMatchObject({ blockers: { documents: 0 }, warnings: { draft_invoices: 1 } });
    const sent = ok(await co.req('POST', `/invoices/${invoice.id}/submit`, { version: invoice.version }), 200).invoice;
    expect((await co.monthState('2025-03-01')).blockers.documents).toBe(1); expect((await co.closeMonth('2025-03-01')).status).toBe(409);
    expect((await co.yearFindings()).blocker('submitted_invoices')?.count).toBe(1);
    const back = ok(await co.req('POST', `/invoices/${invoice.id}/return`, { version: sent.version, reason: 'Correct it' }), 200).invoice;
    ok(await co.req('POST', `/invoices/${invoice.id}/cancel`, { version: back.version, reason: 'Not issued' }), 200);
    await h.q("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status) VALUES($1,$2,'undated.pdf','application/pdf',10,'k-undated',$3,'needs_review')", [co.id, co.owner.id, 'a'.repeat(64)]);
    expect(await co.monthState('2025-03-01')).toMatchObject({ blockers: { documents: 0 }, warnings: { undated_documents: 1 } });
    ok(await co.closeMonth('2025-03-01'), 200);
    const findings = await co.yearFindings(); expect(findings.blocker('undated_documents')?.count).toBe(1); expect(findings.blocker('submitted_invoices')).toBeUndefined();
    await h.q("UPDATE documents SET status='rejected' WHERE company_id=$1 AND document_date IS NULL", [co.id]);
    expect((await co.yearFindings()).blocker('undated_documents')).toBeUndefined();
  });

  it('a related-party draft blocks the year too, and a profile that still needs a VAT decision blocks it', async () => {
    const co = await vatCompany(h, 'fin-rp', { profile: false });
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
      VALUES($1,1,'approved','IFRS','SAR','SAR','2024-01-01','needs_review','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2024-01-01',$2,$2,NOW())`, [co.id, co.owner.id]);
    const c = await h.db.connect();
    try {
      await c.query("SET session_replication_role='replica'");
      await c.query("INSERT INTO related_party_transactions(company_id,related_party_id,transaction_type,channel,amount,transaction_date,reference,status,created_by) VALUES($1,gen_random_uuid(),'loan_received','cash',100,'2025-05-05','R-1','draft',$2)", [co.id, co.owner.id]);
    } finally { await c.query("SET session_replication_role='origin'"); c.release(); }
    const findings = await co.yearFindings();
    expect(findings.blocker('related_party_transactions_draft')?.count).toBe(1);
    expect(findings.blocker('vat_status_needs_review')?.count).toBe(1); expect(findings.warning('vat_profile_needs_review')).toBeUndefined();
  });

  it('the year does not close over a VAT difference, unmapped VAT accounts or an unclassified cash account, and each has its way out', async () => {
    const co = await vatCompany(h, 'fin-exits', { mapVat: false }); await co.workAs('finance_manager');
    const d = await co.doc('sale', '1150.00', '2025-01-10'); ok(await co.review(d, '2025-01-10', '1000.00', '150.00'), 200); const o = await co.obligation(d, '1150.00', '2025-01-10', 'receivable');
    await co.journal('2025-01-02', [[co.a.bank, '500.00', '0'], [co.a.revenue, '0', '500.00']]);
    let findings = await co.yearFindings(); expect(findings.blocker('vat_accounts_missing')).toBeDefined(); expect(findings.blocker('cash_flow_unmapped_accounts')).toMatchObject({ count: 1 });

    for (const [key, value] of [['vat_output', co.a.vatOut], ['vat_input', co.a.vatIn], ['vat_settlement', co.a.vatPay]] as const) ok(await co.map(key, value), 200);
    ok(await co.req('PATCH', `/accounts/${co.a.revenue}/classification`, { cash_flow_category: 'operating' }), 200);
    await co.journal('2025-01-10', [[co.a.ar, '1150.00', '0'], [co.a.revenue, '0', '1000.00'], [co.a.vatOut, '0', '150.00']], { source_type: 'obligation', source_id: o });
    findings = await co.yearFindings(); for (const code of ['vat_accounts_missing', 'cash_flow_unmapped_accounts', 'vat_ledger_difference']) expect(findings.blocker(code), code).toBeUndefined();

    const version = (await h.q<{ version: number }>('SELECT version FROM document_vat_reviews WHERE document_id=$1', [d]))[0]!.version;
    ok(await co.req('PUT', `/documents/${d}/vat-review`, { tax_date: '2025-01-10', treatment: 'standard', taxable_amount: '1010.00', vat_amount: '140.00', review_status: 'reviewed', version }), 200);
    expect((await co.yearFindings()).blocker('vat_ledger_difference')).toMatchObject({ count: 1 });
    ok(await co.correct(await co.difference(d), '2025-01-31', co.a.revenue)); expect((await co.yearFindings()).blocker('vat_ledger_difference')).toBeUndefined();
  });

  it('the new controls never touch a year that is already closed', async () => {
    const co = await vatCompany(h, 'fin-closed'); await co.payrollDraft('2025-01-01', await co.payrollSetup('2025-01-01'));
    const open = ok(await co.req('GET', `/annual-closing/${co.fy}`), 200);
    expect(open.domains.payroll).toMatchObject({ blocker_count: 1 }); expect(open.domains.vat.summary).toMatchObject({ missing_periods: 4 });
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
    const closed = ok(await co.req('GET', `/annual-closing/${co.fy}`), 200);
    expect(closed.domains.payroll).toBeUndefined(); expect(closed.domains.vat.summary).toEqual({ incomplete_periods: 0, boundary_review_periods: 0 });
  });
});
