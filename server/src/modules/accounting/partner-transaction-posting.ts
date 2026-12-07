import { PoolClient } from 'pg';

/**
 * Accounting contract of in-year partner transactions (Owner policy 2026-10-18). Pure rules plus two mapping/journal checks, shared by
 * the partner-transaction service (which prepares the journal) and the canonical journal-posting contract (which refuses any other shape).
 *
 * Every transaction is a two-line journal between the partner-side account and the company's cash/bank account:
 *   capital_contribution / current_deposit / loan_received  : Dr cash-or-bank, Cr partner account
 *   current_withdrawal / loan_repayment                     : Dr partner account, Cr cash-or-bank
 * (Types and sides are defined in TYPE_SIDES below.) An ordinary withdrawal always hits the partner's individual CURRENT account; capital reduction and distributions are separate workflows.
 */
export const PARTNER_TRANSACTION_TYPES = [
  'capital_contribution', 'current_deposit', 'current_withdrawal', 'loan_received', 'loan_repayment',
  // Migration 139 (Owner policy 2026-12-07): capital reduction and dividends are separate, reference-backed, accountant-posted operations.
  'capital_reduction', 'dividend_declaration', 'dividend_payment',
] as const;
export type PartnerTransactionType = (typeof PARTNER_TRANSACTION_TYPES)[number];
export const PARTNER_MAPPING_KEYS = ['capital', 'current', 'loan', 'distribution', 'dividend_payable'] as const;
export type PartnerMappingKey = (typeof PARTNER_MAPPING_KEYS)[number];
/** Types that need a supporting reference or document before they can even be drafted (capital and dividend operations). */
export const REFERENCE_REQUIRED_TYPES: readonly PartnerTransactionType[] = ['capital_reduction', 'dividend_declaration', 'dividend_payment'];
/** A declaration moves no cash: it is the only type with channel 'none'. */
export const isNoCashType = (type: PartnerTransactionType): boolean => type === 'dividend_declaration';

/** Account types each mapping accepts. 'current' accepts equity or liability: the accountant's own classification is respected, not decided here. */
export const PARTNER_MAPPING_ACCOUNT_TYPES: Record<PartnerMappingKey | 'cash', readonly string[]> = {
  capital: ['equity'], current: ['equity', 'liability'], loan: ['liability'], cash: ['asset'],
  distribution: ['equity'], dividend_payable: ['liability'],
};

export const isPartnerTransactionType = (v: unknown): v is PartnerTransactionType => typeof v === 'string' && (PARTNER_TRANSACTION_TYPES as readonly string[]).includes(v);
export const isPartnerMappingKey = (v: unknown): v is PartnerMappingKey => typeof v === 'string' && (PARTNER_MAPPING_KEYS as readonly string[]).includes(v);

type Side = PartnerMappingKey | 'cash';
/**
 * The accounting contract per type (never inferred from a classification): which mapped account is debited and which is credited.
 *   capital_reduction    : Dr capital,          Cr cash/bank
 *   dividend_declaration : Dr distribution,     Cr dividend payable   (no cash; the distribution account is the accountant's choice, no reserve or profit is assumed)
 *   dividend_payment     : Dr dividend payable, Cr cash/bank
 */
const TYPE_SIDES: Record<PartnerTransactionType, { debit: Side; credit: Side }> = {
  capital_contribution: { debit: 'cash', credit: 'capital' }, current_deposit: { debit: 'cash', credit: 'current' }, loan_received: { debit: 'cash', credit: 'loan' },
  current_withdrawal: { debit: 'current', credit: 'cash' }, loan_repayment: { debit: 'loan', credit: 'cash' },
  capital_reduction: { debit: 'capital', credit: 'cash' }, dividend_declaration: { debit: 'distribution', credit: 'dividend_payable' }, dividend_payment: { debit: 'dividend_payable', credit: 'cash' },
};
/** The mapping keys a type needs, in debit, credit order (cash excluded). */
export const requiredMappingKeys = (type: PartnerTransactionType): PartnerMappingKey[] =>
  [TYPE_SIDES[type].debit, TYPE_SIDES[type].credit].filter((k): k is PartnerMappingKey => k !== 'cash');
/** True when money flows from the partner to the company (bank credit); declarations move no cash and are never "inflow". */
export const inflow = (type: PartnerTransactionType): boolean => TYPE_SIDES[type].debit === 'cash';

/** The partner-side mapping key of a cash-moving type (kept for callers and contract tests; a declaration has two partner-side keys and returns its debit key). */
export function mappingKeyFor(type: PartnerTransactionType): PartnerMappingKey { return requiredMappingKeys(type)[0]!; }
/** Debit/credit accounts of a cash-moving type from its partner-side account and its cash/bank account. */
export function journalSides(type: PartnerTransactionType, partnerAccountId: string, cashAccountId: string): { debit: string; credit: string } {
  return TYPE_SIDES[type].debit === 'cash' ? { debit: cashAccountId, credit: partnerAccountId } : { debit: partnerAccountId, credit: cashAccountId };
}

