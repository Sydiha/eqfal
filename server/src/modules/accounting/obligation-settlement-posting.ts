import { PoolClient } from 'pg';
import { loadValidMappings } from '../invoices/invoice-account-mapping.service';
import { resolveBankLedgerAccount } from './personal-payment-posting';
import { fromCents, toCents } from '../banking/bank-reconciliation-core';

/**
 * Accounting contract of an invoice-backed obligation settlement (supplier payment, customer receipt, government payment).
 *   payable (purchase invoice)    : Dr payable account  / Cr linked bank ledger account
 *   receivable (sales invoice)    : Dr linked bank ledger account / Cr receivable account
 * The invoice's own expense / revenue / VAT lines are recognised once, by the invoice journal; this journal only moves the control account against cash.
 * Nothing here guesses: a missing mapping, an ambiguous recognition journal, an adjusted invoice or an unlinked bank account blocks the preparation.
 */
export const SETTLEMENT_JOURNAL_ERROR_CODES = [
  'SETTLEMENT_JOURNAL_NOT_FOUND',
  'SETTLEMENT_JOURNAL_SOURCE_UNSUPPORTED',
  'SETTLEMENT_JOURNAL_OBLIGATION_NOT_ELIGIBLE',
  'SETTLEMENT_JOURNAL_ADJUSTMENTS_EXIST',
  'SETTLEMENT_JOURNAL_MAPPING_MISSING',
  'SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS',
  'SETTLEMENT_JOURNAL_BANK_MISMATCH',
  'SETTLEMENT_JOURNAL_BANK_UNLINKED',
  'SETTLEMENT_JOURNAL_LINES_MISMATCH',
  'SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED',
  'SETTLEMENT_JOURNAL_ALLOCATION_EXCEEDS_BALANCE',
  'SETTLEMENT_JOURNAL_ALLOCATION_TOTAL_MISMATCH',
  'SETTLEMENT_JOURNAL_CONTROL_ACCOUNT',
] as const;
export type SettlementJournalErrorCode = (typeof SETTLEMENT_JOURNAL_ERROR_CODES)[number];

