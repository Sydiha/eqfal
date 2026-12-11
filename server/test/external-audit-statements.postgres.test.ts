import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Regression: the audit package must produce the SAME changes-in-equity and cash-flow statements as the authoritative report endpoints.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('external audit package statements (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => { h.close(); });

  async function world(label: string, cashRole: 'non_cash' | 'cash' = 'non_cash') {
    const owner = await h.user(`${label}-own`); const auditor = await h.user(`${label}-aud`);
    const co = await h.company(label, owner.id);
    await owner.client.login();
    const fy = await h.fiscalYear(co, 'FY25', '2025-01-01', '2025-12-31');
    const bank = await h.account(co, `${label}-B`, 'asset', 'current_asset'); const rev = await h.account(co, `${label}-R`, 'revenue', 'revenue');
    const cap = await h.account(co, `${label}-C`, 'equity', 'equity');
    if (cashRole === 'cash') {
      await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [bank]);
      await h.q("UPDATE accounts SET cash_flow_category='operating' WHERE id=$1", [rev]);
      await h.q("UPDATE accounts SET cash_flow_category='financing' WHERE id=$1", [cap]);
    }
    await h.postedJournal(co, fy, '2025-01-10', owner.id, [[bank, '500.00', '0'], [cap, '0', '500.00']]);
    await h.postedJournal(co, fy, '2025-02-01', owner.id, [[bank, '100.00', '0'], [rev, '0', '100.00']]);
    const mem = (await h.q<{ id: string }>('INSERT INTO memberships(user_id,company_id) VALUES($1,$2) RETURNING id', [auditor.id, co]))[0]!.id;
    await auditor.client.login();
    const g = await owner.client.req('POST', '/external-audit/grants', { membership_id: mem, fiscal_year_id: fy });
    expect(g.status).toBe(201);
    return { owner, auditor, co, fy, grantId: g.json.grant.id as string };
  }
  const section = (pkg: any, key: string) => pkg.json.sections.find((s: any) => s.key === key);

  it('includes changes in equity and cash flow, identical to the authoritative statements', async () => {
    const w = await world('es1', 'cash');
    const pkg = await w.auditor.client.req('GET', `/external-audit/years/${w.fy}/package`);
    expect(pkg.status).toBe(200);
    for (const key of ['changes_in_equity', 'cash_flow']) expect(section(pkg, key), key).toMatchObject({ status: 'available', completeness: 'complete' });
    const eq = await w.owner.client.req('GET', `/financial-statements/changes-in-equity?fiscal_year_id=${w.fy}`);
    const cf = await w.owner.client.req('GET', `/financial-statements/cash-flow?fiscal_year_id=${w.fy}`);
    expect(eq.status).toBe(200); expect(cf.status).toBe(200);
    expect(section(pkg, 'changes_in_equity').data).toEqual(eq.json);
    expect(section(pkg, 'cash_flow').data).toEqual(cf.json);
    expect(eq.json.closing_equity).toBe('600.00');
    expect(pkg.json.reconciliation.checks.find((c: any) => c.key === 'cash_flow_reconciles_to_cash_balance')).toMatchObject({ ok: true });
  });

  it('keeps one snapshot and survives repeated statement reads (connection is not leaked or re-opened)', async () => {
    const w = await world('es2');
    for (let i = 0; i < 3; i++) {
      const pkg = await w.auditor.client.req('GET', `/external-audit/years/${w.fy}/package`);
      expect(pkg.status).toBe(200);
      expect(section(pkg, 'changes_in_equity').status).toBe('available');
      expect(section(pkg, 'cash_flow').status).toBe('available');
      expect(section(pkg, 'trial_balance').status).toBe('available'); // later sections keep working after the statements ran
      expect(section(pkg, 'supporting_documents').status).toBe('available');
    }
  });

  it('reports a blocked cash flow with a stable safe code, never raw technical text', async () => {
    const w = await world('es3', 'cash'); // cash moved against an unclassified counterpart account
    await h.q("UPDATE accounts SET cash_flow_category='unmapped' WHERE company_id=$1 AND cash_role<>'cash'", [w.co]);
    const direct = await w.owner.client.req('GET', `/financial-statements/cash-flow?fiscal_year_id=${w.fy}`);
    const pkg = await w.auditor.client.req('GET', `/external-audit/years/${w.fy}/package`);
    expect(pkg.status).toBe(200);
    const cf = section(pkg, 'cash_flow');
    if (direct.status === 409 || direct.status === 422) { expect(cf.status).toBe('unavailable'); expect(cf.reason_code).toBe(direct.json.code); }
    else expect(cf.status).toBe('available');
    expect(JSON.stringify(pkg.json)).not.toMatch(/stack|SELECT |pg_|ECONN|already been connected/i);
  });

  it('evidence download: needs an active grant for that exact year, the auditor role, and the company scope', async () => {
    const w = await world('es4'); const other = await world('es5');
    const doc = async (x: typeof w) => (await h.q<{ id: string }>(
      `INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,document_date,status) VALUES($1,$2,'e.pdf','application/pdf',10,$3,$4,'2025-03-01','approved') RETURNING id`,
      [x.co, x.owner.id, `es-${x.co}-${h.run}`, 'a'.repeat(64)]))[0]!.id;
    const mine = await doc(w); const theirs = await doc(other);
    const url = (fy: string, id: string) => `/external-audit/years/${fy}/documents/${id}/file`;
    expect((await w.auditor.client.req('GET', url(w.fy, mine))).status).toBe(404); // in scope (no stored bytes in the fixture): not 401/403
    expect((await w.auditor.client.req('GET', url(w.fy, theirs))).status).toBe(404); // another company's document is never reachable
    expect((await w.owner.client.req('GET', url(w.fy, mine))).status).toBe(403); // internal users use the normal document routes
    expect((await w.owner.client.req('POST', `/external-audit/grants/${w.grantId}/revoke`)).status).toBe(200);
    expect((await w.auditor.client.req('GET', url(w.fy, mine))).status).toBe(403); // revoked
    expect((await w.auditor.client.req('GET', `/external-audit/years/${w.fy}/documents?offset=0&token=${'0'.repeat(64)}`)).status).toBe(403);
  });
});
