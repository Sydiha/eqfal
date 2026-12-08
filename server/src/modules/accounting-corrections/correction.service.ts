import { createHash, randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { postJournalInTransaction } from '../accounting/journal-posting';
import { AnnualPackageService } from '../annual-closing/annual-package.service';
import { accountNets, carryforwardMismatches, expectedCarryforward } from '../fiscal-years/fiscal-year-carryforward';

/**
 * Controlled post-closing accounting corrections (migration 141).
 * A correction NEVER reopens a closed fiscal year and never touches a posted journal: it is a case (assessment + approval by an accountant) whose
 * approved lines are posted as NEW journals in an OPEN period through the canonical posting contract (all period / fiscal-year / source-authority guards apply).
 * Materiality, treatment and accounts are always supplied by the accountant; nothing here has a threshold or a default account.
 */
export class CorrectionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const invalid = (m: string, code = 'CORRECTION_INVALID') => new CorrectionError(400, code, m);
const conflict = (code: string, m: string) => new CorrectionError(409, code, m);
const notFound = () => new CorrectionError(404, 'CORRECTION_NOT_FOUND', 'Not found');

export const CLASSIFICATIONS = ['estimate_change', 'prior_period_error', 'current_period_error', 'reclassification'] as const;
export const TREATMENTS = ['current_period_adjustment', 'restatement_deferred'] as const;
export const TAX_SCOPES = ['none', 'vat', 'income_tax', 'zakat', 'withholding'] as const;
export type LineInput = { accountId: string; debit: string; credit: string; memo: string | null };

const cents = (v: string): bigint => { const neg = v.startsWith('-'); const [w, f = ''] = v.replace('-', '').split('.'); const n = BigInt(w!) * 100n + BigInt(f.padEnd(2, '0').slice(0, 2)); return neg ? -n : n; };
const money = (h: bigint): string => { const neg = h < 0n; const a = neg ? -h : h; return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

type CaseRow = {
  id: string; company_id: string; title: string; description: string; affected_fiscal_year_id: string; origin_kind: 'journal' | 'omitted'; origin_journal_id: string | null;
  omitted_reference: string | null; tax_scope: string; classification: string | null; materiality: string | null; assessment_basis: string | null; treatment: string | null;
  planned_posting_date: string | null; status: string; version: number;
};
const CASE_COLS = `id,company_id,title,description,affected_fiscal_year_id,origin_kind,origin_journal_id,omitted_reference,tax_scope,classification,materiality,assessment_basis,
  treatment,planned_posting_date::text,status,assessed_by,assessed_at,approved_by,approved_at,approval_note,closed_by,closed_at,closed_reason,created_by,created_at,updated_at,version`;

/** Accounts owned by a subledger / reconciliation / tax workflow: a correction may not post to them (it would bypass those controls). */
const CONTROLLED_ACCOUNTS_SQL = `
  SELECT account_id, CASE WHEN mapping_key LIKE 'vat%' THEN 'vat_mapping' ELSE 'invoice_mapping' END reason FROM invoice_account_mappings WHERE company_id=$1
  UNION ALL SELECT account_id, 'partner_mapping' FROM partner_account_mappings WHERE company_id=$1
  UNION ALL SELECT account_id, 'partner_cash_mapping' FROM partner_cash_account_mappings WHERE company_id=$1
  UNION ALL SELECT account_id, 'custody_mapping' FROM custody_account_mappings WHERE company_id=$1
  UNION ALL SELECT account_id, 'payroll_mapping' FROM payroll_account_mappings WHERE company_id=$1
  UNION ALL SELECT account_id, 'salary_advance_mapping' FROM employee_salary_advance_account_mappings WHERE company_id=$1
  UNION ALL SELECT account_id, 'related_party_mapping' FROM related_party_account_mappings WHERE company_id=$1
  UNION ALL SELECT account_id, 'bank_ledger_link' FROM bank_account_ledger_links WHERE company_id=$1
  UNION ALL SELECT bank_ledger_account_id, 'bank_claim_evidence' FROM bank_transaction_journal_evidence WHERE company_id=$1
  UNION ALL SELECT bank_ledger_account_id, 'bank_journal_review' FROM manual_bank_journal_uncertainty_reviews WHERE company_id=$1
  UNION ALL SELECT a, 'fixed_asset_category' FROM asset_categories c, LATERAL (VALUES (asset_account_id),(accumulated_depreciation_account_id),(depreciation_expense_account_id)) v(a) WHERE c.company_id=$1 AND a IS NOT NULL
  UNION ALL SELECT a, 'fixed_asset_policy' FROM asset_category_depreciation_policies c, LATERAL (VALUES (asset_account_id),(accumulated_depreciation_account_id),(depreciation_expense_account_id)) v(a) WHERE c.company_id=$1 AND a IS NOT NULL
  UNION ALL SELECT a, 'periodic_adjustment' FROM periodic_adjustments c, LATERAL (VALUES (balance_account_id),(pnl_account_id)) v(a) WHERE c.company_id=$1 AND a IS NOT NULL
  UNION ALL SELECT payable_account_id, 'personal_payer' FROM personal_payers WHERE company_id=$1
  UNION ALL SELECT a, 'employee_bonus' FROM employee_bonus_recognitions c, LATERAL (VALUES (expense_account_id),(liability_account_id)) v(a) WHERE c.company_id=$1 AND a IS NOT NULL
  UNION ALL SELECT account_id, 'zakat_classification' FROM zakat_account_classifications WHERE company_id=$1
  UNION ALL SELECT id, 'cash_account' FROM accounts WHERE company_id=$1 AND cash_role<>'non_cash'`;
const VAT_MEMOS = ['VAT_INPUT', 'VAT_OUTPUT'];

export class CorrectionService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try { await c.query('BEGIN'); const v = await fn(c); await c.query('COMMIT'); return v; }
    catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      const err = e as { code?: string; constraint?: string };
      if (err.code === '23505') {
        if (err.constraint === 'acc_origin_journal_uidx') throw conflict('CORRECTION_DUPLICATE_ORIGIN', 'An active correction case already exists for this journal');
        if (err.constraint === 'acc_omitted_uidx') throw conflict('CORRECTION_DUPLICATE_OMITTED', 'An active correction case already exists for this omitted transaction');
        throw conflict('CORRECTION_DUPLICATE', 'Duplicate correction record');
      }
      if (err.code === '23503') throw invalid('A referenced record does not exist in this company', 'CORRECTION_REFERENCE_INVALID');
      throw e;
    } finally { c.release(); }
  }

  private async event(c: PoolClient, companyId: string, caseId: string, actor: string, event: string, from: string | null, to: string | null, detail: Record<string, unknown> = {}) {
    await c.query('INSERT INTO accounting_correction_events(company_id,case_id,event,from_status,to_status,actor,detail) VALUES($1,$2,$3,$4,$5,$6,$7)', [companyId, caseId, event, from, to, actor, JSON.stringify(detail)]);
    await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: `accounting_correction.${event}`, entity_type: 'accounting_correction_case', entity_id: caseId,
      before_data: { status: from }, after_data: { status: to, ...detail } }, c);
  }

  private async lock(c: PoolClient, companyId: string, id: string, version?: number): Promise<CaseRow> {
    const row = (await c.query<CaseRow>(`SELECT ${CASE_COLS} FROM accounting_correction_cases WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId])).rows[0];
    if (!row) throw notFound();
    if (version !== undefined && row.version !== version) throw conflict('CORRECTION_STALE_VERSION', 'The case was changed by someone else; reload and retry');
    return row;
  }
  private async bump(c: PoolClient, id: string, sets: string, params: unknown[]) {
    await c.query(`UPDATE accounting_correction_cases SET ${sets}, version=version+1, updated_at=NOW() WHERE id=$1`, [id, ...params]);
  }

  private async validateLines(c: PoolClient, companyId: string, lines: LineInput[], requireBalanced: boolean) {
    if (!lines.length) { if (requireBalanced) throw invalid('At least two correction lines are required', 'CORRECTION_LINES_REQUIRED'); return; }
    if (lines.length > 100) throw invalid('Too many lines');
    const ids = [...new Set(lines.map((l) => l.accountId))];
    const accounts = (await c.query<{ id: string }>('SELECT id FROM accounts WHERE company_id=$1 AND id=ANY($2::uuid[])', [companyId, ids])).rows;
    if (accounts.length !== ids.length) throw invalid('An account does not belong to this company', 'CORRECTION_ACCOUNT_INVALID');
    let d = 0n, k = 0n;
    for (const l of lines) {
      const dd = cents(l.debit), cc = cents(l.credit);
      if (!((dd > 0n && cc === 0n) || (cc > 0n && dd === 0n))) throw invalid('Each line must carry exactly one positive side', 'CORRECTION_LINE_INVALID');
      d += dd; k += cc;
    }
    if (requireBalanced && (lines.length < 2 || d !== k)) throw conflict('CORRECTION_UNBALANCED', 'The correction lines must balance (total debit equals total credit)');
  }
  private async replaceLines(c: PoolClient, companyId: string, caseId: string, lines: LineInput[]) {
    await c.query('DELETE FROM accounting_correction_lines WHERE case_id=$1 AND company_id=$2', [caseId, companyId]);
    let seq = 1;
    for (const l of lines) await c.query('INSERT INTO accounting_correction_lines(company_id,case_id,sequence,account_id,debit,credit,memo) VALUES($1,$2,$3,$4,$5,$6,$7)', [companyId, caseId, seq++, l.accountId, l.debit, l.credit, l.memo]);
  }

  async create(companyId: string, actor: string, input: { title: string; description: string; fiscalYearId: string; originJournalId: string | null; omittedReference: string | null; taxScope: string; lines: LineInput[] }) {
    return this.tx(async (c) => {
      const year = (await c.query<{ id: string }>('SELECT id FROM fiscal_years WHERE id=$1 AND company_id=$2 FOR SHARE', [input.fiscalYearId, companyId])).rows[0];
      if (!year) throw invalid('Fiscal year not found in this company', 'CORRECTION_YEAR_INVALID');
      if (input.originJournalId) {
        const j = (await c.query<{ status: string; fiscal_year_id: string }>('SELECT status, fiscal_year_id FROM journal_entries WHERE id=$1 AND company_id=$2', [input.originJournalId, companyId])).rows[0];
        if (!j) throw invalid('Original journal not found in this company', 'CORRECTION_ORIGIN_INVALID');
        if (j.status !== 'posted') throw invalid('The original journal must be posted', 'CORRECTION_ORIGIN_INVALID');
        if (j.fiscal_year_id !== input.fiscalYearId) throw invalid('The original journal belongs to a different fiscal year', 'CORRECTION_ORIGIN_YEAR_MISMATCH');
      }
      await this.validateLines(c, companyId, input.lines, false);
      const row = (await c.query<{ id: string }>(
        `INSERT INTO accounting_correction_cases(company_id,title,description,affected_fiscal_year_id,origin_kind,origin_journal_id,omitted_reference,tax_scope,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [companyId, input.title, input.description, input.fiscalYearId, input.originJournalId ? 'journal' : 'omitted', input.originJournalId, input.omittedReference, input.taxScope, actor])).rows[0]!;
      await this.replaceLines(c, companyId, row.id, input.lines);
      await this.event(c, companyId, row.id, actor, 'create', null, 'draft', { origin: input.originJournalId ? 'journal' : 'omitted' });
      return this.get(companyId, row.id, c);
    });
  }

  async updateDraft(companyId: string, actor: string, id: string, version: number, input: { title: string; description: string; taxScope: string; lines: LineInput[] }) {
    return this.tx(async (c) => {
      const row = await this.lock(c, companyId, id, version);
      if (row.status !== 'draft') throw conflict('CORRECTION_NOT_DRAFT', 'Only a draft case can be edited');
      await this.validateLines(c, companyId, input.lines, false);
      await this.replaceLines(c, companyId, id, input.lines);
      await this.bump(c, id, 'title=$2, description=$3, tax_scope=$4', [input.title, input.description, input.taxScope]);
      await this.event(c, companyId, id, actor, 'update', 'draft', 'draft', { lines: input.lines.length });
      return this.get(companyId, id, c);
    });
  }

  async addEvidence(companyId: string, actor: string, id: string, input: { documentId: string | null; reference: string | null; note: string | null }) {
    return this.tx(async (c) => {
      const row = await this.lock(c, companyId, id);
      if (!['draft', 'assessed', 'approved'].includes(row.status)) throw conflict('CORRECTION_CLOSED', 'Evidence cannot be added to a closed case');
      await c.query('INSERT INTO accounting_correction_evidence(company_id,case_id,document_id,reference,note,created_by) VALUES($1,$2,$3,$4,$5,$6)', [companyId, id, input.documentId, input.reference, input.note, actor]);
      await this.event(c, companyId, id, actor, 'evidence_add', row.status, row.status, { document_id: input.documentId, reference: input.reference });
      return this.get(companyId, id, c);
    });
  }

  async assess(companyId: string, actor: string, id: string, version: number,
    input: { classification: string; materiality: string; basis: string; treatment: string; plannedDate: string | null }) {
    return this.tx(async (c) => {
      const row = await this.lock(c, companyId, id, version);
      if (row.status !== 'draft' && row.status !== 'assessed') throw conflict('CORRECTION_NOT_ASSESSABLE', 'The case cannot be assessed in its current state');
      const lines = (await c.query<{ account_id: string; debit: string; credit: string }>('SELECT account_id,debit::text,credit::text FROM accounting_correction_lines WHERE case_id=$1 AND company_id=$2', [id, companyId])).rows;
      await this.validateLines(c, companyId, lines.map((l) => ({ accountId: l.account_id, debit: l.debit, credit: l.credit, memo: null })), true);
      const material = input.classification === 'prior_period_error' && input.materiality === 'material';
      if (material && input.treatment !== 'restatement_deferred') throw conflict('CORRECTION_MATERIAL_PRIOR_ERROR_RESTATEMENT_ONLY', 'A material prior-period error can only be recorded as restatement-deferred; it cannot be posted through this workflow');
      await this.bump(c, id, 'classification=$2, materiality=$3, assessment_basis=$4, treatment=$5, planned_posting_date=$6, status=\'assessed\', assessed_by=$7, assessed_at=NOW(), approved_by=NULL, approved_at=NULL, approval_note=NULL',
        [input.classification, input.materiality, input.basis, input.treatment, input.plannedDate, actor]);
      await this.event(c, companyId, id, actor, 'assess', row.status, 'assessed', { classification: input.classification, materiality: input.materiality, treatment: input.treatment });
      return this.get(companyId, id, c);
    });
  }

  async approve(companyId: string, actor: string, id: string, version: number, note: string | null) {
    return this.tx(async (c) => {
      const row = await this.lock(c, companyId, id, version);
      if (row.status !== 'assessed') throw conflict('CORRECTION_NOT_ASSESSED', 'Only an assessed case can be approved');
      const ev = (await c.query('SELECT 1 FROM accounting_correction_evidence WHERE case_id=$1 AND company_id=$2 LIMIT 1', [id, companyId])).rowCount;
      if (!ev) throw conflict('CORRECTION_EVIDENCE_REQUIRED', 'Supporting evidence (a document or a reference) is required before approval');
      await this.bump(c, id, "status='approved', approved_by=$2, approved_at=NOW(), approval_note=$3", [actor, note]);
      await this.event(c, companyId, id, actor, 'approve', 'assessed', 'approved', { treatment: row.treatment });
      return this.get(companyId, id, c);
    });
  }

  async close(companyId: string, actor: string, id: string, version: number, action: 'reject' | 'cancel', reason: string) {
    return this.tx(async (c) => {
      const row = await this.lock(c, companyId, id, version);
      const allowed = action === 'reject' ? ['draft', 'assessed'] : ['draft', 'assessed', 'approved'];
      if (!allowed.includes(row.status)) throw conflict('CORRECTION_NOT_CLOSABLE', 'The case cannot be closed in its current state');
      if ((await c.query('SELECT 1 FROM accounting_correction_postings WHERE case_id=$1 AND company_id=$2 LIMIT 1', [id, companyId])).rowCount) throw conflict('CORRECTION_HAS_POSTINGS', 'A case with posted corrections cannot be cancelled or rejected');
      const to = action === 'reject' ? 'rejected' : 'cancelled';
      await this.bump(c, id, 'status=$2, closed_by=$3, closed_at=NOW(), closed_reason=$4', [to, actor, reason]);
      await this.event(c, companyId, id, actor, action, row.status, to, { reason });
      return this.get(companyId, id, c);
    });
  }

  /**
   * Every reason this case cannot be posted through the correction workflow, derived from the ledger itself. The user-supplied tax_scope is only ONE input:
   * source-owned journals, VAT-tagged lines, and accounts owned by subledger/bank/VAT/Zakat/asset/payroll workflows block regardless of tax_scope='none'.
   */
  private async postingBlockers(c: Pick<PoolClient, 'query'>, companyId: string, row: CaseRow, lines: Array<{ account_id: string; memo: string | null }>) {
    const out: Array<{ code: string; message: string }> = [];
    if (row.tax_scope !== 'none') out.push({ code: 'CORRECTION_TAX_EXCLUDED', message: 'Tax, VAT and Zakat corrections cannot be posted through this workflow' });
    if (lines.some((l) => l.memo && VAT_MEMOS.includes(l.memo.trim().toUpperCase()))) out.push({ code: 'CORRECTION_TAX_EXCLUDED', message: 'VAT-tagged lines feed VAT reporting and cannot be posted through this workflow' });
    if (row.origin_journal_id) {
      const o = (await c.query<{ source_type: string | null; entry_type: string; vat: boolean; bank: boolean; dep: boolean }>(
        `SELECT j.source_type, j.entry_type,
                EXISTS(SELECT 1 FROM journal_lines l WHERE l.journal_entry_id=j.id AND l.company_id=j.company_id AND l.memo IN ('VAT_INPUT','VAT_OUTPUT')) vat,
                (EXISTS(SELECT 1 FROM journal_lines l WHERE l.journal_entry_id=j.id AND l.company_id=j.company_id AND l.bank_transaction_id IS NOT NULL)
                 OR EXISTS(SELECT 1 FROM bank_transaction_journal_evidence e WHERE e.company_id=j.company_id AND e.journal_entry_id=j.id)) bank,
                (EXISTS(SELECT 1 FROM asset_depreciation_entries d WHERE d.company_id=j.company_id AND d.journal_entry_id=j.id)
                 OR EXISTS(SELECT 1 FROM opening_balance_reviews r WHERE r.company_id=j.company_id AND r.journal_entry_id=j.id)
                 OR EXISTS(SELECT 1 FROM periodic_adjustment_schedule p WHERE p.company_id=j.company_id AND p.journal_entry_id=j.id)
                 OR EXISTS(SELECT 1 FROM employee_bonus_balance_entries b WHERE b.company_id=j.company_id AND b.journal_id=j.id)) dep
         FROM journal_entries j WHERE j.id=$1 AND j.company_id=$2`, [row.origin_journal_id, companyId])).rows[0];
      if (o?.vat) out.push({ code: 'CORRECTION_TAX_EXCLUDED', message: 'The original journal carries VAT recognition lines; correct it through the VAT workflow' });
      if (o && (o.source_type || o.entry_type !== 'standard' || o.bank || o.dep)) out.push({ code: 'CORRECTION_SOURCE_CONTROLLED', message: 'The original journal is owned by a source, opening-balance, bank or schedule workflow; correct it there' });
    }
    const ids = [...new Set(lines.map((l) => l.account_id))];
    if (ids.length) {
      const hit = (await c.query<{ reason: string }>(`SELECT DISTINCT reason FROM (${CONTROLLED_ACCOUNTS_SQL}) x WHERE account_id=ANY($2::uuid[])`, [companyId, ids])).rows;
      if (hit.length) out.push({ code: 'CORRECTION_CONTROLLED_ACCOUNT', message: `A line uses an account owned by another workflow (${hit.map((x) => x.reason).join(', ')}); use that workflow instead` });
      if (hit.some((x) => ['vat_mapping', 'zakat_classification'].includes(x.reason))) out.push({ code: 'CORRECTION_TAX_EXCLUDED', message: 'A line uses a VAT or Zakat account; tax effects cannot be posted through this workflow' });
    }
    return out;
  }

  /** Posts the approved (remaining) lines, or a balanced subset of them, as a NEW journal in an open period. Idempotent per (case, key). */
  async post(companyId: string, actor: string, id: string, input: { key: string; date: string; amounts: Array<{ lineId: string; amount: string }> | null }) {
    return this.tx(async (c) => {
      const row = await this.lock(c, companyId, id);
      const requestHash = sha({ date: input.date, amounts: input.amounts ? [...input.amounts].sort((a, b) => a.lineId.localeCompare(b.lineId)) : null });
      const prior = (await c.query<{ id: string; request_hash: string }>('SELECT id,request_hash FROM accounting_correction_postings WHERE case_id=$1 AND company_id=$2 AND idempotency_key=$3', [id, companyId, input.key])).rows[0];
      if (prior) {
        if (prior.request_hash !== requestHash) throw conflict('CORRECTION_IDEMPOTENCY_CONFLICT', 'This idempotency key was already used with a different request');
        return { case: await this.get(companyId, id, c), replayed: true };
      }
      if (row.status !== 'approved') throw conflict('CORRECTION_NOT_APPROVED', 'Only an approved case can be posted');
      if (row.treatment !== 'current_period_adjustment') throw conflict('CORRECTION_RESTATEMENT_POLICY_PENDING', 'This treatment cannot be posted until the restatement policy is approved');
      // The error year row is read FOR SHARE and the posting year must be a different, open year that starts after the error year ends.
      const errYear = (await c.query<{ end_date: string; status: string }>('SELECT end_date::text,status FROM fiscal_years WHERE id=$1 AND company_id=$2 FOR SHARE', [row.affected_fiscal_year_id, companyId])).rows[0]!;
      const years = (await c.query<{ id: string; status: string }>('SELECT id,status FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [companyId, input.date])).rows;
      if (years.length !== 1) throw conflict('CORRECTION_FISCAL_YEAR_UNRESOLVED', 'No single fiscal year covers the posting date');
      if (years[0]!.status !== 'open') throw conflict('CORRECTION_POSTING_YEAR_CLOSED', 'The posting date must be in an open fiscal year');
      if (row.classification === 'prior_period_error' && input.date <= errYear.end_date) throw conflict('CORRECTION_POSTING_DATE_NOT_AFTER_ERROR_YEAR', 'A prior-period error is corrected in a later period than the one it affected');
      if (errYear.status === 'closed' && years[0]!.id === row.affected_fiscal_year_id) throw conflict('CORRECTION_POSTING_YEAR_CLOSED', 'The posting date must be in an open fiscal year');

      const lines = (await c.query<{ id: string; sequence: number; account_id: string; debit: string; credit: string; memo: string | null; posted: string }>(
        `SELECT l.id,l.sequence,l.account_id,l.debit::text,l.credit::text,l.memo,
                COALESCE((SELECT SUM(pl.amount) FROM accounting_correction_posting_lines pl WHERE pl.line_id=l.id AND pl.company_id=l.company_id),0)::text posted
         FROM accounting_correction_lines l WHERE l.case_id=$1 AND l.company_id=$2 ORDER BY l.sequence`, [id, companyId])).rows;
      const remaining = new Map(lines.map((l) => [l.id, (cents(l.debit) > 0n ? cents(l.debit) : cents(l.credit)) - cents(l.posted)]));
      const wanted = input.amounts ?? lines.filter((l) => remaining.get(l.id)! > 0n).map((l) => ({ lineId: l.id, amount: money(remaining.get(l.id)!) }));
      if (!wanted.length) throw conflict('CORRECTION_NOTHING_TO_POST', 'Nothing remains to be posted');
      if (new Set(wanted.map((w) => w.lineId)).size !== wanted.length) throw invalid('A line appears twice', 'CORRECTION_LINE_INVALID');
      let d = 0n, k = 0n;
      const chosen: Array<{ line: (typeof lines)[number]; amount: bigint }> = [];
      for (const w of wanted) {
        const line = lines.find((l) => l.id === w.lineId);
        if (!line) throw invalid('Line does not belong to this case', 'CORRECTION_LINE_INVALID');
        const amt = cents(w.amount);
        if (amt <= 0n) throw invalid('Amounts must be positive', 'CORRECTION_LINE_INVALID');
        if (amt > remaining.get(line.id)!) throw conflict('CORRECTION_EXCEEDS_REMAINING', 'The amount exceeds what remains approved for this line (duplicate posting prevented)');
        if (cents(line.debit) > 0n) d += amt; else k += amt;
        chosen.push({ line, amount: amt });
      }
      if (d !== k) throw conflict('CORRECTION_UNBALANCED', 'The selected amounts must balance');
      const blockers = await this.postingBlockers(c, companyId, row, chosen.map((x) => ({ account_id: x.line.account_id, memo: x.line.memo })));
      if (blockers.length) throw conflict(blockers[0]!.code, blockers[0]!.message);

      const postingId = randomUUID();
      const journal = (await c.query<{ id: string }>(
        `INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,reference,entry_type,status,created_by)
         VALUES($1,$2,$3,$4,$5,'standard','draft',$6) RETURNING id`,
        [companyId, years[0]!.id, input.date, `Correction: ${row.title}`.slice(0, 500), `CORR ${id.slice(0, 8)}`, actor])).rows[0]!;
      let seq = 1;
      for (const x of chosen) {
        const isDebit = cents(x.line.debit) > 0n; const amt = money(x.amount);
        await c.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [companyId, journal.id, x.line.account_id, isDebit ? amt : '0', isDebit ? '0' : amt, x.line.memo, seq++]);
      }
      await postJournalInTransaction(c, companyId, actor, journal.id);
      await c.query('INSERT INTO accounting_correction_postings(id,company_id,case_id,idempotency_key,request_hash,journal_entry_id,posting_date,posted_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [postingId, companyId, id, input.key, requestHash, journal.id, input.date, actor]);
      for (const x of chosen) await c.query('INSERT INTO accounting_correction_posting_lines(posting_id,company_id,line_id,amount) VALUES($1,$2,$3,$4)', [postingId, companyId, x.line.id, money(x.amount)]);
      const left = [...remaining.entries()].reduce((s, [lid, r]) => s + r - (chosen.find((x) => x.line.id === lid)?.amount ?? 0n), 0n);
      const full = left === 0n;
      if (full) await this.bump(c, id, "status='fully_posted'", []); else await this.bump(c, id, 'status=status', []);
      await this.event(c, companyId, id, actor, 'post', 'approved', full ? 'fully_posted' : 'approved', { posting_id: postingId, journal_entry_id: journal.id, posting_date: input.date, partial: !full });
      return { case: await this.get(companyId, id, c), replayed: false };
    });
  }

  async list(companyId: string, f: { status?: string; fiscalYearId?: string; limit: number }) {
    const { rows } = await this.db.query(
      `SELECT ${CASE_COLS} FROM accounting_correction_cases WHERE company_id=$1 AND ($2::text IS NULL OR status=$2) AND ($3::uuid IS NULL OR affected_fiscal_year_id=$3) ORDER BY created_at DESC LIMIT $4`,
      [companyId, f.status ?? null, f.fiscalYearId ?? null, f.limit]);
    return { cases: rows };
  }

  async get(companyId: string, id: string, db: Pool | PoolClient = this.db) {
    const row = (await db.query<CaseRow>(`SELECT ${CASE_COLS} FROM accounting_correction_cases WHERE id=$1 AND company_id=$2`, [id, companyId])).rows[0];
    if (!row) throw notFound();
    const lines = (await db.query(
      `SELECT l.id,l.sequence,l.account_id,a.code account_code,a.name account_name,l.debit::text,l.credit::text,l.memo,
              GREATEST(l.debit,l.credit)::text approved_amount,
              (GREATEST(l.debit,l.credit) - COALESCE((SELECT SUM(pl.amount) FROM accounting_correction_posting_lines pl WHERE pl.line_id=l.id AND pl.company_id=l.company_id),0))::text remaining_amount
       FROM accounting_correction_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.case_id=$1 AND l.company_id=$2 ORDER BY l.sequence`, [id, companyId])).rows;
    const evidence = (await db.query('SELECT id,document_id,reference,note,created_by,created_at FROM accounting_correction_evidence WHERE case_id=$1 AND company_id=$2 ORDER BY created_at', [id, companyId])).rows;
    const postings = (await db.query('SELECT id,journal_entry_id,posting_date::text,posted_by,posted_at FROM accounting_correction_postings WHERE case_id=$1 AND company_id=$2 ORDER BY posted_at', [id, companyId])).rows;
    const events = (await db.query('SELECT id,event,from_status,to_status,actor,detail,created_at FROM accounting_correction_events WHERE case_id=$1 AND company_id=$2 ORDER BY created_at,id', [id, companyId])).rows;
    return { case: row, lines, evidence, postings, events };
  }

  /**
   * C3. Hypothetical impact (what the correction would mean for the affected year's statements; NEVER applied to it) is kept apart from ACTUAL drift
   * (live comparison of the closed year's ledger with the opening balance already approved for the next year, and with the finalized package fingerprint).
   */
  async impact(companyId: string, id: string) {
    const data = await this.get(companyId, id);
    const row = data.case;
    const years = (await this.db.query<{ id: string; name: string; start_date: string; end_date: string; status: string }>(
      'SELECT id,name,start_date::text,end_date::text,status FROM fiscal_years WHERE company_id=$1 ORDER BY start_date', [companyId])).rows;
    const err = years.find((y) => y.id === row.affected_fiscal_year_id)!;
    const subsequent = years.filter((y) => y.start_date > err.end_date);
    const acc = (await this.db.query<{ id: string; account_type: string }>('SELECT id,account_type FROM accounts WHERE company_id=$1 AND id=ANY($2::uuid[])', [companyId, data.lines.map((l) => l.account_id)])).rows;
    const type = new Map(acc.map((a) => [a.id, a.account_type]));
    let pnl = 0n; let bs = 0n;
    const perAccount = data.lines.map((l) => {
      const net = cents(l.debit) - cents(l.credit);
      if (type.get(l.account_id) === 'revenue' || type.get(l.account_id) === 'expense') pnl += -net; else bs += net;
      return { account_id: l.account_id, code: l.account_code, name: l.account_name, net_debit_minus_credit: money(net) };
    });
    const next = subsequent[0] ?? null;
    let nextOpening: Record<string, unknown> | null = null;
    let drift: Record<string, unknown> = { evaluated: false };
    if (next) {
      const opening = (await this.db.query<{ id: string; status: string }>("SELECT id,status FROM journal_entries WHERE company_id=$1 AND fiscal_year_id=$2 AND entry_type='opening_balance' ORDER BY created_at LIMIT 1", [companyId, next.id])).rows[0] ?? null;
      const cf = (await this.db.query<{ retained_earnings_account_id: string }>('SELECT retained_earnings_account_id FROM fiscal_year_carryforwards WHERE company_id=$1 AND from_fiscal_year_id=$2', [companyId, err.id])).rows[0] ?? null;
      nextOpening = { fiscal_year_id: next.id, fiscal_year_name: next.name, opening_journal_id: opening?.id ?? null, opening_journal_status: opening?.status ?? null, carryforward_recorded: Boolean(cf), preserved: true };
      if (err.status === 'closed' && opening && cf) {
        const expected = await expectedCarryforward(this.db, companyId, err.id, cf.retained_earnings_account_id);
        const actual = await accountNets(this.db, `SELECT l.account_id,a.code,SUM(l.debit-l.credit)::text net FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.company_id=$1 AND l.journal_entry_id=$2 GROUP BY l.account_id,a.code`, [companyId, opening.id]);
        const mismatches = carryforwardMismatches(expected.nets, actual);
        drift = { evaluated: true, opening_balance_matches_closed_year: mismatches.length === 0 && !expected.unbalanced, mismatches };
      }
    }
    const posting_blockers = await this.postingBlockers(this.db, companyId, row, data.lines.map((l) => ({ account_id: l.account_id, memo: l.memo })));
    const pkg = await new AnnualPackageService(this.db).get(companyId, err.id);
    const addenda = (await this.db.query('SELECT id,addendum_no,content_hash,issued_at FROM accounting_correction_addenda WHERE company_id=$1 AND fiscal_year_id=$2 ORDER BY addendum_no', [companyId, err.id])).rows;
    const postedYears = data.postings.length
      ? (await this.db.query<{ fiscal_year_id: string }>('SELECT DISTINCT j.fiscal_year_id FROM journal_entries j WHERE j.company_id=$1 AND j.id=ANY($2::uuid[])', [companyId, data.postings.map((p) => p.journal_entry_id)])).rows.map((r) => r.fiscal_year_id)
      : [];
    return {
      posting_blockers, affected_year: err, subsequent_years: subsequent, posting_year_ids: postedYears,
      hypothetical: { applied_to_affected_year: false, note: 'Assessment aid only: the closed year and its statements are never changed', profit_effect_on_affected_year: money(pnl), balance_sheet_net_debit_effect: money(bs), accounts: perAccount },
      next_year_opening: nextOpening,
      actual_drift: { ...drift, package: { exists: Boolean(pkg.package), status: pkg.package?.status ?? null, source_drift: pkg.drift } },
      auditor_package: { exists: Boolean(pkg.package), status: pkg.package?.status ?? null, finalized: pkg.package ? ['finalized', 'handed_off', 'reviewed', 'approved'].includes(pkg.package.status) : false, addenda },
    };
  }

  /** Self-contained, immutable snapshot of every approved/posted correction of a year: it never needs the live tables to be read again. */
  private async snapshotCases(c: PoolClient, companyId: string, fiscalYearId: string) {
    const journalLines = async (journalId: string) => (await c.query(
      `SELECT l.sequence,l.account_id,a.code account_code,a.name account_name,l.debit::text,l.credit::text,l.memo
       FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.journal_entry_id=$1 AND l.company_id=$2 ORDER BY l.sequence`, [journalId, companyId])).rows;
    const cases = (await c.query(
      `SELECT k.id,k.title,k.description,k.classification,k.materiality,k.treatment,k.status,k.tax_scope,k.origin_kind,k.origin_journal_id,k.omitted_reference,k.assessment_basis,
              k.assessed_by,k.assessed_at,k.approved_by,k.approved_at,k.approval_note,k.version
       FROM accounting_correction_cases k WHERE k.company_id=$1 AND k.affected_fiscal_year_id=$2 AND k.status IN ('approved','fully_posted') ORDER BY k.created_at,k.id`, [companyId, fiscalYearId])).rows;
    const out = [];
    for (const k of cases) {
      const lines = (await c.query(
        `SELECT l.id line_id,l.sequence,l.account_id,a.code account_code,a.name account_name,l.debit::text,l.credit::text,l.memo
         FROM accounting_correction_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.case_id=$1 AND l.company_id=$2 ORDER BY l.sequence`, [k.id, companyId])).rows;
      const evidence = (await c.query('SELECT id,document_id,reference,note,created_by,created_at FROM accounting_correction_evidence WHERE case_id=$1 AND company_id=$2 ORDER BY created_at,id', [k.id, companyId])).rows;
      let origin: unknown = null;
      if (k.origin_journal_id) {
        const j = (await c.query('SELECT id,accounting_date::text,reference,description FROM journal_entries WHERE id=$1 AND company_id=$2', [k.origin_journal_id, companyId])).rows[0];
        origin = { ...j, lines: await journalLines(k.origin_journal_id) };
      }
      const postings = [];
      for (const p of (await c.query('SELECT id,journal_entry_id,posting_date::text,posted_by,posted_at FROM accounting_correction_postings WHERE case_id=$1 AND company_id=$2 ORDER BY posted_at,id', [k.id, companyId])).rows) {
        const j = (await c.query('SELECT reference,description FROM journal_entries WHERE id=$1 AND company_id=$2', [p.journal_entry_id, companyId])).rows[0];
        const amounts = (await c.query('SELECT line_id,amount::text FROM accounting_correction_posting_lines WHERE posting_id=$1 AND company_id=$2 ORDER BY line_id', [p.id, companyId])).rows;
        postings.push({ ...p, journal_reference: j?.reference ?? null, journal_description: j?.description ?? null, amounts, journal_lines: await journalLines(p.journal_entry_id) });
      }
      out.push({ ...k, original_journal: origin, approved_lines: lines, evidence, postings });
    }
    return out;
  }

  /** Versioned addendum listing every approved/posted correction of a year, linked to the finalized package, which stays untouched. Idempotent for identical content. */
  async issueAddendum(companyId: string, actor: string, fiscalYearId: string) {
    return this.tx(async (c) => {
      const pkg = (await c.query<{ id: string; status: string }>('SELECT id,status FROM annual_closing_packages WHERE company_id=$1 AND fiscal_year_id=$2 FOR UPDATE', [companyId, fiscalYearId])).rows[0];
      if (!pkg) throw conflict('CORRECTION_PACKAGE_NOT_FOUND', 'The fiscal year has no annual closing package');
      if (!['finalized', 'handed_off', 'reviewed', 'approved'].includes(pkg.status)) throw conflict('CORRECTION_PACKAGE_NOT_FINALIZED', 'An addendum can only be issued for a finalized package');
      const cases = await this.snapshotCases(c, companyId, fiscalYearId);
      if (!cases.length) throw conflict('CORRECTION_NOTHING_FOR_ADDENDUM', 'No approved correction exists for this fiscal year');
      const snap = (await c.query<{ source_fingerprint: string }>("SELECT source_fingerprint FROM annual_closing_package_snapshots WHERE package_id=$1 AND snapshot_type='final'", [pkg.id])).rows[0];
      const content = { fiscal_year_id: fiscalYearId, package_id: pkg.id, package_final_fingerprint: snap?.source_fingerprint ?? null, corrections: cases };
      const hash = sha(content);
      const last = (await c.query<{ id: string; addendum_no: number; content_hash: string }>('SELECT id,addendum_no,content_hash FROM accounting_correction_addenda WHERE package_id=$1 ORDER BY addendum_no DESC LIMIT 1', [pkg.id])).rows[0];
      if (last && last.content_hash === hash) return { addendum: last, replayed: true };
      const no = (last?.addendum_no ?? 0) + 1;
      const row = (await c.query<{ id: string }>('INSERT INTO accounting_correction_addenda(company_id,package_id,fiscal_year_id,addendum_no,content,content_hash,package_fingerprint,issued_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [companyId, pkg.id, fiscalYearId, no, JSON.stringify(content), hash, snap?.source_fingerprint ?? null, actor])).rows[0]!;
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'accounting_correction.addendum_issue', entity_type: 'annual_closing_package', entity_id: pkg.id,
        before_data: { addendum_no: last?.addendum_no ?? null }, after_data: { addendum_no: no, addendum_id: row.id, cases: cases.length } }, c);
      return { addendum: { id: row.id, addendum_no: no, content_hash: hash }, replayed: false };
    });
  }

  async listAddenda(companyId: string, fiscalYearId: string) {
    const { rows } = await this.db.query('SELECT id,package_id,addendum_no,content,content_hash,package_fingerprint,issued_by,issued_at FROM accounting_correction_addenda WHERE company_id=$1 AND fiscal_year_id=$2 ORDER BY addendum_no', [companyId, fiscalYearId]);
    return { addenda: rows };
  }
}
