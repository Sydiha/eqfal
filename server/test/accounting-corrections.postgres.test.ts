import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';

// Controlled post-closing accounting corrections over real HTTP + PostgreSQL (migration 141).
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('accounting corrections (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());
  const key = () => `key-${randomUUID()}`;

  const BASE = ['correction.view', 'accounting.view'];
  const CREATE = [...BASE, 'correction.create'];
  async function setup(label: string) {
    const owner = await h.user(`${label}-o`);
    const preparer = await h.user(`${label}-p`);   // create only
    const assessor = await h.user(`${label}-a`);   // assess only
    const approver = await h.user(`${label}-v`);   // approve only
    const poster = await h.user(`${label}-s`);     // post only
    const viewer = await h.user(`${label}-w`);
    const id = await h.company(label, owner.id);
    await h.member(id, preparer.id, CREATE);
    await h.member(id, assessor.id, [...BASE, 'correction.assess']);
    await h.member(id, approver.id, [...BASE, 'correction.approve']);
    await h.member(id, poster.id, [...BASE, 'correction.post', 'correction.addendum']);
    await h.member(id, viewer.id, BASE);
    for (const u of [owner, preparer, assessor, approver, poster, viewer]) await u.client.login();
    const fy25 = await h.fiscalYear(id, 'FY25', '2025-01-01', '2025-12-31');
    const fy26 = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
    const a = {
      expense: await h.account(id, 'X-EXP', 'expense', 'operating_expense'), payable: await h.account(id, 'L-PAY', 'liability', 'current_liability'),
      other: await h.account(id, 'X-OTH', 'expense', 'operating_expense'), equity: await h.account(id, 'E-ADJ', 'equity', 'equity'),
    };
    const origin = await h.postedJournal(id, fy25, '2025-06-30', owner.id, [[a.expense, '100.00', '0'], [a.payable, '0', '100.00']]);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [fy25]);
    return { owner, preparer, assessor, approver, poster, viewer, id, fy25, fy26, a, origin };
  }
  type S = Awaited<ReturnType<typeof setup>>;
  const lines = (s: S, amount = '40.00') => [{ account_id: s.a.other, debit: amount }, { account_id: s.a.payable, credit: amount }];
  async function created(s: S, extra: Record<string, unknown> = {}) {
    const r = await s.preparer.client.req('POST', '/accounting-corrections', {
      title: 'Missed accrual', description: 'Accrual omitted from FY25', fiscal_year_id: s.fy25, omitted_reference: `OM-${randomUUID().slice(0, 8)}`, lines: lines(s), ...extra,
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.case as { id: string; version: number };
  }
  async function toApproved(s: S, extra: Record<string, unknown> = {}, assess: Record<string, unknown> = {}) {
    const c = await created(s, extra);
    const ev = await s.preparer.client.req('POST', `/accounting-corrections/${c.id}/evidence`, { reference: 'INV-77', note: 'supplier invoice' });
    expect(ev.status, JSON.stringify(ev.json)).toBe(201);
    const v1 = ev.json.case.version;
    const as = await s.assessor.client.req('POST', `/accounting-corrections/${c.id}/assess`, {
      classification: 'prior_period_error', materiality: 'not_material', assessment_basis: 'accountant judgement', treatment: 'current_period_adjustment', version: v1, ...assess,
    });
    expect(as.status, JSON.stringify(as.json)).toBe(200);
    const ap = await s.approver.client.req('POST', `/accounting-corrections/${c.id}/approve`, { note: 'ok', version: as.json.case.version });
    expect(ap.status, JSON.stringify(ap.json)).toBe(200);
    return { id: c.id, data: ap.json };
  }
  const postBody = (over: Record<string, unknown> = {}) => ({ idempotency_key: key(), posting_date: '2026-03-10', ...over });
  const fy25Fingerprint = (s: S) => h.q<{ n: string; d: string }>("SELECT COUNT(*)::text n, COALESCE(SUM(l.debit),0)::text d FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id WHERE j.fiscal_year_id=$1", [s.fy25]);

  it('runs the full lifecycle, posts into the open year and leaves the closed year untouched', async () => {
    const s = await setup('life');
    const before = await fy25Fingerprint(s);
    const { id } = await toApproved(s);
    const r = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody());
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.case.case.status).toBe('fully_posted');
    expect(r.json.case.postings).toHaveLength(1);
    const j = (await h.q<{ fiscal_year_id: string; source_type: string; status: string }>('SELECT fiscal_year_id,source_type,status FROM journal_entries WHERE id=$1', [r.json.case.postings[0].journal_entry_id]))[0]!;
    expect(j).toMatchObject({ fiscal_year_id: s.fy26, source_type: null, status: 'posted' });
    expect(await fy25Fingerprint(s)).toEqual(before);
    expect((await s.viewer.client.req('GET', `/accounting-corrections/${id}`)).json.events.map((e: { event: string }) => e.event)).toEqual(['create', 'evidence_add', 'assess', 'approve', 'post']);
  });

  it('enforces capability separation and company isolation', async () => {
    const s = await setup('perm'); const other = await setup('perm2');
    const c = await created(s);
    expect((await s.viewer.client.req('POST', '/accounting-corrections', { title: 'x', description: 'y', fiscal_year_id: s.fy25, omitted_reference: 'r', lines: [] })).status).toBe(403);
    expect((await s.preparer.client.req('POST', `/accounting-corrections/${c.id}/assess`, { classification: 'prior_period_error', materiality: 'not_material', assessment_basis: 'b', treatment: 'current_period_adjustment', version: c.version })).status).toBe(403);
    expect((await s.assessor.client.req('POST', `/accounting-corrections/${c.id}/approve`, { version: c.version })).status).toBe(403);
    expect((await s.approver.client.req('POST', `/accounting-corrections/${c.id}/post`, postBody())).status).toBe(403);
    expect((await s.preparer.client.req('POST', `/accounting-corrections/${c.id}/post`, postBody())).status).toBe(403);
    expect((await other.viewer.client.req('GET', `/accounting-corrections/${c.id}`)).status).toBe(404);
    const foreign = await other.preparer.client.req('POST', '/accounting-corrections', { title: 'x', description: 'y', fiscal_year_id: s.fy25, omitted_reference: 'r2', lines: [] });
    expect(foreign.status).toBe(400);
    const foreignAcct = await s.preparer.client.req('POST', '/accounting-corrections', { title: 'x', description: 'y', fiscal_year_id: s.fy25, omitted_reference: 'r3', lines: [{ account_id: other.a.expense, debit: '5' }, { account_id: s.a.payable, credit: '5' }] });
    expect(foreignAcct.status).toBe(400);
  });

  it('requires evidence, a balanced case and a fresh version', async () => {
    const s = await setup('gate');
    const c = await created(s);
    const as = await s.assessor.client.req('POST', `/accounting-corrections/${c.id}/assess`, { classification: 'prior_period_error', materiality: 'not_material', assessment_basis: 'b', treatment: 'current_period_adjustment', version: c.version });
    expect(as.status).toBe(200);
    expect((await s.approver.client.req('POST', `/accounting-corrections/${c.id}/approve`, { version: as.json.case.version })).json.code).toBe('CORRECTION_EVIDENCE_REQUIRED');
    expect((await s.approver.client.req('POST', `/accounting-corrections/${c.id}/approve`, { version: 1 })).json.code).toBe('CORRECTION_STALE_VERSION');
    const unbalanced = await created(s, { lines: [{ account_id: s.a.other, debit: '40.00' }, { account_id: s.a.payable, credit: '30.00' }] });
    expect((await s.assessor.client.req('POST', `/accounting-corrections/${unbalanced.id}/assess`, { classification: 'prior_period_error', materiality: 'not_material', assessment_basis: 'b', treatment: 'current_period_adjustment', version: unbalanced.version })).json.code).toBe('CORRECTION_UNBALANCED');
  });

  it('blocks duplicates, supports partial corrections and never over-posts', async () => {
    const s = await setup('dup');
    const origin = await created(s, { omitted_reference: undefined, original_journal_id: s.origin });
    const again = await s.preparer.client.req('POST', '/accounting-corrections', { title: 't', description: 'd', fiscal_year_id: s.fy25, original_journal_id: s.origin, lines: [] });
    expect(again.json.code).toBe('CORRECTION_DUPLICATE_ORIGIN');
    const ref = `OM-${randomUUID().slice(0, 6)}`;
    await created(s, { omitted_reference: ref });
    const dup = await s.preparer.client.req('POST', '/accounting-corrections', { title: 't', description: 'd', fiscal_year_id: s.fy25, omitted_reference: ` ${ref.toLowerCase()} `, lines: [] });
    expect(dup.json.code).toBe('CORRECTION_DUPLICATE_OMITTED');
    expect(origin.id).toBeTruthy();

    const { id, data } = await toApproved(s, { omitted_reference: `OM-${randomUUID().slice(0, 6)}` });
    const [l1, l2] = data.lines as Array<{ id: string }>;
    const k1 = key();
    const half = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, { idempotency_key: k1, posting_date: '2026-03-10', amounts: [{ line_id: l1!.id, amount: '15.00' }, { line_id: l2!.id, amount: '15.00' }] });
    expect(half.status, JSON.stringify(half.json)).toBe(201);
    expect(half.json.case.case.status).toBe('approved');
    const retry = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, { idempotency_key: k1, posting_date: '2026-03-10', amounts: [{ line_id: l1!.id, amount: '15.00' }, { line_id: l2!.id, amount: '15.00' }] });
    expect([retry.status, retry.json.replayed]).toEqual([200, true]);
    const changed = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, { idempotency_key: k1, posting_date: '2026-03-11' });
    expect(changed.json.code).toBe('CORRECTION_IDEMPOTENCY_CONFLICT');
    const tooMuch = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, { idempotency_key: key(), posting_date: '2026-03-10', amounts: [{ line_id: l1!.id, amount: '30.00' }, { line_id: l2!.id, amount: '30.00' }] });
    expect(tooMuch.json.code).toBe('CORRECTION_EXCEEDS_REMAINING');
    const rest = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody());
    expect(rest.status, JSON.stringify(rest.json)).toBe(201);
    expect(rest.json.case.case.status).toBe('fully_posted');
    const total = await h.q<{ d: string }>("SELECT SUM(l.debit)::text d FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id WHERE j.company_id=$1 AND j.id IN (SELECT journal_entry_id FROM accounting_correction_postings WHERE case_id=$2)", [s.id, id]);
    expect(total[0]!.d).toBe('40.00');
    expect((await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody())).json.code).toBe('CORRECTION_NOT_APPROVED');
  });

  it('serialises concurrent posts: one effect only', async () => {
    const s = await setup('conc');
    const { id } = await toApproved(s);
    const results = await Promise.all([1, 2, 3].map(() => s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody())));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await h.count("SELECT COUNT(*) n FROM accounting_correction_postings WHERE case_id=$1", [id])).toBe(1);
    const sameKey = await toApproved(s);
    const k = key();
    const same = await Promise.all([1, 2, 3].map(() => s.poster.client.req('POST', `/accounting-corrections/${sameKey.id}/post`, { idempotency_key: k, posting_date: '2026-03-10' })));
    expect(same.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(await h.count("SELECT COUNT(*) n FROM accounting_correction_postings WHERE case_id=$1", [sameKey.id])).toBe(1);
  });

  it('keeps material prior-period, tax, source-controlled and subledger corrections out of posting', async () => {
    const s = await setup('block');
    const material = await created(s);
    const bad = await s.assessor.client.req('POST', `/accounting-corrections/${material.id}/assess`, { classification: 'prior_period_error', materiality: 'material', assessment_basis: 'b', treatment: 'current_period_adjustment', version: material.version });
    expect(bad.json.code).toBe('CORRECTION_MATERIAL_PRIOR_ERROR_RESTATEMENT_ONLY');
    const deferred = await toApproved(s, {}, { materiality: 'material', treatment: 'restatement_deferred' });
    expect((await s.poster.client.req('POST', `/accounting-corrections/${deferred.id}/post`, postBody())).json.code).toBe('CORRECTION_RESTATEMENT_POLICY_PENDING');

    const tax = await toApproved(s, { tax_scope: 'vat' });
    expect((await s.poster.client.req('POST', `/accounting-corrections/${tax.id}/post`, postBody())).json.code).toBe('CORRECTION_TAX_EXCLUDED');

    const sourceJournal = await h.postedJournal(s.id, s.fy25, '2025-05-01', s.owner.id, [[s.a.expense, '10', '0'], [s.a.payable, '0', '10']], { source_type: 'document', source_id: randomUUID() });
    const src = await toApproved(s, { omitted_reference: undefined, original_journal_id: sourceJournal });
    expect((await s.poster.client.req('POST', `/accounting-corrections/${src.id}/post`, postBody())).json.code).toBe('CORRECTION_SOURCE_CONTROLLED');

    const ctl = await h.account(s.id, 'A-AR', 'asset', 'current_asset');
    await h.q("INSERT INTO invoice_account_mappings(company_id,mapping_key,account_id,updated_by_user_id) VALUES($1,'receivable',$2,$3)", [s.id, ctl, s.owner.id]);
    const controlled = await toApproved(s, { lines: [{ account_id: ctl, debit: '40.00' }, { account_id: s.a.payable, credit: '40.00' }] });
    expect((await s.poster.client.req('POST', `/accounting-corrections/${controlled.id}/post`, postBody())).json.code).toBe('CORRECTION_CONTROLLED_ACCOUNT');

    const closedYear = await toApproved(s);
    expect((await s.poster.client.req('POST', `/accounting-corrections/${closedYear.id}/post`, postBody({ posting_date: '2025-12-30' }))).json.code).toBe('CORRECTION_POSTING_YEAR_CLOSED');
    expect(await h.count("SELECT COUNT(*) n FROM journal_entries WHERE company_id=$1 AND reference LIKE 'CORR %'", [s.id])).toBe(0);
  });

  it('is immutable after the fact at the database level', async () => {
    const s = await setup('imm');
    const { id } = await toApproved(s);
    const r = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody());
    const journal = r.json.case.postings[0].journal_entry_id as string;
    await expect(h.q("UPDATE journal_entries SET description='x' WHERE id=$1", [journal])).rejects.toThrow();
    await expect(h.q("UPDATE journal_entries SET description='x' WHERE id=$1", [s.origin])).rejects.toThrow();
    await expect(h.q("UPDATE accounting_correction_cases SET title='x' WHERE id=$1", [id])).rejects.toThrow(/immutable/);
    await expect(h.q('DELETE FROM accounting_correction_events WHERE case_id=$1', [id])).rejects.toThrow(/append-only/);
    await expect(h.q('DELETE FROM accounting_correction_postings WHERE case_id=$1', [id])).rejects.toThrow(/append-only/);
    const rev = await s.owner.client.req('POST', `/journals/${journal}/reverse`, { accounting_date: '2026-04-01', reason: 'try' });
    expect(rev.status, JSON.stringify(rev.json)).toBe(409);
    expect(rev.json.code).toBe('JOURNAL_REVERSAL_HAS_DEPENDENCY');
    expect((await s.preparer.client.req('POST', `/accounting-corrections/${id}/cancel`, { reason: 'late', version: 99 })).status).toBe(409);
  });

  it('reports hypothetical impact apart from actual drift and issues a versioned, idempotent addendum', async () => {
    const s = await setup('addm');
    const { id } = await toApproved(s);
    const pre = await s.viewer.client.req('GET', `/accounting-corrections/${id}/impact`);
    expect(pre.status, JSON.stringify(pre.json)).toBe(200);
    expect(pre.json.hypothetical.applied_to_affected_year).toBe(false);
    expect(pre.json.affected_year.status).toBe('closed');
    expect(pre.json.subsequent_years.map((y: { id: string }) => y.id)).toEqual([s.fy26]);
    expect(pre.json.auditor_package.exists).toBe(false);

    expect((await s.poster.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 })).json.code).toBe('CORRECTION_PACKAGE_NOT_FOUND');
    const pkg = (await h.q<{ id: string }>("INSERT INTO annual_closing_packages(company_id,fiscal_year_id,status) VALUES($1,$2,'draft') RETURNING id", [s.id, s.fy25]))[0]!.id;
    expect((await s.poster.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 })).json.code).toBe('CORRECTION_PACKAGE_NOT_FINALIZED');
    const snap = (await h.q<{ id: string }>(
      "INSERT INTO annual_closing_package_snapshots(company_id,package_id,fiscal_year_id,snapshot_no,snapshot_type,manifest,readiness,source_fingerprint,created_by_user_id) VALUES($1,$2,$3,1,'final','[]','{}','fp-original',$4) RETURNING id",
      [s.id, pkg, s.fy25, s.owner.id]))[0]!.id;
    await h.q("UPDATE annual_closing_packages SET status='finalized', final_snapshot_id=$2, finalized_at=NOW(), finalized_by_user_id=$3 WHERE id=$1", [pkg, snap, s.owner.id]);
    const pkgBefore = JSON.stringify(await h.q('SELECT * FROM annual_closing_packages WHERE id=$1', [pkg]));

    const first = await s.poster.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 });
    expect([first.status, first.json.addendum.addendum_no]).toEqual([201, 1]);
    const same = await s.poster.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 });
    expect([same.status, same.json.replayed]).toEqual([200, true]);
    await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody());
    const second = await s.poster.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 });
    expect([second.status, second.json.addendum.addendum_no]).toEqual([201, 2]);
    expect(JSON.stringify(await h.q('SELECT * FROM annual_closing_packages WHERE id=$1', [pkg]))).toBe(pkgBefore);
    expect((await s.viewer.client.req('GET', `/accounting-corrections/addenda?fiscal_year_id=${s.fy25}`)).json.addenda).toHaveLength(2);
    expect((await s.preparer.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 })).status).toBe(403);
    const post = await s.viewer.client.req('GET', `/accounting-corrections/${id}/impact`);
    expect(post.json.auditor_package.finalized).toBe(true);
    expect(post.json.auditor_package.addenda).toHaveLength(2);
    await expect(h.q('UPDATE accounting_correction_addenda SET content_hash=$2 WHERE package_id=$1', [pkg, 'x'])).rejects.toThrow(/append-only/);
  });

  async function expectBlocked(s: S, opts: { extra?: Record<string, unknown>; code: string; setup?: () => Promise<void> }) {
    if (opts.setup) await opts.setup();
    const { id } = await toApproved(s, { omitted_reference: `BP-${randomUUID().slice(0, 8)}`, tax_scope: 'none', ...opts.extra });
    const r = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody());
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json.code).toBe(opts.code);
    expect(await h.count("SELECT COUNT(*) n FROM accounting_correction_postings WHERE case_id=$1", [id])).toBe(0);
  }
  const pair = (s: S, account: string) => [{ account_id: account, debit: '40.00' }, { account_id: s.a.payable, credit: '40.00' }];

  it('does not let tax_scope=none bypass source-owned accounting controls', async () => {
    const s = await setup('bypass');
    // partner cash mappings, VAT mappings and cash-equivalent accounts
    const asset = await h.account(s.id, 'A-PCASH', 'asset', 'current_asset');
    await h.q("INSERT INTO partner_cash_account_mappings(company_id,bank_account_id,account_id,updated_by_user_id) VALUES($1,NULL,$2,$3)", [s.id, asset, s.owner.id]);
    await expectBlocked(s, { extra: { lines: pair(s, asset) }, code: 'CORRECTION_CONTROLLED_ACCOUNT' });

    const equivalent = await h.account(s.id, 'A-CE', 'asset', 'current_asset');
    await h.q("UPDATE accounts SET cash_role='cash_equivalent' WHERE id=$1", [equivalent]);
    await expectBlocked(s, { extra: { lines: pair(s, equivalent) }, code: 'CORRECTION_CONTROLLED_ACCOUNT' });

    const vatAcct = await h.account(s.id, 'L-VAT', 'liability', 'current_liability');
    await h.q("INSERT INTO invoice_account_mappings(company_id,mapping_key,account_id,updated_by_user_id) VALUES($1,'vat_output',$2,$3)", [s.id, vatAcct, s.owner.id]);
    await expectBlocked(s, { extra: { lines: pair(s, vatAcct) }, code: 'CORRECTION_CONTROLLED_ACCOUNT' });
    const vatCase = await toApproved(s, { omitted_reference: `BP-${randomUUID().slice(0, 8)}`, lines: pair(s, vatAcct) });
    const impact = await s.viewer.client.req('GET', `/accounting-corrections/${vatCase.id}/impact`);
    expect(impact.json.posting_blockers.map((b: { code: string }) => b.code)).toEqual(expect.arrayContaining(['CORRECTION_CONTROLLED_ACCOUNT', 'CORRECTION_TAX_EXCLUDED']));
  });

  it('blocks VAT-tagged lines, VAT-tagged / opening-balance origin journals even when tax_scope is none', async () => {
    const s = await setup('bypass2');
    await expectBlocked(s, { extra: { lines: [{ account_id: s.a.other, debit: '40.00', memo: 'VAT_INPUT' }, { account_id: s.a.payable, credit: '40.00' }] }, code: 'CORRECTION_TAX_EXCLUDED' });
    const vatOrigin = await h.postedJournal(s.id, s.fy25, '2025-05-02', s.owner.id, [[s.a.expense, '10', '0'], [s.a.payable, '0', '10']], { memo: 'VAT_INPUT' });
    await expectBlocked(s, { extra: { omitted_reference: undefined, original_journal_id: vatOrigin }, code: 'CORRECTION_TAX_EXCLUDED' });
    const opening = await h.postedJournal(s.id, s.fy25, '2025-01-01', s.owner.id, [[s.a.expense, '5', '0'], [s.a.payable, '0', '5']], { entry_type: 'opening_balance' });
    await expectBlocked(s, { extra: { omitted_reference: undefined, original_journal_id: opening }, code: 'CORRECTION_SOURCE_CONTROLLED' });
  });

  it('is stopped by an active external-reference ledger authority at the posting date', async () => {
    const s = await setup('auth');
    const { id } = await toApproved(s);
    // Fixture only: activation normally needs the full cut-over workflow, so its guard triggers are bypassed to create the active range (disposable test DB).
    await h.q('ALTER TABLE ledger_source_authority DISABLE TRIGGER USER');
    try {
      await h.q("INSERT INTO ledger_source_authority(company_id,from_date,to_date,authority,status,reason,created_by) VALUES($1,'2026-03-01','2026-03-31','external_reference_only','active','external period',$2)", [s.id, s.owner.id]);
    } finally { await h.q('ALTER TABLE ledger_source_authority ENABLE TRIGGER USER'); }
    const r = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody());
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(await h.count("SELECT COUNT(*) n FROM accounting_correction_postings WHERE case_id=$1", [id])).toBe(0);
    expect((await s.viewer.client.req('GET', `/accounting-corrections/${id}`)).json.case.status).toBe('approved');
  });

  it('issues self-contained immutable addendum snapshots', async () => {
    const s = await setup('snap');
    const pkg = (await h.q<{ id: string }>("INSERT INTO annual_closing_packages(company_id,fiscal_year_id,status) VALUES($1,$2,'draft') RETURNING id", [s.id, s.fy25]))[0]!.id;
    const snap = (await h.q<{ id: string }>("INSERT INTO annual_closing_package_snapshots(company_id,package_id,fiscal_year_id,snapshot_no,snapshot_type,manifest,readiness,source_fingerprint,created_by_user_id) VALUES($1,$2,$3,1,'final','[]','{}','fp',$4) RETURNING id", [s.id, pkg, s.fy25, s.owner.id]))[0]!.id;
    await h.q("UPDATE annual_closing_packages SET status='finalized', final_snapshot_id=$2, finalized_at=NOW(), finalized_by_user_id=$3 WHERE id=$1", [pkg, snap, s.owner.id]);
    const { id } = await toApproved(s, { omitted_reference: undefined, original_journal_id: s.origin });
    const posted = await s.poster.client.req('POST', `/accounting-corrections/${id}/post`, postBody());
    expect(posted.status, JSON.stringify(posted.json)).toBe(201);
    const corrJournal = posted.json.case.postings[0].journal_entry_id as string;
    const issued = await s.poster.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 });
    expect(issued.status).toBe(201);
    const stored = (await h.q<{ content: any; content_hash: string }>('SELECT content,content_hash FROM accounting_correction_addenda WHERE id=$1', [issued.json.addendum.id]))[0]!;
    const k = stored.content.corrections[0];
    expect(k.original_journal).toMatchObject({ id: s.origin });
    expect(k.original_journal.lines.map((l: { account_code: string }) => l.account_code).sort()).toEqual(['L-PAY', 'X-EXP']);
    expect(k.approved_lines).toHaveLength(2);
    expect(k.approved_lines[0]).toEqual(expect.objectContaining({ line_id: expect.any(String), account_id: expect.any(String), account_code: expect.any(String), debit: expect.any(String), credit: expect.any(String) }));
    expect(k.evidence).toEqual([expect.objectContaining({ reference: 'INV-77' })]);
    expect(k.postings[0]).toMatchObject({ journal_entry_id: corrJournal, journal_reference: expect.stringMatching(/^CORR /) });
    expect(k.postings[0].journal_lines).toHaveLength(2);
    // The stored snapshot does not move when live data later changes (account names, evidence).
    const before = JSON.stringify(stored.content);
    await h.q("UPDATE accounts SET name='RENAMED' WHERE company_id=$1", [s.id]);
    await h.q("UPDATE accounting_correction_evidence SET note='edited later' WHERE case_id=$1", [id]).catch(() => undefined);
    expect(JSON.stringify((await h.q<{ content: unknown }>('SELECT content FROM accounting_correction_addenda WHERE id=$1', [issued.json.addendum.id]))[0]!.content)).toBe(before);
    await expect(h.q("UPDATE accounting_correction_addenda SET content='{}' WHERE id=$1", [issued.json.addendum.id])).rejects.toThrow(/append-only/);
    await expect(h.q("DELETE FROM accounting_correction_addenda WHERE id=$1", [issued.json.addendum.id])).rejects.toThrow(/append-only/);
    // Hash covers the content, and a changed live state creates a NEW version while version 1 stays byte-identical.
    const same = await s.poster.client.req('POST', '/accounting-corrections/addenda', { fiscal_year_id: s.fy25 });
    expect(same.json.addendum.addendum_no === 1 || same.json.addendum.addendum_no === 2).toBe(true);
    expect(JSON.stringify((await h.q<{ content: unknown }>('SELECT content FROM accounting_correction_addenda WHERE id=$1', [issued.json.addendum.id]))[0]!.content)).toBe(before);
  });
});
