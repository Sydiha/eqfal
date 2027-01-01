import { randomUUID } from 'crypto';
import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { Pool, PoolClient } from 'pg';
import pool from '../../db/pool';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';
import { DisposalJournalBlockedError, linkRestatements } from '../accounting/asset-disposal-posting';
import { JournalPostingConflictError, JournalPostingValidationError } from '../accounting/journal-posting-errors';
import { lockVatItem } from '../accounting/vat-recognition';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { AssetRuleError } from '../fixed-assets/asset-rule-error';
import { assertRetainedEarningsAccount, postSourceJournal } from '../fixed-assets/asset-disposal.service';
import { AccountingPeriodClosedError, assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { fromHalalas } from './vat-invoice';
import { isIncomeAccount, isVatCorrectionPlan, planVatCorrection, requiredVatRestatements, VAT_CORRECTION_COLUMN, VatCorrectionPlan } from './vat-correction-posting';
import { integrityView, loadVatLedgerIntegrity, VatSubjectType } from './vat-ledger-integrity';

export class VatCorrectionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}
export type VatCorrectionInput = {
  subjectType: VatSubjectType; subjectId: string; offsetAccountId: string | null; reason: string; accountingDate: string;
  expectedOutput: string; expectedInput: string; materiality: 'not_material' | 'material' | null; basis: string | null; retainedAccountId: string | null; restatementIds: string[];
};
const refuse = (code: string, message: string, details?: Record<string, unknown>) => new VatCorrectionError(409, code, message, details);

