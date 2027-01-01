import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'crypto';
import { OPERATIONAL_TODAY_SQL } from '../../operational-date';
import { retryOnDeadlock } from '../../shared/deadlock-retry';
import { correctedPostingDate, firstOpenDate } from '../accounting/correction-dates';
import { reverseJournalInTransaction } from '../accounting/journal-reversal';
import { obligationControlAccount } from '../accounting/settlement-control';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { postSourceJournal } from '../fixed-assets/asset-disposal.service';
import { loadValidMappings } from '../invoices/invoice-account-mapping.service';
import { toHalalas } from '../vat/vat-invoice';
import { loadVatSegments, segmentAt } from '../vat/vat-ledger-integrity';
import { ObligationService } from './obligation.router';

/**
 * G-13: money received from a customer (or paid to a supplier) without an invoice, or above it, and the use of such a balance.
 * An advance is a pair of obligations recognised by one posted entry:
 *   customer: Dr receivable / Cr customer advances (liability)    supplier: Dr supplier advances (asset) / Cr payable
 * The bank row settles the first one like any other receipt or payment (it may settle invoices in the same step); the second one is the open balance. The balance is refunded by
 * a bank row, or offset against an invoice or obligation of the same counterparty: Dr the payable account / Cr the receivable account, reversible by a linked entry.
 * No VAT is computed here. In a VAT-registered company the money must not be the price of a supply: that needs a tax invoice, which carries the VAT.
 */
export class CounterpartyBalanceError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>) => new CounterpartyBalanceError(409, code, message, details);
export type AdvanceInput = {
  bankTransactionId: string; counterpartyId: string; amount: string; balanceAccountId: string; controlAccountId: string | null; notConsideration: boolean; allocations: Array<{ oid: string; value: string }>; note: string | null;
};
export type OffsetInput = { payableId: string; receivableId: string; amount: string; date: string; payableAccountId: string | null; receivableAccountId: string | null; note: string | null };

/** An active account that can carry a counterparty balance: right type, not cash, not a VAT account, not a bank ledger account. */
export async function isBalanceAccount(client: Pick<PoolClient, 'query'>, companyId: string, accountId: string, type: 'asset' | 'liability'): Promise<boolean> {
  return Boolean((await client.query(
    `SELECT 1 FROM accounts a WHERE a.id=$1 AND a.company_id=$2 AND a.is_active AND a.account_type=$3 AND a.cash_role='non_cash' AND NOT EXISTS(SELECT 1 FROM vat_accounts v WHERE v.company_id=a.company_id AND v.account_id=a.id)
       AND NOT EXISTS(SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=a.company_id AND b.account_id=a.id)`, [accountId, companyId, type])).rowCount);
}

