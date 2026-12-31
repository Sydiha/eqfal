import type { Pool, PoolClient } from 'pg';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';
import { retryOnDeadlock } from '../../shared/deadlock-retry';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { loadVatSegments, nextDay } from '../vat/vat-ledger-integrity';
import { reverseJournalInTransaction, ReversibleSource } from './journal-reversal';

/**
 * G-08: correction of a posted settlement, custody entry or recognition. Nothing posted is edited: the entry is reversed by a linked entry in an open period, the operational row is
 * removed (settlement, custody) or cancelled (recognition), and `posted_source_corrections` keeps what it was and until when it counted. The user then enters the right one again.
 * Payments of a recognition are corrected before the recognition itself. Posted invoices are corrected by credit or debit notes; payroll, personal payments, depreciation and
 * disposal have their own workflows and are refused here.
 */
export const CORRECTABLE_SOURCES = ['obligation', 'obligation_settlement', 'document_settlement', 'custody_allocation', 'custody_funding'] as const;
export type CorrectableSource = (typeof CORRECTABLE_SOURCES)[number];
/** On top of the reversal permission: the permission that removes or cancels the same record before it is posted. */
export const CORRECTION_CAPABILITY: Record<CorrectableSource, string> = {
  obligation: 'obligation.cancel', obligation_settlement: 'obligation.settlement.remove', document_settlement: 'payment.settle', custody_allocation: 'custody.manage', custody_funding: 'custody.manage',
};
export class SourceCorrectionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>) => new SourceCorrectionError(409, code, message, details);
type Runner = Pick<PoolClient, 'query'>;

/**
 * The first date on or after `from` that can still take an entry: open fiscal year and month, kept in EQFAL, and, for an entry with VAT lines, no closed VAT period.
 * Null when there is none up to today.
 */
