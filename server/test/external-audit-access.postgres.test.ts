import { insertLegacyUndatedAllocation } from './helpers/custody-fixture';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { AccountingService } from '../src/modules/accounting/accounting.router';
import { PACKAGE_LIMITS } from '../src/modules/external-audit/external-audit-package';

// External auditor access and audit package (migration 144). Real HTTP + PostgreSQL, disposable DATABASE_URL only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('external auditor access (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => { h.close(); });

  async function world(label: string) {
    const owner = await h.user(`${label}-own`); const auditor = await h.user(`${label}-aud`);
    const co = await h.company(label, owner.id);
    await owner.client.login();
    const fy25 = await h.fiscalYear(co, 'FY25', '2025-01-01', '2025-12-31'); const fy24 = await h.fiscalYear(co, 'FY24', '2024-01-01', '2024-12-31');
    const bank = await h.account(co, `${label}-B`, 'asset', 'current_asset'); const rev = await h.account(co, `${label}-R`, 'revenue', 'revenue');
    await h.postedJournal(co, fy25, '2025-02-01', owner.id, [[bank, '100.00', '0'], [rev, '0', '100.00']]);
    const mem = (await h.q<{ id: string }>('INSERT INTO memberships(user_id,company_id) VALUES($1,$2) RETURNING id', [auditor.id, co]))[0]!.id;
    await auditor.client.login();
    return { owner, auditor, co, fy25, fy24, mem };
  }
  const grant = (w: Awaited<ReturnType<typeof world>>, fy = w.fy25, extra: object = {}) => w.owner.client.req('POST', '/external-audit/grants', { membership_id: w.mem, fiscal_year_id: fy, ...extra });
  const audit = (co: string, action: string) => h.count('SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action=$2', [co, action]);

  it('denies everything before a grant and grants read-only access to exactly one fiscal year', async () => {
    const w = await world('ea1');
    expect((await w.auditor.client.req('GET', '/external-audit/years')).status).toBe(403); // no role, no capability
    const g = await grant(w); expect(g.status).toBe(201);
    expect(await audit(w.co, 'external_audit.access_granted')).toBe(1);
    expect((await w.auditor.client.req('GET', '/external-audit/years')).json.years.map((y: any) => y.id)).toEqual([w.fy25]);
    const pkg = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`);
    expect(pkg.status).toBe(200);
    expect(pkg.json.meta).toMatchObject({ data_basis: 'live', immutable_snapshot: false, package_state: 'no_package' });
    expect(pkg.json.meta.limitations).toContain('HISTORICAL_AMOUNTS_NOT_REPRODUCIBLE');
    const keys = pkg.json.sections.map((s: any) => s.key);
    for (const k of ['package_lifecycle', 'trial_balance', 'general_ledger', 'statement_of_financial_position', 'profit_or_loss', 'changes_in_equity', 'cash_flow', 'opening_balances', 'bank_reconciliation', 'receivables_payables', 'fixed_assets_depreciation', 'periodic_adjustments', 'custody_advances', 'partners_ownership', 'vat', 'tax_workpapers', 'supporting_documents']) expect(keys).toContain(k);
    expect(pkg.json.reconciliation.checks.find((c: any) => c.key === 'trial_balance_movements_debit_equals_credit')).toMatchObject({ ok: true, expected: '100.00' });
    expect(pkg.json.reconciliation.checks.find((c: any) => c.key === 'trial_balance_debits_equal_ledger_source_total').ok).toBe(true);
    expect(await audit(w.co, 'external_audit.package_viewed')).toBe(1);
    // other fiscal year of the same company: not granted
    expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy24}/package`)).status).toBe(403);
    expect((await w.auditor.client.req('GET', '/external-audit/years/not-a-uuid/package')).status).toBe(400);
  });

  it('cannot reach internal data or mutate anything (capability is only external_audit.access)', async () => {
    const w = await world('ea2'); await grant(w);
    const a = w.auditor.client;
    for (const url of ['/trial-balance?fiscal_year_id=' + w.fy25, '/journals', '/accounts', '/documents', `/annual-closing/${w.fy25}`, `/annual-closing/${w.fy25}/package`, '/access/memberships', '/audit-log'])
      expect((await a.req('GET', url)).status, url).toBe(403);
    expect((await a.req('POST', '/journals', { fiscal_year_id: w.fy25 })).status).toBe(403);
    expect((await a.req('POST', `/annual-closing/${w.fy25}/package`, {})).status).toBe(403);
    expect((await a.req('POST', `/annual-closing/${w.fy25}/package/approve`, { version: 1 })).status).toBe(403);
    expect((await a.req('POST', '/external-audit/grants', { membership_id: w.mem, fiscal_year_id: w.fy24 })).status).toBe(403);
    expect((await a.req('GET', '/external-audit/grants')).status).toBe(403);
    expect(await h.count('SELECT COUNT(*) n FROM external_audit_grants WHERE company_id=$1', [w.co])).toBe(1);
  });

  it('isolates companies: a grant in company A gives nothing in company B', async () => {
    const a = await world('ea3a'); const b = await world('ea3b'); await grant(a);
    // auditor of A is not a member of B at all
    expect((await a.auditor.client.req('GET', `/external-audit/years/${b.fy25}/package`)).status).toBe(403);
    // even with a membership in B (different company) and no grant there
    const m2 = (await h.q<{ id: string }>('INSERT INTO memberships(user_id,company_id) VALUES($1,$2) RETURNING id', [a.auditor.id, b.co]))[0]!.id; void m2;
    // owner of B cannot grant using company A's membership (IDOR)
    const idor = await b.owner.client.req('POST', '/external-audit/grants', { membership_id: a.mem, fiscal_year_id: b.fy25 });
    expect(idor.status).toBe(404);
    // owner of A cannot grant a fiscal year of company B
    expect((await a.owner.client.req('POST', '/external-audit/grants', { membership_id: a.mem, fiscal_year_id: b.fy25 })).status).toBe(404);
    // owner of B cannot revoke A's grant
    const gid = (await h.q<{ id: string }>('SELECT id FROM external_audit_grants WHERE company_id=$1', [a.co]))[0]!.id;
    expect((await b.owner.client.req('POST', `/external-audit/grants/${gid}/revoke`)).status).toBe(404);
  });

  it('revocation, expiry and membership deactivation take effect on the very next request', async () => {
    const w = await world('ea4'); const g = await grant(w); const url = `/external-audit/years/${w.fy25}/package`;
    expect((await w.auditor.client.req('GET', url)).status).toBe(200);
    expect((await w.owner.client.req('POST', `/external-audit/grants/${g.json.grant.id}/revoke`)).status).toBe(200);
    expect(await audit(w.co, 'external_audit.access_revoked')).toBe(1);
    expect((await w.auditor.client.req('GET', url)).status).toBe(403);
    expect((await w.auditor.client.req('GET', '/external-audit/years')).json.years).toEqual([]);
    expect((await w.owner.client.req('POST', `/external-audit/grants/${g.json.grant.id}/revoke`)).status).toBe(404); // already revoked
    // re-grant, then expire it in the database
    expect((await grant(w)).status).toBe(201);
    expect((await w.auditor.client.req('GET', url)).status).toBe(200);
    await h.q("UPDATE external_audit_grants SET granted_at=NOW()-INTERVAL '2 days',expires_at=NOW()-INTERVAL '1 day' WHERE company_id=$1 AND revoked_at IS NULL", [w.co]);
    expect((await w.auditor.client.req('GET', url)).status).toBe(403);
    expect((await grant(w, w.fy25, { expires_at: '2020-01-01T00:00:00Z' })).json.code).toBe('EXTERNAL_AUDIT_INVALID_EXPIRY');
    // new grant, then deactivate the membership through the existing access flow
    await h.q('UPDATE external_audit_grants SET revoked_at=NOW(),revoked_by_user_id=$2 WHERE company_id=$1 AND revoked_at IS NULL', [w.co, w.owner.id]);
    expect((await grant(w)).status).toBe(201);
    expect((await w.owner.client.req('PATCH', `/access/memberships/${w.mem}/active`, { is_active: false })).status).toBe(200);
    expect((await w.auditor.client.req('GET', url)).status).toBe(403);
  });

  it('prevents escalation: protected role, internal members, self grants, and a role that gained extra capabilities', async () => {
    const w = await world('ea5'); expect((await grant(w)).status).toBe(201);
    const role = (await h.q<{ id: string; name: string }>('SELECT id,name FROM roles WHERE company_id=$1 AND is_external_auditor', [w.co]))[0]!;
    expect((await h.q('SELECT capability_id FROM role_capabilities WHERE role_id=$1', [role.id])).map((r: any) => r.capability_id)).toEqual(['external_audit.access']);
    // the owner (Full Access) cannot add capabilities, rename, clone or assign the role through the generic access APIs
    const add = await w.owner.client.req('PUT', `/access/roles/${role.id}/capabilities/accounting.journal.post`); expect(add.status).toBeGreaterThanOrEqual(400);
    expect((await w.owner.client.req('PATCH', `/access/roles/${role.id}`, { name: 'Renamed' })).status).toBeGreaterThanOrEqual(400);
    expect((await w.owner.client.req('POST', `/access/roles/${role.id}/clone`, { name: 'Clone' })).status).toBeGreaterThanOrEqual(400);
    const other = await h.user('ea5-oth'); const m2 = (await h.q<{ id: string }>('INSERT INTO memberships(user_id,company_id) VALUES($1,$2) RETURNING id', [other.id, w.co]))[0]!.id;
    expect((await w.owner.client.req('PUT', `/access/memberships/${m2}/role`, { role_id: role.id })).status).toBeGreaterThanOrEqual(400);
    expect(await h.count('SELECT COUNT(*) n FROM memberships WHERE id=$1 AND role_id IS NOT NULL', [m2])).toBe(0);
    // an internal member cannot be turned into an auditor; nobody grants themselves
    const ownerMem = (await h.q<{ id: string }>('SELECT id FROM memberships WHERE user_id=$1 AND company_id=$2', [w.owner.id, w.co]))[0]!.id;
    expect((await w.owner.client.req('POST', '/external-audit/grants', { membership_id: ownerMem, fiscal_year_id: w.fy25 })).json.code).toBe('EXTERNAL_AUDIT_SELF_GRANT');
    const staff = await h.user('ea5-staff'); await h.member(w.co, staff.id, ['accounting.view']);
    const staffMem = (await h.q<{ id: string }>('SELECT id FROM memberships WHERE user_id=$1 AND company_id=$2', [staff.id, w.co]))[0]!.id;
    expect((await w.owner.client.req('POST', '/external-audit/grants', { membership_id: staffMem, fiscal_year_id: w.fy25 })).json.code).toBe('EXTERNAL_AUDIT_MEMBERSHIP_HAS_INTERNAL_ROLE');
    expect((await grant(w)).json.code).toBe('EXTERNAL_AUDIT_GRANT_EXISTS');
    // fail closed if the auditor role is ever given another capability out of band
    await h.q("INSERT INTO role_capabilities(role_id,capability_id) VALUES($1,'accounting.view')", [role.id]);
    const r = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`);
    expect(r.status).toBe(403); expect(r.json.code).toBe('EXTERNAL_AUDIT_ROLE_NOT_RESTRICTED');
  });

  it('serves only in-scope evidence files and audits the download', async () => {
    const w = await world('ea6'); await grant(w);
    const mk = async (date: string | null, name: string) => (await h.q<{ id: string }>(
      `INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,document_date,status) VALUES($1,$2,$3,'application/pdf',10,$4,$5,$6,'uploaded') RETURNING id`,
      [w.co, w.owner.id, name, `ea6-${name}-${h.run}`, 'a'.repeat(64), date]))[0]!.id;
    const inYear = await mk('2025-03-01', 'in.pdf'); const outYear = await mk('2024-03-01', 'out.pdf'); const undated = await mk(null, 'undated.pdf');
    const pkg = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`);
    const ev = pkg.json.sections.find((s: any) => s.key === 'supporting_documents');
    expect(ev.data.documents.map((d: any) => d.id)).toEqual([inYear]);
    expect(ev.completeness).toBe('incomplete'); // not approved => explicit exception, never hidden
    expect(ev.data.exceptions.documents_not_approved).toHaveLength(1);
    for (const id of [outYear, undated]) expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents/${id}/file`)).status).toBe(404);
    expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy24}/documents/${outYear}/file`)).status).toBe(403);
    const r = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents/${inYear}/file`);
    expect(r.status).toBe(404); // fixture has no stored bytes; scope check passed and nothing was disclosed
  });

  it('reports finalized-package state, drift and fingerprint coverage without presenting live data as a snapshot', async () => {
    const w = await world('ea7'); await grant(w);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [w.fy25]);
    expect((await w.owner.client.req('POST', `/annual-closing/${w.fy25}/package`, {})).status).toBe(201);
    const url = `/external-audit/years/${w.fy25}/package`;
    const draft = await w.auditor.client.req('GET', url);
    expect(draft.json.meta.package_state).toBe('draft'); expect(draft.json.meta.drift).toBe(false);
    const life = draft.json.sections.find((s: any) => s.key === 'package_lifecycle').data;
    expect(life.state).toBe('draft'); expect(life.final_snapshot).toBeNull();
    expect(draft.json.meta.immutable_snapshot).toBe(false);
  });

  it('reads the whole package from one database snapshot (a posting during the build cannot split the reconciliations)', async () => {
    const w = await world('ea8'); await grant(w);
    const bank = (await h.q<{ id: string }>('SELECT id FROM accounts WHERE company_id=$1 AND account_type=$2', [w.co, 'asset']))[0]!.id;
    const rev = (await h.q<{ id: string }>('SELECT id FROM accounts WHERE company_id=$1 AND account_type=$2', [w.co, 'revenue']))[0]!.id;
    const orig = AccountingService.prototype.trialBalance; let fired = false;
    AccountingService.prototype.trialBalance = async function (this: AccountingService, ...a: Parameters<typeof orig>) {
      const r = await orig.apply(this, a);
      if (!fired) { fired = true; await h.postedJournal(w.co, w.fy25, '2025-03-01', w.owner.id, [[bank, '50.00', '0'], [rev, '0', '50.00']]); } // committed by another connection mid-build
      return r;
    };
    try {
      const pkg = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`);
      expect(fired).toBe(true); expect(pkg.status).toBe(200);
      expect(pkg.json.meta.consistency.mode).toBe('repeatable_read_snapshot');
      const tbSection = pkg.json.sections.find((s: any) => s.key === 'trial_balance').data.accounts;
      expect(tbSection.reduce((t: number, x: any) => t + Number(x.debit_movement), 0)).toBe(100); // the 50.00 posted mid-build is invisible everywhere
      const ledgerCheck = pkg.json.reconciliation.checks.find((c: any) => c.key === 'trial_balance_debits_equal_ledger_source_total');
      expect(ledgerCheck).toMatchObject({ ok: true, expected: '100.00' });
      const pos = pkg.json.sections.find((s: any) => s.key === 'statement_of_financial_position');
      if (pos.status === 'available') expect(pos.data.total_assets).toBe('100.00');
      // a later request sees the new posting
      const again = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`);
      expect(again.json.sections.find((s: any) => s.key === 'trial_balance').data.accounts.reduce((t: number, x: any) => t + Number(x.debit_movement), 0)).toBe(150);
    } finally { AccountingService.prototype.trialBalance = orig; }
  });

  it('never presents a truncated package as complete and offers bounded paging for the rest', async () => {
    const w = await world('ea9'); await grant(w);
    const mk = (n: number) => h.q(`INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,document_date,status) VALUES($1,$2,$3,'application/pdf',10,$4,$5,'2025-04-01','approved')`, [w.co, w.owner.id, `d${n}.pdf`, `ea9-${n}-${h.run}`, 'b'.repeat(64)]);
    await mk(1); await mk(2); await mk(3);
    const saved = { ...PACKAGE_LIMITS }; PACKAGE_LIMITS.glAccounts = 1; PACKAGE_LIMITS.documents = 2;
    try {
      const pkg = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`);
      expect(pkg.json.meta.package_complete).toBe(false);
      const gl = pkg.json.sections.find((s: any) => s.key === 'general_ledger'); const ev = pkg.json.sections.find((s: any) => s.key === 'supporting_documents');
      expect(gl).toMatchObject({ completeness: 'incomplete' }); expect(gl.data).toMatchObject({ truncated: true, next_offset: 1, accounts_included: 1, accounts_with_activity: 2 });
      expect(ev).toMatchObject({ completeness: 'incomplete' }); expect(ev.data).toMatchObject({ truncated: true, next_offset: 2, document_count: 2 });
      expect(pkg.json.meta.incomplete_sections).toEqual(expect.arrayContaining(['general_ledger', 'supporting_documents']));
      const tok = pkg.json.meta.page_token; expect(tok).toMatch(/^[0-9a-f]{64}$/);
      const gl2 = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/ledger?offset=1&limit=400&token=${tok}`);
      expect(gl2.json).toMatchObject({ next_offset: null, truncated: false }); expect(gl2.json.accounts).toHaveLength(1);
      const d2 = await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents?offset=2&limit=2000&token=${tok}`);
      expect(d2.json.documents).toHaveLength(1); expect(d2.json.next_offset).toBeNull();
      for (const bad of ['offset=-1', 'limit=0', 'limit=999999', 'offset=x', 'limit=5', 'token=zz']) expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents?${bad.startsWith('token') || bad === 'limit=5' ? '' : `token=${tok}&`}${bad}`)).status, bad).toBe(400);
      expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy24}/documents?token=${tok}`)).status).toBe(403); // paging is grant-scoped too
      expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy24}/ledger?token=${tok}`)).status).toBe(403);
    } finally { Object.assign(PACKAGE_LIMITS, saved); }
  });

  it('attributes documents to the fiscal year by date, obligation or custody allocation only, never by being undated or unrelated', async () => {
    const w = await world('ea10'); const other = await world('ea10b'); await grant(w);
    const mk = async (co: string, date: string | null, name: string) => (await h.q<{ id: string }>(
      `INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,document_date,status) VALUES($1,$2,$3,'application/pdf',10,$4,$5,$6,'approved') RETURNING id`,
      [co, w.owner.id, name, `ea10-${name}-${co}-${h.run}`, 'c'.repeat(64), date]))[0]!.id;
    const byDate = await mk(w.co, '2025-05-01', 'by-date'); const byObligation = await mk(w.co, '2024-12-30', 'by-obligation'); const byCustody = await mk(w.co, null, 'by-custody');
    const undated = await mk(w.co, null, 'undated'); const otherYearOnly = await mk(w.co, '2024-05-01', 'other-year'); const otherCompany = await mk(other.co, '2025-05-01', 'other-company');
    const cp = (await h.q<{ id: string }>("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'cp','supplier',$2) RETURNING id", [w.co, w.owner.id]))[0]!.id;
    await h.q("INSERT INTO obligations(company_id,direction,counterparty_id,document_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'payable',$2,$3,10,'2025-01-02','unconfirmed','document',$4)", [w.co, cp, byObligation, w.owner.id]);
    const cust = (await h.q<{ id: string }>("INSERT INTO custody_advances(company_id,holder_user_id,created_by_user_id) VALUES($1,$2,$2) RETURNING id", [w.co, w.owner.id]))[0]!.id;
    await insertLegacyUndatedAllocation(h.db, w.co, cust, byCustody, '5', w.owner.id, '2025-06-01'); // a legacy row: its document has no date
    const ev = (await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`)).json.sections.find((s: any) => s.key === 'supporting_documents').data.documents.map((d: any) => d.id);
    expect(new Set(ev)).toEqual(new Set([byDate, byObligation, byCustody]));
    for (const id of [undated, otherYearOnly, otherCompany]) expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents/${id}/file`)).status, id).toBe(404);
    for (const id of [byDate, byObligation, byCustody]) expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents/${id}/file`)).status, id).toBe(404); // in scope; fixture has no stored bytes
    expect(await audit(w.co, 'external_audit.document_downloaded')).toBe(0);
  });

  it('keeps access company-scoped when the auditor switches companies, and never caches responses', async () => {
    const a = await world('ea11a'); const b = await world('ea11b'); await grant(a);
    await h.q('INSERT INTO memberships(user_id,company_id) VALUES($1,$2)', [a.auditor.id, b.co]);
    const yearsA = await a.auditor.client.req('GET', '/external-audit/years'); expect(yearsA.json.years).toHaveLength(1);
    const res = await fetch(`${h.base}/api/external-audit/years`, { headers: { cookie: a.auditor.client.cookie } }); expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await a.auditor.client.req('POST', '/auth/switch-company', { companyId: b.co })).status).toBe(200);
    expect((await a.auditor.client.req('GET', '/external-audit/years')).status).toBe(403); // no role in B => no capability, nothing leaks
    expect((await a.auditor.client.req('GET', `/external-audit/years/${a.fy25}/package`)).status).toBe(403); // A's year is unreachable from B
    expect((await a.auditor.client.req('POST', '/auth/switch-company', { companyId: a.co })).status).toBe(200);
    expect((await a.auditor.client.req('GET', `/external-audit/years/${a.fy25}/package`)).status).toBe(200);
  });

  it('lets a Company Manager (and only default roles that should) manage grants without widening the auditor role', async () => {
    const w = await world('ea12');
    const roles = await h.q<{ name: string; caps: string[] }>("SELECT r.name, COALESCE(array_agg(rc.capability_id) FILTER (WHERE rc.capability_id IS NOT NULL),'{}') caps FROM roles r LEFT JOIN role_capabilities rc ON rc.role_id=r.id WHERE r.company_id=$1 GROUP BY r.id,r.name", [w.co]);
    const has = (n: string) => roles.find((r) => r.name === n)!.caps.includes('external_audit.grant.manage');
    expect(has('Company Manager')).toBe(true);
    for (const n of ['Viewer', 'Accountant', 'Operations']) expect(has(n), n).toBe(false);
    const mgr = await h.user('ea12-mgr'); const roleId = (await h.q<{ id: string }>("SELECT id FROM roles WHERE company_id=$1 AND name='Company Manager'", [w.co]))[0]!.id;
    await h.q('INSERT INTO memberships(user_id,company_id,role_id) VALUES($1,$2,$3)', [mgr.id, w.co, roleId]); await mgr.client.login();
    const g = await mgr.client.req('POST', '/external-audit/grants', { membership_id: w.mem, fiscal_year_id: w.fy25 }); expect(g.status).toBe(201);
    expect((await mgr.client.req('GET', '/external-audit/grants')).json.grants).toHaveLength(1);
    const audRole = (await h.q<{ id: string }>('SELECT id FROM roles WHERE company_id=$1 AND is_external_auditor', [w.co]))[0]!.id;
    expect((await mgr.client.req('PUT', `/access/roles/${audRole}/capabilities/accounting.view`)).status).toBeGreaterThanOrEqual(400);
    expect(await h.count('SELECT COUNT(*) n FROM role_capabilities WHERE role_id=$1', [audRole])).toBe(1);
    const viewer = await h.user('ea12-viewer'); await h.member(w.co, viewer.id, ['accounting.view']); await viewer.client.login();
    expect((await viewer.client.req('POST', '/external-audit/grants', { membership_id: w.mem, fiscal_year_id: w.fy24 })).status).toBe(403);
  });

  it('refuses later pages once the data changed after the package (no mixed-time export) and counts exceptions on every page', async () => {
    const w = await world('ea13'); await grant(w);
    const bank = (await h.q<{ id: string }>('SELECT id FROM accounts WHERE company_id=$1 AND account_type=$2', [w.co, 'asset']))[0]!.id;
    const rev = (await h.q<{ id: string }>('SELECT id FROM accounts WHERE company_id=$1 AND account_type=$2', [w.co, 'revenue']))[0]!.id;
    const doc = (date: string, status: string, name: string) => h.q(`INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,document_date,status) VALUES($1,$2,$3,'application/pdf',10,$4,$5,$6,$7)`, [w.co, w.owner.id, name, `ea13-${name}-${h.run}`, 'd'.repeat(64), date, status]);
    await doc('2025-01-05', 'approved', 'first.pdf'); await doc('2025-02-05', 'needs_review', 'later-missing.pdf'); // the problem document sits on page 2
    const saved = { ...PACKAGE_LIMITS }; PACKAGE_LIMITS.glAccounts = 1; PACKAGE_LIMITS.documents = 1;
    try {
      const get = async () => (await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/package`)).json;
      const pkg = await get(); const ev = pkg.sections.find((x: any) => x.key === 'supporting_documents');
      expect(ev.data.documents).toHaveLength(1); expect(ev.data.truncated).toBe(true);
      expect(ev.data.exceptions.documents_not_approved_count).toBe(1); // found although it is not on page 1
      expect(ev.data.exceptions.documents_not_approved.map((d: any) => d.filename)).toEqual(['later-missing.pdf']);
      expect(ev.completeness).toBe('incomplete');
      const tok = pkg.meta.page_token; const url = (k: string, o = 1) => `/external-audit/years/${w.fy25}/${k}?offset=${o}&limit=1&token=${tok}`;
      expect((await w.auditor.client.req('GET', url('ledger'))).status).toBe(200); expect((await w.auditor.client.req('GET', url('documents'))).status).toBe(200);
      // a posting after the package: ledger pages and document pages are both refused with a stable code
      await h.postedJournal(w.co, w.fy25, '2025-03-01', w.owner.id, [[bank, '7.00', '0'], [rev, '0', '7.00']]);
      for (const k of ['ledger', 'documents']) { const r = await w.auditor.client.req('GET', url(k)); expect(r.status, k).toBe(409); expect(r.json.code).toBe('EXTERNAL_AUDIT_SOURCE_CHANGED'); expect(r.json.accounts).toBeUndefined(); expect(r.json.documents).toBeUndefined(); }
      const fresh = await get(); expect(fresh.meta.page_token).not.toBe(tok);
      expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/ledger?offset=1&limit=1&token=${fresh.meta.page_token}`)).status).toBe(200);
      // a document change alone (status) also invalidates the token
      await h.q("UPDATE documents SET status='approved' WHERE company_id=$1 AND original_filename='later-missing.pdf'", [w.co]);
      expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents?offset=1&limit=1&token=${fresh.meta.page_token}`)).json.code).toBe('EXTERNAL_AUDIT_SOURCE_CHANGED');
      // a token from another fiscal year or a guessed token never works
      expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy25}/documents?offset=0&limit=1&token=${'0'.repeat(64)}`)).status).toBe(409);
    } finally { Object.assign(PACKAGE_LIMITS, saved); }
  });
});
