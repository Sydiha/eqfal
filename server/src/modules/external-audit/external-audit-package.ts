import { Pool } from 'pg';
import { AccountingService } from '../accounting/accounting.router';
import { CASH_FLOW_CLASSIFICATION_CODE, CashFlowClassificationError, CashFlowStatementService } from '../accounting/cash-flow-statement';
import { FinancialStatementsService } from '../accounting/financial-statements';
import { AnnualClosingService } from '../annual-closing/annual-closing.service';
import { AnnualPackageService, fingerprint, loadLedgerFingerprintSource } from '../annual-closing/annual-package.service';

/**
 * Financial audit package for an external auditor. It assembles EXISTING authoritative services (trial balance, ledger, statements, annual closing
 * readiness, annual package lifecycle); it computes no accounting figure of its own. Everything is LIVE data read at generated_at: the V2 source
 * fingerprint detects relevant changes since finalization (drift) but cannot reproduce historical statement amounts (P3-F4), so the package is never an
 * immutable snapshot. Sections that cannot be produced are reported as unavailable with a reason code, never omitted.
 */
export type SectionStatus = 'available' | 'unavailable';
export interface PackageSection { key: string; source: string; status: SectionStatus; completeness: 'complete' | 'incomplete' | 'unknown'; detail_level: 'full' | 'summary'; data: unknown; reason_code?: string }
/** First-page sizes of the package; the rest is retrieved through the bounded paging endpoints. Mutable only so tests can exercise truncation. */
export const PACKAGE_LIMITS = { glAccounts: 400, documents: 2000 };
export const EXCLUDED_SECTIONS = ['payroll_and_employee_salary_advances', 'user_credentials_and_contact_details', 'other_companies_fiscal_years_and_group_consolidation'];
export const LIMITATIONS = ['LIVE_DATA_NOT_IMMUTABLE_SNAPSHOT', 'FINGERPRINT_V2_DETECTS_DRIFT_ONLY', 'HISTORICAL_AMOUNTS_NOT_REPRODUCIBLE', 'FINGERPRINT_EXCLUDES_VAT_AMOUNTS_AND_ACCOUNT_NAMES', 'DOMAIN_SECTIONS_ARE_SUMMARIES'];

const cents = (v: unknown): bigint | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?\d*$/.exec(String(v)); if (!m) return null;
  const n = BigInt(m[2]!) * 100n + BigInt((m[3] ?? '').padEnd(2, '0') || '0'); return m[1] ? -n : n;
};
const sumCents = (rows: Array<Record<string, unknown>>, key: string) => rows.reduce((t, r) => t + (cents(r[key]) ?? 0n), 0n);
const fmt = (n: bigint) => `${n < 0n ? '-' : ''}${(n < 0n ? -n : n) / 100n}.${String((n < 0n ? -n : n) % 100n).padStart(2, '0')}`;
/** Stable, safe reason for an unavailable section. Never derived from class names, messages or SQL: only known codes pass, anything else is generic. */
export const PUBLIC_REASON_CODES: ReadonlySet<string> = new Set([
  CASH_FLOW_CLASSIFICATION_CODE, 'FINANCIAL_STATEMENT_UNMAPPED_ACCOUNTS', 'EXTERNAL_PERIOD_REPORT_UNAVAILABLE', 'CASH_FLOW_EXTERNAL_PERIOD', 'READINESS_UNAVAILABLE', 'SECTION_UNAVAILABLE',
]);
/** Only explicitly approved public codes may leave the server; every other error, whatever its own code, becomes SECTION_UNAVAILABLE. */
export const reason = (e: unknown): string => {
  const c = e instanceof CashFlowClassificationError ? CASH_FLOW_CLASSIFICATION_CODE : (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' && PUBLIC_REASON_CODES.has(c) ? c : 'SECTION_UNAVAILABLE';
};


/**
 * The statement services open their own REPEATABLE READ transaction on `db.connect()`. Inside the package, `db` is already one snapshot client, and a client
 * cannot be connected twice, so those services would fail. This view lends the SAME client to them and maps their transaction control to a savepoint:
 * same snapshot, no second connection, and a failed statement rolls back only itself.
 */
export function asSnapshotPool(client: Pool): Pool {
  let n = 0;
  return {
    query: (...a: unknown[]) => (client.query as (...x: unknown[]) => unknown)(...a),
    connect: async () => {
      const sp = `ea_stmt_${++n}`;
      return {
        query: (sql: unknown, ...rest: unknown[]) => {
          const t = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
          const q = (text: string) => client.query(text);
          if (t.startsWith('BEGIN')) return q(`SAVEPOINT ${sp}`);
          if (t === 'COMMIT') return q(`RELEASE SAVEPOINT ${sp}`);
          if (t === 'ROLLBACK') return q(`ROLLBACK TO SAVEPOINT ${sp}`).then(() => q(`RELEASE SAVEPOINT ${sp}`));
          return (client.query as (...x: unknown[]) => unknown)(sql, ...rest);
        },
        release: () => undefined,
      };
    },
  } as unknown as Pool;
}

/**
 * Reads the whole package inside ONE REPEATABLE READ, READ ONLY transaction, so every section, reconciliation and fingerprint comes from the same database
 * snapshot even while the ledger is being posted to. Nothing is written. Pages fetched later (ledger/documents beyond the first page) are separate reads.
 */
export async function buildAuditPackage(pool: Pool, company: string, fiscalYearId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const pkg = await assemble(client as unknown as Pool, company, fiscalYearId);
    await client.query('ROLLBACK');
    return pkg;
  } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; }
  finally { client.release(); }
}

