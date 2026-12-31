import type { PoolClient } from 'pg';
import { toCents } from '../banking/bank-reconciliation-core';
import { SettlementJournalBlockedError } from './obligation-settlement-posting';
import { resolveBankLedgerAccount } from './personal-payment-posting';

/**
 * G-07: a payment or receipt settles the receivable or payable that was recognised, on the account that recognised it. Used for settlements that have no exact prepared plan:
 * documents, opening balances, and invoices with credit/debit notes. The bank side is checked by the caller.
 *  - recognised here: the control account(s) of the posted recognition journal; when there are several, each up to what it still carries;
 *  - opening balance: the receivable/payable account(s) of the posted opening or cut-over journal; the split is the accountant's choice and is audited;
 *  - not recognised yet: refused; the way out is to post the recognition first;
 *  - a document whose own date can never be posted here (before the books, kept outside, or in a closed year): any receivable/payable type of account, never income, expense or VAT.
 */
type Runner = Pick<PoolClient, 'query'>;
type Source = { obligation_id: string | null; document_id: string | null; direction: 'receivable' | 'payable'; opening: boolean; recognised: boolean; original_amount: string | null; own_date: string | null; postable: boolean };
export type ControlCheck = { basis: 'recognition' | 'opening_balance' | 'outside_books'; accounts: string[]; split: boolean } | null;

const POSTABLE = (date: string) => `(EXISTS(SELECT 1 FROM fiscal_years f WHERE f.company_id=$1 AND f.status='open' AND ${date} BETWEEN f.start_date AND f.end_date)
  AND NOT EXISTS(SELECT 1 FROM ledger_source_authority a WHERE a.company_id=$1 AND a.status='active' AND ${date} BETWEEN a.from_date AND a.to_date))`;
const RECOGNISED = `EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='obligation' AND j.source_id=COALESCE(o.advance_of_obligation_id,o.id) AND j.status='posted')`;

async function loadSource(client: Runner, companyId: string, kind: 'obligation_settlement' | 'document_settlement', settlementId: string): Promise<Source | null> {
  const sql = kind === 'obligation_settlement'
    ? `SELECT o.id obligation_id,o.document_id,o.direction,o.source_type='opening_balance' opening,${RECOGNISED} recognised,o.original_amount::text,o.recognized_on::text own_date,${POSTABLE('o.recognized_on')} postable
         FROM obligation_settlements s JOIN obligations o ON o.id=s.obligation_id AND o.company_id=s.company_id WHERE s.id=$2 AND s.company_id=$1`
    : `SELECT o.id obligation_id,d.id document_id,CASE WHEN d.document_type='sale' THEN 'receivable' ELSE 'payable' END direction,FALSE opening,COALESCE(${RECOGNISED},FALSE) recognised,o.original_amount::text,d.document_date::text own_date,${POSTABLE('d.document_date')} postable
         FROM document_settlements s JOIN documents d ON d.id=s.document_id AND d.company_id=s.company_id
         LEFT JOIN LATERAL (SELECT x.id,x.original_amount,x.advance_of_obligation_id FROM obligations x WHERE x.company_id=s.company_id AND NOT x.is_cancelled AND (x.document_id=d.id OR x.invoice_id IN (SELECT i.invoice_id FROM invoice_source_links i WHERE i.company_id=s.company_id AND i.document_id=d.id))
                             ORDER BY x.document_id IS NULL,x.created_at LIMIT 1) o ON TRUE
        WHERE s.id=$2 AND s.company_id=$1 AND d.document_type IN ('sale','purchase','expense')`;
  return (await client.query<Source>(sql, [companyId, settlementId])).rows[0] ?? null;
}

