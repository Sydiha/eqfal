import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { ledgerCompany, ok, LedgerCompany } from './helpers/ledger-company';
import { getFiscalYearCloseReadiness } from '../src/modules/fiscal-years/fiscal-year-close-readiness';
import { AnnualClosingService } from '../src/modules/annual-closing/annual-closing.service';

// G-21: the annual package reported the cash flow statement as ready while the statement itself was refused.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('annual package: real availability of the cash flow statement (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => { vi.restoreAllMocks(); h.close(); });

  const readiness = async (co: LedgerCompany) => ok(await co.req('GET', `/annual-closing/${co.fy}`), 200);
  const section = (list: any[], name: string) => list.find((x) => x.section === name);
  const live = async (co: LedgerCompany) => ok(await co.req('GET', `/annual-closing/${co.fy}/package`), 200).live;
  async function closeMonths(co: LedgerCompany) {
    await h.q('DELETE FROM company_bank_reconciliation_settings WHERE company_id=$1', [co.id]); // statements are not the subject of this suite
    for (let m = 1; m <= 12; m += 1) {
      const start = `2026-${String(m).padStart(2, '0')}-01`, end = new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10);
      const period = ok(await co.req('POST', '/monthly-close-periods', { fiscal_year_id: co.fy, period_start: start, period_end: end }));
      ok(await co.req('POST', `/monthly-close-periods/${period.id}/close`, {}), 200);
    }
  }

  it('an unclassified cash journal blocks the cash flow section only, with its reason, and classifying the account clears it', async () => {
    const co = await ledgerCompany(h, 'g21a');
    ok(await co.journal('2026-01-01', [[co.a.bank, '50000.00', '0'], [co.a.capital, '0', '50000.00']]), 200);
    ok(await co.journal('2026-02-01', [[co.a.expense, '100.00', '0'], [co.a.bank, '0', '100.00']]), 200);
    await closeMonths(co);
    ok(await co.req('POST', `/annual-closing/${co.fy}/package`, {}));
    const before = await live(co);
    expect((await co.cashFlow()).status).toBe(200);
    expect(section(before.manifest, 'cash_flow')).toMatchObject({ status: 'ready', blocker_count: 0, blockers: [] });
    expect((await readiness(co)).cash_flow_statement).toEqual({ status: 'ready', blocker_count: 0, blockers: [] });

    await h.q("UPDATE accounts SET cash_flow_category='unmapped' WHERE id=$1", [co.a.expense]);
    expect((await co.cashFlow()).json.code).toBe('CASH_FLOW_CLASSIFICATION_BLOCKED');
    const blocked = await readiness(co);
    expect(blocked.cash_flow_statement).toEqual({ status: 'blocked', blocker_count: 1, blockers: ['cash_flow_unmapped_accounts'] });
    expect(section(blocked.package_manifest, 'cash_flow_statement')).toMatchObject({ status: 'blocked', blocker_count: 1 });
    expect(blocked.financial_statements_readiness.status).toBe('needs_review');
    expect(blocked.domains.ledger.status).toBe('ready');
    const manifest = (await live(co)).manifest;
    expect(section(manifest, 'cash_flow')).toMatchObject({ status: 'blocked', blocker_count: 1, blockers: ['cash_flow_unmapped_accounts'] });
    for (const other of ['statement_of_financial_position', 'profit_or_loss', 'changes_in_equity']) expect(section(manifest, other)).toMatchObject({ status: 'ready', summary: { status: 'ready' } });
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
    const refused = await co.req('POST', `/annual-closing/${co.fy}/package/finalize`, { version: 1 });
    expect(refused.status).toBe(422);
    expect(refused.json.blockers).toEqual(expect.arrayContaining(['cash_flow:blocked', 'cash_flow:cash_flow_unmapped_accounts']));

    await h.q("UPDATE accounts SET cash_flow_category='operating' WHERE id=$1", [co.a.expense]);
    expect(section((await live(co)).manifest, 'cash_flow')).toMatchObject({ status: 'ready' });
    const again = await co.req('POST', `/annual-closing/${co.fy}/package/finalize`, { version: 1 });
    expect((again.json.blockers ?? []).filter((b: string) => b.startsWith('cash_flow'))).toEqual([]);
  });

  // Owner decision 2026-12-31 (G-15, PR-3): a refused cash flow statement blocks the year close; the way out is to reverse the mixed journal and post one journal per activity.
  it('a journal mixing activities is reported as ambiguous and blocks the fiscal-year close until it is split', async () => {
    const co = await ledgerCompany(h, 'g21b');
    ok(await co.journal('2026-01-01', [[co.a.bank, '50000.00', '0'], [co.a.capital, '0', '50000.00']]), 200);
    const mixed = ok(await co.journal('2026-02-10', [[co.a.bank, '5000.00', '0'], [co.a.expense, '3000.00', '0'], [co.a.fa, '0', '8000.00']]), 200);
    const r = await readiness(co);
    expect(r.cash_flow_statement).toEqual({ status: 'blocked', blocker_count: 1, blockers: ['cash_flow_ambiguous_journals'] });
    const cashFindings = async (client: Awaited<ReturnType<typeof h.db.connect>>) => {
      const close = await getFiscalYearCloseReadiness(client, co.id, { id: co.fy, start_date: '2026-01-01', end_date: '2026-12-31' });
      return close.blockers.filter((finding) => finding.code.includes('cash_flow'));
    };
    const client = await h.db.connect();
    try {
      expect(await cashFindings(client)).toEqual([{ code: 'cash_flow_ambiguous_journals', count: 1 }]);
      ok(await co.req('POST', `/journals/${mixed.id}/reverse`, { accounting_date: '2026-02-28', reason: 'Mixed activities' }));
      ok(await co.journal('2026-02-10', [[co.a.bank, '8000.00', '0'], [co.a.fa, '0', '8000.00']]), 200);
      ok(await co.journal('2026-02-10', [[co.a.expense, '3000.00', '0'], [co.a.bank, '0', '3000.00']]), 200);
      expect(await cashFindings(client)).toEqual([]);
    } finally { client.release(); }
  });

  it('packages finalized earlier show no false drift, and cannot be reviewed or approved while the statement is refused', async () => {
    const co = await ledgerCompany(h, 'g21c');
    ok(await co.journal('2026-02-01', [[co.a.bank, '100.00', '0'], [co.a.revenue, '0', '100.00']]), 200);
    const { AnnualPackageService } = await import('../src/modules/annual-closing/annual-package.service');
    const service = new AnnualPackageService(h.db);
    // Every other readiness check is stubbed as ready; the cash flow part comes from the real statement.
    const real = await new AnnualClosingService(h.db).readiness(co.id, co.fy);
    const { assembleAnnualClosing, withCashFlowAvailability } = await import('../src/modules/annual-closing/annual-closing.service');
    const { cashFlowAvailability } = await import('../src/modules/accounting/cash-flow-statement');
    const domains = Object.fromEntries(Object.keys(real.domains).map((key) => [key, { ready: true, blocker_count: 0, status: 'ready' as const, summary: { tax_path: 'zakat' } }]));
    const spy = vi.spyOn(AnnualClosingService.prototype, 'readiness').mockImplementation(async () => withCashFlowAvailability(assembleAnnualClosing(real.fiscal_year as never, domains), await cashFlowAvailability(h.db, co.id, co.fy)));
    try {
      await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [co.fy]);
      await service.create(co.id, co.fy, co.owner.id);
      await service.finalize(co.id, co.fy, co.owner.id, 1);
      await service.handoff(co.id, co.fy, co.owner.id, { version: 2, note: null, reference: null });
      // The statement becomes unavailable without any change of the ledger content that the fingerprint covers: move the stored fingerprint to the present content.
      await h.q("UPDATE accounts SET cash_flow_category='unmapped' WHERE id=$1", [co.a.revenue]);
      const now = (await (service as any).live(co.id, co.fy, h.db)).source_fingerprint;
      await h.q('ALTER TABLE annual_closing_package_snapshots DISABLE TRIGGER annual_closing_snapshot_immutable');
      await h.q('UPDATE annual_closing_package_snapshots SET source_fingerprint=$2 WHERE company_id=$1', [co.id, now]);
      await h.q('ALTER TABLE annual_closing_package_snapshots ENABLE TRIGGER annual_closing_snapshot_immutable');
      expect((await service.get(co.id, co.fy)).drift).toBe(false);
      const refused = await co.req('POST', `/annual-closing/${co.fy}/package/review`, { version: 3, note: null });
      expect(refused.status).toBe(409); expect(refused.json.code).toBe('ANNUAL_PACKAGE_CASH_FLOW_UNAVAILABLE');
      expect((await service.get(co.id, co.fy)).package.status).toBe('handed_off');
    } finally { spy.mockRestore(); }
  });
});