export class CounterpartyBalanceService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}
  private tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return retryOnDeadlock(async () => {
      const client = await this.db.connect();
      try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
      catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
    });
  }

  async createAdvance(companyId: string, actor: string, input: AdvanceInput) {
    return this.tx(async (client) => {
      // Same lock order as a settlement: the obligations it also pays first, then the bank row.
      if (input.allocations.length) await client.query('SELECT 1 FROM obligations WHERE company_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE', [companyId, input.allocations.map((x) => x.oid)]);
      const bank = (await client.query<{ amount: string; date: string }>('SELECT amount::text,transaction_date::text date FROM bank_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE', [input.bankTransactionId, companyId])).rows[0];
      const party = (await client.query<{ name: string; type: string; is_active: boolean }>('SELECT name,type,is_active FROM counterparties WHERE id=$1 AND company_id=$2', [input.counterpartyId, companyId])).rows[0];
      if (!bank || !party) throw new CounterpartyBalanceError(404, 'ADVANCE_NOT_FOUND', 'Not found');
      const customer = toHalalas(bank.amount) > 0n;
      if (!party.is_active || party.type === (customer ? 'supplier' : 'customer')) throw refuse('ADVANCE_COUNTERPARTY_INVALID', customer ? 'Money received in advance belongs to a customer' : 'Money paid in advance belongs to a supplier');
      const date = (await correctedPostingDate(client, companyId, input.bankTransactionId, bank.date)) ?? bank.date;
      if (customer && !input.notConsideration && segmentAt(await loadVatSegments(client, companyId), date)) {
        throw refuse('ADVANCE_NEEDS_TAX_INVOICE', 'Money received for a supply needs a tax invoice, which carries its VAT. Register it as a balance only when it is an over-payment or a refundable amount');
      }
      const key = customer ? 'receivable' : 'payable';
      const control = input.controlAccountId ?? (await loadValidMappings(client, companyId))[key];
      if (!control) throw refuse('ADVANCE_CONTROL_ACCOUNT_MISSING', `Choose the ${key} account`, { key });
      if (control === input.balanceAccountId || !(await isBalanceAccount(client, companyId, control, customer ? 'asset' : 'liability')) || !(await isBalanceAccount(client, companyId, input.balanceAccountId, customer ? 'liability' : 'asset'))) {
        throw new CounterpartyBalanceError(400, 'ADVANCE_ACCOUNT_INVALID', customer ? 'Customer advances need a liability account, and the receivable an asset account' : 'Supplier advances need an asset account, and the payable a liability account');
      }
      const insert = async (direction: string, of: string | null) => (await client.query<{ id: string }>(
        `INSERT INTO obligations(company_id,direction,counterparty_id,original_amount,recognized_on,verification_status,source_type,source_note,created_by_user_id,advance_of_obligation_id)
         VALUES($1,$2,$3,$4,$5,'confirmed','advance',$6,$7,$8) RETURNING id`, [companyId, direction, input.counterpartyId, input.amount, date, input.note, actor, of])).rows[0]!.id;
      const cashSide = await insert(customer ? 'receivable' : 'payable', null), balance = await insert(customer ? 'payable' : 'receivable', cashSide), value = toHalalas(input.amount);
      const [debit, credit] = customer ? [control, input.balanceAccountId] : [input.balanceAccountId, control];
      const journal = await postSourceJournal(client, companyId, actor, { date, description: `${customer ? 'Customer' : 'Supplier'} advance: ${party.name}`, reference: `ADV ${cashSide.slice(0, 8)}`, sourceType: 'obligation', sourceId: cashSide,
        lines: [{ account_id: debit, debit: value, credit: 0n, memo: 'obligation' }, { account_id: credit, debit: 0n, credit: value, memo: 'obligation' }] });
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'obligation.advance.create', entity_type: 'obligation', entity_id: balance, before_data: null,
        after_data: { counterparty_id: input.counterpartyId, amount: input.amount, date, bank_transaction_id: input.bankTransactionId, cash_obligation_id: cashSide, journal_entry_id: journal.id, balance_account_id: input.balanceAccountId, control_account_id: control,
          stated_not_consideration: customer ? input.notConsideration : null, note: input.note } }, client);
      const settlements = await new ObligationService(this.db).settleInTransaction(client, companyId, actor, input.bankTransactionId, [...input.allocations, { oid: cashSide, value: input.amount }], input.note);
      return { balance_obligation_id: balance, cash_obligation_id: cashSide, journal_entry_id: journal.id, date, settlements };
    });
  }

  async offsets(companyId: string) {
    return { offsets: (await this.db.query(
      `SELECT f.id,f.payable_obligation_id,f.receivable_obligation_id,f.amount::text,f.offset_date::text,f.note,f.reversal_date::text,f.reversal_reason,f.created_at,c.name counterparty_name,j.id journal_entry_id
         FROM obligation_offsets f JOIN obligations o ON o.id=f.payable_obligation_id AND o.company_id=f.company_id JOIN counterparties c ON c.id=o.counterparty_id AND c.company_id=o.company_id
         LEFT JOIN journal_entries j ON j.company_id=f.company_id AND j.source_type='obligation_offset' AND j.source_id=f.id WHERE f.company_id=$1 ORDER BY f.offset_date DESC,f.created_at DESC`, [companyId])).rows };
  }

  async createOffset(companyId: string, actor: string, input: OffsetInput) {
    return this.tx(async (client) => {
      const today = (await client.query<{ today: string }>(`SELECT ${OPERATIONAL_TODAY_SQL}::text today`)).rows[0]!.today;
      const rows = (await client.query<{ id: string; direction: string; counterparty_id: string; source_type: string; is_cancelled: boolean; verification_status: string; from: string; pair: string | null }>(
        'SELECT id,direction,counterparty_id,source_type,is_cancelled,verification_status,recognized_on::text "from",advance_of_obligation_id pair FROM obligations WHERE company_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE', [companyId, [input.payableId, input.receivableId]])).rows;
      const p = rows.find((x) => x.id === input.payableId), r = rows.find((x) => x.id === input.receivableId);
      if (!p || !r) throw new CounterpartyBalanceError(404, 'OFFSET_NOT_FOUND', 'Not found');
      const credit = (x: typeof p) => ['advance', 'credit_note'].includes(x.source_type);
      if (p.direction !== 'payable' || r.direction !== 'receivable' || p.counterparty_id !== r.counterparty_id || p.is_cancelled || r.is_cancelled || p.verification_status !== 'confirmed' || r.verification_status !== 'confirmed'
        || p.pair === r.id || r.pair === p.id || !(credit(p) || credit(r))) throw refuse('OFFSET_NOT_ELIGIBLE', 'An offset joins an advance or credit with an open balance of the same counterparty');
      if (input.date < p.from || input.date < r.from || input.date > today) throw new CounterpartyBalanceError(400, 'OFFSET_DATE_INVALID', 'The offset date lies between the dates of both balances and today');
      const open = (await client.query<{ p: string; r: string; ok: boolean }>(
        `SELECT p::numeric(18,2)::text p,r::numeric(18,2)::text r,$4::numeric<=LEAST(p,r) ok FROM (SELECT obligation_outstanding($1,$3) p,obligation_outstanding($2,$3) r) x`, [p.id, r.id, companyId, input.amount])).rows[0]!;
      if (!open.ok) throw refuse('OFFSET_EXCEEDS_BALANCE', 'The offset exceeds an open balance', { payable_outstanding: open.p, receivable_outstanding: open.r });
      // Locks the accounts' use in a fixed order; a balance spread over several accounts needs the accountant's choice.
      const debit = await obligationControlAccount(client, companyId, p.id, input.amount, input.payableAccountId), creditAccount = await obligationControlAccount(client, companyId, r.id, input.amount, input.receivableAccountId);
      const id = randomUUID(), value = toHalalas(input.amount);
      await client.query('INSERT INTO obligation_offsets(id,company_id,payable_obligation_id,receivable_obligation_id,amount,offset_date,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [id, companyId, p.id, r.id, input.amount, input.date, input.note, actor]);
      const journal = await postSourceJournal(client, companyId, actor, { date: input.date, description: 'Offset of a counterparty balance', reference: `OFF ${id.slice(0, 8)}`, sourceType: 'obligation_offset', sourceId: id,
        lines: [{ account_id: debit, debit: value, credit: 0n }, { account_id: creditAccount, debit: 0n, credit: value }] }, { obligationOffsetId: id });
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'obligation.offset.create', entity_type: 'obligation_offset', entity_id: id, before_data: { payable_outstanding: open.p, receivable_outstanding: open.r },
        after_data: { payable_obligation_id: p.id, receivable_obligation_id: r.id, amount: input.amount, offset_date: input.date, journal_entry_id: journal.id, note: input.note } }, client);
      return { id, journal_entry_id: journal.id };
    });
  }

  async reverseOffset(companyId: string, actor: string, id: string, reason: string) {
    return this.tx(async (client) => {
      const peek = (await client.query<{ p: string; r: string }>('SELECT payable_obligation_id p,receivable_obligation_id r FROM obligation_offsets WHERE id=$1 AND company_id=$2', [id, companyId])).rows[0];
      if (!peek) throw new CounterpartyBalanceError(404, 'OFFSET_NOT_FOUND', 'Not found');
      await client.query('SELECT 1 FROM obligations WHERE company_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE', [companyId, [peek.p, peek.r]]);
      const offset = (await client.query<{ date: string; reversed: boolean; amount: string; journal: string }>(
        `SELECT f.offset_date::text date,f.reversed_at IS NOT NULL reversed,f.amount::text,(SELECT j.id FROM journal_entries j WHERE j.company_id=f.company_id AND j.source_type='obligation_offset' AND j.source_id=f.id) journal
           FROM obligation_offsets f WHERE f.id=$1 AND f.company_id=$2 FOR UPDATE`, [id, companyId])).rows[0]!;
      if (offset.reversed) throw refuse('OFFSET_ALREADY_REVERSED', 'This offset was already reversed');
      const date = await firstOpenDate(client, companyId, offset.date);
      if (!date) throw refuse('CORRECTION_NO_OPEN_DATE', 'No open period up to today can take the reversal');
      const reversal = (await reverseJournalInTransaction(client, companyId, actor, offset.journal, { accountingDate: date, reason }, 'obligation_offset')).reversal;
      await client.query('UPDATE obligation_offsets SET reversed_at=NOW(),reversed_by=$3,reversal_date=$4,reversal_journal_id=$5,reversal_reason=$6 WHERE id=$1 AND company_id=$2', [id, companyId, actor, date, reversal.id, reason]);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'obligation.offset.reverse', entity_type: 'obligation_offset', entity_id: id, before_data: { amount: offset.amount, offset_date: offset.date },
        after_data: { reversal_journal_id: reversal.id, reversal_date: date }, reason }, client);
      return { id, reversal_journal_id: reversal.id, reversal_date: date };
    });
  }
}