type Runner = Pick<PoolClient, 'query'>;

/**
 * The configured, still-valid accounts for a transaction (active, same company, matching type). A missing or invalid mapping is listed in `missing`.
 * With lock=true the mapping and account rows are share-locked for the surrounding transaction, so a concurrent mapping change waits for posting.
 */
export async function loadPartnerPostingAccounts(
  client: Runner, companyId: string, partnerId: string, type: PartnerTransactionType, bankAccountId: string | null, lock: boolean,
): Promise<{ debitAccountId: string | null; creditAccountId: string | null; missing: string[] }> {
  const suffix = lock ? ' FOR SHARE OF m, a' : '';
  const resolve = async (side: Side): Promise<string | null> => {
    if (side === 'cash') {
      return (await client.query<{ account_id: string }>(
        `SELECT m.account_id FROM partner_cash_account_mappings m JOIN accounts a ON a.id=m.account_id AND a.company_id=m.company_id
          WHERE m.company_id=$1 AND m.bank_account_id IS NOT DISTINCT FROM $2::uuid AND a.is_active AND a.account_type = ANY($3::text[])${suffix}`,
        [companyId, bankAccountId, PARTNER_MAPPING_ACCOUNT_TYPES.cash])).rows[0]?.account_id ?? null;
    }
    return (await client.query<{ account_id: string }>(
      `SELECT m.account_id FROM partner_account_mappings m JOIN accounts a ON a.id=m.account_id AND a.company_id=m.company_id
        WHERE m.company_id=$1 AND m.partner_id=$2 AND m.mapping_key=$3 AND a.is_active AND a.account_type = ANY($4::text[])${suffix}`,
      [companyId, partnerId, side, PARTNER_MAPPING_ACCOUNT_TYPES[side]])).rows[0]?.account_id ?? null;
  };
  const sides = TYPE_SIDES[type];
  const debitAccountId = await resolve(sides.debit);
  const creditAccountId = await resolve(sides.credit);
  const missing = [
    ...(debitAccountId ? [] : [sides.debit === 'cash' ? (bankAccountId ? 'bank_account' : 'cash') : `partner:${sides.debit}`]),
    ...(creditAccountId ? [] : [sides.credit === 'cash' ? (bankAccountId ? 'bank_account' : 'cash') : `partner:${sides.credit}`]),
  ];
  return { debitAccountId, creditAccountId, missing };
}

/**
 * True only when the journal is exactly the two-line entry the transaction's current valid mappings produce, for the transaction amount.
 * Used by journal posting, so a hand-made journal pointing at a partner transaction cannot be posted with arbitrary accounts.
 */
export async function partnerJournalIsExact(
  client: Runner, companyId: string, journalId: string, context: Record<string, unknown>, amount: string,
): Promise<boolean> {
  const type = context['transaction_type'];
  const partnerId = context['partner_id'];
  if (!isPartnerTransactionType(type) || typeof partnerId !== 'string') return false;
  const bank = typeof context['bank_account_id'] === 'string' ? context['bank_account_id'] : null;
  const valid = await loadPartnerPostingAccounts(client, companyId, partnerId, type, bank, false);
  if (!valid.debitAccountId || !valid.creditAccountId || valid.debitAccountId === valid.creditAccountId) return false;
  const row = (await client.query<{ valid: boolean }>(
    `SELECT COUNT(*)=2 AND BOOL_AND((l.account_id=$2 AND l.debit=$4::numeric AND l.credit=0) OR (l.account_id=$3 AND l.credit=$4::numeric AND l.debit=0)) valid
       FROM journal_lines l WHERE l.journal_entry_id=$1 AND l.company_id=$5`,
    [journalId, valid.debitAccountId, valid.creditAccountId, amount, companyId])).rows[0];
  return row?.valid === true;
}

/**
 * True only when the journal is the exact mirror of the transaction's original journal: same two accounts, debit and credit swapped, same amounts.
 * Partner reversals are sourced journals (the generic reversal link is reserved for manual journals by migration 080), so this is their shape guard.
 */
export async function partnerReversalJournalIsExact(client: Runner, companyId: string, journalId: string, context: Record<string, unknown>): Promise<boolean> {
  const original = context['original_journal_id'];
  if (typeof original !== 'string' || context['reversal_journal_id'] !== journalId) return false;
  const row = (await client.query<{ valid: boolean }>(
    `SELECT COUNT(*)=2 AND (SELECT COUNT(*) FROM journal_lines WHERE journal_entry_id=$2 AND company_id=$3)=2
            AND BOOL_AND(EXISTS (SELECT 1 FROM journal_lines o WHERE o.journal_entry_id=$2 AND o.company_id=$3 AND o.account_id=l.account_id AND o.debit=l.credit AND o.credit=l.debit)) valid
       FROM journal_lines l WHERE l.journal_entry_id=$1 AND l.company_id=$3`,
    [journalId, original, companyId])).rows[0];
  return row?.valid === true;
}
