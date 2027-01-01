import { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { assertAccountingDateWritable, AccountingPeriodClosedError } from '../monthly-close/accounting-period.guard';
import { assertFiscalYearOpen, FiscalYearClosedError } from '../accounting/fiscal-year-posting.guard';
import { loadValidMappings, requiredKeys } from './invoice-account-mapping.service';
import { InvoiceError } from './invoice.service';
import { lockVatDates } from '../vat/vat.router';
import { lockCompanyProfileShared } from '../company-accounting-profile/profile-locks';
import { CARRIES_VAT, fromHalalas, groupInvoiceLines, InvoiceVatGroup, InvoiceVatTreatment, recoverableOf, toHalalas } from '../vat/vat-invoice';
import { assertSelfAssessment, createLineAsset, purchaseLineCost, resolveLineAccounts } from './purchase-lines';

/**
 * submitted -> approved, atomically with its confirmed obligation (A2) and balanced DRAFT journal (A1).
 *
 * Exposed by POST /invoices/:id/approve (F1) behind the explicit-grant-only invoice.approve capability (migration 070); no grants exist.
 * The journal is never posted here. V1 (sales): approval also writes the immutable reviewed VAT snapshot (header + one group per
 * treatment and rate) and stamps one VAT_OUTPUT line per standard-rate group. V2 (purchases): the same snapshot, with one VAT_INPUT
 * debit line per standard-rate group for the RECOVERABLE part only (V2.1: the creator's explicit per-line recovery; the non-recoverable
 * part is part of the cost of the line; nothing is inferred or defaulted). Migration 155: every line may name its own account; a line that buys a fixed asset
 * posts to the asset account of its category and creates the draft asset; reverse-charge VAT is output and input VAT of the company; import VAT is owed to customs.
 *
 * One transaction, all or nothing: lock invoice -> status/version -> permissions (holding them is enough, the creator included) -> exactly one
 * open fiscal year by issue_date -> period guard -> fiscal-year guard -> mappings -> number -> invoice update ->
 * obligation -> draft journal + lines -> audit. Any failure rolls back, so no number, obligation or journal remains.
 */
/**
 * Approval is authorized by invoice.approve alone (owner decision 2026-10-15). The confirmed obligation, the DRAFT journal and
 * the VAT review are system-generated effects of the approved business operation, so the approver does NOT need
 * obligation.confirm or accounting.journal.create. Manual journal creation and posting stay separately controlled.
 */
export const APPROVAL_REQUIRED_CAPABILITIES = ['invoice.approve'] as const;

type Header = {
  id: string; direction: 'sales' | 'purchase'; status: string; version: number; counterparty_id: string; issue_date: string; due_date: string | null;
  subtotal_amount: string; vat_amount: string; total_amount: string; created_by_user_id: string;
  internal_number: string | null; fiscal_year_id: string | null; approved_by_user_id: string | null; approved_at: string | null;
  tax_point_date: string | null;
};
const COLS = `id, direction, status, version, counterparty_id, issue_date::text AS issue_date, due_date::text AS due_date,
  subtotal_amount::text AS subtotal_amount, vat_amount::text AS vat_amount, total_amount::text AS total_amount, created_by_user_id,
  internal_number::text AS internal_number, fiscal_year_id, approved_by_user_id, approved_at, tax_point_date::text AS tax_point_date`;

export class InvoiceApprovalService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}

  async approve(companyId: string, actorUserId: string, actorCapabilities: readonly string[], invoiceId: string, expectedVersion: number) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await this.run(client, companyId, actorUserId, actorCapabilities, invoiceId, expectedVersion);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof AccountingPeriodClosedError) throw new InvoiceError(409, 'INVOICE_PERIOD_CLOSED', 'The accounting period of the issue date is closed');
      if (error instanceof FiscalYearClosedError) throw new InvoiceError(409, 'INVOICE_FISCAL_YEAR_CLOSED', 'The fiscal year of the issue date is closed');
      throw error;
    } finally {
      client.release();
    }
  }

  private async run(client: PoolClient, companyId: string, actorUserId: string, caps: readonly string[], invoiceId: string, expectedVersion: number) {
    const before = (await client.query<Header>(`SELECT ${COLS} FROM invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`, [invoiceId, companyId])).rows[0];
    if (!before) throw new InvoiceError(404, 'INVOICE_NOT_FOUND', 'Invoice not found');
    if (before.status === 'approved') throw new InvoiceError(409, 'INVOICE_ALREADY_APPROVED', 'Invoice is already approved');
    if (before.status !== 'submitted') throw new InvoiceError(409, 'INVOICE_NOT_SUBMITTED', 'Only submitted invoices can be approved');
    if (before.version !== expectedVersion) throw new InvoiceError(409, 'INVOICE_VERSION_CONFLICT', 'The invoice was changed by someone else; reload and try again');
    const missingCaps = APPROVAL_REQUIRED_CAPABILITIES.filter((c) => !caps.includes(c));
    if (missingCaps.length) throw new InvoiceError(403, 'INVOICE_FORBIDDEN', `Approval requires: ${missingCaps.join(', ')}`);
    if (!(Number(before.total_amount) > 0)) throw new InvoiceError(409, 'INVOICE_EMPTY', 'An invoice with a zero total cannot be approved');
    const hasVat = Number(before.vat_amount) > 0;

    // Explicit tax point + explicit line treatments (V1 sales, V2 purchases), verified here by the independent approver. Nothing is
    // inferred. Purchases: every standard-rated line also states its input VAT recoverability; V2 supports full recovery only.
    const vatLines = (await client.query<{ id: string; line_number: number; description: string; account_id: string | null; asset_category_id: string | null; vat_base_amount: string | null; self_vat_amount: string | null; vat_treatment: InvoiceVatTreatment | null; vat_rate: string; net_amount: string; vat_amount: string; vat_recoverability: string | null; vat_recoverable_percent: string | null }>(
      'SELECT id, line_number, description, account_id, asset_category_id, vat_base_amount::text AS vat_base_amount, self_vat_amount::text AS self_vat_amount, vat_treatment, vat_rate::text AS vat_rate, net_amount::text AS net_amount, vat_amount::text AS vat_amount, vat_recoverability, vat_recoverable_percent::text AS vat_recoverable_percent FROM invoice_lines WHERE invoice_id = $1 AND company_id = $2 ORDER BY line_number', [invoiceId, companyId])).rows;
    if (!before.tax_point_date || !vatLines.length || vatLines.some((l) => !l.vat_treatment)) {
      throw new InvoiceError(409, 'INVOICE_VAT_INCOMPLETE', `A ${before.direction} invoice needs a tax point date and an explicit VAT treatment on every line`,
        { reason: !before.tax_point_date ? 'tax_point_missing' : 'line_treatment_missing' });
    }
    if (before.direction === 'sales' && vatLines.some((l) => l.vat_recoverability !== null || l.vat_recoverable_percent !== null)) {
      throw new InvoiceError(409, 'INVOICE_VAT_INCOMPLETE', 'Sales VAT has no recoverability', { reason: 'sales_recoverability_present' });
    }
    // Purchases: the recoverable part of every line comes only from its explicit statement; a missing or incoherent one blocks approval.
    const recoverableByLine = vatLines.map((l) => (before.direction === 'purchase' ? recoverableOf(l, 'supplier') : undefined));
    if (recoverableByLine.some((r) => r === null)) {
      throw new InvoiceError(409, 'INVOICE_VAT_INCOMPLETE', 'Every standard-rated purchase line needs an explicit, valid VAT recoverability (and a percent when partial)', { reason: 'recoverability_missing' });
    }
    const groups: InvoiceVatGroup[] = groupInvoiceLines(vatLines.map((l, i) => ({ ...l, vat_treatment: l.vat_treatment!, recoverable_vat_halalas: recoverableByLine[i] ?? undefined, self_recoverable_vat_halalas: recoverableOf(l, 'self') ?? 0n })));
    const recoverableTotalH = groups.reduce((sum, g) => sum + toHalalas(g.recoverable_vat_amount), 0n);
    const recoverableTotal = fromHalalas(recoverableTotalH);
    const selfVat = groups.reduce((sum, g) => sum + toHalalas(g.self_vat_amount), 0n), selfRecoverable = groups.reduce((sum, g) => sum + toHalalas(g.self_recoverable_vat_amount), 0n);
    // Non-recoverable input VAT is capitalized into the cost of its own line (owner policy 2026-10-12).
    const costs = before.direction === 'purchase' ? vatLines.map((l) => purchaseLineCost(l)!) : [];
    if (vatLines.some((l, i) => l.asset_category_id && !(costs[i]! > 0n))) throw new InvoiceError(409, 'INVOICE_VAT_INCOMPLETE', 'A line that buys a fixed asset needs a cost', { reason: 'asset_cost_missing' });
    if (before.direction === 'purchase') {
      const accounts = await resolveLineAccounts(client, companyId, vatLines);
      if (vatLines.some((l, i) => l.asset_category_id && l.account_id !== accounts[i])) throw new InvoiceError(409, 'INVOICE_LINE_ASSET_CATEGORY_INVALID', 'The asset account of the category changed after this invoice was saved; return it to draft and save it again');
    }

    const cp = (await client.query<{ is_active: boolean }>('SELECT is_active FROM counterparties WHERE id = $1 AND company_id = $2', [before.counterparty_id, companyId])).rows[0];
    if (!cp || !cp.is_active) throw new InvoiceError(400, 'INVOICE_COUNTERPARTY_INVALID', 'Counterparty not found or inactive');

    // Fiscal years may overlap in the data (no exclusion constraint): require exactly one, and it must be open.
    const years = (await client.query<{ id: string }>(
      'SELECT id FROM fiscal_years WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date', [companyId, before.issue_date])).rows;
    if (years.length !== 1) throw new InvoiceError(409, 'INVOICE_FISCAL_YEAR_UNRESOLVED', years.length === 0 ? 'No fiscal year covers the issue date' : 'More than one fiscal year covers the issue date',
      { reason: years.length === 0 ? 'no_fiscal_year' : 'multiple_fiscal_years' });
    const fiscalYearId = years[0]!.id;
    // Lock order, shared with journal posting, VAT review writes, custody allocation and fiscal-year close:
    //   fiscal-year row -> document row -> VAT month lock -> accounting month lock.
    // Every other writer takes them in this order, so approval must too (any other order can deadlock against them).
    await assertFiscalYearOpen(companyId, fiscalYearId, before.issue_date, client);
    // A profile correction holds this key exclusively; free tax dates beyond its month locks are serialised here (after the fiscal-year row, before document/VAT/accounting locks).
    await lockCompanyProfileShared(client, companyId);
    const linked = (await client.query<{ document_id: string }>('SELECT document_id FROM invoice_source_links WHERE invoice_id = $1 AND company_id = $2', [invoiceId, companyId])).rows[0];
    if (linked) await client.query('SELECT 1 FROM documents WHERE id = $1 AND company_id = $2 FOR UPDATE', [linked.document_id, companyId]);
    await lockVatDates(companyId, [before.tax_point_date!], client);
    await assertAccountingDateWritable(companyId, before.issue_date, client);

    {
      // The VAT month lock was taken above, before any closed-period read.
      if ((await client.query("SELECT 1 FROM vat_periods WHERE company_id = $1 AND status = 'closed' AND $2::date BETWEEN period_start AND period_end LIMIT 1", [companyId, before.tax_point_date])).rowCount) {
        throw new InvoiceError(409, 'INVOICE_VAT_PERIOD_CLOSED', 'The tax point date falls in a closed VAT period');
      }
      await assertAccountingDateWritable(companyId, before.tax_point_date!, client);
      await assertSelfAssessment(client, companyId, before.tax_point_date, vatLines);
    }
    // A linked document is evidence only. If it already carries its own VAT, obligation or custody allocation, the invoice must not recognize it again.
    if (linked) {
      const recognized = await client.query(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_vat_reviews WHERE document_id = $1 AND company_id = $2 AND review_status = 'reviewed')
            OR EXISTS (SELECT 1 FROM obligations WHERE document_id = $1 AND company_id = $2 AND source_type = 'document' AND NOT is_cancelled)
            OR EXISTS (SELECT 1 FROM custody_document_allocations WHERE document_id = $1 AND company_id = $2)`, [linked.document_id, companyId]);
      if (recognized.rowCount) throw new InvoiceError(409, 'INVOICE_DOCUMENT_ALREADY_RECOGNIZED', 'The linked document is already recognized on its own and cannot also be recognized through this invoice');
      if (vatLines.some((l) => l.asset_category_id) && (await client.query("SELECT 1 FROM fixed_assets WHERE company_id = $1 AND source_document_id = $2 AND status <> 'cancelled'", [companyId, linked.document_id])).rowCount) {
        throw new InvoiceError(409, 'INVOICE_ASSET_ALREADY_REGISTERED', 'An asset is already registered from the linked document; cancel that asset, or remove the asset category from the invoice line');
      }
    }

    const mapped = await loadValidMappings(client, companyId);
    // A purchase needs the input-VAT account only when some VAT is actually recoverable (a fully non-recoverable VAT has no VAT_INPUT line).
    const needed = requiredKeys(before.direction, before.direction === 'sales' ? hasVat : recoverableTotalH + selfRecoverable > 0n)
      .filter((k) => k !== 'purchase_expense' || vatLines.some((l, i) => !l.account_id && costs[i]! > 0n));
    if (selfVat > 0n) needed.push('vat_output');
    const missing = needed.filter((k) => !mapped[k]);
    if (missing.length) throw new InvoiceError(409, 'INVOICE_MAPPING_MISSING', `Missing or invalid account mappings: ${missing.join(', ')}`, { missing_keys: missing });

    const number = (await client.query<{ n: string }>('SELECT allocate_invoice_number($1, $2, $3)::text AS n', [companyId, before.direction, fiscalYearId])).rows[0]!.n;
    await client.query(
      `UPDATE invoices SET status = 'approved', internal_number = $3, fiscal_year_id = $4, approved_by_user_id = $5, approved_at = NOW(),
              version = version + 1, updated_at = NOW() WHERE id = $1 AND company_id = $2 AND status = 'submitted'`,
      [invoiceId, companyId, number, fiscalYearId, actorUserId]);
    const after = (await client.query<Header>(`SELECT ${COLS} FROM invoices WHERE id = $1 AND company_id = $2`, [invoiceId, companyId])).rows[0]!;

    const obligation = (await client.query(
      `INSERT INTO obligations (company_id, direction, counterparty_id, invoice_id, original_amount, recognized_on, due_on, verification_status, source_type, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'confirmed','invoice',$8) RETURNING *, original_amount::text, recognized_on::text, due_on::text`,
      [companyId, before.direction === 'sales' ? 'receivable' : 'payable', before.counterparty_id, invoiceId, before.total_amount, before.issue_date, before.due_date, actorUserId])).rows[0];

    const label = `${before.direction === 'sales' ? 'Sales' : 'Purchase'} invoice ${number}`;
    const journal = (await client.query(
      `INSERT INTO journal_entries (company_id, fiscal_year_id, accounting_date, description, reference, source_type, source_id, entry_type, status, created_by)
       VALUES ($1,$2,$3,$4,$5,'obligation',$6,'standard','draft',$7) RETURNING *, accounting_date::text`,
      [companyId, fiscalYearId, before.issue_date, label, label, obligation.id, actorUserId])).rows[0];
    // Sales: Dr receivable total / Cr revenue subtotal / Cr VAT output per standard-rate group.
    // Purchase: Dr the account of each line (net + non-recoverable VAT) / Dr VAT input (recoverable part) per VAT group / Cr VAT output (reverse charge) / Cr payable total.
    // One VAT line per standard-rate group with VAT (equal amounts stay separate lines), stamped VAT_OUTPUT or VAT_INPUT.
    const inputOf = (g: InvoiceVatGroup) => (g.vat_treatment === 'reverse_charge' ? g.self_recoverable_vat_amount! : g.recoverable_vat_amount!);
    const vatGroups = groups.filter((g) => CARRIES_VAT.includes(g.vat_treatment) && toHalalas(before.direction === 'sales' ? g.vat_amount : inputOf(g)) > 0n);
    const costByAccount = new Map<string, bigint>();
    for (const [i, l] of vatLines.entries()) if (before.direction === 'purchase' && costs[i]! > 0n) costByAccount.set(l.account_id ?? mapped.purchase_expense!, (costByAccount.get(l.account_id ?? mapped.purchase_expense!) ?? 0n) + costs[i]!);
    const lines: Array<[string, string, string, string | null]> = before.direction === 'sales'
      ? [[mapped.receivable!, before.total_amount, '0', null], [mapped.sales_revenue!, '0', before.subtotal_amount, null],
        ...vatGroups.map((g) => [mapped.vat_output!, '0', g.vat_amount, 'VAT_OUTPUT'] as [string, string, string, string])]
      : [...[...costByAccount].map(([account, cost]) => [account, fromHalalas(cost), '0', null] as [string, string, string, null]),
        ...vatGroups.map((g) => [mapped.vat_input!, inputOf(g), '0', 'VAT_INPUT'] as [string, string, string, string]),
        ...(selfVat > 0n ? [[mapped.vat_output!, '0', fromHalalas(selfVat), 'VAT_OUTPUT'] as [string, string, string, string]] : []),
        [mapped.payable!, '0', before.total_amount, null]];
    for (const [i, [account, debit, credit, memo]] of lines.entries()) {
      await client.query('INSERT INTO journal_lines (company_id, journal_entry_id, account_id, debit, credit, sequence, memo) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [companyId, journal.id, account, debit, credit, i + 1, memo]);
    }
    const balanced = (await client.query<{ ok: boolean }>(
      'SELECT SUM(debit) = SUM(credit) AND SUM(debit) = $3::numeric AS ok FROM journal_lines WHERE journal_entry_id = $1 AND company_id = $2',
      [journal.id, companyId, fromHalalas(toHalalas(before.total_amount) + selfVat)])).rows[0]!.ok;
    if (!balanced) throw new Error('Invoice draft journal is not balanced');

    // Immutable reviewed VAT snapshot. Purchases (V2.1): recoverable VAT is the exact sum of the explicit per-line recovery on every group and on the header.
    const purchase = before.direction === 'purchase';
    const vatReviewId = (await client.query<{ id: string }>(
      `INSERT INTO invoice_vat_reviews (company_id, invoice_id, direction, tax_date, taxable_amount, vat_amount, reviewed_by_user_id, recoverable_vat_amount, self_vat_amount, self_recoverable_vat_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [companyId, invoiceId, before.direction, before.tax_point_date, before.subtotal_amount, before.vat_amount, actorUserId, purchase ? recoverableTotal : null, fromHalalas(selfVat), fromHalalas(selfRecoverable)])).rows[0]!.id;
    for (const g of groups) {
      await client.query(
        `INSERT INTO invoice_vat_review_groups (company_id, review_id, vat_treatment, vat_rate, line_count, taxable_amount, vat_amount, recoverable_vat_amount, self_vat_amount, self_recoverable_vat_amount, vat_base_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [companyId, vatReviewId, g.vat_treatment, g.vat_rate, g.line_count, g.taxable_amount, g.vat_amount, purchase ? g.recoverable_vat_amount! : null, g.self_vat_amount ?? '0', g.self_recoverable_vat_amount ?? '0', g.vat_base_amount ?? null]);
    }
    const assetIds: string[] = [];
    for (const [i, l] of vatLines.entries()) {
      if (l.asset_category_id) assetIds.push((await createLineAsset(client, this.audit, companyId, actorUserId, { ...l, asset_category_id: l.asset_category_id }, { number, date: before.issue_date }, fromHalalas(costs[i]!))).id);
    }
    await this.audit.logEvent({ company_id: companyId, actor_user_id: actorUserId, action: 'invoice.vat_review.create', entity_type: 'invoice_vat_review', entity_id: vatReviewId, before_data: null,
      after_data: { invoice_id: invoiceId, tax_date: before.tax_point_date, taxable_amount: before.subtotal_amount, vat_amount: before.vat_amount, groups,
        ...(purchase ? { direction: 'purchase', recoverable_vat_amount: recoverableTotal, ...(selfVat > 0n ? { self_vat_amount: fromHalalas(selfVat), self_recoverable_vat_amount: fromHalalas(selfRecoverable) } : {}) } : {}) } as never }, client);
    await this.audit.logEvent({ company_id: companyId, actor_user_id: actorUserId, action: 'invoice.approve', entity_type: 'invoice', entity_id: invoiceId, before_data: before as never, after_data: after as never }, client);
    await this.audit.logEvent({ company_id: companyId, actor_user_id: actorUserId, action: 'obligation.create', entity_type: 'obligation', entity_id: obligation.id, before_data: null, after_data: obligation as never }, client);
    await this.audit.logEvent({ company_id: companyId, actor_user_id: actorUserId, action: 'journal.create', entity_type: 'journal_entry', entity_id: journal.id, before_data: null, after_data: { ...journal, lines: lines.map(([account, debit, credit]) => [account, debit, credit]) } as never }, client);
    return { invoice: after, obligation_id: obligation.id as string, journal_id: journal.id as string, vat_review_id: vatReviewId, ...(assetIds.length ? { asset_ids: assetIds } : {}) };
  }
}
