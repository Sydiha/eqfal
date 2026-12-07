import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { Pool, PoolClient } from 'pg';
import pool from '../../db/pool';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { requireSameOrigin } from '../auth/origin.middleware';
import { AccountingPeriodClosedError, assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { UNRESOLVED_BANK_TRANSACTION_SQL } from './bank-reconciliation-core';

/**
 * Bank transaction classifications (migration 139). A classification is a LABEL that groups and filters bank rows.
 * It never creates, selects or implies an accounting treatment: the accounting side stays in the reviewed workflows
 * (settlement, partner transaction, related-party transaction, or a manual journal that an accountant reviews and posts).
 * The only journals this module prepares are DRAFTS for bank charges, cash deposits/withdrawals and internal transfers,
 * with the counter account chosen by the accountant; posting goes through the ordinary journal-posting permission and guards.
 */
export type Direction = 'in' | 'out';
export type ClassificationGroup = 'employees' | 'custody' | 'partners_equity' | 'related_parties' | 'investments_loans' | 'government' | 'bank_cash' | 'operations';
export const CLASSIFICATIONS: Record<string, { group: ClassificationGroup; direction: Direction; partner?: boolean; draftable?: boolean }> = {
  employee_salary: { group: 'employees', direction: 'out' }, employee_advance: { group: 'employees', direction: 'out' },
  employee_bonus: { group: 'employees', direction: 'out' }, employee_recovery: { group: 'employees', direction: 'in' },
  custody_disbursement: { group: 'custody', direction: 'out' }, custody_recovery: { group: 'custody', direction: 'in' },
  partner_funding: { group: 'partners_equity', direction: 'in', partner: true }, partner_withdrawal: { group: 'partners_equity', direction: 'out', partner: true },
  partner_repayment: { group: 'partners_equity', direction: 'out', partner: true },
  capital_contribution: { group: 'partners_equity', direction: 'in', partner: true }, capital_reduction: { group: 'partners_equity', direction: 'out', partner: true },
  dividend_payment: { group: 'partners_equity', direction: 'out', partner: true }, dividend_receipt: { group: 'partners_equity', direction: 'in' },
  related_party_transfer_in: { group: 'related_parties', direction: 'in' }, related_party_transfer_out: { group: 'related_parties', direction: 'out' },
  intercompany_financing_given: { group: 'related_parties', direction: 'out' }, intercompany_financing_received: { group: 'related_parties', direction: 'in' },
  intercompany_repayment_received: { group: 'related_parties', direction: 'in' }, intercompany_repayment_paid: { group: 'related_parties', direction: 'out' },
  investment_funding: { group: 'investments_loans', direction: 'out' }, investment_recovery: { group: 'investments_loans', direction: 'in' },
  investment_return: { group: 'investments_loans', direction: 'in' }, loan_receipt: { group: 'investments_loans', direction: 'in' }, loan_repayment: { group: 'investments_loans', direction: 'out' },
  zakat_tax: { group: 'government', direction: 'out' }, government_fee: { group: 'government', direction: 'out' },
  bank_charge: { group: 'bank_cash', direction: 'out', draftable: true }, internal_transfer: { group: 'bank_cash', direction: 'in', draftable: true },
  cash_deposit: { group: 'bank_cash', direction: 'in', draftable: true }, cash_withdrawal: { group: 'bank_cash', direction: 'out', draftable: true },
  operational_receipt: { group: 'operations', direction: 'in' }, operational_payment: { group: 'operations', direction: 'out' },
};
/** An internal transfer is the one classification valid in both directions (each leg of a pair). */
const EITHER = new Set(['internal_transfer']);
/** Account type the accountant's counter account must have, per draftable classification. */
const COUNTER_ACCOUNT_TYPES: Record<string, readonly string[]> = {
  bank_charge: ['expense'], cash_deposit: ['asset'], cash_withdrawal: ['asset'], internal_transfer: ['asset'],
};

export class BankClassificationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const bad = (code: string, message: string) => new BankClassificationError(400, code, message);
const conflict = (code: string, message: string) => new BankClassificationError(409, code, message);
const missing = (message = 'Not found') => new BankClassificationError(404, 'BANK_TRANSACTION_NOT_FOUND', message);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const cents = (v: string): bigint => { const neg = v.startsWith('-'); const [w, f = ''] = v.replace('-', '').split('.'); const n = BigInt(w!) * 100n + BigInt(f.padEnd(2, '0').slice(0, 2)); return neg ? -n : n; };
const fixed = (c: bigint): string => { const a = c < 0n ? -c : c; return `${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };

type BankRow = { id: string; bank_account_id: string; amount: string; transaction_date: string; description: string | null };

export class BankClassificationService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try { await c.query('BEGIN'); const v = await fn(c); await c.query('COMMIT'); return v; }
    catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; }
    finally { c.release(); }
  }

  catalog() {
    return { classifications: Object.entries(CLASSIFICATIONS).map(([code, v]) => ({ code, group: v.group, direction: EITHER.has(code) ? 'either' : v.direction, requires_partner: v.partner === true, journal_draft: v.draftable === true })) };
  }

  /** Bank rows with their classification and whether they are already resolved by an accounting record. Read only. */
  async list(companyId: string, f: { bankAccountId?: string; classification?: string; group?: string; unclassified?: boolean; direction?: Direction; from?: string; to?: string; limit: number }) {
    const groupCodes = f.group ? Object.entries(CLASSIFICATIONS).filter(([, v]) => v.group === f.group).map(([k]) => k) : null;
    const { rows } = await this.db.query(
      `SELECT t.id, t.bank_account_id, t.transaction_date::text, t.amount::text, t.description, t.source_kind, t.manual_category,
              c.classification, c.partner_id, c.note, c.version classification_version,
              (${UNRESOLVED_BANK_TRANSACTION_SQL}) AS unresolved
         FROM bank_transactions t LEFT JOIN bank_transaction_classifications c ON c.company_id=t.company_id AND c.bank_transaction_id=t.id
        WHERE t.company_id=$1 AND ($2::uuid IS NULL OR t.bank_account_id=$2) AND ($3::text IS NULL OR c.classification=$3)
          AND ($4::text[] IS NULL OR c.classification = ANY($4)) AND (NOT $5::boolean OR c.classification IS NULL)
          AND ($6::text IS NULL OR ($6='in' AND t.amount>0) OR ($6='out' AND t.amount<0))
          AND ($7::date IS NULL OR t.transaction_date>=$7) AND ($8::date IS NULL OR t.transaction_date<=$8)
        ORDER BY t.transaction_date DESC, t.id LIMIT $9`,
      [companyId, f.bankAccountId ?? null, f.classification ?? null, groupCodes, f.unclassified === true, f.direction ?? null, f.from ?? null, f.to ?? null, f.limit]);
    return { transactions: rows };
  }

  private async lockBank(c: PoolClient, companyId: string, id: string): Promise<BankRow> {
    const row = (await c.query<BankRow>('SELECT id,bank_account_id,amount::text,transaction_date::text,description FROM bank_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
    if (!row) throw missing('Bank transaction not found');
    return row;
  }

  /** Label a bank row. Re-classifying is allowed (audited, versioned) because a label changes no accounting; the direction must match the bank amount. */
  async classify(companyId: string, actor: string, bankTransactionId: string, input: { classification: string; partnerId: string | null; note: string | null; version: number | null }) {
    const def = CLASSIFICATIONS[input.classification];
    if (!def) throw bad('BANK_CLASSIFICATION_INVALID', 'Unknown classification');
    return this.tx(async (c) => {
      const bank = await this.lockBank(c, companyId, bankTransactionId);
      const incoming = !bank.amount.startsWith('-');
      if (!EITHER.has(input.classification) && incoming !== (def.direction === 'in')) {
        throw conflict('BANK_CLASSIFICATION_DIRECTION_MISMATCH', 'The classification direction does not match the bank transaction direction');
      }
      if (input.partnerId) {
        if (!def.partner) throw bad('BANK_CLASSIFICATION_PARTNER_NOT_ALLOWED', 'This classification does not take a partner');
        if (!(await c.query('SELECT 1 FROM partners WHERE id=$1 AND company_id=$2', [input.partnerId, companyId])).rowCount) throw bad('BANK_CLASSIFICATION_PARTNER_INVALID', 'Partner not found in this company');
      } else if (def.partner) {
        throw bad('BANK_CLASSIFICATION_PARTNER_REQUIRED', 'Choose the partner for this classification');
      }
      const before = (await c.query<{ classification: string; partner_id: string | null; version: number }>(
        'SELECT classification, partner_id, version FROM bank_transaction_classifications WHERE company_id=$1 AND bank_transaction_id=$2 FOR UPDATE', [companyId, bankTransactionId])).rows[0];
      if (before && input.version !== before.version) throw conflict('BANK_CLASSIFICATION_VERSION_CONFLICT', 'The classification was changed by someone else; reload and retry');
      if (!before && input.version !== null) throw conflict('BANK_CLASSIFICATION_VERSION_CONFLICT', 'The classification does not exist yet');
      if (before) {
        await c.query('UPDATE bank_transaction_classifications SET classification=$3, partner_id=$4, note=$5, classified_by=$6, classified_at=NOW(), version=version+1 WHERE company_id=$1 AND bank_transaction_id=$2',
          [companyId, bankTransactionId, input.classification, input.partnerId, input.note, actor]);
      } else {
        await c.query('INSERT INTO bank_transaction_classifications(company_id,bank_transaction_id,classification,partner_id,note,classified_by) VALUES($1,$2,$3,$4,$5,$6)',
          [companyId, bankTransactionId, input.classification, input.partnerId, input.note, actor]);
      }
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: before ? 'bank_classification.update' : 'bank_classification.create', entity_type: 'bank_transaction', entity_id: bankTransactionId,
        before_data: before ? ({ classification: before.classification, partner_id: before.partner_id } as never) : null, after_data: { classification: input.classification, partner_id: input.partnerId } as never }, c);
      return (await c.query('SELECT classification, partner_id, note, version FROM bank_transaction_classifications WHERE company_id=$1 AND bank_transaction_id=$2', [companyId, bankTransactionId])).rows[0];
    });
  }

  private async bankLedgerAccount(c: PoolClient, companyId: string, bankAccountId: string, date: string): Promise<string> {
    const rows = (await c.query<{ account_id: string }>(
      'SELECT account_id FROM bank_account_ledger_links WHERE company_id=$1 AND bank_account_id=$2 AND valid_from<=$3::date AND (valid_to IS NULL OR valid_to>=$3::date)', [companyId, bankAccountId, date])).rows;
    if (rows.length !== 1) throw conflict('BANK_LEDGER_ACCOUNT_UNLINKED', 'The bank account has no single linked ledger account for this date; link it first');
    return rows[0]!.account_id;
  }

  /**
   * Prepares ONE draft manual journal bound to the bank row(s) for a bank charge, cash deposit/withdrawal or internal transfer.
   * The counter account is the accountant's choice (validated by type); a paired internal transfer binds both legs in a single journal so they are never counted twice.
   * Nothing is posted: the accountant reviews and posts through the ordinary journal screen and its permission, period and fiscal-year guards.
   */
  async prepareJournalDraft(companyId: string, actor: string, bankTransactionId: string, input: { counterAccountId: string | null; pairedBankTransactionId: string | null }) {
    return this.tx(async (c) => {
      const ids = [bankTransactionId, ...(input.pairedBankTransactionId ? [input.pairedBankTransactionId] : [])].sort();
      if (input.pairedBankTransactionId === bankTransactionId) throw bad('BANK_TRANSFER_PAIR_INVALID', 'The two legs of a transfer must be different bank transactions');
      const banks = new Map<string, BankRow>();
      for (const id of ids) banks.set(id, await this.lockBank(c, companyId, id));
      const legs = [...banks.values()];
      const labels = (await c.query<{ bank_transaction_id: string; classification: string }>(
        'SELECT bank_transaction_id, classification FROM bank_transaction_classifications WHERE company_id=$1 AND bank_transaction_id = ANY($2::uuid[])', [companyId, ids])).rows;
      const kinds = new Set(legs.map((l) => labels.find((x) => x.bank_transaction_id === l.id)?.classification));
      const kind = [...kinds][0];
      if (kinds.size !== 1 || !kind || !CLASSIFICATIONS[kind]?.draftable) {
        throw conflict('BANK_CLASSIFICATION_NO_JOURNAL_DRAFT', 'Classify the bank transaction as a bank charge, cash deposit, cash withdrawal or internal transfer first; other classifications use their own workflow');
      }
      for (const l of legs) {
        const unresolved = (await c.query<{ u: boolean }>(`SELECT (${UNRESOLVED_BANK_TRANSACTION_SQL}) u FROM bank_transactions t WHERE t.id=$1 AND t.company_id=$2`, [l.id, companyId])).rows[0]!.u;
        if (!unresolved) throw conflict('BANK_TRANSACTION_ALREADY_RESOLVED', 'The bank transaction is already explained by an accounting record');
        const open = await c.query(
          `SELECT 1 FROM journal_lines jl JOIN journal_entries j ON j.id=jl.journal_entry_id AND j.company_id=jl.company_id
            WHERE jl.company_id=$1 AND jl.bank_transaction_id=$2 AND j.status='draft'`, [companyId, l.id]);
        if (open.rowCount) throw conflict('BANK_JOURNAL_DRAFT_EXISTS', 'A draft journal already references this bank transaction; review or delete it first');
        const claimed = await c.query(
          `SELECT 1 WHERE EXISTS(SELECT 1 FROM bank_transaction_matches WHERE company_id=$1 AND bank_transaction_id=$2) OR EXISTS(SELECT 1 FROM document_settlements WHERE company_id=$1 AND bank_transaction_id=$2)
                      OR EXISTS(SELECT 1 FROM obligation_settlements WHERE company_id=$1 AND bank_transaction_id=$2) OR EXISTS(SELECT 1 FROM partner_transactions WHERE company_id=$1 AND bank_transaction_id=$2 AND status IN('draft','posted')) OR EXISTS(SELECT 1 FROM related_party_transactions WHERE company_id=$1 AND bank_transaction_id=$2 AND status IN('draft','posted'))`, [companyId, l.id]);
        if (claimed.rowCount) throw conflict('BANK_TRANSACTION_ALREADY_RESOLVED', 'The bank transaction is already linked to another accounting record');
      }
      for (const l of legs) {
        const cur = (await c.query<{ currency_code: string; functional_currency: string | null }>(
          `SELECT b.currency_code, (SELECT p.functional_currency FROM company_accounting_profiles p WHERE p.company_id=b.company_id AND p.workflow_status='approved' AND p.effective_from<=$3::date AND (p.effective_to IS NULL OR p.effective_to>=$3::date) ORDER BY p.version_no DESC LIMIT 1) functional_currency
             FROM bank_accounts b WHERE b.id=$1 AND b.company_id=$2`, [l.bank_account_id, companyId, l.transaction_date])).rows[0];
        if (cur?.functional_currency && cur.functional_currency.trim() !== cur.currency_code.trim()) {
          throw conflict('BANK_CURRENCY_MISMATCH', 'The bank account currency differs from the functional currency; foreign-currency journal drafts are not supported');
        }
      }
      const date = legs[0]!.transaction_date;
      let lines: { account: string; debit: bigint; credit: bigint; bank: string | null }[];
      if (input.pairedBankTransactionId) {
        if (kind !== 'internal_transfer') throw conflict('BANK_TRANSFER_PAIR_INVALID', 'Only internal transfers are paired');
        const [a, b] = legs as [BankRow, BankRow];
        const aIn = !a.amount.startsWith('-'), bIn = !b.amount.startsWith('-');
        if (aIn === bIn || cents(a.amount) !== -cents(b.amount)) throw conflict('BANK_TRANSFER_PAIR_INVALID', 'The two legs must have the same amount in opposite directions');
        if (a.bank_account_id === b.bank_account_id) throw conflict('BANK_TRANSFER_PAIR_INVALID', 'The two legs must belong to different bank accounts');
        if (a.transaction_date !== b.transaction_date) throw conflict('BANK_TRANSFER_DATES_DIFFER', 'The two legs have different dates; prepare each leg against a transit account instead');
        const amount = cents(a.amount) < 0n ? -cents(a.amount) : cents(a.amount);
        const [inLeg, outLeg] = aIn ? [a, b] : [b, a];
        lines = [
          { account: await this.bankLedgerAccount(c, companyId, inLeg.bank_account_id, date), debit: amount, credit: 0n, bank: inLeg.id },
          { account: await this.bankLedgerAccount(c, companyId, outLeg.bank_account_id, date), debit: 0n, credit: amount, bank: outLeg.id },
        ];
        if (lines[0]!.account === lines[1]!.account) throw conflict('BANK_TRANSFER_PAIR_INVALID', 'Both bank accounts are linked to the same ledger account');
      } else {
        if (!input.counterAccountId) throw bad('BANK_COUNTER_ACCOUNT_REQUIRED', 'Choose the counter account for the draft journal');
        const acc = (await c.query<{ account_type: string; is_active: boolean }>('SELECT account_type, is_active FROM accounts WHERE id=$1 AND company_id=$2 FOR SHARE', [input.counterAccountId, companyId])).rows[0];
        if (!acc || !acc.is_active) throw bad('BANK_COUNTER_ACCOUNT_INVALID', 'Account not found or inactive for this company');
        if (!COUNTER_ACCOUNT_TYPES[kind]!.includes(acc.account_type)) throw bad('BANK_COUNTER_ACCOUNT_TYPE', `This classification needs an account of type ${COUNTER_ACCOUNT_TYPES[kind]!.join(' or ')}`);
        const l = legs[0]!;
        const bankAccount = await this.bankLedgerAccount(c, companyId, l.bank_account_id, date);
        if (bankAccount === input.counterAccountId) throw bad('BANK_COUNTER_ACCOUNT_INVALID', 'The counter account must differ from the bank ledger account');
        const amount = cents(l.amount) < 0n ? -cents(l.amount) : cents(l.amount);
        lines = !l.amount.startsWith('-')
          ? [{ account: bankAccount, debit: amount, credit: 0n, bank: l.id }, { account: input.counterAccountId, debit: 0n, credit: amount, bank: null }]
          : [{ account: input.counterAccountId, debit: amount, credit: 0n, bank: null }, { account: bankAccount, debit: 0n, credit: amount, bank: l.id }];
      }
      await assertAccountingDateWritable(companyId, date, c);
      const years = (await c.query<{ id: string; status: string }>('SELECT id, status FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [companyId, date])).rows;
      if (years.length !== 1) throw conflict('BANK_FISCAL_YEAR_UNRESOLVED', years.length === 0 ? 'No fiscal year covers the bank transaction date' : 'More than one fiscal year covers the bank transaction date');
      if (years[0]!.status !== 'open') throw conflict('BANK_FISCAL_YEAR_CLOSED', 'The fiscal year of the bank transaction date is closed');
      const label = `${kind.replace(/_/g, ' ')}: ${legs.map((l) => l.description ?? '').filter(Boolean).join(' / ')}`.slice(0, 500);
      const journal = (await c.query<{ id: string }>(
        `INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,reference,source_type,source_id,entry_type,status,created_by)
         VALUES($1,$2,$3,$4,$5,NULL,NULL,'standard','draft',$6) RETURNING id`, [companyId, years[0]!.id, date, label || kind, `BANK ${ids[0]!.slice(0, 8)}`, actor])).rows[0]!;
      let seq = 1;
      for (const ln of lines) {
        await c.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,bank_transaction_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [companyId, journal.id, ln.account, ln.bank, fixed(ln.debit), fixed(ln.credit), kind, seq++]);
      }
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'bank_classification.journal_draft', entity_type: 'journal_entry', entity_id: journal.id,
        before_data: null, after_data: { classification: kind, bank_transaction_ids: ids, paired: !!input.pairedBankTransactionId } as never }, c);
      return { journal_entry_id: journal.id, status: 'draft', classification: kind, bank_transaction_ids: ids };
    });
  }
}

// ---------------------------------------------------------------- routes
export const bankClassificationRouter = Router();
const asyncRoute = (h: (q: Request, s: Response, n: NextFunction) => Promise<void>): RequestHandler => (q, s, n) => void h(q, s, n).catch(n);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const ctx = (req: Request) => getAuthenticatedContext(req)! as NonNullable<ReturnType<typeof getAuthenticatedContext>> & { activeCompanyId: string };
const run = (fn: (s: BankClassificationService, q: Request, r: Response) => Promise<void>): RequestHandler => asyncRoute(async (q, r) => {
  if (!pool) { r.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  try { await fn(new BankClassificationService(pool), q, r); }
  catch (e) {
    if (e instanceof BankClassificationError) { r.status(e.status).json({ error: e.message, code: e.code }); return; }
    if (e instanceof AccountingPeriodClosedError) { r.status(409).json({ error: e.message, code: e.code }); return; }
    throw e;
  }
});
const read = [requireAuth, requireActiveCompany, requireCapability('bank.view')];
const write = [requireSameOrigin, requireAuth, requireActiveCompany];

bankClassificationRouter.get('/bank-classifications/catalog', ...read, run(async (s, _q, r) => { r.json(s.catalog()); }));
bankClassificationRouter.get('/bank-classifications', ...read, run(async (s, q, r) => {
  const { bank_account_id: acct, classification, group, direction, from, to } = q.query as Record<string, string | undefined>;
  const limit = q.query['limit'] === undefined ? 200 : Number(q.query['limit']);
  if ((acct !== undefined && !uuid(acct)) || (classification !== undefined && !CLASSIFICATIONS[classification]) || (direction !== undefined && direction !== 'in' && direction !== 'out')
    || (from !== undefined && !DATE.test(from)) || (to !== undefined && !DATE.test(to)) || !Number.isInteger(limit) || limit < 1 || limit > 500) throw bad('BANK_CLASSIFICATION_INVALID', 'Invalid filter');
  const groups = new Set(Object.values(CLASSIFICATIONS).map((v) => v.group));
  if (group !== undefined && !groups.has(group as ClassificationGroup)) throw bad('BANK_CLASSIFICATION_INVALID', 'Invalid group');
  r.json(await s.list(ctx(q).activeCompanyId, { bankAccountId: acct, classification, group, direction: direction as Direction | undefined, unclassified: q.query['unclassified'] === 'true', from, to, limit }));
}));
bankClassificationRouter.put('/bank-transactions/:id/classification', ...write, requireCapability('bank.match'), run(async (s, q, r) => {
  const id = uuid(q.params['id']);
  const b = q.body;
  if (!id || !plain(b) || !only(b, ['classification', 'partner_id', 'note', 'version']) || typeof b['classification'] !== 'string') throw bad('BANK_CLASSIFICATION_INVALID', 'Invalid request');
  const note = typeof b['note'] === 'string' && b['note'].trim() ? b['note'].trim() : null;
  if (note && note.length > 500) throw bad('BANK_CLASSIFICATION_INVALID', 'The note is too long');
  const partnerId = b['partner_id'] === undefined || b['partner_id'] === null || b['partner_id'] === '' ? null : uuid(b['partner_id']);
  if (b['partner_id'] && !partnerId) throw bad('BANK_CLASSIFICATION_PARTNER_INVALID', 'Invalid partner');
  const version = b['version'] === undefined || b['version'] === null ? null : Number(b['version']);
  if (version !== null && (!Number.isInteger(version) || version < 1)) throw bad('BANK_CLASSIFICATION_INVALID', 'Invalid version');
  r.json(await s.classify(ctx(q).activeCompanyId, ctx(q).user.id, id, { classification: b['classification'], partnerId, note, version }));
}));
bankClassificationRouter.post('/bank-transactions/:id/journal-draft', ...write, requireCapability('accounting.journal.create'), run(async (s, q, r) => {
  const id = uuid(q.params['id']);
  const b = q.body;
  if (!id || !plain(b) || !only(b, ['counter_account_id', 'paired_bank_transaction_id'])) throw bad('BANK_CLASSIFICATION_INVALID', 'Invalid request');
  const counter = b['counter_account_id'] == null ? null : uuid(b['counter_account_id']);
  const paired = b['paired_bank_transaction_id'] == null ? null : uuid(b['paired_bank_transaction_id']);
  if ((b['counter_account_id'] != null && !counter) || (b['paired_bank_transaction_id'] != null && !paired) || (counter && paired)) throw bad('BANK_CLASSIFICATION_INVALID', 'Send either a counter account or a paired bank transaction');
  r.status(201).json(await s.prepareJournalDraft(ctx(q).activeCompanyId, ctx(q).user.id, id, { counterAccountId: counter, pairedBankTransactionId: paired }));
}));