export class SettlementJournalBlockedError extends Error {
  constructor(readonly code: SettlementJournalErrorCode, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export type SettlementJournalPlan = {
  settlementId: string;
  obligationId: string;
  accountingDate: string;
  amount: string;
  direction: 'receivable' | 'payable';
  bankAccountId: string;
  bankLedgerAccountId: string;
  controlAccountId: string;
  debitAccountId: string;
  creditAccountId: string;
  /** The exact journal this settlement must carry (two lines for the simple workflow; one control line per reviewed allocation otherwise). */
  lines: Array<{ account_id: string; debit: string; credit: string }>;
  allocations?: Array<{ account_id: string; amount: string }>;
  description: string;
  /** 'recognition' = read from the posted recognition journal; 'review' = accountant-reviewed choice among the journal's own control-side accounts (audited). */
  controlBasis: 'recognition' | 'review' | 'mapping';
};

/** Obligations recognised on accounts the accountant chose: the control account is read from their posted entry. The balance of an advance is recognised by the entry of its pair. */
const EXACT_SOURCES: ReadonlySet<string> = new Set(['manual', 'advance', 'credit_note']);

type Row = {
  amount: string; obligation_id: string; source_type: string; invoice_id: string | null; direction: 'receivable' | 'payable'; verification_status: string;
  is_cancelled: boolean; original_amount: string; bank_account_id: string; bank_amount: string; bank_allocated?: string | null; transaction_date: string; counterparty: string; reference: string | null;
};

/** Resolves the one journal an eligible settlement may carry, or throws SettlementJournalBlockedError. lock=true share-locks the rows it relies on. */
export async function planObligationSettlementJournal(client: Pick<PoolClient, 'query'>, companyId: string, settlementId: string, lock: boolean, review?: ControlAllocationInput[], boundJournalId?: string): Promise<SettlementJournalPlan> {
  const row = (await client.query<Row>(
    `SELECT s.amount::text, s.obligation_id, o.source_type, o.invoice_id, o.direction, o.verification_status, o.is_cancelled, o.original_amount::text,
            (SELECT SUM(x.amount)::text FROM obligation_settlements x WHERE x.bank_transaction_id=t.id AND x.company_id=t.company_id) bank_allocated,
            t.bank_account_id, t.amount::text bank_amount, COALESCE(s.posting_date,t.transaction_date)::text transaction_date, c.name counterparty, t.bank_reference reference
       FROM obligation_settlements s
       JOIN obligations o ON o.id=s.obligation_id AND o.company_id=s.company_id
       JOIN counterparties c ON c.id=o.counterparty_id AND c.company_id=o.company_id
       JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id
      WHERE s.id=$1 AND s.company_id=$2${lock ? ' FOR SHARE OF s, o' : ''}`, [settlementId, companyId])).rows[0];
  if (!row) throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_NOT_FOUND', 'Settlement not found');
  const manual = EXACT_SOURCES.has(row.source_type);
  if (!manual && (row.source_type !== 'invoice' || !row.invoice_id)) {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_SOURCE_UNSUPPORTED', 'Only settlements of invoice obligations can be prefilled; prepare this journal manually');
  }
  if (row.is_cancelled || row.verification_status !== 'confirmed') {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_OBLIGATION_NOT_ELIGIBLE', 'The obligation is cancelled or not confirmed');
  }
  if (!manual) {
    const adjustments = (await client.query<{ n: string }>(
      "SELECT COUNT(*)::text n FROM invoice_adjustments WHERE company_id=$1 AND original_invoice_id=$2 AND status<>'cancelled'", [companyId, row.invoice_id])).rows[0]!.n;
    if (Number(adjustments) > 0) {
      throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_ADJUSTMENTS_EXIST', 'The invoice has credit/debit notes; prepare this settlement journal manually');
    }
  }

  const bankCents = toCents(row.bank_amount);
  const absBank = bankCents < 0n ? -bankCents : bankCents;
  const directionOk = row.direction === 'payable' ? bankCents < 0n : bankCents > 0n;
  // One bank transaction may settle several obligations (migration 147); its settlements together must explain it completely.
  if (!directionOk || absBank !== toCents(row.bank_allocated ?? row.amount)) {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_BANK_MISMATCH', 'The bank transaction direction or amount does not match the settlement');
  }

  let control: string;
  let controlBasis: SettlementJournalPlan['controlBasis'] = 'mapping';
  let allocations: Array<{ account_id: string; amount: string }> | undefined;
  if (manual) {
    // Manual / government obligation: no mapping is guessed. The control account is the one the accountant chose and POSTED in the recognition journal.
    const resolved = await resolveManualControlAccount(client, companyId, row.obligation_id, settlementId, row.direction, row.original_amount, row.amount, review, boundJournalId);
    control = resolved.account; controlBasis = resolved.basis; allocations = resolved.allocations;
  } else {
    const key = row.direction === 'payable' ? 'payable' : 'receivable';
    const mapped = (await loadValidMappings(client as PoolClient, companyId))[key];
    if (!mapped) {
      throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_MAPPING_MISSING', `The ${key} account mapping is missing or invalid`, { missing_key: key });
    }
    // The control account must be the one the posted invoice journal actually used (a mapping changed after approval makes the treatment ambiguous).
    const recognised = (await client.query<{ n: string }>(
      `SELECT COUNT(*)::text n FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
        WHERE j.company_id=$1 AND j.source_type='obligation' AND j.source_id=$2 AND j.status='posted' AND l.account_id=$3
          AND ${row.direction === 'payable' ? 'l.credit' : 'l.debit'}=$4::numeric AND ${row.direction === 'payable' ? 'l.debit' : 'l.credit'}=0`,
      [companyId, row.obligation_id, mapped, row.original_amount])).rows[0]!.n;
    if (Number(recognised) !== 1) {
      throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS', 'The posted invoice journal does not carry exactly one line on the mapped control account');
    }
    control = mapped;
    controlBasis = 'recognition';
  }

  const bankLedger = await resolveBankLedgerAccount(client, companyId, row.bank_account_id, row.transaction_date, lock);
  if (!bankLedger) {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_BANK_UNLINKED', 'The bank account is not linked to an active bank ledger account on the transaction date');
  }
  const payable = row.direction === 'payable';
  const controlLines = (allocations ?? [{ account_id: control, amount: row.amount }]).map((x) => ({ account_id: x.account_id, debit: payable ? x.amount : '0.00', credit: payable ? '0.00' : x.amount }));
  const bankLine = { account_id: bankLedger, debit: payable ? '0.00' : row.amount, credit: payable ? row.amount : '0.00' };
  return {
    settlementId, obligationId: row.obligation_id, accountingDate: row.transaction_date, amount: row.amount, direction: row.direction,
    bankAccountId: row.bank_account_id, bankLedgerAccountId: bankLedger, controlAccountId: control,
    debitAccountId: payable ? control : bankLedger, creditAccountId: payable ? bankLedger : control,
    lines: payable ? [...controlLines, bankLine] : [bankLine, ...controlLines], allocations,
    description: `Obligation settlement: ${row.counterparty}`, controlBasis,
  };
}

/** Audited accountant review (allocation of one settlement across several control accounts), bound to the specific draft journal. */
export const CONTROL_REVIEW_AUDIT = { action: 'obligation_settlement.control_review', entity_type: 'obligation_settlement' } as const;
export type ControlAllocationInput = { control_account_id: string; amount: string };

/**
 * Manual / government obligation: the control (liability or receivable) account(s) are read from the obligation's own POSTED recognition journal, never guessed.
 * The journal may have any number of lines (legacy): per account, the net on the control side (credit-debit for a payable, debit-credit for a receivable) is
 * aggregated over liability (payable) / asset (receivable) accounts only. Exactly one such account carrying the full amount is reliable (simple workflow).
 * Otherwise the case is genuinely ambiguous and only an audited accountant allocation can settle it: the settlement amount is split exactly across those
 * accounts, each bounded by its recognised balance minus every previously POSTED settlement allocation. The review is bound to one draft journal
 * (`journal_entry_id`), is re-read and revalidated at posting, and is serialised per obligation so concurrent postings cannot over-allocate an account.
 */
async function resolveManualControlAccount(
  client: Pick<PoolClient, 'query'>, companyId: string, obligationId: string, settlementId: string, direction: 'receivable' | 'payable', originalAmount: string,
  settlementAmount: string, review?: ControlAllocationInput[], boundJournalId?: string,
): Promise<{ account: string; basis: 'recognition' | 'review'; allocations?: Array<{ account_id: string; amount: string }> }> {
  const posted = (await client.query<{ n: string }>(
    "SELECT COUNT(*)::text n FROM journal_entries WHERE company_id=$1 AND source_type='obligation' AND source_id=(SELECT COALESCE(q.advance_of_obligation_id,q.id) FROM obligations q WHERE q.id=$2) AND status='posted'", [companyId, obligationId])).rows[0]!.n;
  if (Number(posted) === 0) {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED', 'The obligation recognition journal is not posted yet');
  }
  const payable = direction === 'payable';
  const net = payable ? 'l.credit-l.debit' : 'l.debit-l.credit';
  const rows = (await client.query<{ account_id: string; net: string; account_type: string; full: boolean }>(
    `SELECT l.account_id, SUM(${net})::text net, a.account_type, SUM(${net})=$3::numeric full
       FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
       JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
      WHERE j.company_id=$1 AND j.source_type='obligation' AND j.source_id=(SELECT COALESCE(q.advance_of_obligation_id,q.id) FROM obligations q WHERE q.id=$2) AND j.status='posted'
      GROUP BY l.account_id, a.account_type
     HAVING SUM(${net})>0`, [companyId, obligationId, originalAmount])).rows;
  // Candidates are restricted to the correct control type: liability for a payable, asset for a receivable.
  const typed = rows.filter((c) => c.account_type === (payable ? 'liability' : 'asset'));
  if (typed.length === 1 && rows.length === 1 && typed[0]!.full) return { account: typed[0]!.account_id, basis: 'recognition' };

  // Genuinely ambiguous. Serialise per obligation, then work out each candidate's remaining recognised balance (previous POSTED settlements deducted).
  await client.query("SELECT pg_advisory_xact_lock(hashtext('obligation-control-allocation:'||$1::text))", [obligationId]);
  const settledRows = typed.length === 0 ? [] : (await client.query<{ account_id: string; settled: string }>(
    `SELECT l.account_id, SUM(${payable ? 'l.debit-l.credit' : 'l.credit-l.debit'})::text settled
       FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
      WHERE j.company_id=$1 AND j.source_type IN ('obligation_settlement','obligation_offset') AND j.status='posted' AND l.account_id = ANY($4::uuid[])
        AND j.source_id IN (SELECT id FROM obligation_settlements WHERE company_id=$1 AND obligation_id=$2 AND id<>$3
                              UNION ALL SELECT id FROM obligation_offsets WHERE company_id=$1 AND reversed_at IS NULL AND (payable_obligation_id=$2 OR receivable_obligation_id=$2))
      GROUP BY l.account_id`, [companyId, obligationId, settlementId, typed.map((c) => c.account_id)])).rows;
  const settled = new Map(settledRows.map((r) => [r.account_id, toCents(r.settled)]));
  const remaining = new Map(typed.map((c) => [c.account_id, toCents(c.net) - (settled.get(c.account_id) ?? 0n)]));
  const details = { candidates: typed.map((c) => ({ account_id: c.account_id, net: c.net, remaining: fromCents(remaining.get(c.account_id)!) })) };

  let allocations: ControlAllocationInput[] | undefined = review;
  if (!allocations && boundJournalId) {
    const stored = (await client.query<{ allocations: ControlAllocationInput[] | null }>(
      `SELECT after_data->'allocations' allocations FROM audit_log WHERE company_id=$1 AND entity_type=$2 AND entity_id=$3 AND action=$4 AND after_data->>'journal_entry_id'=$5::text
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [companyId, CONTROL_REVIEW_AUDIT.entity_type, settlementId, CONTROL_REVIEW_AUDIT.action, boundJournalId])).rows[0];
    allocations = stored?.allocations ?? undefined;
  }
  const blocked = (message: string) => new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS', message, details);
  if (!allocations?.length) throw blocked('The posted recognition journal does not establish a single liability/receivable control account; an accountant allocation is required');

  const seen = new Set<string>();
  let total = 0n;
  const normalised: Array<{ account_id: string; amount: string }> = [];
  for (const a of allocations) {
    const cents = toCents(a.amount);
    if (cents <= 0n || seen.has(a.control_account_id) || !remaining.has(a.control_account_id)) throw blocked('An allocation uses an account that is not a control account of the recognition journal, repeats an account, or is not positive');
    if (cents > remaining.get(a.control_account_id)!) throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_ALLOCATION_EXCEEDS_BALANCE', 'An allocation exceeds the remaining recognised balance of its account', { ...details, account_id: a.control_account_id });
    seen.add(a.control_account_id);
    total += cents;
    normalised.push({ account_id: a.control_account_id, amount: fromCents(cents) });
  }
  if (total !== toCents(settlementAmount)) throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_ALLOCATION_TOTAL_MISMATCH', 'Allocations must equal the settlement amount exactly', details);
  return { account: normalised[0]!.account_id, basis: 'review', allocations: normalised };
}

/** The only blocks that leave a controlled MANUAL exception at posting: no approved treatment exists for them, so a reviewed manual journal (bank-line rule still enforced) is the only way. */
// SOURCE_UNSUPPORTED only occurs for sources outside invoice/manual; ADJUSTMENTS_EXIST is invoice-only (legacy correction path).
const MANUAL_EXCEPTION_CODES: ReadonlySet<SettlementJournalErrorCode> = new Set(['SETTLEMENT_JOURNAL_SOURCE_UNSUPPORTED', 'SETTLEMENT_JOURNAL_ADJUSTMENTS_EXIST']);

/**
 * Posting-time contract. An invoice-backed settlement journal must be exactly the two-line entry of its plan. It can never bypass that because a
 * mapping changed, the recognition became ambiguous, the bank link disappeared or the bank row no longer matches: those reject the posting with the
 * plan's own code. The manual exception is explicit and narrow: a non-invoice obligation (manual/opening/document sourced) or an invoice with credit/debit
 * notes, which have no exact prepared plan; the caller still enforces the bank-line rule and the recognised control account (settlement-control.ts) for them.
 * Returns 'exact' or 'manual_exception'; throws SettlementJournalBlockedError otherwise.
 */
export async function verifyObligationSettlementJournal(client: PoolClient, companyId: string, journalId: string, settlementId: string): Promise<'exact' | 'manual_exception'> {
  // Invoice and manual/government obligations are held to the exact plan at posting (no manual exception; bank fees are a separate journal).
  // Other sources (opening balance, ...) keep the legacy controlled manual exception.
  const src = (await client.query<{ source_type: string }>(
    'SELECT o.source_type FROM obligation_settlements s JOIN obligations o ON o.id=s.obligation_id AND o.company_id=s.company_id WHERE s.id=$1 AND s.company_id=$2', [settlementId, companyId])).rows[0];
  if (!src) throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_NOT_FOUND', 'Settlement not found');
  if (src.source_type !== 'invoice' && !EXACT_SOURCES.has(src.source_type)) return 'manual_exception';
  let plan: SettlementJournalPlan;
  try { plan = await planObligationSettlementJournal(client, companyId, settlementId, true, undefined, journalId); }
  catch (error) {
    if (error instanceof SettlementJournalBlockedError && MANUAL_EXCEPTION_CODES.has(error.code)) return 'manual_exception';
    throw error;
  }
  const actual = (await client.query<{ account_id: string; debit: string; credit: string }>(
    'SELECT account_id, debit::text, credit::text FROM journal_lines WHERE journal_entry_id=$1 AND company_id=$2', [journalId, companyId])).rows;
  const key = (l: { account_id: string; debit: string; credit: string }) => `${l.account_id}|${toCents(l.debit)}|${toCents(l.credit)}`;
  const want = plan.lines.map(key).sort();
  const have = actual.map(key).sort();
  if (want.length !== have.length || want.some((k, i) => k !== have[i])) {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_LINES_MISMATCH', 'Obligation settlement journal must debit the payable (or the bank for a receipt) and credit the bank (or the receivable) of the settled invoice obligation');
  }
  return 'exact';
}
