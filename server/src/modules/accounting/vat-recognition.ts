import type { PoolClient } from 'pg';
import { fromHalalas, toHalalas } from '../vat/vat-invoice';
import { currentVatAccounts, loadVatItem, loadVatSegments, segmentAt, VAT_SETTLEMENT_JOURNAL_SQL } from '../vat/vat-ledger-integrity';

type QueryRunner = Pick<PoolClient, 'query'>;
type VatMemo = 'VAT_INPUT' | 'VAT_OUTPUT';
type RecoverabilityStatus =
  | 'not_applicable'
  | 'fully_recoverable'
  | 'non_recoverable'
  | 'partially_recoverable'
  | 'needs_review';
type VatRequirement = {
  documentId: string;
  memo: VatMemo;
  accountType: 'asset' | 'liability';
  debit: string;
  credit: string;
};

export const VAT_RECOGNITION_ERROR_CODE = 'VAT_RECOGNITION_INCOMPLETE';

export type VatPostingErrorCode = 'VAT_RECOGNITION_INCOMPLETE' | 'VAT_REVIEW_REQUIRED' | 'VAT_RECOVERABILITY_REQUIRED' | 'VAT_ACCOUNTS_MISSING' | 'VAT_LINE_MISMATCH' | 'VAT_MANUAL_ENTRY_NOT_ALLOWED';

export class VatRecognitionIncompleteError extends Error {
  constructor(readonly code: VatPostingErrorCode = VAT_RECOGNITION_ERROR_CODE, message = 'Reviewed VAT is not correctly recognized in the journal', readonly details?: Record<string, string>) {
    super(message);
  }
}

function isPositiveMoney(value: string | null) {
  if (value === null) return false;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0')) > 0n;
}

async function requirementForSource(
  companyId: string,
  sourceType: string,
  sourceId: string,
  client: QueryRunner,
): Promise<VatRequirement | null> {
  // Obligation recognition has a one-to-one gross document amount, so its VAT
  // amount can be derived safely. Split custody allocations can span one
  // document, so assigning the full document VAT to one allocation would be unsafe.
  if (sourceType !== 'obligation') return null;

  const { rows } = await client.query<{
    document_id: string;
    document_type: 'sale' | 'purchase' | 'expense';
    review_status: 'pending' | 'reviewed' | null;
    vat_amount: string | null;
    recoverability_status: RecoverabilityStatus | null;
    recoverable_vat_amount: string | null;
  }>(
    `SELECT d.id document_id,d.document_type,r.review_status,
       r.vat_amount::numeric(18,2)::text vat_amount,
       r.recoverability_status,
       r.recoverable_vat_amount::numeric(18,2)::text recoverable_vat_amount
     FROM obligations o
     JOIN documents d ON d.id=o.document_id AND d.company_id=o.company_id
       AND d.status='approved' AND d.document_type IN ('sale','purchase','expense')
     LEFT JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id
     WHERE o.company_id=$1 AND o.id=$2 AND o.source_type='document'
     LIMIT 1`,
    [companyId, sourceId],
  );
  const row = rows[0];
  if (!row || row.review_status !== 'reviewed' || !isPositiveMoney(row.vat_amount)) return null;

  if (row.document_type === 'sale') {
    return {
      documentId: row.document_id,
      memo: 'VAT_OUTPUT',
      accountType: 'liability',
      debit: '0.00',
      credit: row.vat_amount!,
    };
  }

  // Positive input VAT must not be stamped as VAT_INPUT until recoverability is resolved.
  if (
    row.recoverability_status === 'needs_review' ||
    row.recoverability_status === 'not_applicable' ||
    !isPositiveMoney(row.recoverable_vat_amount)
  ) {
    return null;
  }

  return {
    documentId: row.document_id,
    memo: 'VAT_INPUT',
    accountType: 'asset',
    debit: row.recoverable_vat_amount!,
    credit: '0.00',
  };
}

