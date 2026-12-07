import { PoolClient } from 'pg';

/**
 * Recognition contract of a MANUAL / government obligation (source_type='manual'); invoice and document obligations are recognised by their own journals.
 *   payable    : Dr <accountant-chosen expense/asset account> / Cr <accountant-chosen liability account>
 *   receivable : Dr <accountant-chosen receivable (asset) account> / Cr <accountant-chosen revenue/other account>
 * Both accounts are chosen by the accountant; nothing is mapped or defaulted here. The result is only ever a DRAFT journal.
 */
export const RECOGNITION_JOURNAL_ERROR_CODES = [
  'RECOGNITION_JOURNAL_NOT_FOUND',
  'RECOGNITION_JOURNAL_SOURCE_UNSUPPORTED',
  'RECOGNITION_JOURNAL_OBLIGATION_NOT_ELIGIBLE',
  'RECOGNITION_JOURNAL_ACCOUNT_INVALID',
  'RECOGNITION_JOURNAL_CONTROL_ACCOUNT_TYPE',
  'RECOGNITION_JOURNAL_ALREADY_EXISTS',
  'RECOGNITION_JOURNAL_LINES_MISMATCH',
] as const;
export type RecognitionJournalErrorCode = (typeof RECOGNITION_JOURNAL_ERROR_CODES)[number];

export class RecognitionJournalBlockedError extends Error {
  constructor(readonly code: RecognitionJournalErrorCode, message: string) { super(message); }
}

export type RecognitionJournalPlan = {
  obligationId: string; accountingDate: string; amount: string; direction: 'receivable' | 'payable';
  debitAccountId: string; creditAccountId: string; description: string;
};

type Row = { source_type: string; direction: 'receivable' | 'payable'; verification_status: string; is_cancelled: boolean; original_amount: string; recognized_on: string; counterparty: string };

export async function planObligationRecognitionJournal(
  client: Pick<PoolClient, 'query'>, companyId: string, obligationId: string, debitAccountId: string, creditAccountId: string,
): Promise<RecognitionJournalPlan> {
  const o = (await client.query<Row>(
    `SELECT o.source_type,o.direction,o.verification_status,o.is_cancelled,o.original_amount::text,o.recognized_on::text,c.name counterparty
       FROM obligations o JOIN counterparties c ON c.id=o.counterparty_id AND c.company_id=o.company_id
      WHERE o.id=$1 AND o.company_id=$2 FOR SHARE OF o`, [obligationId, companyId])).rows[0];
  if (!o) throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_NOT_FOUND', 'Obligation not found');
  if (o.source_type !== 'manual') {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_SOURCE_UNSUPPORTED', 'Only manual or government obligations can be recognised here');
  }
  if (o.is_cancelled || o.verification_status !== 'confirmed') {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_OBLIGATION_NOT_ELIGIBLE', 'The obligation is cancelled or not confirmed');
  }
  if (debitAccountId === creditAccountId) {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_ACCOUNT_INVALID', 'Debit and credit accounts must differ');
  }
  const accounts = (await client.query<{ id: string; account_type: string }>(
    'SELECT id,account_type FROM accounts WHERE company_id=$1 AND is_active AND id = ANY($2::uuid[])', [companyId, [debitAccountId, creditAccountId]])).rows;
  const type = (id: string) => accounts.find((a) => a.id === id)?.account_type;
  if (!type(debitAccountId) || !type(creditAccountId)) {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_ACCOUNT_INVALID', 'Both accounts must be active accounts of this company');
  }
  // The side that becomes the control account of later settlements must be a liability (payable) or an asset (receivable); the other side is the accountant's call.
  const payable = o.direction === 'payable';
  if (payable ? type(creditAccountId) !== 'liability' : type(debitAccountId) !== 'asset') {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_CONTROL_ACCOUNT_TYPE', payable ? 'The credit account of a payable must be a liability account' : 'The debit account of a receivable must be an asset account');
  }
  if ((await client.query("SELECT 1 FROM journal_entries WHERE company_id=$1 AND source_type='obligation' AND source_id=$2", [companyId, obligationId])).rowCount) {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_ALREADY_EXISTS', 'The obligation already has a recognition journal');
  }
  return { obligationId, accountingDate: o.recognized_on, amount: o.original_amount, direction: o.direction, debitAccountId, creditAccountId, description: `Obligation: ${o.counterparty}` };
}

/**
 * Posting-time contract of a manual/government recognition journal: exactly two lines on two different accounts, each for the full confirmed obligation amount,
 * the control side (credit of a payable, debit of a receivable) on an account of the right type. Anything else is rejected; the accountant corrects the draft.
 */
export async function verifyManualObligationRecognitionJournal(
  client: Pick<PoolClient, 'query'>, companyId: string, journalId: string, direction: unknown, amount: string,
): Promise<void> {
  if (direction !== 'payable' && direction !== 'receivable') {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_LINES_MISMATCH', 'The obligation direction is unknown');
  }
  const payable = direction === 'payable';
  const row = (await client.query<{ valid: boolean }>(
    `SELECT COUNT(*)=2 AND COUNT(DISTINCT l.account_id)=2
            AND COUNT(*) FILTER (WHERE l.debit=$3::numeric AND l.credit=0)=1 AND COUNT(*) FILTER (WHERE l.credit=$3::numeric AND l.debit=0)=1
            AND COUNT(*) FILTER (WHERE ${payable ? 'l.credit=$3::numeric AND l.debit=0 AND a.account_type=\'liability\'' : 'l.debit=$3::numeric AND l.credit=0 AND a.account_type=\'asset\''})=1 valid
       FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
      WHERE l.journal_entry_id=$1 AND l.company_id=$2`, [journalId, companyId, amount])).rows[0];
  if (row?.valid !== true) {
    throw new RecognitionJournalBlockedError('RECOGNITION_JOURNAL_LINES_MISMATCH',
      payable ? 'Recognition must be one debit and one credit of the obligation amount, with a liability account credited' : 'Recognition must be one debit and one credit of the obligation amount, with an asset account debited');
  }
}