type Controls = { basis: NonNullable<ControlCheck>['basis']; allowed: Map<string, bigint | null> };
/** The accounts that carry an open balance; null = no limit per account. Empty = its recognition is not posted. */
async function controlAccounts(client: Runner, companyId: string, source: Source, outsideBooks: boolean): Promise<Controls> {
  const payable = source.direction === 'payable', type = payable ? 'liability' : 'asset', side = payable ? 'l.credit-l.debit' : 'l.debit-l.credit';
  const control = `a.account_type='${type}' AND a.cash_role='non_cash' AND NOT EXISTS(SELECT 1 FROM vat_accounts v WHERE v.company_id=a.company_id AND v.account_id=a.id)
    AND NOT EXISTS(SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=a.company_id AND b.account_id=a.id)`;

  if (source.recognised) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('obligation-control-allocation:'||$1::text))", [source.obligation_id]);
    const rows = (await client.query<{ account_id: string; net: string; settled: string }>(
      `SELECT l.account_id,SUM(${side})::numeric(18,2)::text net,COALESCE((SELECT SUM(${payable ? 'x.debit-x.credit' : 'x.credit-x.debit'}) FROM journal_entries p JOIN journal_lines x ON x.journal_entry_id=p.id AND x.company_id=p.company_id
           WHERE p.company_id=$1 AND p.status='posted' AND x.account_id=l.account_id AND ((p.source_type='obligation_settlement' AND p.source_id IN (SELECT s.id FROM obligation_settlements s WHERE s.company_id=$1 AND s.obligation_id=$2))
             OR (p.source_type='document_settlement' AND p.source_id IN (SELECT s.id FROM document_settlements s WHERE s.company_id=$1 AND s.document_id=$3))
             OR (p.source_type='obligation_offset' AND p.source_id IN (SELECT f.id FROM obligation_offsets f WHERE f.company_id=$1 AND f.reversed_at IS NULL AND (f.payable_obligation_id=$2 OR f.receivable_obligation_id=$2))))),0)::numeric(18,2)::text settled
         FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
        WHERE j.company_id=$1 AND j.source_type='obligation' AND j.source_id=(SELECT COALESCE(q.advance_of_obligation_id,q.id) FROM obligations q WHERE q.id=$2) AND j.status='posted' AND ${control} GROUP BY l.account_id HAVING SUM(${side})>0`, [companyId, source.obligation_id, source.document_id])).rows;
    return { basis: 'recognition', allowed: new Map(rows.map((x) => [x.account_id, rows.length === 1 ? null : toCents(x.net) - toCents(x.settled)])) };
  }
  if (source.opening) {
    const rows = (await client.query<{ account_id: string; linked: boolean }>(
      `SELECT i.account_id,BOOL_OR(i.obligation_id=$2) linked FROM opening_balance_items i JOIN opening_balance_reviews r ON r.id=i.review_id AND r.company_id=i.company_id AND r.status='approved'
         JOIN journal_entries j ON j.id=r.journal_entry_id AND j.company_id=r.company_id AND j.status='posted' JOIN accounts a ON a.id=i.account_id AND a.company_id=i.company_id
        WHERE i.company_id=$1 AND i.category=$3 AND ${control} GROUP BY i.account_id
       UNION SELECT l.account_id,FALSE FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
        WHERE j.company_id=$1 AND j.entry_type='cutover_balance' AND j.status='posted' AND ${side}>0 AND ${control}`, [companyId, source.obligation_id, source.direction])).rows;
    const linked = rows.filter((x) => x.linked);
    return { basis: 'opening_balance', allowed: new Map((linked.length ? linked : rows).map((x) => [x.account_id, null])) };
  }
  if (outsideBooks) {
    return { basis: 'outside_books', allowed: new Map((await client.query<{ id: string }>(`SELECT a.id FROM accounts a WHERE a.company_id=$1 AND a.is_active AND ${control}`, [companyId])).rows.map((x) => [x.id, null])) };
  }
  return { basis: 'recognition', allowed: new Map() };
}