export async function enforceVatRecognition(
  companyId: string,
  journalId: string,
  sourceType: string,
  sourceId: string,
  client: QueryRunner,
) {
  const requirement = await requirementForSource(companyId, sourceType, sourceId, client);
  if (!requirement) return null;

  const { rows: candidates } = await client.query<{ id: string }>(
    `SELECT l.id
     FROM journal_lines l
     JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
     WHERE l.company_id=$1 AND l.journal_entry_id=$2 AND a.account_type=$3
       AND l.debit=$4::numeric(18,2) AND l.credit=$5::numeric(18,2)`,
    [companyId, journalId, requirement.accountType, requirement.debit, requirement.credit],
  );
  if (candidates.length !== 1) throw new VatRecognitionIncompleteError();

  const candidateId = candidates[0]!.id;
  const reservedElsewhere = await client.query(
    `SELECT 1 FROM journal_lines
     WHERE company_id=$1 AND journal_entry_id=$2 AND id<>$3 AND memo IN ('VAT_INPUT','VAT_OUTPUT')
     LIMIT 1`,
    [companyId, journalId, candidateId],
  );
  if (reservedElsewhere.rowCount) throw new VatRecognitionIncompleteError();

  await client.query(
    'UPDATE journal_lines SET memo=$3 WHERE id=$1 AND company_id=$2',
    [candidateId, companyId, requirement.memo],
  );
  return requirement;
}

/** Serialises the recognition and the correction of one item. Taken after the accounting-month lock, by both. */
export const lockVatItem = (client: QueryRunner, companyId: string, type: string, id: string) =>
  client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`vat-item:${companyId}:${type}:${id}`]);

/** VAT still to be recognised for a document of a VAT-registered company, or the reason it cannot be posted yet. Null when the document rule does not apply. */
export async function documentVatToRecognise(client: QueryRunner, companyId: string, documentId: string, accountingDate: string) {
  const segments = await loadVatSegments(client as PoolClient, companyId);
  if (!segments.some((s) => s.from <= accountingDate)) return null;
  const document = (await client.query<{ document_type: string | null; review_status: string | null; vat_amount: string | null; recoverability_status: string | null }>(
    `SELECT d.document_type,r.review_status,r.vat_amount::text,r.recoverability_status FROM documents d
       LEFT JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id WHERE d.id=$1 AND d.company_id=$2`, [documentId, companyId])).rows[0];
  if (!document || !['sale', 'purchase', 'expense'].includes(document.document_type ?? '')) return null;
  const sale = document.document_type === 'sale', reviewed = document.review_status === 'reviewed';
  if (!reviewed && segmentAt(segments, accountingDate)) throw new VatRecognitionIncompleteError('VAT_REVIEW_REQUIRED', 'Review the VAT of this document before posting it');
  if (reviewed && !sale && isPositiveMoney(document.vat_amount) && ['needs_review', 'not_applicable', null].includes(document.recoverability_status)) {
    throw new VatRecognitionIncompleteError('VAT_RECOVERABILITY_REQUIRED', 'Decide how much of the input VAT of this document is recoverable before posting it');
  }
  await lockVatItem(client, companyId, 'document', documentId);
  const item = reviewed ? await loadVatItem(client as PoolClient, companyId, 'document', documentId) : null;
  const left = item ? toHalalas(sale ? item.correction_output : item.correction_input) : 0n;
  const amount = left > 0n ? left : 0n, account = (await currentVatAccounts(client as PoolClient, companyId))[sale ? 'output' : 'input'] ?? null;
  if (amount > 0n && !account) throw new VatRecognitionIncompleteError('VAT_ACCOUNTS_MISSING', 'Choose the VAT accounts of the company before posting this document');
  return { sale, amount, account };
}

type PostingJournal = { id: string; accounting_date: string; entry_type: string; source_type: string | null; source_id: string | null; reversal_of_journal_id?: string | null };
type VatLine = { id: string; account_id: string; debit: string; credit: string; memo: string | null; kind: 'output' | 'input' | 'settlement' | null };

/**
 * G-04: what a journal of a VAT-registered company may post on the output and input VAT accounts.
 *  - a document (obligation, custody allocation, personal payment) recognises exactly its reviewed VAT, once, on the mapped account;
 *  - an entry without a document may only pay, refund or net VAT;
 *  - every other source posts nothing there. Invoices and notes keep their own exact check; a VAT correction has its own contract; a reversal mirrors its original.
 * Returns false when the company is not VAT-registered at the journal date (the earlier memo rule then applies).
 */
