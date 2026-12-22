/**
 * Advisory classification of bank transactions for one obligation settlement. The server remains the only authority
 * (direction, matching, reconciliation, period locks, single use, overpayment); this only explains why a row is not offered.
 */
export type SettlementBankTransaction = { id: string; transaction_date: string; description: string | null; bank_reference: string | null; amount: string; reconciliation_status: string };
export type IneligibleReason = 'alreadySettled' | 'notUnmatched' | 'wrongDirection' | 'exceedsOutstanding';
/** A transaction bigger than this obligation (or already partly used by the same party) that can be spread over several obligations. */
export type SharedTransaction = { transaction: SettlementBankTransaction; available: string };
export type ClassifiedTransactions = { eligible: SettlementBankTransaction[]; shared: SharedTransaction[]; ineligible: Array<{ transaction: SettlementBankTransaction; reason: IneligibleReason }> };

export const toCents = (value: string): bigint => {
  const match = /^(-?)(\d+)(?:\.(\d{1,2})\d*)?$/.exec(value.trim());
  if (!match) return 0n;
  const amount = BigInt(match[2]!) * 100n + BigInt((match[3] ?? '').padEnd(2, '0') || '0');
  return match[1] ? -amount : amount;
};

export const fromCents = (value: bigint): string => {
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
};

/** Open balance of the party's other obligations in the same direction, and what those obligations already took from each transaction. */
export type SettlementSharing = { othersRemaining: string; allocatedByParty: ReadonlyMap<string, string> };

type ShareableObligation = { id: string; counterparty_id: string; direction: string; source_type: string; is_cancelled: boolean; remaining_amount: string; settlement_history: ReadonlyArray<{ bank_transaction_id: string; amount: string }> };

/** Other open obligations that one bank payment may cover together with `target`: same party, same direction, not document-sourced. */
export function settlementSiblings<T extends ShareableObligation>(target: ShareableObligation, all: ReadonlyArray<T>): T[] {
  return all.filter((o) => o.id !== target.id && o.counterparty_id === target.counterparty_id && o.direction === target.direction && o.source_type !== 'document' && !o.is_cancelled && toCents(o.remaining_amount) > 0n);
}

export function settlementSharing(target: ShareableObligation, all: ReadonlyArray<ShareableObligation>): SettlementSharing {
  const allocated = new Map<string, bigint>(), foreign = new Set<string>();
  for (const o of all) for (const s of o.settlement_history) {
    if (o.source_type === 'document' || o.counterparty_id !== target.counterparty_id || o.direction !== target.direction) foreign.add(s.bank_transaction_id);
    else allocated.set(s.bank_transaction_id, (allocated.get(s.bank_transaction_id) ?? 0n) + toCents(s.amount));
  }
  return {
    othersRemaining: fromCents(settlementSiblings(target, all).reduce((sum, o) => sum + toCents(o.remaining_amount), 0n)),
    allocatedByParty: new Map([...allocated].filter(([id]) => !foreign.has(id)).map(([id, value]) => [id, fromCents(value)])),
  };
}

export function classifyBankTransactions(
  transactions: ReadonlyArray<SettlementBankTransaction>,
  context: { direction: 'receivable' | 'payable'; remainingAmount: string; usedTransactionIds: ReadonlySet<string>; sharing?: SettlementSharing },
): ClassifiedTransactions {
  const remaining = toCents(context.remainingAmount);
  const result: ClassifiedTransactions = { eligible: [], shared: [], ineligible: [] };
  for (const transaction of transactions) {
    const cents = toCents(transaction.amount);
    let reason: IneligibleReason | null = null;
    if (context.usedTransactionIds.has(transaction.id)) reason = 'alreadySettled';
    else if (transaction.reconciliation_status !== 'unmatched') reason = 'notUnmatched';
    else if (context.direction === 'receivable' ? cents <= 0n : cents >= 0n) reason = 'wrongDirection';
    else if ((cents < 0n ? -cents : cents) > remaining) reason = 'exceedsOutstanding';
    if (context.sharing && (reason === 'exceedsOutstanding' || reason === 'alreadySettled')) {
      const allocated = context.sharing.allocatedByParty.get(transaction.id);
      const available = (cents < 0n ? -cents : cents) - toCents(allocated ?? '0');
      const open = transaction.reconciliation_status === 'unmatched' && (context.direction === 'receivable' ? cents > 0n : cents < 0n);
      if (open && (reason === 'exceedsOutstanding' || allocated !== undefined) && available > 0n && available <= remaining + toCents(context.sharing.othersRemaining)) {
        result.shared.push({ transaction, available: fromCents(available) });
        continue;
      }
    }
    if (reason) result.ineligible.push({ transaction, reason });
    else result.eligible.push(transaction);
  }
  return result;
}

const SAFE_RETURN_KEY = /^(salesInv|purchaseInv)(Q|Status|Party|From|To|Page)$/;

/** Only the invoice workspace's own filter parameters survive a round trip; anything else in the URL is dropped. */
export function sanitizeReturnQuery(raw: string | null, page: 'sales' | 'purchases'): Record<string, string> {
  if (!raw || raw.length > 600) return {};
  const prefix = page === 'sales' ? 'salesInv' : 'purchaseInv';
  const result: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (SAFE_RETURN_KEY.test(key) && key.startsWith(prefix) && value.length <= 100) result[key] = value;
  }
  return result;
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