/** The receivable or payable account an open obligation sits on. `choice` decides only between several accounts (opening balances, older entries with several control lines). */
export async function obligationControlAccount(client: Runner, companyId: string, obligationId: string, amount: string, choice: string | null): Promise<string> {
  const source = (await client.query<Source>(
    `SELECT o.id obligation_id,o.document_id,o.direction,o.source_type='opening_balance' opening,${RECOGNISED} recognised,o.original_amount::text,o.recognized_on::text own_date,TRUE postable FROM obligations o WHERE o.id=$2 AND o.company_id=$1`, [companyId, obligationId])).rows[0]!;
  const { allowed } = await controlAccounts(client, companyId, source, false);
  if (!allowed.size) throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED', 'Post the entry that recognises this receivable or payable first', { obligation_id: obligationId });
  const usable = [...allowed].filter(([, left]) => left === null || left >= toCents(amount)).map(([account]) => account);
  const account = choice ? usable.find((x) => x === choice) : usable.length === 1 ? usable[0] : undefined;
  if (!account) throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_CONTROL_ACCOUNT', 'Choose the receivable or payable account that carries this balance', { obligation_id: obligationId, accounts: usable });
  return account;
}

/** Null for a document that is neither a sale nor a purchase or expense: it has no receivable or payable. */
export async function assertSettlementControl(client: PoolClient, companyId: string, journalId: string, kind: 'obligation_settlement' | 'document_settlement', settlementId: string, bank: { accountId: string; date: string }): Promise<ControlCheck> {
  const source = await loadSource(client, companyId, kind, settlementId);
  if (!source) return null;
  const payable = source.direction === 'payable';
  const { basis, allowed } = await controlAccounts(client, companyId, source, kind === 'document_settlement' && !source.postable);
  if (!allowed.size) {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_RECOGNITION_NOT_POSTED', source.opening ? 'Post the opening balance that carries this receivable or payable first'
      : 'Post the entry that recognises this receivable or payable first (Obligations), then its settlement');
  }

  const bankLedger = await resolveBankLedgerAccount(client, companyId, bank.accountId, bank.date, false);
  const lines = (await client.query<{ account_id: string; net: string; opposite: boolean }>(
    `SELECT account_id,SUM(${payable ? 'debit' : 'credit'})::numeric(18,2)::text net,BOOL_OR(${payable ? 'credit' : 'debit'}>0) opposite FROM journal_lines WHERE journal_entry_id=$1 AND company_id=$2 AND account_id<>$3 GROUP BY account_id`, [journalId, companyId, bankLedger])).rows;
  const wrong = !lines.length || lines.some((x) => { const left = allowed.get(x.account_id); return x.opposite || left === undefined || (left !== null && toCents(x.net) > left); });
  if (wrong) {
    throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_CONTROL_ACCOUNT', payable ? 'The payment must debit the payable account that recognised this amount, and nothing else; bank fees need their own journal'
      : 'The receipt must credit the receivable account that recognised this amount, and nothing else', { basis, accounts: basis === 'outside_books' ? [] : [...allowed.keys()] });
  }
  return { basis, accounts: lines.map((x) => x.account_id), split: allowed.size > 1 };
}

/** The entry that recognises a document obligation puts its whole amount on one receivable or payable account, so that its settlement can clear it. */
export async function assertDocumentRecognitionControl(client: Runner, companyId: string, journalId: string, direction: unknown): Promise<void> {
  const payable = direction === 'payable', own = payable ? 'l.credit' : 'l.debit';
  const ok = (await client.query<{ ok: boolean }>(
    `SELECT COUNT(DISTINCT l.account_id) FILTER (WHERE ${own}>0)=1 AND COALESCE(BOOL_AND(a.account_type='${payable ? 'liability' : 'asset'}' AND a.cash_role='non_cash' AND NOT EXISTS(SELECT 1 FROM vat_accounts v WHERE v.company_id=a.company_id AND v.account_id=a.id)
              AND NOT EXISTS(SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=a.company_id AND b.account_id=a.id)) FILTER (WHERE ${own}>0),FALSE) ok
       FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.journal_entry_id=$1 AND l.company_id=$2`, [journalId, companyId])).rows[0]?.ok;
  if (ok !== true) throw new SettlementJournalBlockedError('SETTLEMENT_JOURNAL_CONTROL_ACCOUNT', payable ? 'The whole amount of the document must be credited to one payable (liability) account; the payment is a separate entry' : 'The whole amount of the document must be debited to one receivable (asset) account; the receipt is a separate entry');
}
