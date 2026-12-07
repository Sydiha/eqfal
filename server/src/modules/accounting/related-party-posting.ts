import { PoolClient } from 'pg';

/**
 * Accounting contract of related-party / intercompany transactions (migration 140; Owner policy 2026-12-07).
 * The treatment follows the documented SUBSTANCE chosen on the transaction (loan, current account, investment, dividend), never a bank classification
 * and never a guess: every account comes from the accountant's per-party mapping (or the cash/bank mapping shared with partner transactions).
 * Each journal is the exact two-line entry below, in the books of the company that records it. Nothing is ever posted into another company.
 */
export const RELATED_PARTY_TYPES = [
  'loan_given', 'loan_repayment_received', 'loan_received', 'loan_repayment_paid',
  'current_paid', 'current_collected', 'current_received', 'current_repaid',
  'investment_contribution', 'investment_recovery', 'dividend_received', 'dividend_paid',
] as const;
export type RelatedPartyType = (typeof RELATED_PARTY_TYPES)[number];
export const RELATED_PARTY_MAPPING_KEYS = ['loan_receivable', 'loan_payable', 'current_receivable', 'current_payable', 'investment', 'dividend_income', 'distribution'] as const;
export type RelatedPartyMappingKey = (typeof RELATED_PARTY_MAPPING_KEYS)[number];
export const RELATED_PARTY_ACCOUNT_TYPES: Record<RelatedPartyMappingKey | 'cash', readonly string[]> = {
  loan_receivable: ['asset'], loan_payable: ['liability'], current_receivable: ['asset'], current_payable: ['liability'],
  investment: ['asset'], dividend_income: ['revenue'], distribution: ['equity'], cash: ['asset'],
};
type Side = RelatedPartyMappingKey | 'cash';
const SIDES: Record<RelatedPartyType, { debit: Side; credit: Side }> = {
  loan_given: { debit: 'loan_receivable', credit: 'cash' }, loan_repayment_received: { debit: 'cash', credit: 'loan_receivable' },
  loan_received: { debit: 'cash', credit: 'loan_payable' }, loan_repayment_paid: { debit: 'loan_payable', credit: 'cash' },
  current_paid: { debit: 'current_receivable', credit: 'cash' }, current_collected: { debit: 'cash', credit: 'current_receivable' },
  current_received: { debit: 'cash', credit: 'current_payable' }, current_repaid: { debit: 'current_payable', credit: 'cash' },
  investment_contribution: { debit: 'investment', credit: 'cash' }, investment_recovery: { debit: 'cash', credit: 'investment' },
  dividend_received: { debit: 'cash', credit: 'dividend_income' }, dividend_paid: { debit: 'distribution', credit: 'cash' },
};
export const isRelatedPartyType = (v: unknown): v is RelatedPartyType => typeof v === 'string' && (RELATED_PARTY_TYPES as readonly string[]).includes(v);
export const isRelatedPartyMappingKey = (v: unknown): v is RelatedPartyMappingKey => typeof v === 'string' && (RELATED_PARTY_MAPPING_KEYS as readonly string[]).includes(v);
/** Money enters the bank/cash account (bank credit line) for these types. */
export const relatedInflow = (t: RelatedPartyType): boolean => SIDES[t].debit === 'cash';
export const relatedMappingKey = (t: RelatedPartyType): RelatedPartyMappingKey => (SIDES[t].debit === 'cash' ? SIDES[t].credit : SIDES[t].debit) as RelatedPartyMappingKey;

/** Mirror type as recorded by the other entity (A gives a loan, B receives it). Investments have no mirror: the investee books equity through its own partner/capital workflow. */
export const MIRROR_TYPE: Partial<Record<RelatedPartyType, RelatedPartyType>> = {
  loan_given: 'loan_received', loan_received: 'loan_given', loan_repayment_received: 'loan_repayment_paid', loan_repayment_paid: 'loan_repayment_received',
  current_paid: 'current_received', current_received: 'current_paid', current_collected: 'current_repaid', current_repaid: 'current_collected',
  dividend_received: 'dividend_paid', dividend_paid: 'dividend_received',
};
/** Balance class and sign (+ increases the class balance) of each type, for statements. */
export const BALANCE_EFFECT: Record<RelatedPartyType, { cls: 'loan_receivable' | 'loan_payable' | 'current_receivable' | 'current_payable' | 'investment' | 'dividends_received' | 'dividends_paid'; sign: 1 | -1 }> = {
  loan_given: { cls: 'loan_receivable', sign: 1 }, loan_repayment_received: { cls: 'loan_receivable', sign: -1 },
  loan_received: { cls: 'loan_payable', sign: 1 }, loan_repayment_paid: { cls: 'loan_payable', sign: -1 },
  current_paid: { cls: 'current_receivable', sign: 1 }, current_collected: { cls: 'current_receivable', sign: -1 },
  current_received: { cls: 'current_payable', sign: 1 }, current_repaid: { cls: 'current_payable', sign: -1 },
  investment_contribution: { cls: 'investment', sign: 1 }, investment_recovery: { cls: 'investment', sign: -1 },
  dividend_received: { cls: 'dividends_received', sign: 1 }, dividend_paid: { cls: 'dividends_paid', sign: 1 },
};