export class ExternalAuditSourceChangedError extends Error { code = 'EXTERNAL_AUDIT_SOURCE_CHANGED'; constructor() { super('The audited data changed after the package was generated'); } }
const snapshot = async <T>(pool: Pool, fn: (db: Pool) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  try { await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); const v = await fn(client as unknown as Pool); await client.query('ROLLBACK'); return v; }
  catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
};
/**
 * Content token of everything the paged parts depend on: the V2 ledger fingerprint source (posted ledger per account) and the evidence set (ids, status, hash,
 * date, plus manual obligations without a document). The package carries it; each later page must present it and is refused if the data has moved on.
 */
export async function consistencyToken(db: Pool, company: string, fiscalYearId: string): Promise<string> {
  const fy = (await db.query<{ start_date: string; end_date: string }>('SELECT start_date::text,end_date::text FROM fiscal_years WHERE id=$1 AND company_id=$2', [fiscalYearId, company])).rows[0]!;
  const ledger = await loadLedgerFingerprintSource(company, fiscalYearId, db);
  const docs = (await db.query(EVIDENCE_SQL + ' ORDER BY d.id', [company, fy.start_date, fy.end_date])).rows.map((d: any) => [d.id, d.status, d.sha256, d.document_date]);
  const manual = (await db.query<{ n: string }>(MANUAL_NO_DOC_SQL, [company, fy.start_date, fy.end_date])).rows[0]!.n;
  return fingerprint({ algorithm: 'external-audit-pages-v1', ledger, docs, manual });
}
/** Page reads run in their own snapshot and only after the token still matches the package they belong to. */
export const pagedRead = <T>(pool: Pool, company: string, fiscalYearId: string, token: string, fn: (db: Pool) => Promise<T>): Promise<T> =>
  snapshot(pool, async (db) => { if ((await consistencyToken(db, company, fiscalYearId)) !== token) throw new ExternalAuditSourceChangedError(); return fn(db); });

/** One page of detailed ledger accounts with activity (bounded, stable order by account code). */
export async function ledgerPage(db: Pool, company: string, fiscalYearId: string, offset: number, limit: number) {
  const tb = await new AccountingService(db).trialBalance(company, fiscalYearId, undefined, undefined) as any;
  const active = (tb.accounts as Array<Record<string, unknown>>).filter((a) => (cents(a['debit_movement']) ?? 0n) !== 0n || (cents(a['credit_movement']) ?? 0n) !== 0n);
  const slice = active.slice(offset, offset + limit); const accounts = [];
  for (const a of slice) accounts.push({ account_id: a['account_id'], code: a['code'], ledger: await new AccountingService(db).ledger(company, a['account_id'] as string, fiscalYearId, undefined, undefined) });
  const next = offset + slice.length < active.length ? offset + slice.length : null;
  return { accounts, accounts_with_activity: active.length, offset, next_offset: next, truncated: next !== null };
}