export async function assertVatPosting(client: PoolClient, companyId: string, journal: PostingJournal): Promise<boolean> {
  if (!(await loadVatSegments(client, companyId)).some((s) => s.from <= journal.accounting_date)) return false;
  if (journal.entry_type !== 'standard' || journal.reversal_of_journal_id || ['vat_correction', 'invoice_adjustment'].includes(journal.source_type ?? '')) return true;
  const obligation = journal.source_type === 'obligation' ? (await client.query<{ document_id: string | null; source_type: string }>(
    'SELECT document_id,source_type FROM obligations WHERE id=$1 AND company_id=$2', [journal.source_id, companyId])).rows[0] : undefined;
  if (obligation?.source_type === 'invoice') return true;

  const lines = (await client.query<VatLine>(
    `SELECT l.id,l.account_id,l.debit::text,l.credit::text,l.memo,v.kind FROM journal_lines l LEFT JOIN vat_accounts v ON v.company_id=l.company_id AND v.account_id=l.account_id
      WHERE l.journal_entry_id=$1 AND l.company_id=$2`, [journal.id, companyId])).rows;
  const vat = lines.filter((l) => l.kind === 'output' || l.kind === 'input'), tagged = lines.filter((l) => l.memo === 'VAT_INPUT' || l.memo === 'VAT_OUTPUT');

  let documentId = obligation?.document_id ?? null;
  if (journal.source_type === 'custody_allocation') {
    documentId = (await client.query<{ document_id: string }>('SELECT document_id FROM custody_document_allocations WHERE id=$1 AND company_id=$2', [journal.source_id, companyId])).rows[0]?.document_id ?? null;
  } else if (journal.source_type === 'personal_payment') {
    documentId = (await client.query<{ document_id: string | null }>("SELECT document_id FROM personal_payments WHERE id=$1 AND company_id=$2 AND treatment='new_expense'", [journal.source_id, companyId])).rows[0]?.document_id ?? null;
  }
  const mismatch = (message: string, expected?: bigint) => new VatRecognitionIncompleteError('VAT_LINE_MISMATCH', message, expected === undefined ? undefined : { expected_vat: fromHalalas(expected) });
  if (!documentId) {
    if (!vat.length && !tagged.length) return true;
    const manual = !journal.source_type || obligation?.source_type === 'manual';
    const settles = manual && !tagged.length && (await client.query<{ ok: boolean }>(`SELECT ${VAT_SETTLEMENT_JOURNAL_SQL} ok FROM journal_entries b WHERE b.id=$1 AND b.company_id=$2`, [journal.id, companyId])).rows[0]?.ok === true;
    if (!settles) throw new VatRecognitionIncompleteError('VAT_MANUAL_ENTRY_NOT_ALLOWED', 'The VAT accounts change only through a reviewed document, or through an entry that pays, refunds or nets VAT');
    return true;
  }

  const plan = await documentVatToRecognise(client, companyId, documentId, journal.accounting_date);
  if (!plan) { if (vat.length || tagged.length) throw mismatch('This document carries no VAT'); return true; }
  const own = plan.sale ? 'output' : 'input', amount = vat.reduce((sum, l) => sum + (plan.sale ? toHalalas(l.credit) - toHalalas(l.debit) : toHalalas(l.debit) - toHalalas(l.credit)), 0n);
  if (vat.length > 1 || vat.some((l) => l.kind !== own || l.account_id !== plan.account) || amount !== plan.amount || tagged.some((l) => l.id !== vat[0]?.id)) {
    throw mismatch('The entry must carry the reviewed VAT that is not posted yet, in one line, on the VAT account chosen for the company', plan.amount);
  }
  if (vat[0]) await client.query('UPDATE journal_lines SET memo=$3 WHERE id=$1 AND company_id=$2', [vat[0].id, companyId, plan.sale ? 'VAT_OUTPUT' : 'VAT_INPUT']);
  return true;
}