type Runner = Pick<PoolClient, 'query'>;
export async function loadRelatedPartyPostingAccounts(
  client: Runner, companyId: string, relatedPartyId: string, type: RelatedPartyType, bankAccountId: string | null, lock: boolean,
): Promise<{ debitAccountId: string | null; creditAccountId: string | null; missing: string[] }> {
  const suffix = lock ? ' FOR SHARE OF m, a' : '';
  const resolve = async (side: Side): Promise<string | null> => {
    if (side === 'cash') {
      return (await client.query<{ account_id: string }>(
        `SELECT m.account_id FROM partner_cash_account_mappings m JOIN accounts a ON a.id=m.account_id AND a.company_id=m.company_id
          WHERE m.company_id=$1 AND m.bank_account_id IS NOT DISTINCT FROM $2::uuid AND a.is_active AND a.account_type = ANY($3::text[])${suffix}`,
        [companyId, bankAccountId, RELATED_PARTY_ACCOUNT_TYPES.cash])).rows[0]?.account_id ?? null;
    }
    return (await client.query<{ account_id: string }>(
      `SELECT m.account_id FROM related_party_account_mappings m JOIN accounts a ON a.id=m.account_id AND a.company_id=m.company_id
        WHERE m.company_id=$1 AND m.related_party_id=$2 AND m.mapping_key=$3 AND a.is_active AND a.account_type = ANY($4::text[])${suffix}`,
      [companyId, relatedPartyId, side, RELATED_PARTY_ACCOUNT_TYPES[side]])).rows[0]?.account_id ?? null;
  };
  const sides = SIDES[type];
  const debitAccountId = await resolve(sides.debit);
  const creditAccountId = await resolve(sides.credit);
  const cashLabel = bankAccountId ? 'bank_account' : 'cash';
  const missing = [
    ...(debitAccountId ? [] : [sides.debit === 'cash' ? cashLabel : `related_party:${sides.debit}`]),
    ...(creditAccountId ? [] : [sides.credit === 'cash' ? cashLabel : `related_party:${sides.credit}`]),
  ];
  return { debitAccountId, creditAccountId, missing };
}

/** True only when the journal is exactly the two-line entry the transaction's current valid mappings produce, for the transaction amount. */
export async function relatedPartyJournalIsExact(client: Runner, companyId: string, journalId: string, context: Record<string, unknown>, amount: string): Promise<boolean> {
  const type = context['transaction_type'];
  const partyId = context['related_party_id'];
  if (!isRelatedPartyType(type) || typeof partyId !== 'string') return false;
  const bank = typeof context['bank_account_id'] === 'string' ? context['bank_account_id'] : null;
  const valid = await loadRelatedPartyPostingAccounts(client, companyId, partyId, type, bank, false);
  if (!valid.debitAccountId || !valid.creditAccountId || valid.debitAccountId === valid.creditAccountId) return false;
  const row = (await client.query<{ valid: boolean }>(
    `SELECT COUNT(*)=2 AND BOOL_AND((l.account_id=$2 AND l.debit=$4::numeric AND l.credit=0) OR (l.account_id=$3 AND l.credit=$4::numeric AND l.debit=0)) valid
       FROM journal_lines l WHERE l.journal_entry_id=$1 AND l.company_id=$5`, [journalId, valid.debitAccountId, valid.creditAccountId, amount, companyId])).rows[0];
  return row?.valid === true;
}

/** The exact mirror of the original journal (same accounts, debit and credit swapped, same amounts). */
export async function relatedPartyReversalJournalIsExact(client: Runner, companyId: string, journalId: string, context: Record<string, unknown>): Promise<boolean> {
  const original = context['original_journal_id'];
  if (typeof original !== 'string' || context['reversal_journal_id'] !== journalId) return false;
  const row = (await client.query<{ valid: boolean }>(
    `SELECT COUNT(*)=2 AND (SELECT COUNT(*) FROM journal_lines WHERE journal_entry_id=$2 AND company_id=$3)=2
            AND BOOL_AND(EXISTS (SELECT 1 FROM journal_lines o WHERE o.journal_entry_id=$2 AND o.company_id=$3 AND o.account_id=l.account_id AND o.debit=l.credit AND o.credit=l.debit)) valid
       FROM journal_lines l WHERE l.journal_entry_id=$1 AND l.company_id=$3`, [journalId, original, companyId])).rows[0];
  return row?.valid === true;
}

export function relatedPartyJournalSides(type: RelatedPartyType, accounts: { debitAccountId: string; creditAccountId: string }) {
  return { debit: accounts.debitAccountId, credit: accounts.creditAccountId, type };
}