/** One page of evidence documents (same scope rule as the package and the file download). */
export async function documentsPage(db: Pool, company: string, fiscalYearId: string, offset: number, limit: number) {
  const fy = (await db.query<{ start_date: string; end_date: string }>('SELECT start_date::text,end_date::text FROM fiscal_years WHERE id=$1 AND company_id=$2', [fiscalYearId, company])).rows[0]!;
  const rows = (await db.query(EVIDENCE_SQL + ' ORDER BY d.document_date NULLS LAST,d.created_at,d.id LIMIT $4 OFFSET $5', [company, fy.start_date, fy.end_date, limit + 1, offset])).rows;
  const truncated = rows.length > limit;
  return { documents: rows.slice(0, limit), offset, next_offset: truncated ? offset + limit : null, truncated };
}

async function assemble(db: Pool, company: string, fiscalYearId: string) {
  const generatedAt = new Date().toISOString();
  const company_row = (await db.query<{ id: string; name: string; name_ar: string | null }>('SELECT id,name,name_ar FROM companies WHERE id=$1', [company])).rows[0]!;
  const fy = (await db.query<{ id: string; name: string; start_date: string; end_date: string; status: string }>('SELECT id,name,start_date::text,end_date::text,status FROM fiscal_years WHERE id=$1 AND company_id=$2', [fiscalYearId, company])).rows[0]!;
  const sections: PackageSection[] = [];
  const add = async (key: string, source: string, fn: () => Promise<{ data: unknown; completeness?: PackageSection['completeness']; detail?: PackageSection['detail_level'] }>) => {
    try { const r = await fn(); sections.push({ key, source, status: 'available', completeness: r.completeness ?? 'complete', detail_level: r.detail ?? 'full', data: r.data }); }
    catch (e) { sections.push({ key, source, status: 'unavailable', completeness: 'unknown', detail_level: 'full', data: null, reason_code: reason(e) }); }
  };

  // Lifecycle (existing annual package service). Reused live readiness avoids a second readiness evaluation.
  let lifecycle: Record<string, unknown> | null = null; let readiness: Awaited<ReturnType<AnnualClosingService['readiness']>> | null = null; let lifecycleError: string | null = null;
  try {
    const got = await new AnnualPackageService(db).get(company, fiscalYearId) as any;
    readiness = got.live?.readiness ?? null;
    const p = got.package;
    if (p) {
      const final = p.snapshots.find((s: any) => s.id === p.final_snapshot_id) ?? null;
      const events = (await db.query<{ action: string; created_at: string }>(
        `SELECT action,created_at::text FROM audit_log WHERE company_id=$1 AND action LIKE 'annual_package.%' AND (entity_id=$2 OR entity_id IN (SELECT id FROM annual_closing_package_snapshots WHERE package_id=$2)) ORDER BY created_at,id`, [company, p.id])).rows;
      lifecycle = { state: p.status, version: p.version, finalized_at: p.finalized_at, handed_off_at: p.handed_off_at, handoff_note: p.handoff_note, handoff_reference: p.handoff_reference,
        reviewed_at: p.reviewed_at, reviewed_by: p.reviewed_by_display_name, review_note: p.review_note, approved_at: p.approved_at, approved_by: p.approved_by_display_name, approval_note: p.approval_note,
        final_snapshot: final && { snapshot_no: final.snapshot_no, created_at: final.created_at, source_fingerprint: final.source_fingerprint },
        snapshots: p.snapshots.map((s: any) => ({ snapshot_no: s.snapshot_no, snapshot_type: s.snapshot_type, created_at: s.created_at })), history: events,
        drift: got.drift, fingerprint_version: got.fingerprint_version, financial_coverage: got.financial_coverage, legacy_fingerprint: got.legacy_fingerprint,
        live_source_fingerprint: got.live?.source_fingerprint ?? null };
    } else lifecycle = { state: 'no_package', drift: false, fingerprint_version: null, financial_coverage: null, legacy_fingerprint: null };
  } catch (e) { lifecycleError = reason(e); }
  if (!readiness) { try { readiness = await new AnnualClosingService(db).readiness(company, fiscalYearId); } catch { /* reported per section below */ } }
  const r = readiness;
  sections.push(lifecycle ? { key: 'package_lifecycle', source: 'annual-closing/package', status: 'available', completeness: 'complete', detail_level: 'full', data: lifecycle }
    : { key: 'package_lifecycle', source: 'annual-closing/package', status: 'unavailable', completeness: 'unknown', detail_level: 'full', data: null, reason_code: lifecycleError ?? 'SECTION_UNAVAILABLE' });
  sections.push(r ? { key: 'fiscal_year_closing', source: 'annual-closing/readiness', status: 'available', completeness: r.ready ? 'complete' : 'incomplete', detail_level: 'summary',
    data: { fiscal_year: r.fiscal_year, ready: r.ready, blocker_count: r.blocker_count, financial_statements_readiness: r.financial_statements_readiness, monthly_close: r.domains['monthly_close'] ?? null } }
    : { key: 'fiscal_year_closing', source: 'annual-closing/readiness', status: 'unavailable', completeness: 'unknown', detail_level: 'summary', data: null, reason_code: 'READINESS_UNAVAILABLE' });

  const accounting = new AccountingService(db); let tbRows: Array<Record<string, unknown>> = [];
  await add('trial_balance', 'accounting/trial-balance', async () => { const tb = await accounting.trialBalance(company, fiscalYearId, undefined, undefined) as any; tbRows = tb.accounts; return { data: tb }; });
  await add('general_ledger', 'accounting/general-ledger', async () => {
    const page = await ledgerPage(db, company, fiscalYearId, 0, PACKAGE_LIMITS.glAccounts);
    return { data: { ...page, accounts_included: page.accounts.length }, completeness: page.truncated ? 'incomplete' : 'complete' };
  });
  const statements = new FinancialStatementsService(db); const stmtPool = asSnapshotPool(db); let position: any = null; let pnl: any = null;
  await add('statement_of_financial_position', 'financial-statements/financial-position', async () => ({ data: (position = await statements.financialPosition(company, fiscalYearId, undefined)) }));
  await add('profit_or_loss', 'financial-statements/profit-or-loss', async () => ({ data: (pnl = await statements.profitOrLoss(company, fiscalYearId, undefined, undefined)) }));
  await add('changes_in_equity', 'financial-statements/changes-in-equity', async () => ({ data: await new FinancialStatementsService(stmtPool).changesInEquity(company, fiscalYearId, undefined, undefined) }));
  let cash: any = null;
  await add('cash_flow', 'financial-statements/cash-flow', async () => ({ data: (cash = await new CashFlowStatementService(stmtPool).statement(company, fiscalYearId, undefined, undefined)) }));

  // Domain sections are the existing readiness summaries (counts and statuses), not detailed registers.
  const domainSections: Array<[string, string, string]> = [['opening_balances', 'opening_balances', 'opening-balances'], ['bank_reconciliation', 'banking', 'banking'], ['receivables_payables', 'receivables_payables', 'obligations'],
    ['fixed_assets_depreciation', 'assets', 'fixed-assets'], ['periodic_adjustments', 'adjustments', 'periodic-adjustments'], ['partners_ownership', 'partners', 'partners'], ['vat', 'vat', 'vat'],
    ['tax_workpapers', 'zakat', 'tax-working-papers'], ['withholding_tax', 'wht', 'wht-reviews']];
  for (const [key, domain, source] of domainSections) {
    const d = r?.domains[domain];
    sections.push(d ? { key, source: `annual-closing/readiness:${source}`, status: 'available', completeness: d.status === 'ready' || d.status === 'not_applicable' ? 'complete' : 'incomplete', detail_level: 'summary', data: { status: d.status, blocker_count: d.blocker_count, summary: d.summary } }
      : { key, source: `annual-closing/readiness:${source}`, status: 'unavailable', completeness: 'unknown', detail_level: 'summary', data: null, reason_code: 'READINESS_UNAVAILABLE' });
  }
  await add('custody_advances', 'custody', async () => {
    const o = (await db.query<{ open: string; closed: string }>("SELECT COUNT(*) FILTER (WHERE status='open')::text open,COUNT(*) FILTER (WHERE status='closed')::text closed FROM custody_advances WHERE company_id=$1", [company])).rows[0]!;
    const a = (await db.query<{ n: string; total: string }>('SELECT COUNT(*)::text n,COALESCE(SUM(amount),0)::text total FROM custody_document_allocations WHERE company_id=$1 AND created_at::date BETWEEN $2 AND $3', [company, fy.start_date, fy.end_date])).rows[0]!;
    const p = (await db.query<{ n: string; total: string; rn: string; rtotal: string }>(`SELECT COUNT(*) FILTER (WHERE payment_date BETWEEN $2 AND $3)::text n,COALESCE(SUM(amount) FILTER (WHERE payment_date BETWEEN $2 AND $3),0)::text total,
      COUNT(*) FILTER (WHERE reversal_date BETWEEN $2 AND $3)::text rn,COALESCE(SUM(amount) FILTER (WHERE reversal_date BETWEEN $2 AND $3),0)::text rtotal FROM custody_obligation_payments WHERE company_id=$1`, [company, fy.start_date, fy.end_date])).rows[0]!;
    return { data: { custody_open: Number(o.open), custody_closed: Number(o.closed), allocations_in_year: Number(a.n), allocations_total_in_year: a.total, obligation_payments_in_year: Number(p.n), obligation_payments_total_in_year: p.total, obligation_payment_reversals_in_year: Number(p.rn), obligation_payment_reversals_total_in_year: p.rtotal, scope_note: 'custody counts are company-wide; holder identities are not disclosed' }, detail: 'summary' };
  });

  // Evidence: supporting documents dated in the year or behind a recognized obligation of the year, plus explicit exceptions.
  let evidence: Record<string, unknown> | null = null;
  await add('supporting_documents', 'documents', async () => {
    const page = await documentsPage(db, company, fiscalYearId, 0, PACKAGE_LIMITS.documents);
    const truncated = page.truncated; const docs = page.documents as any[];
    // Exceptions cover the WHOLE evidence set (all pages), not just the first page.
    const naSql = `FROM (${EVIDENCE_SQL}) e WHERE e.status<>'approved'`;
    const notApprovedCount = Number((await db.query<{ n: string }>(`SELECT COUNT(*)::text n ${naSql}`, [company, fy.start_date, fy.end_date])).rows[0]!.n);
    const notApproved = (await db.query(`SELECT e.id document_id,e.status,e.original_filename filename ${naSql} ORDER BY e.document_date NULLS LAST,e.id LIMIT 200`, [company, fy.start_date, fy.end_date])).rows;
    const noDoc = Number((await db.query<{ n: string }>(MANUAL_NO_DOC_SQL, [company, fy.start_date, fy.end_date])).rows[0]!.n);
    evidence = { documents: docs, document_count: docs.length, truncated, next_offset: page.next_offset, exceptions: { documents_not_approved: notApproved, documents_not_approved_count: notApprovedCount, documents_not_approved_listed_truncated: notApprovedCount > notApproved.length, manual_obligations_without_document: noDoc } };
    return { data: evidence, completeness: truncated || notApprovedCount || noDoc ? 'incomplete' : 'complete' };
  });

  // Reconciliation of exported amounts to the authoritative reports above (all integer halalas).
  const checks: Array<{ key: string; ok: boolean | null; expected: string | null; actual: string | null }> = [];
  const check = (key: string, expected: bigint | null, actual: bigint | null) => checks.push({ key, ok: expected === null || actual === null ? null : expected === actual, expected: expected === null ? null : fmt(expected), actual: actual === null ? null : fmt(actual) });
  const tbOk = sections.find((s) => s.key === 'trial_balance')?.status === 'available';
  if (tbOk) {
    check('trial_balance_movements_debit_equals_credit', sumCents(tbRows, 'debit_movement'), sumCents(tbRows, 'credit_movement'));
    check('trial_balance_balances_debit_equals_credit', sumCents(tbRows, 'debit_balance'), sumCents(tbRows, 'credit_balance'));
    try { const src = await loadLedgerFingerprintSource(company, fiscalYearId, db); check('trial_balance_debits_equal_ledger_source_total', BigInt(src.total_debit_halalas), sumCents(tbRows, 'debit_movement') ); } catch { check('trial_balance_debits_equal_ledger_source_total', null, null); }
  }
  if (position) check('financial_position_equation_balanced', cents(position.accounting_equation?.assets), cents(position.accounting_equation?.liabilities_and_equity));
  if (position && pnl) check('profit_or_loss_equals_current_period_earnings', cents(pnl.profit_or_loss), cents(position.current_period_earnings));
  if (cash?.reconciliation) check('cash_flow_reconciles_to_cash_balance', cents(cash.reconciliation.expected), cents(cash.reconciliation.actual));

  const page_token = await consistencyToken(db, company, fiscalYearId);
  const state = (lifecycle?.['state'] as string | undefined) ?? 'unknown';
  const unavailable = sections.filter((s) => s.status === 'unavailable').map((s) => s.key);
  const incomplete = sections.filter((s) => s.completeness === 'incomplete').map((s) => s.key);
  return {
    meta: { company: { id: company_row.id, name: company_row.name, name_ar: company_row.name_ar }, fiscal_year: fy, reporting_period: { start_date: fy.start_date, end_date: fy.end_date }, generated_at: generatedAt,
      data_basis: 'live', immutable_snapshot: false, page_token, consistency: { mode: 'repeatable_read_snapshot', note: 'all sections and reconciliations in this response were read in one database snapshot' },
      package_complete: unavailable.length === 0 && incomplete.length === 0, package_state: state, fiscal_year_closed: fy.status === 'closed', drift: Boolean(lifecycle?.['drift']),
      fingerprint: { version: lifecycle?.['fingerprint_version'] ?? null, financial_coverage: lifecycle?.['financial_coverage'] ?? null, legacy: lifecycle?.['legacy_fingerprint'] ?? null },
      sources: sections.map((s) => ({ key: s.key, source: s.source, status: s.status })), limitations: LIMITATIONS, excluded_sections: EXCLUDED_SECTIONS, unavailable_sections: unavailable, incomplete_sections: incomplete },
    sections, reconciliation: { checks, all_ok: checks.length > 0 && checks.every((c) => c.ok === true) },
  };
}

/** Documents that count as evidence for a fiscal year; also the authorization rule for auditor file downloads. */
export const EVIDENCE_SQL = `SELECT d.id,d.original_filename,d.mime_type,d.size_bytes,d.sha256,d.status,d.document_type,d.document_date::text FROM documents d
  WHERE d.company_id=$1 AND (d.document_date BETWEEN $2 AND $3 OR EXISTS(SELECT 1 FROM obligations o WHERE o.company_id=d.company_id AND o.document_id=d.id AND o.recognized_on BETWEEN $2 AND $3)
    OR EXISTS(SELECT 1 FROM custody_document_allocations a WHERE a.company_id=d.company_id AND a.document_id=d.id AND a.created_at::date BETWEEN $2 AND $3)
    OR EXISTS(SELECT 1 FROM custody_obligation_payments p WHERE p.company_id=d.company_id AND p.document_id=d.id AND (p.payment_date BETWEEN $2 AND $3 OR p.reversal_date BETWEEN $2 AND $3)))`;

const MANUAL_NO_DOC_SQL = `SELECT COUNT(*)::text n FROM obligations WHERE company_id=$1 AND document_id IS NULL AND is_cancelled=FALSE AND recognized_on BETWEEN $2 AND $3 AND source_type='manual'`;