export class VatCorrectionService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}

  /** Differences between the returns and the ledger for a range of dates, and the corrections already posted. */
  async overview(companyId: string, start: string, end: string) {
    const integrity = await loadVatLedgerIntegrity(this.db, companyId, start, end);
    const corrections = (await this.db.query(
      `SELECT c.id,c.accounting_date::text,c.output_vat_amount::text,c.input_vat_amount::text,c.reason,c.prior_period_materiality,c.journal_entry_id,c.created_at,k.reversal_journal_id,k.reversal_date::text,k.reason reversal_reason,COALESCE(u.display_name,u.email) created_by_name,
              COALESCE(d.original_filename,i.internal_number::text,n.external_number,j.reference,j.description) subject_label,a.code offset_code,a.name offset_name,a.name_ar offset_name_ar,a.name_en offset_name_en
         FROM vat_corrections c JOIN users u ON u.id=c.created_by LEFT JOIN documents d ON d.id=c.document_id AND d.company_id=c.company_id LEFT JOIN invoices i ON i.id=c.invoice_id AND i.company_id=c.company_id
         LEFT JOIN invoice_adjustments n ON n.id=c.invoice_adjustment_id AND n.company_id=c.company_id LEFT JOIN journal_entries j ON j.id=c.subject_journal_id AND j.company_id=c.company_id
         LEFT JOIN posted_source_corrections k ON k.company_id=c.company_id AND k.source_type='vat_correction' AND k.source_id=c.id
         LEFT JOIN accounts a ON a.id=COALESCE(c.retained_earnings_account_id,c.offset_account_id) AND a.company_id=c.company_id
        WHERE c.company_id=$1 AND c.accounting_date BETWEEN $2::date AND $3::date ORDER BY c.created_at DESC,c.id`, [companyId, start, end])).rows;
    return { applicable: integrity !== null, integrity: integrity && integrityView(integrity), corrections };
  }

  private async plan(client: PoolClient, companyId: string, type: VatSubjectType, id: string): Promise<VatCorrectionPlan> {
    const plan = await planVatCorrection(client, companyId, type, id);
    if (isVatCorrectionPlan(plan)) return plan;
    if (!plan?.item) throw new VatCorrectionError(404, 'VAT_CORRECTION_NOT_FOUND', 'Not found');
    if (plan.missing.length) throw refuse('VAT_ACCOUNTS_MISSING', 'Choose the VAT accounts of the company first', { missing: plan.missing });
    if (plan.item.status === 'review_required') throw refuse('VAT_REVIEW_REQUIRED', 'Review the VAT of this document first; the correction follows the review');
    if (plan.item.status === 'not_recognised') throw refuse('VAT_CORRECTION_NOT_POSTED_YET', 'This item has no posted entry yet; post its own entry, which recognises the VAT');
    throw refuse('VAT_CORRECTION_NOTHING_TO_CORRECT', 'The ledger already agrees with the reported VAT of this item');
  }

  /** Accounts of the entries that recognised the item, without VAT, bank and cash accounts, and without the receivable or payable (the total owed was right). Empty when nothing was posted. */
  private async originalAccounts(client: PoolClient, companyId: string, type: VatSubjectType, id: string): Promise<Array<{ id: string; code: string }>> {
    const entries = { journal: 'j.id=$2',
      invoice_adjustment: "j.source_type='invoice_adjustment' AND j.source_id=$2",
      invoice: "j.source_type='obligation' AND j.source_id IN (SELECT o.id FROM obligations o WHERE o.company_id=$1 AND o.invoice_id=$2)",
      document: `(j.source_type='obligation' AND j.source_id IN (SELECT o.id FROM obligations o WHERE o.company_id=$1 AND o.document_id=$2 AND o.corrected_on IS NULL))
        OR (j.source_type='custody_allocation' AND j.source_id IN (SELECT x.id FROM custody_document_allocations x WHERE x.company_id=$1 AND x.document_id=$2)) OR (j.source_type='personal_payment' AND j.source_id IN (SELECT q.id FROM personal_payments q WHERE q.company_id=$1 AND q.document_id=$2 AND q.status='approved'))` }[type];
    return (await client.query<{ id: string; code: string }>(
      `SELECT a.id,a.code,a.name,a.name_ar,a.name_en,a.account_type FROM accounts a WHERE a.company_id=$1 AND a.is_active AND a.cash_role='non_cash' AND NOT EXISTS(SELECT 1 FROM vat_accounts v WHERE v.company_id=a.company_id AND v.account_id=a.id)
          AND NOT EXISTS(SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=a.company_id AND b.account_id=a.id)
          AND EXISTS(SELECT 1 FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id WHERE j.company_id=$1 AND j.status='posted' AND (${entries}) AND l.account_id=a.id
            AND ($3 OR NOT (EXISTS(SELECT 1 FROM invoice_account_mappings m WHERE m.company_id=a.company_id AND m.account_id=a.id AND m.mapping_key IN ('receivable','payable'))
              OR EXISTS(SELECT 1 FROM obligations o WHERE o.company_id=$1 AND j.source_type='obligation' AND o.id=j.source_id AND CASE o.direction WHEN 'payable' THEN l.credit ELSE l.debit END=o.original_amount)
              OR j.source_type IN ('custody_allocation','personal_payment') AND l.credit>0))) ORDER BY a.code`, [companyId, id, type === 'journal'])).rows;
  }

  private async offsetAccount(client: PoolClient, companyId: string, id: string, type: VatSubjectType, subjectId: string) {
    const account = (await client.query<{ account_type: string; ok: boolean; control: boolean }>(
      `SELECT a.account_type,a.is_active AND a.cash_role='non_cash' AND NOT EXISTS(SELECT 1 FROM vat_accounts v WHERE v.company_id=a.company_id AND v.account_id=a.id)
                AND NOT EXISTS(SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=a.company_id AND b.account_id=a.id) ok,
              EXISTS(SELECT 1 FROM invoice_account_mappings m WHERE m.company_id=a.company_id AND m.account_id=a.id AND m.mapping_key IN ('receivable','payable'))
                OR EXISTS(SELECT 1 FROM obligations o JOIN journal_entries j ON j.company_id=o.company_id AND j.source_type='obligation' AND j.source_id=o.id AND j.status='posted' JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
                           WHERE o.company_id=a.company_id AND o.corrected_on IS NULL AND (o.document_id=$3 OR o.invoice_id=$3) AND l.account_id=a.id AND CASE o.direction WHEN 'payable' THEN l.credit ELSE l.debit END=o.original_amount) control
         FROM accounts a WHERE a.id=$1 AND a.company_id=$2`, [id, companyId, subjectId])).rows[0];
    // The total owed by or to the other party was right: only the split between VAT and the net amount was wrong.
    if (!account?.ok || (account.control && type !== 'journal')) throw new VatCorrectionError(400, 'VAT_CORRECTION_OFFSET_INVALID', 'Choose the income, expense or balance account that carried the VAT; not a VAT, bank, receivable or payable account');
    const original = await this.originalAccounts(client, companyId, type, subjectId);
    if (original.length && !original.some((x) => x.id === id)) {
      throw new VatCorrectionError(400, 'VAT_CORRECTION_OFFSET_NOT_ORIGINAL', 'Choose an account of the original entry: the correction moves the amount between that account and VAT', { accounts: original.map((x) => x.code).join(', ') });
    }
    return account;
  }

  private async required(client: PoolClient, companyId: string, plan: VatCorrectionPlan, offset: { account_id: string; income: boolean } | null, date: string) {
    const required = await requiredVatRestatements(client, companyId, plan, offset, date);
    const accounts = new Map((await client.query<{ id: string; code: string }>('SELECT id,code,name,name_ar,name_en FROM accounts WHERE company_id=$1 AND id=ANY($2::uuid[])', [companyId, required.flatMap((y) => y.balances.map((b) => b.account_id))])).rows.map((x) => [x.id, x]));
    return { required, view: required.map((y) => ({ fiscal_year_id: y.fiscal_year_id, name: y.name, balances: y.balances.map((b) => ({ account: accounts.get(b.account_id) ?? null, debit: b.amount > 0n ? fromHalalas(b.amount) : '0.00', credit: b.amount < 0n ? fromHalalas(-b.amount) : '0.00' })) })) };
  }

  /** What the correction of one item would post. Read-only. */
  async preview(companyId: string, type: VatSubjectType, id: string, offsetAccountId: string | null) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const plan = await this.plan(client, companyId, type, id);
      const today = (await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today`)).rows[0]!.today;
      const offset = offsetAccountId && plan.offset !== 0n ? { account_id: offsetAccountId, income: isIncomeAccount((await this.offsetAccount(client, companyId, offsetAccountId, type, id)).account_type) } : null;
      const amount = (x: bigint) => ({ debit: x > 0n ? fromHalalas(x) : '0.00', credit: x < 0n ? fromHalalas(-x) : '0.00' });
      const accounts = new Map((await client.query<{ id: string }>('SELECT id,code,name,name_ar,name_en FROM accounts WHERE company_id=$1 AND id=ANY($2::uuid[])', [companyId, plan.vatLines.map((x) => x.account_id)])).rows.map((x) => [x.id, x]));
      return { item: plan.item, vat_lines: plan.vatLines.map((x) => ({ account: accounts.get(x.account_id) ?? null, ...amount(x.amount) })), offset: plan.offset === 0n ? null : amount(plan.offset), offset_accounts: plan.offset === 0n ? [] : await this.originalAccounts(client, companyId, type, id),
        prior_period: plan.errorYear && { fiscal_year_id: plan.errorYear.id, name: plan.errorYear.name, material_needs_retained_earnings: offset?.income ?? null, required_restatements: (await this.required(client, companyId, plan, offset, today)).view } };
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  }

  async post(companyId: string, actor: string, input: VatCorrectionInput) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const today = (await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today`)).rows[0]!.today;
      if (input.accountingDate > today) throw new VatCorrectionError(400, 'VAT_CORRECTION_DATE_FUTURE', 'The accounting date cannot be in the future');
      await assertAccountingDateWritable(companyId, input.accountingDate, client);
      await lockVatItem(client, companyId, input.subjectType, input.subjectId);
      const plan = await this.plan(client, companyId, input.subjectType, input.subjectId);
      if (plan.item.correction_output !== input.expectedOutput || plan.item.correction_input !== input.expectedInput) {
        throw refuse('VAT_CORRECTION_CHANGED', 'The difference changed since it was shown; review it again', { correction_output: plan.item.correction_output, correction_input: plan.item.correction_input });
      }
      if (plan.item.first_posted_on && input.accountingDate < plan.item.first_posted_on) throw new VatCorrectionError(400, 'VAT_CORRECTION_DATE_BEFORE_ERROR', 'The correction cannot be dated before the entry it corrects');
      if ((plan.offset === 0n) !== (input.offsetAccountId === null)) throw new VatCorrectionError(400, 'VAT_CORRECTION_OFFSET_INVALID', plan.offset === 0n ? 'This correction needs no other account' : 'Choose the account that carried the VAT');
      const income = input.offsetAccountId ? isIncomeAccount((await this.offsetAccount(client, companyId, input.offsetAccountId, input.subjectType, input.subjectId)).account_type) : false;
      if (plan.errorYear ? !input.materiality || !input.basis : input.materiality || input.basis || input.retainedAccountId) {
        throw plan.errorYear ? refuse('VAT_PRIOR_PERIOD_ASSESSMENT_REQUIRED', 'The error was posted in a closed fiscal year: record whether it is material, and why (IAS 8)', { fiscal_year: plan.errorYear.name })
          : new VatCorrectionError(400, 'VAT_CORRECTION_INVALID', 'A prior-period assessment applies only to an error posted in a closed fiscal year');
      }
      const material = input.materiality === 'material';
      if ((material && income) !== (input.retainedAccountId !== null)) throw refuse('VAT_RETAINED_EARNINGS_ACCOUNT_REQUIRED', 'A material prior-period error on an income or expense account is posted to retained earnings, and only then');
      if (input.retainedAccountId) await assertRetainedEarningsAccount(client, companyId, input.retainedAccountId);

      const id = randomUUID(), line = (account_id: string, net: bigint) => ({ account_id, debit: net > 0n ? net : 0n, credit: net < 0n ? -net : 0n });
      const lines = [...plan.vatLines.map((x) => line(x.account_id, x.amount)), ...(plan.offset !== 0n ? [line(input.retainedAccountId ?? input.offsetAccountId!, plan.offset)] : [])];
      const { required, view } = material ? await this.required(client, companyId, plan, input.offsetAccountId ? { account_id: input.offsetAccountId, income } : null, input.accountingDate) : { required: [], view: [] };
      const evidence = { item: plan.item, error_fiscal_year: plan.errorYear, required_restatements: view };
      const journal = await postSourceJournal(client, companyId, actor, { date: input.accountingDate, description: `VAT correction: ${plan.item.label ?? input.subjectId}`, reference: `VATC ${id.slice(0, 8)}`, sourceType: 'vat_correction', sourceId: id, lines },
        { vatCorrectionId: id }, async (journalId) => {
          await client.query(
            `INSERT INTO vat_corrections(id,company_id,${VAT_CORRECTION_COLUMN[input.subjectType]},output_vat_amount,input_vat_amount,offset_account_id,reason,accounting_date,prior_period_materiality,prior_period_basis,retained_earnings_account_id,evidence,journal_entry_id,created_by)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [id, companyId, input.subjectId, plan.item.correction_output, plan.item.correction_input, input.offsetAccountId, input.reason, input.accountingDate, input.materiality, input.basis, input.retainedAccountId, JSON.stringify(evidence), journalId, actor]);
          if (required.length) await linkRestatements(client, companyId, required, input.restatementIds, { vat_correction_id: id });
        });
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'vat.correction.post', entity_type: 'vat_correction', entity_id: id, before_data: { posted_output: plan.item.posted_output, posted_input: plan.item.posted_input },
        after_data: { subject_type: input.subjectType, subject_id: input.subjectId, journal_entry_id: journal.id, accounting_date: input.accountingDate, output_vat_amount: plan.item.correction_output, input_vat_amount: plan.item.correction_input,
          offset_account_id: input.offsetAccountId, materiality: input.materiality, basis: input.basis, retained_earnings_account_id: input.retainedAccountId, restatement_ids: input.restatementIds }, reason: input.reason }, client);
      await client.query('COMMIT');
      return { id, journal_entry_id: journal.id, accounting_date: input.accountingDate, output_vat_amount: plan.item.correction_output, input_vat_amount: plan.item.correction_input };
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
  }
}

export const vatCorrectionsRouter = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isType = (v: unknown): v is VatSubjectType => typeof v === 'string' && Object.keys(VAT_CORRECTION_COLUMN).includes(v);
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);
const optional = (v: unknown, test: (x: unknown) => boolean) => v === undefined || v === null || test(v);
const isMoney = (v: unknown): v is string => typeof v === 'string' && /^-?\d{1,16}\.\d{2}$/.test(v);
const KEYS = ['subject_type', 'subject_id', 'offset_account_id', 'reason', 'accounting_date', 'expected_output', 'expected_input', 'materiality', 'materiality_basis', 'retained_earnings_account_id', 'restatement_ids'];

function body(raw: unknown): VatCorrectionInput {
  const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>, reason = text(b.reason, 1000);
  const materiality = b.materiality ?? null, basis = b.materiality_basis == null ? null : text(b.materiality_basis, 2000);
  if (Object.keys(b).some((k) => !KEYS.includes(k)) || !isType(b.subject_type) || !isId(b.subject_id) || !reason || !isDate(b.accounting_date) || !isMoney(b.expected_output) || !isMoney(b.expected_input)
    || !optional(b.offset_account_id, isId) || !optional(b.retained_earnings_account_id, isId) || !(materiality === null || materiality === 'material' || materiality === 'not_material') || (b.materiality_basis != null && !basis)
    || !optional(b.restatement_ids, (x) => Array.isArray(x) && x.length <= 50 && x.every(isId))) throw new VatCorrectionError(400, 'VAT_CORRECTION_INVALID', 'Invalid request');
  return { subjectType: b.subject_type, subjectId: b.subject_id, offsetAccountId: (b.offset_account_id as string | null | undefined) ?? null, reason, accountingDate: b.accounting_date, expectedOutput: b.expected_output, expectedInput: b.expected_input,
    materiality, basis, retainedAccountId: (b.retained_earnings_account_id as string | null | undefined) ?? null, restatementIds: (b.restatement_ids as string[] | null | undefined) ?? [] };
}
function handle(error: unknown, res: Response) {
  if (error instanceof VatCorrectionError || error instanceof AssetRuleError) res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
  else if (error instanceof DisposalJournalBlockedError) res.status(409).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
  else if (error instanceof AccountingPeriodClosedError) res.status(409).json({ error: error.message, code: error.code });
  else if (error instanceof JournalPostingValidationError) res.status(400).json({ error: error.message });
  else if (error instanceof JournalPostingConflictError) res.status(409).json({ error: error.message, ...(typeof (error as { code?: unknown }).code === 'string' ? { code: (error as unknown as { code: string }).code } : {}) });
  else throw error;
}
const route = (run: (service: VatCorrectionService, req: Request, companyId: string, actor: string) => Promise<unknown>, status = 200): RequestHandler => (req, res, next: NextFunction) => void (async () => {
  if (!pool) { res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  const context = getAuthenticatedContext(req)!;
  try { res.status(status).json(await run(new VatCorrectionService(pool), req, context.activeCompanyId!, context.user.id)); } catch (error) { handle(error, res); }
})().catch(next);
const member = [requireAuth, requireActiveCompany] as const;

vatCorrectionsRouter.get('/vat-ledger-differences', ...member, requireCapability('vat.view'), route((service, req, companyId) => {
  const { start_date: start, end_date: end } = req.query;
  if (!isDate(start) || !isDate(end) || start > end) throw new VatCorrectionError(400, 'VAT_CORRECTION_INVALID', 'Invalid request');
  return service.overview(companyId, start, end);
}));
vatCorrectionsRouter.get('/vat-corrections/preview', ...member, requireCapability('vat.view'), route((service, req, companyId) => {
  const { subject_type: type, subject_id: id, offset_account_id: offset } = req.query;
  if (!isType(type) || !isId(id) || !optional(offset, isId)) throw new VatCorrectionError(400, 'VAT_CORRECTION_INVALID', 'Invalid request');
  return service.preview(companyId, type, id, (offset as string | undefined) ?? null);
}));
vatCorrectionsRouter.post('/vat-corrections', requireSameOrigin, ...member, requireCapability('vat.review'), requireCapability('accounting.journal.post'), route((service, req, companyId, actor) => service.post(companyId, actor, body(req.body)), 201));
