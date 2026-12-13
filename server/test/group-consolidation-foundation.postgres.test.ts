import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Consolidation foundation (migration 145) over real HTTP + PostgreSQL: ownership source of truth, temporal limits, cycles under concurrency,
// immutable policy versions, readiness blockers on every server path, permissions and tenant isolation.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('group consolidation foundation (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  // Policy schema 2 (Batch 2A corrected the Batch 1 matrix; schema-1 versions are no longer accepted for NEW versions but stay readable).
  const IFRS = { policy_schema: '2', goodwill_subsequent: 'impairment_only', unrealized_profit_method: 'manual_evidenced', deferred_tax_applicability: 'applies_evidenced', common_control_treatment: 'unsupported', investment_entity_treatment: 'unsupported' };
  const SMES = { ...IFRS, goodwill_subsequent: 'amortise_over_useful_life', smes_third_edition_application_date: '2027-01-01' };

  async function fixture(label: string) {
    const owner = await h.user(`${label}-own`);
    const cos = await Promise.all(['P', 'A', 'B', 'C'].map((n) => h.company(`${label}${n}`, owner.id)));
    await owner.client.login();
    const c = owner.client;
    const g = (await c.req('POST', '/groups', { name: `Cons ${label}`, name_ar: 'مجموعة' })).json.id as string;
    const gc: Record<string, string> = {};
    for (const [i, n] of ['P', 'A', 'B', 'C'].entries()) gc[n] = (await c.req('POST', `/groups/${g}/companies`, { company_id: cos[i], is_parent: n === 'P' })).json.id;
    const toInterests = async () => expect((await c.req('PUT', `/groups/${g}/ownership-source`, { ownership_source: 'interests' })).status).toBe(200);
    /** Approved control assessment of an investee (not memoized: pass options to shape the period / conclusion; approve=false leaves a draft). */
    const assess = async (name: string, o: { conclusion?: string; from?: string; to?: string; approve?: boolean } = {}) => {
      const a = (await c.req('POST', `/groups/${g}/assessments`, { group_company_id: gc[name], conclusion: o.conclusion ?? 'control', effective_from: o.from ?? '2025-01-01', ...(o.to ? { effective_to: o.to } : {}), basis: 'Majority board and decisive voting rights (documented).', evidence_reference: 'board-1' })).json;
      if (o.approve !== false) expect((await c.req('POST', `/groups/${g}/assessments/${a.id}/approve`, { version: a.version })).status).toBe(200);
      return a.id as string;
    };
    const dflts = new Map<string, Promise<string>>();
    const dflt = (name: string) => { if (!dflts.has(name)) dflts.set(name, assess(name)); return dflts.get(name)!; };
    const interest = async (owner_: string, investee: string, eco: string, extra: Record<string, unknown> = {}) => {
      const classification = (extra['classification'] as string | undefined) ?? 'subsidiary';
      const aid = 'control_assessment_id' in extra ? extra['control_assessment_id'] : classification === 'excluded' ? undefined : await dflt(investee);
      return c.req('POST', `/groups/${g}/ownership-interests`, { owner_group_company_id: gc[owner_], investee_group_company_id: gc[investee], economic_percentage: eco, voting_percentage: eco, effective_from: '2026-01-01',
        formation_type: 'internally_formed', evidence_reference: 'register-1', classification, control_assessment_id: aid, ...extra });
    };
    return { owner, c, g, gc, cos, toInterests, interest, assess, dflt };
  }

  it('keeps one ownership source of truth per group and blocks conflicting records in both directions', async () => {
    const f = await fixture('src');
    // Default is legacy: the interests table is closed.
    expect((await f.interest('P', 'A', '60')).json.code).toBe('GROUP_OWNERSHIP_SOURCE_CONFLICT');
    expect((await f.c.req('GET', `/groups/${f.g}/consolidation`)).json.ownership_source).toBe('legacy');
    // A legacy record exists -> switching is refused; after the switch legacy writes are refused.
    const aid = await f.dflt('A');
    const legacy = await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gc['P'], investee_group_company_id: f.gc['A'], classification: 'subsidiary', ownership_percentage: '100', effective_from: '2025-01-01', control_assessment_id: aid });
    expect(legacy.status).toBe(201);
    const refused = await f.c.req('PUT', `/groups/${f.g}/ownership-source`, { ownership_source: 'interests' });
    expect([refused.status, refused.json.code]).toEqual([409, 'GROUP_LEGACY_OWNERSHIP_EXISTS']);
    // A clean group switches; then legacy inserts are refused at the database and the way back is closed while interests exist.
    const g2 = await fixture('src2');
    await g2.toInterests();
    const blockedLegacy = await h.q("SELECT 1");
    expect(blockedLegacy.length).toBe(1);
    await expect(h.db.query(`INSERT INTO group_investments(group_id,investor_group_company_id,investee_group_company_id,classification,ownership_percentage,effective_from,exclusion_reason,created_by)
      VALUES($1,$2,$3,'excluded',10,'2026-01-01','x',$4)`, [g2.g, g2.gc['P'], g2.gc['A'], g2.owner.id])).rejects.toThrow(/GROUP_OWNERSHIP_SOURCE_CONFLICT/);
    expect((await g2.interest('P', 'A', '60')).status).toBe(201);
    const back = await g2.c.req('PUT', `/groups/${g2.g}/ownership-source`, { ownership_source: 'legacy' });
    expect([back.status, back.json.code]).toEqual([409, 'GROUP_INTEREST_OWNERSHIP_EXISTS']);
    expect((await g2.c.req('GET', `/groups/${g2.g}`)).json.group.ownership_source).toBe('interests');
  });

  it('enforces temporal limits, overlap, parent, cycle and immutability rules', async () => {
    const f = await fixture('lim'); await f.toInterests();
    expect((await f.interest('P', 'A', '60')).status).toBe(201);
    // Same date range: 60 + 50 > 100 economic -> refused; exactly 40 fits.
    expect((await f.interest('B', 'A', '50')).json.code).toBe('GROUP_OWNERSHIP_LIMIT_EXCEEDED');
    expect((await f.interest('B', 'A', '40')).status).toBe(201);
    // Voting limit is independent of the economic one.
    expect((await f.interest('C', 'A', '0.000001', { voting_percentage: '1' })).json.code).toBe('GROUP_OWNERSHIP_LIMIT_EXCEEDED');
    // Temporal: a record starting after the others end is fine; one that overlaps a future start is not.
    const end = await h.q<{ id: string; version: number }>("SELECT id, version FROM group_ownership_interests WHERE group_id=$1 AND owner_group_company_id=$2", [f.g, f.gc['B']]);
    expect((await f.c.req('PATCH', `/groups/${f.g}/ownership-interests/${end[0]!.id}`, { version: end[0]!.version, effective_to: '2026-06-30' })).status).toBe(200);
    expect((await f.interest('C', 'A', '40', { effective_from: '2026-07-01' })).status).toBe(201);
    expect((await f.interest('B', 'A', '5', { effective_from: '2026-09-01' })).json.code).toBe('GROUP_OWNERSHIP_LIMIT_EXCEEDED');
    // Overlap of the same holder, parent as investee, cycles, immutability.
    expect((await f.interest('P', 'A', '1')).json.code).toBe('GROUP_OWNERSHIP_OVERLAP');
    expect((await f.interest('A', 'P', '10', { classification: 'excluded' })).json.code).toBe('GROUP_PARENT_NOT_INVESTEE');
    expect((await f.interest('A', 'B', '50')).json.code).toBe('GROUP_CIRCULAR_OWNERSHIP'); // B already holds A (even though that record has ended)
    const row = (await h.q<{ id: string }>('SELECT id FROM group_ownership_interests WHERE group_id=$1 LIMIT 1', [f.g]))[0]!;
    await expect(h.db.query('UPDATE group_ownership_interests SET economic_percentage=1 WHERE id=$1', [row.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
    await expect(h.db.query('DELETE FROM group_ownership_interests WHERE id=$1', [row.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
    // Input validation: strings with at most 6 decimals only.
    for (const bad of [60, '60.1234567', '101', '-1', '1e1']) expect([JSON.stringify(bad), (await f.interest('C', 'B', bad as string)).status]).toEqual([JSON.stringify(bad), 400]);
  });

  it('serializes concurrent writes: limits, cycles and source switches never produce an invalid state', async () => {
    const f = await fixture('conc'); await f.toInterests();
    await Promise.all(['A', 'B', 'C'].map(f.dflt));
    const race = await Promise.all([f.interest('P', 'A', '60'), f.interest('B', 'A', '60'), f.interest('C', 'A', '60')]);
    expect(race.filter((r) => r.status === 201).length).toBe(1);
    expect(race.filter((r) => r.json.code === 'GROUP_OWNERSHIP_LIMIT_EXCEEDED').length).toBe(2);
    const f2 = await fixture('conc2'); await f2.toInterests();
    await Promise.all(['A', 'B', 'C'].map(f2.dflt));
    const cyc = await Promise.all([f2.interest('A', 'B', '50'), f2.interest('B', 'C', '50'), f2.interest('C', 'A', '50')]);
    // Any two of the three edges are acyclic; the third closes the cycle: exactly one is refused.
    expect(cyc.filter((r) => r.status === 201).length).toBe(2);
    expect(cyc.filter((r) => r.json.code === 'GROUP_CIRCULAR_OWNERSHIP').length).toBe(1);
    // Source switch racing a legacy write: the group ends in a consistent state (never interests with legacy rows, nor the reverse).
    const f3 = await fixture('conc3');
    await Promise.all([
      f3.c.req('PUT', `/groups/${f3.g}/ownership-source`, { ownership_source: 'interests' }),
      h.db.query(`INSERT INTO group_investments(group_id,investor_group_company_id,investee_group_company_id,classification,ownership_percentage,effective_from,exclusion_reason,created_by)
        VALUES($1,$2,$3,'excluded',10,'2026-01-01','x',$4)`, [f3.g, f3.gc['P'], f3.gc['A'], f3.owner.id]).catch(() => undefined),
    ]);
    const src = (await h.q<{ ownership_source: string }>('SELECT ownership_source FROM investment_groups WHERE id=$1', [f3.g]))[0]!.ownership_source;
    const legacyRows = await h.count('SELECT COUNT(*)::text n FROM group_investments WHERE group_id=$1', [f3.g]);
    const interestRows = await h.count('SELECT COUNT(*)::text n FROM group_ownership_interests WHERE group_id=$1', [f3.g]);
    expect(src === 'interests' ? legacyRows === 0 : interestRows === 0).toBe(true);
  });

  it('derives exact effective ownership across several paths and needs access to every company', async () => {
    const f = await fixture('eff'); await f.toInterests();
    for (const [o, i, e] of [['P', 'A', '60'], ['A', 'C', '50'], ['P', 'B', '20'], ['B', 'C', '25'], ['P', 'C', '10']] as const) expect((await f.interest(o, i, e)).status).toBe(201);
    const r = await f.c.req('GET', `/groups/${f.g}/ownership-interests/effective?as_of=2026-06-30`);
    expect(r.status).toBe(200);
    const c = r.json.holdings.find((x: { group_company_id: string }) => x.group_company_id === f.gc['C']);
    expect(c).toMatchObject({ paths: 3, economic_percentage: '45.000000', direct_economic_percentage: '10.000000', indirect_economic_percentage: '35.000000' });
    expect(r.json.supported_for_consolidation).toBe(false);
    expect((await f.c.req('GET', `/groups/${f.g}/ownership-interests/effective?as_of=2026-02-30`)).status).toBe(400);
    expect((await f.c.req('GET', `/groups/${f.g}/ownership-interests/effective?as_of=2025-06-30`)).json.holdings).toEqual([]);
    // A member without access to company C cannot see the figures, and the overview hides every record touching C.
    const analyst = await h.user('eff-an'); await analyst.client.login();
    for (const co of f.cos.slice(0, 3)) await h.member(co, analyst.id, ['accounting.view']);
    expect((await f.c.req('POST', `/groups/${f.g}/members`, { email: analyst.email, capabilities: ['group.view'] })).status).toBe(201);
    const denied = await analyst.client.req('GET', `/groups/${f.g}/ownership-interests/effective?as_of=2026-06-30`);
    expect([denied.status, denied.json.code]).toEqual([403, 'GROUP_COMPANY_ACCESS_DENIED']);
    const ov = (await analyst.client.req('GET', `/groups/${f.g}/consolidation`)).json;
    expect(ov.interests.every((i: { owner_group_company_id: string; investee_group_company_id: string }) => i.investee_group_company_id !== f.gc['C'] && i.owner_group_company_id !== f.gc['C'])).toBe(true);
    expect(ov.interests.length).toBe(2);
  });

  it('versions accounting policies per framework, validates them, and makes approved versions immutable', async () => {
    const f = await fixture('pol');
    const post = (framework: string, policy: unknown, extra: Record<string, unknown> = {}) => f.c.req('POST', `/groups/${f.g}/policies`, { framework, effective_from: '2026-01-01', policy, ...extra });
    const bad = await post('IFRS for SMEs', IFRS);
    expect([bad.status, bad.json.code]).toEqual([400, 'GROUP_POLICY_INVALID']);
    expect(bad.json.details.issues.map((i: { field: string }) => i.field).sort()).toEqual(['goodwill_subsequent', 'smes_third_edition_application_date']);
    expect((await post('Other / accountant-reviewed', IFRS)).json.code).toBe('GROUP_POLICY_INVALID');
    expect((await post('IFRS', { ...IFRS, common_control_treatment: 'consolidate' })).status).toBe(400);
    const v1 = (await post('IFRS', IFRS)).json;
    expect([v1.version_no, v1.status]).toEqual([1, 'draft']);
    expect((await post('IFRS for SMEs', SMES)).json.version_no).toBe(1);
    expect((await f.c.req('POST', `/groups/${f.g}/policies/${v1.id}/approve`, { version: v1.version })).status).toBe(400); // accountant reference is mandatory
    const ok = await f.c.req('POST', `/groups/${f.g}/policies/${v1.id}/approve`, { version: v1.version, accountant_reference: 'Accountant memo 2026/1' });
    expect([ok.status, ok.json.status]).toEqual([200, 'approved']);
    // Immutable: database-level for content, deletion and re-approval.
    await expect(h.db.query("UPDATE group_accounting_policy_versions SET policy = policy || '{\"nci_measurement\":\"x\"}'::jsonb WHERE id=$1", [v1.id])).rejects.toThrow(/GROUP_POLICY_IMMUTABLE/);
    await expect(h.db.query('UPDATE group_accounting_policy_versions SET effective_from=$2 WHERE id=$1', [v1.id, '2025-01-01'])).rejects.toThrow(/GROUP_POLICY_IMMUTABLE/);
    await expect(h.db.query('DELETE FROM group_accounting_policy_versions WHERE id=$1', [v1.id])).rejects.toThrow(/GROUP_POLICY_IMMUTABLE/);
    // A change needs a new version; two approved versions may not overlap; end-dating makes room, once.
    const v2 = (await post('IFRS', { ...IFRS, deferred_tax_applicability: 'not_applicable_evidenced' }, { effective_from: '2027-01-01' })).json;
    expect(v2.version_no).toBe(2);
    const overlap = await f.c.req('POST', `/groups/${f.g}/policies/${v2.id}/approve`, { version: v2.version, accountant_reference: 'memo 2' });
    expect([overlap.status, overlap.json.code]).toEqual([409, 'GROUP_POLICY_OVERLAP']);
    expect((await f.c.req('POST', `/groups/${f.g}/policies/${v1.id}/end`, { version: ok.json.version, effective_to: '2026-12-31' })).status).toBe(200);
    const again = await f.c.req('POST', `/groups/${f.g}/policies/${v1.id}/end`, { version: ok.json.version + 1, effective_to: '2026-11-30' });
    expect(again.status).toBe(409);
    expect((await f.c.req('POST', `/groups/${f.g}/policies/${v2.id}/approve`, { version: v2.version, accountant_reference: 'memo 2' })).status).toBe(200);
    const w = await f.c.req('POST', `/groups/${f.g}/policies/${v2.id}/withdraw`, { version: v2.version + 1, reason: 'superseded by accountant' });
    expect([w.status, w.json.status]).toEqual([200, 'withdrawn']);
    expect((await f.c.req('POST', `/groups/${f.g}/policies/${v2.id}/withdraw`, { version: w.json.version, reason: 'again' })).status).toBe(409);
    expect(await h.count("SELECT COUNT(*)::text n FROM group_audit_events WHERE group_id=$1 AND action LIKE 'group.policy.%'", [f.g])).toBeGreaterThanOrEqual(6);
  });

  it('records acquisition evidence immutably and classifies equity accounts only', async () => {
    const f = await fixture('acq');
    const mk = (extra: Record<string, unknown> = {}) => f.c.req('POST', `/groups/${f.g}/acquisitions`, { investee_group_company_id: f.gc['A'], acquisition_date: '2025-03-01', consideration_transferred: '150000.50', acquired_equity_book_value: '-1200.5', evidence_reference: 'SPA-77', ...extra });
    expect((await mk({ consideration_transferred: '-1' })).status).toBe(400);
    expect((await mk({ consideration_transferred: 150000.5 })).status).toBe(400);
    const a = (await mk()).json;
    expect([a.status, a.consideration_transferred, a.acquired_equity_book_value]).toEqual(['draft', '150000.50', '-1200.50']);
    const ap = await f.c.req('POST', `/groups/${f.g}/acquisitions/${a.id}/approve`, { version: a.version });
    expect(ap.status).toBe(200);
    await expect(h.db.query('UPDATE group_acquisition_records SET consideration_transferred=1 WHERE id=$1', [a.id])).rejects.toThrow(/GROUP_ACQUISITION_IMMUTABLE/);
    await expect(h.db.query('DELETE FROM group_acquisition_records WHERE id=$1', [a.id])).rejects.toThrow(/GROUP_ACQUISITION_IMMUTABLE/);
    const second = (await mk({ evidence_reference: 'SPA-78' })).json;
    expect((await f.c.req('POST', `/groups/${f.g}/acquisitions/${second.id}/approve`, { version: second.version })).status).toBe(409); // one approved record per investee
    const cap = (await f.c.req('POST', `/groups/${f.g}/accounts`, { code: 'EQ1', name_en: 'Capital', name_ar: 'رأس المال', account_type: 'equity', statement_category: 'equity' })).json;
    const asset = (await f.c.req('POST', `/groups/${f.g}/accounts`, { code: 'AS1', name_en: 'Cash', name_ar: 'نقد', account_type: 'asset', statement_category: 'current_asset' })).json;
    expect((await f.c.req('PUT', `/groups/${f.g}/accounts/${cap.id}/equity-component`, { component: 'share_capital' })).status).toBe(200);
    expect((await f.c.req('PUT', `/groups/${f.g}/accounts/${asset.id}/equity-component`, { component: 'share_capital' })).json.code).toBe('GROUP_EQUITY_COMPONENT_NOT_EQUITY');
    expect((await f.c.req('PUT', `/groups/${f.g}/accounts/${cap.id}/equity-component`, { component: 'bogus' })).status).toBe(400);
    expect((await f.c.req('GET', `/groups/${f.g}/consolidation`)).json.equity_components).toEqual([{ group_account_id: cap.id, component: 'share_capital' }]);
  });

  it('blocks part-owned subsidiaries and interests-mode groups on readiness, capture and approval paths alike', async () => {
    const f = await fixture('blk');
    const aid = await f.dflt('A');
    expect((await f.c.req('POST', `/groups/${f.g}/investments`, { investor_group_company_id: f.gc['P'], investee_group_company_id: f.gc['A'], classification: 'subsidiary', ownership_percentage: '70', effective_from: '2025-01-01', control_assessment_id: aid })).status).toBe(201);
    const qs = 'period_start=2026-01-01&period_end=2026-12-31';
    const ready = (await f.c.req('GET', `/groups/${f.g}/readiness?${qs}`)).json;
    const partial = ready.blockers.find((b: { code: string }) => b.code === 'SUBSIDIARY_PARTIAL_OWNERSHIP_UNSUPPORTED');
    expect(partial).toMatchObject({ ownership_percentage: '70.0000', missing: ['approved_accounting_policy', 'approved_acquisition_record', 'approved_acquisition_measurement'] });
    expect(ready.ready).toBe(false);
    const cap = await f.c.req('POST', `/groups/${f.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect([cap.status, cap.json.code]).toEqual([409, 'GROUP_RUN_BLOCKED']);
    expect(cap.json.details.blockers.some((b: { code: string }) => b.code === 'SUBSIDIARY_PARTIAL_OWNERSHIP_UNSUPPORTED')).toBe(true);
    expect(await h.count('SELECT COUNT(*)::text n FROM group_runs WHERE group_id=$1', [f.g])).toBe(0);
    // Interests-mode group: every execution path stops with the same explicit code.
    const g = await fixture('blk2'); await g.toInterests();
    const r2 = (await g.c.req('GET', `/groups/${g.g}/readiness?${qs}`)).json;
    expect([r2.ready, r2.blockers.map((b: { code: string }) => b.code)]).toEqual([false, ['OWNERSHIP_INTERESTS_RUN_NOT_SUPPORTED']]);
    const c2 = await g.c.req('POST', `/groups/${g.g}/runs`, { period_start: '2026-01-01', period_end: '2026-12-31' });
    expect([c2.status, c2.json.code, c2.json.details.blockers[0].code]).toEqual([409, 'GROUP_RUN_BLOCKED', 'OWNERSHIP_INTERESTS_RUN_NOT_SUPPORTED']);
  });

  it('keeps permissions: group capabilities gate each operation and non-members learn nothing', async () => {
    const f = await fixture('perm');
    const viewer = await h.user('perm-v'); await viewer.client.login();
    for (const co of f.cos) await h.member(co, viewer.id, ['accounting.view']);
    expect((await f.c.req('POST', `/groups/${f.g}/members`, { email: viewer.email, capabilities: ['group.view'] })).status).toBe(201);
    await f.toInterests();
    expect((await viewer.client.req('GET', `/groups/${f.g}/consolidation`)).status).toBe(200);
    const attempts = await Promise.all([
      viewer.client.req('PUT', `/groups/${f.g}/ownership-source`, { ownership_source: 'legacy' }),
      viewer.client.req('POST', `/groups/${f.g}/ownership-interests`, { owner_group_company_id: f.gc['P'], investee_group_company_id: f.gc['A'], economic_percentage: '10', voting_percentage: '10', effective_from: '2026-01-01', formation_type: 'internally_formed', classification: 'excluded', evidence_reference: 'x' }),
      viewer.client.req('POST', `/groups/${f.g}/policies`, { framework: 'IFRS', effective_from: '2026-01-01', policy: IFRS }),
      viewer.client.req('POST', `/groups/${f.g}/acquisitions`, { investee_group_company_id: f.gc['A'], acquisition_date: '2025-03-01', consideration_transferred: '1', acquired_equity_book_value: '1', evidence_reference: 'x' }),
    ]);
    expect(attempts.map((r) => [r.status, r.json.code])).toEqual(Array(4).fill([403, 'GROUP_FORBIDDEN']));
    const stranger = await h.user('perm-s'); await stranger.client.login();
    for (const url of ['/consolidation', '/ownership-interests/effective?as_of=2026-01-01']) expect((await stranger.client.req('GET', `/groups/${f.g}${url}`)).status).toBe(404);
    // Approving a policy needs the approval capability, separate from drafting.
    const drafter = await h.user('perm-d'); await drafter.client.login();
    for (const co of f.cos) await h.member(co, drafter.id, ['accounting.view']);
    await f.c.req('POST', `/groups/${f.g}/members`, { email: drafter.email, capabilities: ['group.view', 'group.manage'] });
    const d = (await drafter.client.req('POST', `/groups/${f.g}/policies`, { framework: 'IFRS', effective_from: '2026-01-01', policy: IFRS })).json;
    expect((await drafter.client.req('POST', `/groups/${f.g}/policies/${d.id}/approve`, { version: d.version, accountant_reference: 'x' })).status).toBe(403);
  });
  it('protects control-assessment integrity: revocation, investee, conclusion and period (API and direct SQL)', async () => {
    const f = await fixture('ass'); await f.toInterests();
    const aA = await f.dflt('A');
    const first = await f.interest('P', 'A', '60');
    expect(first.status).toBe(201);
    // 1. An approved assessment cannot be revoked while an ownership interest relies on it (also after the interest is ended; legacy assessments are untouched).
    const as = (await f.c.req('GET', `/groups/${f.g}`)).json.assessments.find((x: { id: string }) => x.id === aA);
    const revoke = await f.c.req('POST', `/groups/${f.g}/assessments/${aA}/revoke`, { version: as.version, reason: 'no longer valid' });
    expect([revoke.status, revoke.json.code]).toEqual([409, 'GROUP_ASSESSMENT_IN_USE']);
    await expect(h.db.query("UPDATE group_control_assessments SET status='revoked', revoked_by=$2, revoked_at=NOW(), revoke_reason='x' WHERE id=$1", [aA, f.owner.id])).rejects.toThrow(/GROUP_ASSESSMENT_IN_USE/);
    expect((await f.c.req('PATCH', `/groups/${f.g}/ownership-interests/${first.json.id}`, { version: first.json.version, effective_to: '2026-12-31' })).status).toBe(200);
    expect((await f.c.req('POST', `/groups/${f.g}/assessments/${aA}/revoke`, { version: as.version, reason: 'again' })).json.code).toBe('GROUP_ASSESSMENT_IN_USE');
    const unrelated = await f.assess('C');
    const uv = (await f.c.req('GET', `/groups/${f.g}`)).json.assessments.find((x: { id: string }) => x.id === unrelated);
    expect((await f.c.req('POST', `/groups/${f.g}/assessments/${unrelated}/revoke`, { version: uv.version, reason: 'unused assessment' })).status).toBe(200);
    // 2. Same investee, approved, matching conclusion.
    const draft = await f.assess('C', { approve: false });
    for (const [label, body] of [
      ['draft assessment', { control_assessment_id: draft }],
      ['assessment of another company', { control_assessment_id: aA }],
      ['revoked assessment', { control_assessment_id: unrelated }],
      ['subsidiary without assessment', { control_assessment_id: undefined }],
    ] as const) {
      const r = await f.interest('P', 'C', '10', body as Record<string, unknown>);
      expect([label, r.status, r.json.code]).toEqual([label, 409, 'GROUP_ASSESSMENT_REQUIRED']);
    }
    // 3. Conclusion must match the intended classification; control is never inferred from the percentage.
    const bAssess = await f.assess('B', { from: '2025-01-01', to: '2026-06-30' });
    for (const [cls, aid] of [['associate', bAssess], ['joint_arrangement', bAssess], ['excluded', bAssess]] as const) {
      const r = await f.interest('P', 'B', '90', { classification: cls, control_assessment_id: aid, effective_to: '2026-06-30' });
      expect([cls, r.status, r.json.code]).toEqual([cls, 409, 'GROUP_ASSESSMENT_CONCLUSION_MISMATCH']);
    }
    expect((await f.interest('P', 'C', '10', { classification: 'excluded' })).status).toBe(201); // excluded holdings need no assessment
    const sig = await f.assess('C', { conclusion: 'significant_influence', from: '2025-01-01' });
    expect((await f.interest('B', 'C', '20', { classification: 'associate', control_assessment_id: sig })).status).toBe(201);
    // 4. The assessment must cover the WHOLE validity period.
    for (const [label, extra] of [['open-ended beyond assessment end', {}], ['ends after the assessment', { effective_to: '2026-12-31' }], ['starts before the assessment', { effective_from: '2024-12-31', effective_to: '2026-06-30' }]] as const) {
      const r = await f.interest('P', 'B', '90', { control_assessment_id: bAssess, ...extra });
      expect([label, r.status, r.json.code]).toEqual([label, 409, 'GROUP_ASSESSMENT_PERIOD_MISMATCH']);
    }
    const ok = await f.interest('P', 'B', '90', { control_assessment_id: bAssess, effective_to: '2026-06-30' });
    expect(ok.status).toBe(201);
    // Direct SQL cannot bypass the checks: wrong conclusion on insert, extending or opening the period, changing the assessment or classification.
    const insert = (cls: string, aid: string | null, from: string, to: string | null) => h.db.query(
      `INSERT INTO group_ownership_interests(group_id,owner_group_company_id,investee_group_company_id,economic_percentage,voting_percentage,effective_from,effective_to,formation_type,classification,control_assessment_id,evidence_reference,created_by)
       VALUES($1,$2,$3,5,5,$4,$5,'internally_formed',$6,$7,'sql',$8)`, [f.g, f.gc['C'], f.gc['B'], from, to, cls, aid, f.owner.id]);
    await expect(insert('associate', bAssess, '2026-01-01', '2026-06-30')).rejects.toThrow(/GROUP_ASSESSMENT_CONCLUSION_MISMATCH/);
    await expect(insert('subsidiary', bAssess, '2026-01-01', null)).rejects.toThrow(/GROUP_ASSESSMENT_PERIOD_MISMATCH/);
    await expect(insert('subsidiary', null, '2026-01-01', '2026-06-30')).rejects.toThrow(/GROUP_ASSESSMENT_REQUIRED/);
    await expect(h.db.query('UPDATE group_ownership_interests SET effective_to=NULL WHERE id=$1', [ok.json.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
    await expect(h.db.query("UPDATE group_ownership_interests SET effective_to='2026-12-31' WHERE id=$1", [ok.json.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
    await expect(h.db.query("UPDATE group_ownership_interests SET classification='associate' WHERE id=$1", [ok.json.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
    await expect(h.db.query('UPDATE group_ownership_interests SET control_assessment_id=$2 WHERE id=$1', [ok.json.id, aA])).rejects.toThrow(/GROUP_IMMUTABLE/);
    // A set end date is final: shortening, extending and reopening are all refused (see the dedicated test below).
    await expect(h.db.query("UPDATE group_ownership_interests SET effective_to='2026-03-31' WHERE id=$1", [ok.json.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
    // An approved assessment's own period can never change under an interest.
    await expect(h.db.query("UPDATE group_control_assessments SET effective_to='2026-01-31' WHERE id=$1", [bAssess])).rejects.toThrow(/approved assessment can only be revoked/);
  });

  it('keeps legacy and interests ownership from being mixed, including by direct SQL updates', async () => {
    const legacyG = await fixture('lg1');
    const aid = await legacyG.dflt('A');
    const inv = (await legacyG.c.req('POST', `/groups/${legacyG.g}/investments`, { investor_group_company_id: legacyG.gc['P'], investee_group_company_id: legacyG.gc['A'], classification: 'subsidiary', ownership_percentage: '100', effective_from: '2025-01-01', control_assessment_id: aid })).json;
    const interestsG = await fixture('lg2'); await interestsG.toInterests();
    // A legacy row cannot be moved into an interests-mode group, nor can either group switch while holding the other model's rows.
    await expect(h.db.query('UPDATE group_investments SET group_id=$2 WHERE id=$1', [inv.id, interestsG.g])).rejects.toThrow();
    expect((await h.q<{ group_id: string }>('SELECT group_id FROM group_investments WHERE id=$1', [inv.id]))[0]!.group_id).toBe(legacyG.g);
    await expect(h.db.query("UPDATE investment_groups SET ownership_source='interests' WHERE id=$1", [legacyG.g])).rejects.toThrow(/GROUP_LEGACY_OWNERSHIP_EXISTS/);
    expect((await interestsG.interest('P', 'A', '60')).status).toBe(201);
    await expect(h.db.query("UPDATE investment_groups SET ownership_source='legacy' WHERE id=$1", [interestsG.g])).rejects.toThrow(/GROUP_INTEREST_OWNERSHIP_EXISTS/);
    // Interests-mode group: even a legacy row that pointed at its own companies is refused on insert (and on update, in depth).
    await expect(h.db.query(`INSERT INTO group_investments(group_id,investor_group_company_id,investee_group_company_id,classification,ownership_percentage,effective_from,exclusion_reason,created_by)
      VALUES($1,$2,$3,'excluded',10,'2026-01-01','x',$4)`, [interestsG.g, interestsG.gc['P'], interestsG.gc['B'], interestsG.owner.id])).rejects.toThrow(/GROUP_OWNERSHIP_SOURCE_CONFLICT/);
    // The legacy group keeps working exactly as before (end-dating a record).
    expect((await legacyG.c.req('PATCH', `/groups/${legacyG.g}/investments/${inv.id}`, { version: inv.version, effective_to: '2026-12-31' })).status).toBe(200);
  });
  it('makes an ownership-interest end date final at the database level and consistent with the API', async () => {
    const f = await fixture('end'); await f.toInterests();
    const open = (await f.interest('P', 'A', '60')).json;
    const closed = (await f.interest('P', 'B', '40', { effective_to: '2026-06-30' })).json; // end date set at creation
    const get = async (id: string) => (await h.q<{ effective_to: string | null; version: number }>('SELECT effective_to::text, version FROM group_ownership_interests WHERE id=$1', [id]))[0]!;
    // Open -> end date is the only permitted change (SQL and API), once.
    expect((await h.db.query("UPDATE group_ownership_interests SET effective_to='2026-09-30' WHERE id=$1", [open.id])).rowCount).toBe(1);
    const afterEnd = await get(open.id);
    expect(afterEnd.effective_to).toBe('2026-09-30');
    for (const [label, id, value] of [['reopen (NULL)', open.id, null], ['extend', open.id, '2026-12-31'], ['shorten', open.id, '2026-08-31'], ['same date rewrite via other value', closed.id, '2026-07-31'], ['reopen created-closed', closed.id, null]] as const) {
      await expect(h.db.query('UPDATE group_ownership_interests SET effective_to=$2 WHERE id=$1', [id, value]), label).rejects.toThrow(/GROUP_IMMUTABLE/);
    }
    // Combined with another column in one statement: still refused, nothing partially applied.
    await expect(h.db.query("UPDATE group_ownership_interests SET effective_to=NULL, evidence_reference='tampered' WHERE id=$1", [open.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
    expect(await get(open.id)).toEqual(afterEnd);
    expect((await get(closed.id)).effective_to).toBe('2026-06-30');
    // The API agrees: an already-ended record cannot be ended again; a second record is unaffected.
    const again = await f.c.req('PATCH', `/groups/${f.g}/ownership-interests/${open.id}`, { version: afterEnd.version, effective_to: '2026-12-31' });
    expect([again.status, again.json.code]).toEqual([409, 'GROUP_IMMUTABLE']);
    const reopenDirect = await f.c.req('PATCH', `/groups/${f.g}/ownership-interests/${closed.id}`, { version: closed.version, effective_to: '2026-12-31' });
    expect([reopenDirect.status, reopenDirect.json.code]).toEqual([409, 'GROUP_IMMUTABLE']);
    // No-op updates that do not touch the end date remain possible only through allowed paths (nothing else is mutable).
    await expect(h.db.query("UPDATE group_ownership_interests SET economic_percentage=1 WHERE id=$1", [open.id])).rejects.toThrow(/GROUP_IMMUTABLE/);
  });
});