export async function firstOpenDate(client: Runner, companyId: string, from: string, vat = false): Promise<string | null> {
  const today = (await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today`)).rows[0]!.today;
  let date = from;
  for (let guard = 0; guard < 400 && date <= today; guard += 1) {
    const blocked = (await client.query<{ covered: boolean; until: string | null }>(
      `SELECT EXISTS(SELECT 1 FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date) covered,GREATEST(
         (SELECT MAX(end_date) FROM fiscal_years WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN start_date AND end_date),
         (SELECT MAX(period_end) FROM monthly_close_periods WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN period_start AND period_end),
         (SELECT MAX(to_date) FROM ledger_source_authority WHERE company_id=$1 AND status='active' AND $2::date BETWEEN from_date AND to_date),
         CASE WHEN $3::boolean THEN (SELECT MAX(period_end) FROM vat_periods WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN period_start AND period_end) END)::text until`, [companyId, date, vat])).rows[0]!;
    if (blocked.until) { date = nextDay(blocked.until); continue; }
    if (blocked.covered) return date;
    const next = (await client.query<{ d: string | null }>('SELECT MIN(start_date)::text d FROM fiscal_years WHERE company_id=$1 AND start_date>$2::date', [companyId, date])).rows[0]!.d;
    if (!next) return null;
    date = next;
  }
  return null;
}

/**
 * The date on which a settlement is posted again: the bank date, or the first open date when that month is closed and an earlier settlement of the same bank row was corrected.
 * Null = the bank date (the normal rule, which refuses a closed month, applies).
 */
export async function correctedPostingDate(client: Runner, companyId: string, bankTransactionId: string, bankDate: string): Promise<string | null> {
  const last = (await client.query<{ d: string | null }>('SELECT MAX(reversal_date)::text d FROM posted_source_corrections WHERE company_id=$1 AND bank_transaction_id=$2', [companyId, bankTransactionId])).rows[0]?.d ?? null;
  if (!last) return null;
  const open = await firstOpenDate(client, companyId, bankDate);
  return open && open > bankDate ? open : null;
}

type Journal = { id: string; source_type: string | null; source_id: string; status: string; accounting_date: string };
type ObligationRow = { id: string; source_type: string; document_id: string | null; counterparty_id: string; direction: string; original_amount: string; recognized_on: string; due_on: string | null; source_note: string | null; is_cancelled: boolean; created_at: Date } & Record<string, unknown>;

export class SourceCorrectionService {
  private audit = new AuditLogRepository();
  constructor(private db: Pool) {}
  private tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return retryOnDeadlock(async () => {
      const client = await this.db.connect();
      try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
      catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    });
  }

  async history(companyId: string, filter: { obligationId?: string; documentId?: string; bankTransactionId?: string }) {
    const { rows } = await this.db.query(
      `SELECT c.id,c.source_type,c.source_id,c.original_journal_id,c.reversal_journal_id,c.obligation_id,c.document_id,c.bank_transaction_id,c.replacement_obligation_id,c.amount::text,c.original_date::text,
              c.reversal_date::text,c.reason,c.created_at,u.display_name created_by_name
         FROM posted_source_corrections c JOIN users u ON u.id=c.created_by
        WHERE c.company_id=$1 AND ($2::uuid IS NULL OR c.obligation_id=$2) AND ($3::uuid IS NULL OR c.document_id=$3) AND ($4::uuid IS NULL OR c.bank_transaction_id=$4)
        ORDER BY c.created_at DESC,c.id LIMIT 500`, [companyId, filter.obligationId ?? null, filter.documentId ?? null, filter.bankTransactionId ?? null]);
    return { corrections: rows };
  }

  /** `replace` (recognitions only): register the same document or obligation again, unposted, so that it can be entered correctly. */
  async correct(companyId: string, actor: string, capabilities: readonly string[], journalId: string, reason: string, replace: boolean) {
    return this.tx(async (client) => {
      const found = (await client.query<Journal>('SELECT id,source_type,source_id,status,accounting_date::text FROM journal_entries WHERE id=$1 AND company_id=$2', [journalId, companyId])).rows[0];
      if (!found) throw new SourceCorrectionError(404, 'CORRECTION_JOURNAL_NOT_FOUND', 'Journal not found');
      const kind = found.source_type as CorrectableSource;
      if (!CORRECTABLE_SOURCES.includes(kind)) throw refuse('CORRECTION_SOURCE_UNSUPPORTED', 'This entry is corrected by the workflow that created it');
      const missing = ['accounting.journal.reverse', CORRECTION_CAPABILITY[kind]].filter((c) => !capabilities.includes(c));
      if (missing.length) throw new SourceCorrectionError(403, 'FORBIDDEN', `This correction requires: ${missing.join(', ')}`, { missing });
      if (found.status !== 'posted') throw refuse('CORRECTION_NOT_POSTED', 'Only a posted entry is corrected; delete the draft instead');

      // Same lock order as the settlement paths: bank row, then document or obligation, then the settlement; the journal and the period come last (as in posting).
      const source = kind === 'obligation' ? await this.obligationSource(client, companyId, found.source_id) : await this.rowSource(client, companyId, kind, found.source_id);
      const vat = (await client.query("SELECT 1 FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=$2 AND (l.memo IN ('VAT_INPUT','VAT_OUTPUT') OR EXISTS(SELECT 1 FROM vat_accounts v WHERE v.company_id=l.company_id AND v.account_id=l.account_id)) LIMIT 1", [companyId, journalId])).rowCount! > 0;
      const from = source.notBefore && source.notBefore > found.accounting_date ? source.notBefore : found.accounting_date;
      const reversalDate = await firstOpenDate(client, companyId, from, vat && (await loadVatSegments(client, companyId)).length > 0);
      if (!reversalDate) throw refuse('CORRECTION_NO_OPEN_DATE', 'No open period up to today can take the reversal; create the next fiscal year or open its month first');
      const reversal = await reverseJournalInTransaction(client, companyId, actor, journalId, { accountingDate: reversalDate, reason }, kind as ReversibleSource);

      let replacement: ObligationRow | null = null;
      if (source.obligation) {
        const o = source.obligation;
        await client.query('UPDATE obligations SET is_cancelled=TRUE,corrected_on=$3,version=version+1,updated_at=NOW() WHERE company_id=$1 AND (id=$2 OR advance_of_obligation_id=$2)', [companyId, o.id, reversalDate]);
        if (replace && (o.source_type === 'document' || o.source_type === 'manual')) {
          const date = await firstOpenDate(client, companyId, o.recognized_on);
          if (!date) throw refuse('CORRECTION_NO_OPEN_DATE', 'No open period up to today can take the new entry');
          replacement = (await client.query<ObligationRow>(
            `INSERT INTO obligations(company_id,direction,counterparty_id,document_id,original_amount,recognized_on,due_on,verification_status,source_type,source_note,created_by_user_id)
             VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $7::date>=$6::date THEN $7::date END,'confirmed',$8,$9,$10) RETURNING *,original_amount::text,recognized_on::text,due_on::text`,
            [companyId, o.direction, o.counterparty_id, o.document_id, o.original_amount, date, o.due_on, o.source_type, o.source_note, actor])).rows[0]!;
          await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'obligation.create', entity_type: 'obligation', entity_id: replacement.id, before_data: null, after_data: { ...replacement, replaces_obligation_id: o.id } as never, reason }, client);
        }
      } else {
        await client.query(`DELETE FROM ${source.table} WHERE id=$1 AND company_id=$2`, [found.source_id, companyId]);
        if (kind === 'custody_funding') {
          await client.query("UPDATE bank_transactions SET reconciliation_status='unmatched',reconciled_by_user_id=NULL,reconciled_at=NULL WHERE id=$1 AND company_id=$2", [source.bankTransactionId, companyId]);
          await client.query('DELETE FROM custody_advances WHERE id=$1 AND company_id=$2', [source.custodyId, companyId]);
        }
      }
      const correction = (await client.query<{ id: string }>(
        `INSERT INTO posted_source_corrections(company_id,source_type,source_id,original_journal_id,reversal_journal_id,obligation_id,document_id,bank_transaction_id,replacement_obligation_id,amount,original_date,reversal_date,reason,snapshot,source_created_at,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [companyId, kind, found.source_id, journalId, reversal.reversal.id, source.obligationId, source.documentId, source.bankTransactionId, replacement?.id ?? null, source.amount, found.accounting_date, reversalDate, reason,
          JSON.stringify(source.snapshot), source.createdAt, actor])).rows[0]!;
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'posted_source.correct', entity_type: kind, entity_id: found.source_id, before_data: source.snapshot as never,
        after_data: { correction_id: correction.id, original_journal_id: journalId, reversal_journal_id: reversal.reversal.id, reversal_date: reversalDate, replacement_obligation_id: replacement?.id ?? null }, reason }, client);
      return { correction_id: correction.id, source_type: kind, reversal_journal_id: reversal.reversal.id, reversal_date: reversalDate, original_date: found.accounting_date, replacement_obligation: replacement };
    });
  }

  private async obligationSource(client: PoolClient, companyId: string, id: string) {
    const o = (await client.query<ObligationRow>('SELECT *,original_amount::text,recognized_on::text,due_on::text FROM obligations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
    if (!o || o.is_cancelled) throw refuse('CORRECTION_ALREADY_DONE', 'This entry was already corrected');
    if (o.source_type === 'invoice') throw refuse('CORRECTION_USE_CREDIT_NOTE', 'A posted invoice is corrected by a credit or debit note');
    if (o.source_type === 'credit_note') throw refuse('CORRECTION_USE_DEBIT_NOTE', 'The credit comes from a posted credit note; correct it with a debit note on the same invoice');
    const pair = (await client.query<{ id: string }>('SELECT id FROM obligations WHERE company_id=$1 AND advance_of_obligation_id=$2 FOR UPDATE', [companyId, id])).rows.map((r) => r.id);
    const open = (await client.query<{ n: string }>(
      `SELECT ((SELECT COUNT(*) FROM obligation_settlements WHERE company_id=$1 AND obligation_id=ANY($2::uuid[]))
             +(SELECT COUNT(*) FROM document_settlements WHERE company_id=$1 AND document_id=$3::uuid)
             +(SELECT COUNT(*) FROM custody_obligation_payments WHERE company_id=$1 AND obligation_id=ANY($2::uuid[]) AND reversed_at IS NULL)
             +(SELECT COUNT(*) FROM personal_payments WHERE company_id=$1 AND obligation_id=ANY($2::uuid[]) AND status<>'rejected')
             +(SELECT COUNT(*) FROM obligation_offsets WHERE company_id=$1 AND reversed_at IS NULL AND (payable_obligation_id=ANY($2::uuid[]) OR receivable_obligation_id=ANY($2::uuid[]))))::text n`,
      [companyId, [id, ...pair], o.document_id])).rows[0]!.n;
    if (Number(open) > 0) throw refuse('CORRECTION_HAS_PAYMENTS', 'Correct or remove the payments of this entry first', { payments: Number(open) });
    // A posted disposal relies on the receivable of its sale; it has its own (unsupported here) reversal.
    if ((await client.query("SELECT 1 FROM asset_disposals d JOIN journal_entries j ON j.company_id=d.company_id AND j.source_type='asset_disposal' AND j.source_id=d.id AND j.status='posted' WHERE d.company_id=$1 AND (d.source_obligation_id=$2 OR d.source_sale_document_id=$3::uuid)", [companyId, id, o.document_id])).rowCount) {
      throw refuse('CORRECTION_HAS_DEPENDENTS', 'A posted asset disposal relies on this entry');
    }
    const notBefore = (await client.query<{ d: string | null }>(
      `SELECT GREATEST((SELECT MAX(reversal_date) FROM posted_source_corrections WHERE company_id=$1 AND obligation_id=ANY($2::uuid[])),(SELECT MAX(reversal_date) FROM custody_obligation_payments WHERE company_id=$1 AND obligation_id=ANY($2::uuid[])),
         (SELECT MAX(reversal_date) FROM obligation_offsets WHERE company_id=$1 AND (payable_obligation_id=ANY($2::uuid[]) OR receivable_obligation_id=ANY($2::uuid[]))))::text d`, [companyId, [id, ...pair]])).rows[0]!.d;
    return { obligation: o, table: null, custodyId: null, notBefore, amount: o.original_amount, obligationId: id, documentId: o.document_id, bankTransactionId: null as string | null, snapshot: o as Record<string, unknown>, createdAt: o.created_at };
  }

  private async rowSource(client: PoolClient, companyId: string, kind: Exclude<CorrectableSource, 'obligation'>, id: string) {
    const table = { obligation_settlement: 'obligation_settlements', document_settlement: 'document_settlements', custody_allocation: 'custody_document_allocations', custody_funding: 'bank_transaction_matches' }[kind];
    const peek = (await client.query<Record<string, string | null>>(`SELECT * FROM ${table} WHERE id=$1 AND company_id=$2`, [id, companyId])).rows[0];
    if (!peek) throw refuse('CORRECTION_ALREADY_DONE', 'This entry was already corrected');
    const custodyId = kind.startsWith('custody') ? peek['custody_id']! : null;
    if (custodyId) {
      const custody = (await client.query<{ status: string }>('SELECT status FROM custody_advances WHERE id=$1 AND company_id=$2 FOR UPDATE', [custodyId, companyId])).rows[0];
      if (custody?.status !== 'open') throw refuse('CORRECTION_CUSTODY_CLOSED', 'Reopen the custody before correcting its entries');
      if (kind === 'custody_funding' && (await client.query(
        `SELECT 1 FROM custody_document_allocations WHERE custody_id=$1 AND company_id=$2 UNION ALL SELECT 1 FROM custody_obligation_payments WHERE custody_id=$1 AND company_id=$2
         UNION ALL SELECT 1 FROM bank_transaction_matches WHERE custody_id=$1 AND company_id=$2 AND match_type='custody_return' LIMIT 1`, [custodyId, companyId])).rowCount) {
        throw refuse('CORRECTION_HAS_DEPENDENTS', 'Remove the documents, payments and returns of this custody first');
      }
    }
    const bankTransactionId = peek['bank_transaction_id'] ?? null;
    if (bankTransactionId) {
      const bank = (await client.query<{ reconciliation_status: string }>('SELECT reconciliation_status FROM bank_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE', [bankTransactionId, companyId])).rows[0];
      if (kind === 'custody_funding' && bank?.reconciliation_status === 'reconciled') throw refuse('CORRECTION_BANK_RECONCILED', 'Reopen the bank reconciliation of this row first');
    }
    const documentId = peek['document_id'] ?? null;
    if (documentId) await client.query('SELECT 1 FROM documents WHERE id=$1 AND company_id=$2 FOR UPDATE', [documentId, companyId]);
    const obligationId = peek['obligation_id'] ?? (kind === 'document_settlement'
      ? (await client.query<{ id: string }>("SELECT id FROM obligations WHERE company_id=$1 AND document_id=$2 AND source_type='document' AND NOT is_cancelled", [companyId, documentId])).rows[0]?.id ?? null : null);
    if (obligationId) await client.query('SELECT 1 FROM obligations WHERE id=$1 AND company_id=$2 FOR UPDATE', [obligationId, companyId]);
    const row = (await client.query<{ row: Record<string, unknown>; created_at: Date; amount: string }>(
      `SELECT to_jsonb(s) "row",${kind === 'custody_funding' ? 's.matched_at' : 's.created_at'} created_at,${kind === 'custody_funding' ? 'ABS((SELECT t.amount FROM bank_transactions t WHERE t.id=s.bank_transaction_id))' : 's.amount'}::text amount FROM ${table} s WHERE s.id=$1 AND s.company_id=$2 FOR UPDATE`, [id, companyId])).rows[0];
    if (!row) throw refuse('CORRECTION_ALREADY_DONE', 'This entry was already corrected');
    return { obligation: null, table, custodyId, notBefore: null, amount: row.amount, obligationId, documentId, bankTransactionId, snapshot: row.row, createdAt: row.created_at };
  }
}
