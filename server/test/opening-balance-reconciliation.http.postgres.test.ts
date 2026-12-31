import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { acceptAllIncomplete } from './helpers/ob-exceptions';
import { ACCOUNTANT_CAPABILITIES, FINANCE_MANAGER_DEFAULT_CAPABILITIES } from '../src/modules/memberships/default-role-capabilities';

// C4-P2a: opening balance reconciliation gate over real HTTP + PostgreSQL. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const BLOCKED = 'OPENING_BALANCE_RECONCILIATION_BLOCKED';

describeDatabase('opening balance reconciliation gate (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let documentStorage = '';
  beforeAll(async () => { documentStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'eqfal-cash-evidence-')); process.env['DOCUMENT_STORAGE_DIR'] = documentStorage; h = await startHarness(); });
  afterAll(() => { h.close(); fs.rmSync(documentStorage, { recursive: true, force: true }); });

  async function setup(label: string) {
    const owner = await h.user(`${label}-own`);
    const accountant = await h.user(`${label}-acc`);
    const manager = await h.user(`${label}-fm`);
    const viewer = await h.user(`${label}-view`);
    const noCap = await h.user(`${label}-none`);
    const id = await h.company(label, owner.id);
    await h.member(id, accountant.id, [...ACCOUNTANT_CAPABILITIES]);
    await h.member(id, manager.id, [...FINANCE_MANAGER_DEFAULT_CAPABILITIES]);
    await h.member(id, viewer.id, ['opening_balance.view']);
    await h.member(id, noCap.id, ['obligation.view']);
    for (const u of [owner, accountant, manager, viewer, noCap]) await u.client.login();
    const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    await h.q(
      `INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','not_registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW())`, [id, owner.id]);
    const bankGl = await h.account(id, 'OB-BANK', 'asset', 'current_asset');
    const bankGl2 = await h.account(id, 'OB-BANK2', 'asset', 'current_asset');
    const cashGl = await h.account(id, 'OB-CASH', 'asset', 'current_asset');
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=ANY($1::uuid[])", [[bankGl, bankGl2]]);
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [cashGl]);
    const ar = await h.account(id, 'OB-AR', 'asset', 'current_asset');
    const arChild = await h.account(id, 'OB-AR-1', 'asset', 'current_asset');
    await h.q('UPDATE accounts SET parent_account_id=$2 WHERE id=$1', [arChild, ar]);
    const ap = await h.account(id, 'OB-AP', 'liability', 'current_liability');
    const equity = await h.account(id, 'OB-EQ', 'equity', 'equity');
    const other = await h.account(id, 'OB-OTHER', 'asset', 'current_asset');
    for (const [key, acc] of [['receivable', ar], ['payable', ap]] as const) {
      await h.q('INSERT INTO invoice_account_mappings(company_id,mapping_key,account_id,updated_by_user_id) VALUES($1,$2,$3,$4)', [id, key, acc, owner.id]);
    }
    const mkBank = async (name: string, currency = 'SAR') =>
      (await h.q<{ id: string }>('INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,$2,$3,$4) RETURNING id', [id, name, currency, owner.id]))[0]!.id;
    const bank = await mkBank('Main');
    const cp = (await h.q<{ id: string }>("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'Customer A','customer',$2) RETURNING id", [id, owner.id]))[0]!.id;
    const cp2 = (await h.q<{ id: string }>("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'Supplier B','supplier',$2) RETURNING id", [id, owner.id]))[0]!.id;
    return { id, fy, owner, accountant, manager, viewer, noCap, bankGl, bankGl2, cashGl, ar, arChild, ap, equity, other, bank, cp, cp2, mkBank };
  }
  type Co = Awaited<ReturnType<typeof setup>>;
  const uploadCount = async (co: Co, label: string) => {
    const response = await fetch(`${h.base}/api/documents`, { method: 'POST', headers: { origin: h.base, cookie: co.accountant.client.cookie, 'content-type': 'application/pdf', 'x-file-name': `${label}.pdf` }, body: new Uint8Array(Buffer.from(`%PDF-1.4\nphysical count ${label}\n`)) });
    expect(response.status).toBe(201);
    return (await response.json() as { document: { id: string } }).document.id;
  };
  const replaceCount = async (co: Co, documentId: string) => {
    const response = await fetch(`${h.base}/api/documents/${documentId}/file`, { method: 'PUT', headers: { origin: h.base, cookie: co.accountant.client.cookie, 'content-type': 'application/pdf', 'x-file-name': 'recount.pdf', 'if-match': '1' }, body: new Uint8Array(Buffer.from('%PDF-1.4\nrevised physical count\n')) });
    return response.status;
  };

  const link = (co: Co, bank = co.bank, account = co.bankGl, from = '2025-01-01') =>
    h.q('INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,$4,$5)', [co.id, bank, account, from, co.owner.id]);
  const statement = (co: Co, closing: string, bank = co.bank, end = '2025-12-31', status = 'confirmed') =>
    h.q(`INSERT INTO bank_statement_balances(company_id,bank_account_id,currency_code,statement_ref,period_start,period_end,closing_balance,status,confirmed_by,confirmed_at,created_by)
         VALUES($1,$2,'SAR',$3,'2025-12-01',$4,$5,$6,$7,CASE WHEN $6='confirmed' THEN NOW() END,$8)`, [co.id, bank, `S-${randomUUID().slice(0, 6)}`, end, closing, status, status === 'confirmed' ? co.owner.id : null, co.owner.id]);
  const obligation = async (co: Co, direction: 'receivable' | 'payable', amount: string, counterparty = direction === 'receivable' ? co.cp : co.cp2, o: { source_type?: string; recognized_on?: string } = {}) =>
    (await h.q<{ id: string }>(
      `INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,$2,$3,$4,$5,'confirmed',$6,$7) RETURNING id`,
      [co.id, direction, counterparty, amount, o.recognized_on ?? '2026-01-01', o.source_type ?? 'opening_balance', co.owner.id]))[0]!.id;
  const addItem = async (co: Co, body: Record<string, unknown>) => {
    const r = await co.accountant.client.req('POST', `/opening-balances/${co.fy}/items`, { source_type: 'original_document', confidence: 'high', ...body });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.item as { id: string; version: number };
  };
  const bankItem = (co: Co, amount: string, o: Record<string, unknown> = {}) => addItem(co, { category: 'bank', account_id: co.bankGl, amount, balance_side: 'debit', bank_account_id: co.bank, ...o });
  const arItem = (co: Co, amount: string, obligation_id: string | null, o: Record<string, unknown> = {}) =>
    addItem(co, { category: 'receivable', account_id: co.ar, amount, balance_side: 'debit', ...(obligation_id ? { obligation_id, counterparty_id: co.cp } : {}), ...o });
  const balance = (co: Co, amount: string) => addItem(co, { category: 'equity', account_id: co.equity, amount, balance_side: 'credit' });
  /** The real trial-balance import path (the only source of genuine aggregate rows). */
  const importTb = async (co: Co, rows: Array<{ account: string; category: string; debit?: string; credit?: string }>) => {
    const r = await co.accountant.client.req('POST', `/opening-balances/${co.fy}/import`, {
      confirm: true, file_name: 'tb.csv',
      items: rows.map((x, i) => ({ row: i + 1, account_id: x.account, debit: x.debit ?? '0.00', credit: x.credit ?? '0.00', category: x.category })),
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.items as Array<{ id: string; version: number }>;
  };
  const patch = (co: Co, it: { id: string; version: number }, body: Record<string, unknown>) =>
    co.accountant.client.req('PATCH', `/opening-balances/${co.fy}/items/${it.id}`, { version: it.version, ...body });
  const submit = (co: Co) => co.manager.client.req('POST', `/opening-balances/${co.fy}/submit-review`, {});
  const accept = async (co: Co) => { const r = await acceptAllIncomplete(co.manager.client, co.fy); expect([200, 201]).toContain(r.status); };
  const acceptAsManager = async (co: Co) => {
    const listed = await co.manager.client.req('GET', `/opening-balances/${co.fy}/exceptions`);
    expect(listed.status).toBe(200);
    const issues = (listed.json.issues as Array<{ acceptable: boolean; issue_key: string; evidence_fingerprint: string; code: string; detail?: Record<string, string> }>).filter((i) => i.acceptable);
    const accepted = await co.manager.client.req('POST', `/opening-balances/${co.fy}/exceptions`, issues.map((i) => ({
      issue_key: i.issue_key, evidence_fingerprint: i.evidence_fingerprint, reason: 'User-declared cash count accepted for UAT',
      ...(i.code === 'OB_SUBLEDGER_TOTAL_DIFFERENCE' ? { acknowledged_difference: i.detail?.difference } : {}),
    })));
    expect(accepted.status).toBe(201);
  };
  const approve = (co: Co) => co.manager.client.req('POST', `/opening-balances/${co.fy}/approve`, {});
  const report = (co: Co) => co.viewer.client.req('GET', `/opening-balances/${co.fy}/reconciliation`);
  const reviewStatus = async (co: Co) => (await h.q<{ status: string }>('SELECT status FROM opening_balance_reviews WHERE company_id=$1', [co.id]))[0]?.status;
  const journals = (co: Co) => h.count('SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1', [co.id]);
  const issueCodes = (r: { json: any }) => (r.json.issues as Array<{ code: string }>).map((i) => i.code);

  it('serves a read-only report to opening_balance.view holders only, and writes nothing', async () => {
    const co = await setup('rep');
    await link(co); await statement(co, '1000.00');
    await bankItem(co, '1000.00'); await balance(co, '1000.00');
    const before = [await h.count('SELECT COUNT(*)::text n FROM audit_log WHERE company_id=$1', [co.id]), await journals(co), await h.count('SELECT COUNT(*)::text n FROM opening_balance_items WHERE company_id=$1', [co.id])];
    const r = await report(co);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 'verified', blocking: false, as_of_date: '2026-01-01', review_status: 'draft' });
    expect(r.json.sections.bank).toMatchObject({ status: 'verified', item_count: 1, gl_total: '1000.00' });
    expect((await co.noCap.client.req('GET', `/opening-balances/${co.fy}/reconciliation`)).status).toBe(403);
    expect([await h.count('SELECT COUNT(*)::text n FROM audit_log WHERE company_id=$1', [co.id]), await journals(co), await h.count('SELECT COUNT(*)::text n FROM opening_balance_items WHERE company_id=$1', [co.id])]).toEqual(before);
  });

  it('verified path: allocated bank, several obligations for one counterparty and a child control account submit and approve into one journal', async () => {
    const co = await setup('ok');
    await link(co); await statement(co, '5000.00');
    const o1 = await obligation(co, 'receivable', '100.00'), o2 = await obligation(co, 'receivable', '250.50'), o3 = await obligation(co, 'payable', '40.00');
    await bankItem(co, '5000.00');
    await arItem(co, '100.00', o1); await arItem(co, '250.50', o2, { account_id: co.arChild });
    await addItem(co, { category: 'payable', account_id: co.ap, amount: '40.00', balance_side: 'credit', obligation_id: o3, counterparty_id: co.cp2 });
    await balance(co, '5310.50');
    const rep = await report(co);
    expect(rep.json.status, JSON.stringify(rep.json.issues)).toBe('verified');
    expect(rep.json.sections.receivable).toMatchObject({ gl_total: '350.50', subledger_total: '350.50' });
    expect((await submit(co)).status).toBe(200);
    expect((await approve(co)).status).toBe(200);
    expect(await reviewStatus(co)).toBe('approved');
    expect(await journals(co)).toBe(1);
  });

  it('cash on hand records user-declared evidence as unverified, then flows through approval, trial balance, financial position, and cash flow', async () => {
    const co = await setup('cash');
    const cash = await addItem(co, { category: 'cash_on_hand', account_id: co.cashGl, amount: '5000.00', balance_side: 'debit', source_type: 'original_document', source_reference: 'PHYSICAL-COUNT-2025-12-31', confidence: 'high' });
    await balance(co, '5000.00');
    const rep = await report(co);
    expect(rep.status).toBe(200);
    expect(rep.json).toMatchObject({ status: 'incomplete_evidence', blocking: false });
    expect(rep.json.sections.cash_on_hand).toMatchObject({ status: 'incomplete_evidence', item_count: 1, gl_total: '5000.00' });
    expect(rep.json.issues).toMatchObject([expect.objectContaining({ code: 'OB_PHYSICAL_CASH_EVIDENCE_USER_DECLARED', detail: expect.objectContaining({ evidence: 'user_declared', independently_verified: 'false' }) })]);
    expect(rep.json.sections.bank.item_count).toBe(0);
    expect((await submit(co)).status).toBe(200);
    const cashIssue = (await co.manager.client.req('GET', `/opening-balances/${co.fy}/cash-verifications`)).json.items[0].issue;
    expect((await co.manager.client.req('POST', `/opening-balances/${co.fy}/cash-verifications/${cash.id}`, { issue_key: cashIssue.issue_key, evidence_fingerprint: cashIssue.evidence_fingerprint, evidence_reference: 'PHYSICAL-COUNT-2025-12-31', decision: 'verified', rationale: 'Reviewed the typed reference only; no document is attached.' })).status).toBe(409);
    await acceptAsManager(co);
    expect((await approve(co)).status).toBe(200);
    const posted = await h.q<{ debit: string; credit: string; entry_type: string }>(
      `SELECT l.debit::text,l.credit::text,j.entry_type FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND l.account_id=$2`, [co.id, co.cashGl]);
    expect(posted).toEqual([{ debit: '5000.00', credit: '0.00', entry_type: 'opening_balance' }]);
    const tb = await co.accountant.client.req('GET', `/trial-balance?fiscal_year_id=${co.fy}`);
    expect(tb.status).toBe(200);
    expect(tb.json.accounts.find((a: { account_id: string }) => a.account_id === co.cashGl)).toMatchObject({ debit_balance: '5000.00' });
    expect(Number(tb.json.accounts.find((a: { account_id: string }) => a.account_id === co.cashGl).credit_balance)).toBe(0);
    const position = await co.accountant.client.req('GET', `/financial-statements/financial-position?fiscal_year_id=${co.fy}`);
    expect(position.status).toBe(200);
    expect(position.json.accounts.find((a: { account_id: string }) => a.account_id === co.cashGl)).toMatchObject({ statement_category: 'current_asset', amount: '5000.00' });
    const flow = await co.accountant.client.req('GET', `/financial-statements/cash-flow?fiscal_year_id=${co.fy}`);
    expect(flow.status).toBe(200);
    expect(flow.json).toMatchObject({ opening_cash_and_cash_equivalents: '5000.00', closing_cash_and_cash_equivalents: '5000.00', net_change_in_cash_and_cash_equivalents: '0.00' });
    expect(cash.id).toBeTruthy();
  });

  it('requires an authorized, separate reviewer and clears only reviewed cash evidence', async () => {
    const co = await setup('cash-verify');
    const foreign = await setup('cash-foreign-document');
    const foreignDocument = await uploadCount(foreign, 'foreign-count');
    expect((await co.accountant.client.req('POST', `/opening-balances/${co.fy}/items`, { category: 'cash_on_hand', account_id: co.cashGl, amount: '1.00', balance_side: 'debit', source_type: 'original_document', source_reference: 'FOREIGN', source_document_id: foreignDocument, confidence: 'high' })).status).toBe(400);
    const documentId = await uploadCount(co, 'count-verify');
    const cash = await addItem(co, { category: 'cash_on_hand', account_id: co.cashGl, amount: '5000.00', balance_side: 'debit', source_reference: 'COUNT-2025-12-31', source_document_id: documentId });
    await balance(co, '5000.00');
    expect((await submit(co)).status).toBe(200);
    const path = `/opening-balances/${co.fy}/cash-verifications/${cash.id}`;
    const listed = await co.manager.client.req('GET', `/opening-balances/${co.fy}/cash-verifications`);
    expect(listed.json.items[0]).toMatchObject({ document_id: documentId, document_accessible: true });
    expect((await co.manager.client.req('GET', `/documents/${documentId}/file`)).status).toBe(200);
    expect((await co.viewer.client.req('GET', `/documents/${documentId}/file`)).status).toBe(403);
    const issue = listed.json.items[0].issue;
    const body = { issue_key: issue.issue_key, evidence_fingerprint: issue.evidence_fingerprint, evidence_reference: 'COUNT-2025-12-31', decision: 'verified', rationale: 'Count sheet and physical cash were checked independently.' };
    expect((await co.accountant.client.req('POST', path, body)).status).toBe(403);
    const limited = await h.user('cash-limited-reviewer');
    await h.member(co.id, limited.id, ['opening_balance.view', 'opening_balance.evidence.verify']);
    await limited.client.login();
    expect((await limited.client.req('POST', path, body)).status).toBe(403);
    expect((await limited.client.req('GET', `/documents/${documentId}/file`)).status).toBe(403);
    expect((await co.manager.client.req('POST', path, body)).status).toBe(201);
    expect((await report(co)).json.sections.cash_on_hand.status).toBe('verified');
    expect((await co.manager.client.req('GET', `/opening-balances/${co.fy}/exceptions`)).json.required_count).toBe(0);
    expect((await approve(co)).status).toBe(200);

    const other = await setup('cash-preparer');
    const ownDocument = await uploadCount(other, 'count-preparer');
    const own = await addItem(other, { category: 'cash_on_hand', account_id: other.cashGl, amount: '100.00', balance_side: 'debit', source_reference: 'COUNT-OTHER', source_document_id: ownDocument });
    await balance(other, '100.00');
    await h.q('UPDATE opening_balance_reviews SET prepared_by=$2 WHERE company_id=$1', [other.id, other.manager.id]);
    expect((await submit(other)).status).toBe(200);
    const ownIssue = (await other.manager.client.req('GET', `/opening-balances/${other.fy}/cash-verifications`)).json.items[0].issue;
    expect((await other.manager.client.req('POST', `/opening-balances/${other.fy}/cash-verifications/${own.id}`, { ...body, issue_key: ownIssue.issue_key, evidence_fingerprint: ownIssue.evidence_fingerprint, evidence_reference: 'COUNT-OTHER' })).status).toBe(403);
    const sysAdmin = await h.user('cash-admin-preparer');
    await h.q('UPDATE users SET is_system_admin=true,system_admin_policy_version=1 WHERE id=$1', [sysAdmin.id]);
    await sysAdmin.client.login();
    const adminCo = await setup('cash-admin-prep');
    // The review is prepared by the active global administrator in a different company.
    const adminDocument = await uploadCount(adminCo, 'count-admin-self');
    const adminCash = await addItem(adminCo, { category: 'cash_on_hand', account_id: adminCo.cashGl, amount: '75.00', balance_side: 'debit', source_reference: 'COUNT-ADMIN', source_document_id: adminDocument });
    await balance(adminCo, '75.00');
    await h.member(adminCo.id, sysAdmin.id, [...FINANCE_MANAGER_DEFAULT_CAPABILITIES]);
    await h.q('UPDATE opening_balance_reviews SET prepared_by=$2 WHERE company_id=$1', [adminCo.id, sysAdmin.id]);
    const adminCompany = (await sysAdmin.client.req('POST', '/auth/switch-company', { companyId: adminCo.id }));
    expect(adminCompany.status).toBe(200);
    expect((await sysAdmin.client.req('POST', `/opening-balances/${adminCo.fy}/submit-review`)).status).toBe(200);
    const adminItem = (await sysAdmin.client.req('GET', `/opening-balances/${adminCo.fy}/cash-verifications`)).json.items[0];
    const adminPath = `/opening-balances/${adminCo.fy}/cash-verifications/${adminCash.id}`;
    const adminBody = { issue_key: adminItem.issue.issue_key, evidence_fingerprint: adminItem.issue.evidence_fingerprint, evidence_reference: 'COUNT-ADMIN', decision: 'verified', rationale: 'Checked the original count document and cash.' };
    expect((await sysAdmin.client.req('POST', adminPath, adminBody)).status).toBe(400);
    const overridden = await sysAdmin.client.req('POST', adminPath, { ...adminBody, override_reason: 'Owner approved UAT administrative self-review.' });
    expect(overridden.status).toBe(201);
    expect(overridden.json.decision).toMatchObject({ verification_type: 'administrative_self_review', override_actor: sysAdmin.id, override_preparer: sysAdmin.id, override_reason: 'Owner approved UAT administrative self-review.' });
    expect((await sysAdmin.client.req('GET', `/opening-balances/${adminCo.fy}/cash-verifications`)).json.items[0]).toMatchObject({ status: 'administrative_self_review', latest: { verification_type: 'administrative_self_review' } });
    const adminReport = await report(adminCo);
    expect(adminReport.json.issues).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: 'OB_PHYSICAL_CASH_EVIDENCE_USER_DECLARED' })]));
    const expectedDisclosure = expect.arrayContaining([expect.objectContaining({ item_id: adminCash.id, actor: sysAdmin.id, preparer: sysAdmin.id, reason: 'Owner approved UAT administrative self-review.', evidence_fingerprint: adminItem.issue.evidence_fingerprint, document_id: adminDocument, independently_verified: false })]);
    expect(adminReport.json.administrative_self_reviews).toEqual(expectedDisclosure);
    expect(adminReport.json.sections.cash_on_hand).toMatchObject({ status: 'verified', verification_basis: 'includes_administrative_self_review', independently_verified: false });
    await expect(h.q('UPDATE opening_balance_cash_verifications SET rationale=$2 WHERE id=$1', [overridden.json.decision.id, 'attempt alteration'])).rejects.toThrow();
    const approved = await sysAdmin.client.req('POST', `/opening-balances/${adminCo.fy}/approve`, {});
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    expect(approved.json).toMatchObject({ review: { status: 'approved' }, reconciliation: { status: 'verified', administrative_self_reviews: expectedDisclosure, sections: { cash_on_hand: { verification_basis: 'includes_administrative_self_review', independently_verified: false } } } });
    const approvalAudit = (await h.q<{ after_data: any }>("SELECT after_data FROM audit_log WHERE company_id=$1 AND action='opening_balance.approve'", [adminCo.id]))[0]!.after_data;
    expect(approvalAudit).toMatchObject({ status: 'approved', reconciliation: { status: 'verified', administrative_self_reviews: expectedDisclosure, sections: { cash_on_hand: { verification_basis: 'includes_administrative_self_review', independently_verified: false } } } });
    const finalReconciliation = await report(adminCo);
    expect(finalReconciliation.json).toMatchObject({ status: 'verified', review_status: 'approved', administrative_self_reviews: expectedDisclosure, sections: { cash_on_hand: { verification_basis: 'includes_administrative_self_review', independently_verified: false } } });
  });

  it.each(['company_manager', 'finance_manager'] as const)('G-17: the %s may verify the cash of a review they prepared, with a written reason, a separate disclosure and only in their company', async (role) => {
    const co = await setup(`cash-self-${role.slice(0, 3)}`), documentId = await uploadCount(co, `count-${role}`);
    const cash = await addItem(co, { category: 'cash_on_hand', account_id: co.cashGl, amount: '75.00', balance_side: 'debit', source_reference: 'COUNT-SELF', source_document_id: documentId });
    await balance(co, '75.00');
    const self = await h.user(`cash-self-${role}`), roleId = (await h.q<{ id: string }>('UPDATE roles SET authorization_policy_version=1 WHERE company_id=$1 AND authorization_policy_key=$2 RETURNING id', [co.id, role]))[0]!.id;
    await h.q('INSERT INTO memberships(user_id,company_id,role_id) VALUES($1,$2,$3)', [self.id, co.id, roleId]); await self.client.login();
    await h.q('UPDATE opening_balance_reviews SET prepared_by=$2 WHERE company_id=$1', [co.id, self.id]); expect((await submit(co)).status).toBe(200);
    const path = `/opening-balances/${co.fy}/cash-verifications/${cash.id}`, item = (await self.client.req('GET', `/opening-balances/${co.fy}/cash-verifications`)).json.items[0];
    const body = { issue_key: item.issue.issue_key, evidence_fingerprint: item.issue.evidence_fingerprint, evidence_reference: 'COUNT-SELF', decision: 'verified', rationale: 'Checked the original count document and cash.' };
    expect((await self.client.req('POST', path, body)).json.code).toBe('OB_CASH_OVERRIDE_REASON_REQUIRED');
    const done = await self.client.req('POST', path, { ...body, override_reason: 'Only one manager works in this company.' }); expect(done.status, JSON.stringify(done.json)).toBe(201);
    expect(done.json.decision).toMatchObject({ verification_type: 'administrative_self_review', override_actor: self.id, override_preparer: self.id });
    expect((await report(co)).json.sections.cash_on_hand).toMatchObject({ status: 'verified', verification_basis: 'includes_administrative_self_review', independently_verified: false });
    expect((await approve(co)).status).toBe(200);
  });

  it('blocks approval after a rejected decision or a changed count record', async () => {
    const co = await setup('cash-stale');
    const documentId = await uploadCount(co, 'count-stale');
    const cash = await addItem(co, { category: 'cash_on_hand', account_id: co.cashGl, amount: '50.00', balance_side: 'debit', source_reference: 'COUNT-A', source_document_id: documentId });
    await balance(co, '50.00');
    expect((await submit(co)).status).toBe(200);
    const path = `/opening-balances/${co.fy}/cash-verifications/${cash.id}`;
    const current = async () => (await co.manager.client.req('GET', `/opening-balances/${co.fy}/cash-verifications`)).json.items[0];
    const decide = async (decision: string, rationale: string) => {
      const item = await current();
      return co.manager.client.req('POST', path, { issue_key: item.issue.issue_key, evidence_fingerprint: item.issue.evidence_fingerprint, evidence_reference: item.evidence_reference, decision, rationale });
    };
    expect((await decide('rejected', 'Physical count record conflicts with cash present.')).status).toBe(201);
    expect((await approve(co)).status).toBe(409);
    expect((await decide('verified', 'Count sheet and cash were checked independently.')).status).toBe(201);
    expect(await replaceCount(co, documentId)).toBe(200);
    expect((await current()).status).toBe('stale');
    expect((await approve(co)).status).toBe(409);
    expect((await decide('verified', 'Updated count sheet and cash were checked.')).status).toBe(201);
    expect((await approve(co)).status).toBe(200);
  });

  it('rejects cash-on-hand rows for non-cash GL assets, including the trial-balance import path', async () => {
    const co = await setup('cash-invalid');
    const manual = await co.accountant.client.req('POST', `/opening-balances/${co.fy}/items`, {
      category: 'cash_on_hand', account_id: co.other, amount: '5.00', balance_side: 'debit', source_type: 'original_document', source_reference: 'COUNT-1', confidence: 'high',
    });
    expect(manual.status).toBe(400);
    const imported = await co.accountant.client.req('POST', `/opening-balances/${co.fy}/import`, {
      confirm: true, file_name: 'cash.csv', items: [
        { row: 1, account_id: co.other, debit: '5.00', credit: '0.00', category: 'cash_on_hand', partner_id: null },
        { row: 2, account_id: co.equity, debit: '0.00', credit: '5.00', category: 'equity', partner_id: null },
      ],
    });
    expect(imported.status).toBe(400);
    expect(imported.json.code).toBe('IMPORT_CASH_ACCOUNT_INVALID');
  });

  it('aggregate-only trial balance items stay supported: reported as incomplete evidence, never blocking', async () => {
    const co = await setup('agg');
    await importTb(co, [
      { account: co.bankGl, category: 'bank', debit: '700.00' }, { account: co.ar, category: 'receivable', debit: '300.00' }, { account: co.equity, category: 'equity', credit: '1000.00' },
    ]);
    await obligation(co, 'receivable', '50.00'); // a live opening obligation exists but the rows are aggregate-only
    const rep = await report(co);
    expect(rep.json.status).toBe('incomplete_evidence');
    expect(rep.json.blocking).toBe(false);
    expect(issueCodes(rep)).toEqual(expect.arrayContaining(['OB_BANK_AGGREGATE_ONLY', 'OB_SUBLEDGER_AGGREGATE_ONLY', 'OB_SUBLEDGER_UNLINKED_OBLIGATION', 'OB_SUBLEDGER_TOTAL_DIFFERENCE']));
    expect(issueCodes(rep)).not.toContain('OB_REFERENCE_MISSING');
    expect((await submit(co)).status).toBe(200);
    expect((await approve(co)).status).toBe(409); // incomplete evidence needs a recorded acceptance first (C4-P2b-1)
    await accept(co);
    expect((await approve(co)).status).toBe(200);
    expect(await journals(co)).toBe(1);
  });

  it('blocks submission on a one-halala bank mismatch with stable issue details, then allows it once corrected', async () => {
    const co = await setup('cent');
    await link(co); await statement(co, '1000.00');
    const b = await bankItem(co, '1000.01'); await balance(co, '1000.01');
    const r = await submit(co);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: BLOCKED, status: 'mismatch' });
    expect(r.json.issues[0]).toMatchObject({ code: 'OB_BANK_AMOUNT_MISMATCH', class: 'mismatch', section: 'bank', item_id: b.id, detail: { expected: '1000.00', actual: '1000.01', difference: '0.01' } });
    expect(await reviewStatus(co)).toBe('draft');
    expect(await journals(co)).toBe(0);
    const fix = await co.accountant.client.req('PATCH', `/opening-balances/${co.fy}/items/${b.id}`, { version: b.version, amount: '1000.00' });
    expect(fix.status).toBe(200);
    const eq = (await h.q<{ id: string; version: number }>("SELECT id,version FROM opening_balance_items WHERE company_id=$1 AND category='equity'", [co.id]))[0]!;
    expect((await co.accountant.client.req('PATCH', `/opening-balances/${co.fy}/items/${eq.id}`, { version: eq.version, amount: '1000.00' })).status).toBe(200);
    expect((await submit(co)).status).toBe(200);
  });

  it('blocks duplicate bank references and duplicate obligation references', async () => {
    const co = await setup('dup');
    await link(co); await statement(co, '100.00');
    await bankItem(co, '100.00'); await bankItem(co, '100.00');
    const o = await obligation(co, 'receivable', '100.00');
    await arItem(co, '100.00', o); await arItem(co, '100.00', o);
    await balance(co, '400.00');
    const r = await submit(co);
    expect(r.status).toBe(409);
    expect(r.json.status).toBe('blocked');
    const codes = issueCodes(r);
    expect(codes.filter((c) => c === 'OB_BANK_DUPLICATE')).toHaveLength(2);
    expect(codes.filter((c) => c === 'OB_OBLIGATION_DUPLICATE')).toHaveLength(2);
  });

  it('validates the bank-to-GL link on the fiscal year start date', async () => {
    const none = await setup('lnk0');
    await bankItem(none, '10.00'); await balance(none, '10.00');
    expect(issueCodes(await submit(none))).toContain('OB_BANK_LEDGER_LINK_MISSING');
    const wrong = await setup('lnk1');
    await link(wrong, wrong.bank, wrong.bankGl2);
    await bankItem(wrong, '10.00'); await balance(wrong, '10.00');
    expect(issueCodes(await submit(wrong))).toContain('OB_BANK_ACCOUNT_GL_MISMATCH');
    const late = await setup('lnk2');
    await link(late, late.bank, late.bankGl, '2026-01-02');
    await bankItem(late, '10.00'); await balance(late, '10.00');
    expect(issueCodes(await submit(late))).toContain('OB_BANK_LEDGER_LINK_MISSING');
    expect(await journals(late)).toBe(0);
  });

  it('validates obligation ownership, status, direction, counterparty and control account', async () => {
    const co = await setup('obl');
    const other = await setup('obl-x');
    const foreign = await obligation(other, 'receivable', '10.00');
    // the item API itself rejects another company's obligation
    const cross = await co.accountant.client.req('POST', `/opening-balances/${co.fy}/items`, { category: 'receivable', account_id: co.ar, amount: '10.00', balance_side: 'debit', obligation_id: foreign, source_type: 'original_document', confidence: 'high' });
    expect(cross.status).toBe(400);
    const cancelled = await obligation(co, 'receivable', '10.00');
    const docBased = await obligation(co, 'receivable', '20.00', co.cp, { source_type: 'manual' });
    const wrongDir = await obligation(co, 'payable', '30.00');
    const good = await obligation(co, 'receivable', '40.00');
    await arItem(co, '10.00', cancelled); await arItem(co, '20.00', docBased); await arItem(co, '30.00', wrongDir);
    await arItem(co, '40.00', good, { counterparty_id: co.cp2 });
    await arItem(co, '40.00', null, { obligation_id: good, counterparty_id: null, account_id: co.other });
    await h.q('UPDATE obligations SET is_cancelled=true WHERE id=$1', [cancelled]);
    const rep = await report(co);
    expect(rep.json.status).toBe('blocked');
    expect(issueCodes(rep)).toEqual(expect.arrayContaining(['OB_OBLIGATION_INVALID', 'OB_OBLIGATION_NOT_OPENING', 'OB_OBLIGATION_DIRECTION_MISMATCH', 'OB_COUNTERPARTY_MISMATCH', 'OB_CONTROL_ACCOUNT_MISMATCH', 'OB_OBLIGATION_DUPLICATE']));
    expect((await submit(co)).status).toBe(409);
    expect(await reviewStatus(co)).toBe('draft');
  });

  it('reports a one-halala receivable difference and an obligation left out of the review', async () => {
    const co = await setup('arcent');
    const o1 = await obligation(co, 'receivable', '100.00'), o2 = await obligation(co, 'receivable', '30.00');
    await arItem(co, '99.99', o1); await balance(co, '99.99');
    const rep = await report(co);
    expect(rep.json.status).toBe('mismatch');
    expect(issueCodes(rep)).toEqual(expect.arrayContaining(['OB_OBLIGATION_AMOUNT_MISMATCH', 'OB_SUBLEDGER_TOTAL_DIFFERENCE', 'OB_SUBLEDGER_UNLINKED_OBLIGATION']));
    const total = rep.json.issues.find((i: any) => i.code === 'OB_SUBLEDGER_TOTAL_DIFFERENCE');
    expect(total.class).toBe('incomplete_evidence');
    expect(total.detail).toEqual({ gl_total: '99.99', subledger_total: '130.00', difference: '-30.01' });
    expect(o2).toBeTruthy();
    expect((await submit(co)).json.code).toBe(BLOCKED);
  });

  it('a removed obligation reference neither becomes an aggregate nor hides an amount difference', async () => {
    const co = await setup('rmref');
    const o1 = await obligation(co, 'receivable', '100.00');
    const o2 = await obligation(co, 'receivable', '250.00', co.cp2);
    const a = await arItem(co, '100.00', o1);
    const b = await addItem(co, { category: 'receivable', account_id: co.ar, amount: '250.00', balance_side: 'debit', obligation_id: o2, counterparty_id: co.cp2 });
    await balance(co, '350.00');
    expect((await report(co)).json.status).toBe('verified');
    // strip the reference only: the item is a missing reference (incomplete), not a legitimate aggregate, and the section cannot be verified
    const stripped = await patch(co, b, { obligation_id: null });
    expect(stripped.status).toBe(200);
    const rep = await report(co);
    expect(rep.json.status).toBe('incomplete_evidence');
    expect(rep.json.sections.receivable.status).toBe('incomplete_evidence');
    expect(issueCodes(rep)).toContain('OB_REFERENCE_MISSING');
    expect(issueCodes(rep)).not.toContain('OB_SUBLEDGER_AGGREGATE_ONLY');
    // strip the reference and change the amount: the implied pairing still exposes the one-halala difference and blocks
    const both = await patch(co, { id: b.id, version: stripped.json.item?.version ?? stripped.json.version }, { amount: '250.01' });
    expect(both.status).toBe(200);
    await balance(co, '0.01');
    const blocked = await submit(co);
    expect(blocked.status).toBe(409);
    expect(blocked.json).toMatchObject({ code: BLOCKED, status: 'mismatch' });
    expect(blocked.json.issues.find((i: any) => i.code === 'OB_OBLIGATION_AMOUNT_MISMATCH')).toMatchObject({ item_id: b.id, detail: { expected: '250.00', actual: '250.01', difference: '0.01', inferred: 'true' } });
    expect(await reviewStatus(co)).toBe('draft');
    expect(a.id).toBeTruthy();
  });

  it('a removed bank account reference keeps the statement comparison through the linked GL account', async () => {
    const co = await setup('rmbank');
    await link(co); await statement(co, '1000.00');
    const b = await bankItem(co, '1000.00'); await balance(co, '1000.00');
    const stripped = await patch(co, b, { bank_account_id: null, amount: '1000.01' });
    expect(stripped.status).toBe(200);
    const rep = await report(co);
    expect(rep.json.status).toBe('mismatch');
    expect(issueCodes(rep)).toEqual(expect.arrayContaining(['OB_REFERENCE_MISSING', 'OB_BANK_AMOUNT_MISMATCH']));
    expect(issueCodes(rep)).not.toContain('OB_BANK_AGGREGATE_ONLY');
    expect((await submit(co)).status).toBe(409);
  });

  it('only an untouched import row is an aggregate: an edited row, or a hand-entered item copying the import text, is not', async () => {
    const co = await setup('prov');
    await link(co); await statement(co, '1000.00');
    const rows = await importTb(co, [
      { account: co.bankGl, category: 'bank', debit: '1000.00' }, { account: co.equity, category: 'equity', credit: '1000.00' },
    ]);
    const clean = await report(co);
    expect(issueCodes(clean)).toEqual(['OB_BANK_AGGREGATE_ONLY']);
    // an edit raises the version and removes the aggregate standing; the wrong amount is now compared against the statement
    expect((await patch(co, rows[0]!, { amount: '1000.01' })).status).toBe(200);
    const edited = await report(co);
    expect(issueCodes(edited)).toEqual(expect.arrayContaining(['OB_REFERENCE_MISSING', 'OB_BANK_AMOUNT_MISMATCH']));
    expect(issueCodes(edited)).not.toContain('OB_BANK_AGGREGATE_ONLY');

    const forged = await setup('prov2');
    await link(forged); await statement(forged, '1000.00');
    await addItem(forged, { category: 'bank', account_id: forged.bankGl, amount: '1000.01', balance_side: 'debit', source_type: 'internal_ledger', confidence: 'medium', source_reference: 'import:tb.csv:row 1' });
    await balance(forged, '1000.01');
    const f = await report(forged);
    expect(f.json.status).toBe('mismatch');
    expect(issueCodes(f)).not.toContain('OB_BANK_AGGREGATE_ONLY');
  });

  it('a category with no items is incomplete evidence, never a confirmed mismatch', async () => {
    const co = await setup('zero');
    await obligation(co, 'receivable', '100.00');
    await addItem(co, { category: 'other_asset', account_id: co.other, amount: '10.00', balance_side: 'debit' }); await balance(co, '10.00');
    const rep = await report(co);
    expect(rep.json.status).toBe('incomplete_evidence');
    expect(rep.json.blocking).toBe(false);
    expect(issueCodes(rep)).toEqual(expect.arrayContaining(['OB_SUBLEDGER_TOTAL_DIFFERENCE', 'OB_SUBLEDGER_UNLINKED_OBLIGATION']));
    expect((await submit(co)).status).toBe(200);
  });

  it('does not compare a bank account in another currency, and never treats a running balance as the opening balance', async () => {
    const co = await setup('fx');
    const usd = await co.mkBank('Dollar', 'USD');
    await link(co, usd);
    await h.q(`INSERT INTO bank_statement_balances(company_id,bank_account_id,currency_code,statement_ref,period_start,period_end,closing_balance,status,confirmed_by,confirmed_at,created_by)
               VALUES($1,$2,'USD','S-USD','2025-12-01','2025-12-31',250.00,'confirmed',$3,NOW(),$3)`, [co.id, usd, co.owner.id]);
    await bankItem(co, '900.00', { bank_account_id: usd }); await balance(co, '900.00');
    const rep = await report(co);
    expect(rep.json.status).toBe('incomplete_evidence');
    expect(issueCodes(rep)).toEqual(['OB_BANK_CURRENCY_NOT_COMPARABLE']);
    expect((await submit(co)).status).toBe(200);

    const run = await setup('run');
    await link(run);
    const batch = (await h.q<{ id: string }>(
      "INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id",
      [run.id, run.bank, `k-${randomUUID()}`, run.owner.id]))[0]!.id;
    await h.q(`INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength,running_balance)
               VALUES($1,$2,$3,'2026-01-01',10,'SAR',1,$4,'strong',500.00)`, [run.id, run.bank, batch, `fp-${randomUUID()}`]);
    await bankItem(run, '500.00'); await balance(run, '500.00');
    const r2 = await report(run);
    expect(r2.json.status).toBe('incomplete_evidence');
    expect(issueCodes(r2)).toEqual(['OB_BANK_EVIDENCE_MISSING']);
    // a draft or superseded statement, or one that does not end the day before the start date, is not evidence either
    await statement(run, '500.00', run.bank, '2025-12-30'); await statement(run, '500.00', run.bank, '2025-12-31', 'draft');
    expect(issueCodes(await report(run))).toEqual(['OB_BANK_EVIDENCE_MISSING']);
  });

  it('revalidates at approval: data changed after submission stops the approval without any posting', async () => {
    const co = await setup('reval');
    const o = await obligation(co, 'receivable', '100.00');
    await arItem(co, '100.00', o); await balance(co, '100.00');
    expect((await submit(co)).status).toBe(200);
    await h.q('UPDATE obligations SET is_cancelled=true WHERE id=$1', [o]);
    const r = await approve(co);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: BLOCKED, status: 'blocked' });
    expect(issueCodes(r)).toContain('OB_OBLIGATION_INVALID');
    expect(await reviewStatus(co)).toBe('in_review');
    expect(await journals(co)).toBe(0);
  });

  it('leaves existing guards untouched: a closed fiscal year still stops approval, and an approved review stays immutable', async () => {
    const closed = await setup('closed');
    await bankItem(closed, '10.00', { bank_account_id: null }); await balance(closed, '10.00');
    expect((await submit(closed)).status).toBe(200);
    await accept(closed);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [closed.fy]);
    const r = await approve(closed);
    expect(r.status).toBe(409);
    expect(r.json.code).not.toBe(BLOCKED);
    expect(await journals(closed)).toBe(0);

    const ok = await setup('immut');
    await bankItem(ok, '10.00', { bank_account_id: null }); await balance(ok, '10.00');
    expect((await submit(ok)).status).toBe(200);
    await accept(ok);
    expect((await approve(ok)).status).toBe(200);
    const snapshot = await h.q('SELECT id,amount,version FROM opening_balance_items WHERE company_id=$1 ORDER BY id', [ok.id]);
    const rep = await report(ok);
    expect(rep.status).toBe(200);
    expect(rep.json.review_status).toBe('approved');
    expect(await h.q('SELECT id,amount,version FROM opening_balance_items WHERE company_id=$1 ORDER BY id', [ok.id])).toEqual(snapshot);
    expect(await journals(ok)).toBe(1);
  });

  it('concurrent approvals produce exactly one journal', async () => {
    const co = await setup('conc');
    await link(co); await statement(co, '300.00');
    const o = await obligation(co, 'receivable', '70.00');
    await bankItem(co, '300.00'); await arItem(co, '70.00', o); await balance(co, '370.00');
    expect((await submit(co)).status).toBe(200);
    const results = await Promise.all([approve(co), approve(co), approve(co)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await journals(co)).toBe(1);
    expect(await reviewStatus(co)).toBe('approved');
  });
});
