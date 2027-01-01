import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import pool from '../../db/pool';
import { operationalDate } from '../../operational-date';
import { INVALID_DATE, isCalendarDate, validationBody } from '../../shared/validation-errors';
import { getAuthenticatedContext, requireActiveCompany, requireAuth, requireCapability } from '../auth/auth.middleware';
import { LEDGER_BASE_START_SQL } from '../banking/bank-reconciliation-core';
import { fromHalalas, toHalalas } from '../vat/vat-invoice';
import { OPENING_OBLIGATION_RECOGNISED } from './operational-sources';

/**
 * G-07: receivables and payables register against the general ledger, per control account, at one date. Read-only. The difference is split into what explains it: register
 * items without an entry, and manual entries on the control account. A difference at the end of a month blocks closing that month: every cause has a way out (correct the posted
 * source, register the advance, reverse or replace the manual entry). An account without a difference is not by itself readiness for real accounting.
 */
type QueryRunner = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
export type SubledgerKind = 'receivable' | 'payable';
export interface SubledgerItem { type: 'manual_entry' | 'unposted_recognition' | 'unposted_settlement'; id: string; date: string; label: string; amount: string }
export interface SubledgerAccount {
  /** Null = open items whose control account is not decided yet (no entry, and more than one possible account). */
  account: { id: string; code: string; name: string; name_ar: string | null; name_en: string | null } | null;
  ledger_balance: string; register_balance: string; difference: string;
  explained: { manual_entries: string; unposted_recognitions: string; unposted_settlements: string; unexplained: string };
  items: SubledgerItem[]; items_total: number;
}
export interface SubledgerSide { ledger_balance: string; register_balance: string; difference: string; accounts: SubledgerAccount[] }
export interface SubledgerReconciliation { as_of_date: string; receivable: SubledgerSide; payable: SubledgerSide }

const ITEM_LIMIT = 100;

/** Open register items as of $2, as in the aging report (plus what was paid before the invoice date, as a negative item: the entry is already on the control account), with the control account of their own entry (or of their opening item). */
const REGISTER_SQL = `/* subledger-register */ WITH base AS (SELECT ${LEDGER_BASE_START_SQL} start), settlements AS (
  SELECT o.id obligation_id,s.amount,EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='document_settlement' AND j.source_id=s.id AND j.status='posted') OR COALESCE(s.posting_date>$2::date,FALSE) posted,t.transaction_date
    FROM document_settlements s JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id JOIN obligations o ON o.company_id=s.company_id AND o.document_id=s.document_id AND o.source_type='document'
   WHERE s.company_id=$1 AND t.transaction_date<=$2::date
  UNION ALL
  SELECT s.obligation_id,s.amount,EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='obligation_settlement' AND j.source_id=s.id AND j.status='posted') OR COALESCE(s.posting_date>$2::date,FALSE),t.transaction_date
    FROM obligation_settlements s JOIN bank_transactions t ON t.id=s.bank_transaction_id AND t.company_id=s.company_id WHERE s.company_id=$1 AND t.transaction_date<=$2::date
  UNION ALL
  SELECT p.obligation_id,p.amount,EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='custody_payment' AND j.source_id=p.id AND j.status='posted'),p.payment_date
    FROM custody_obligation_payments p WHERE p.company_id=$1 AND p.payment_date<=$2::date AND (p.reversed_at IS NULL OR p.reversal_date>$2::date)
), settled AS (
  SELECT s.obligation_id,SUM(s.amount) total,COALESCE(SUM(s.amount) FILTER (WHERE NOT s.posted AND s.transaction_date>=(SELECT start FROM base)
    AND NOT EXISTS (SELECT 1 FROM ledger_source_authority e WHERE e.company_id=$1 AND e.status='active' AND s.transaction_date BETWEEN e.from_date AND e.to_date)),0) unposted FROM settlements s GROUP BY s.obligation_id
), own AS (
  SELECT DISTINCT ON (o.id) o.id obligation_id,l.account_id FROM journal_entries j JOIN obligations o ON COALESCE(o.advance_of_obligation_id,o.id)=j.source_id AND o.company_id=j.company_id JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
    JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
   WHERE j.company_id=$1 AND j.source_type='obligation' AND j.status='posted' AND a.account_type=CASE o.direction WHEN 'payable' THEN 'liability' ELSE 'asset' END
     AND NOT EXISTS (SELECT 1 FROM vat_accounts v WHERE v.company_id=l.company_id AND v.account_id=l.account_id)
   ORDER BY o.id,(CASE o.direction WHEN 'payable' THEN l.credit ELSE l.debit END) DESC,l.sequence
), adjusted AS ( -- every obligation that obligation_adjustment_net can change (its six sources, on any date); for all others it is zero, and calling it once per open item is slow
  SELECT o.id FROM invoice_adjustments a JOIN obligations o ON o.company_id=a.company_id AND o.invoice_id=a.original_invoice_id WHERE a.company_id=$1
  UNION SELECT p.obligation_id FROM personal_payments p WHERE p.company_id=$1 AND p.obligation_id IS NOT NULL
  UNION SELECT f.payable_obligation_id FROM obligation_offsets f WHERE f.company_id=$1 UNION SELECT f.receivable_obligation_id FROM obligation_offsets f WHERE f.company_id=$1
  UNION SELECT c.obligation_id FROM posted_source_corrections c WHERE c.company_id=$1 AND c.obligation_id IS NOT NULL
  UNION SELECT s.obligation_id FROM obligation_settlements s WHERE s.company_id=$1 AND s.posting_date IS NOT NULL
  UNION SELECT o.id FROM document_settlements s JOIN obligations o ON o.company_id=s.company_id AND o.document_id=s.document_id WHERE s.company_id=$1 AND s.posting_date IS NOT NULL
), opened AS (
  SELECT DISTINCT ON (i.obligation_id) i.obligation_id,i.account_id FROM opening_balance_items i WHERE i.company_id=$1 AND i.obligation_id IS NOT NULL ORDER BY i.obligation_id,i.created_at
)
SELECT o.id,o.direction,o.recognized_on::text "date",c.name label,COALESCE(own.account_id,opened.account_id) account_id,
  (CASE WHEN o.recognized_on<=$2::date THEN o.original_amount ELSE 0 END+CASE WHEN o.id IN (SELECT id FROM adjusted) THEN obligation_adjustment_net(o.id,o.company_id,$2::date) ELSE 0 END-COALESCE(s.total,0))::numeric(18,2)::text outstanding,o.original_amount::numeric(18,2)::text original,COALESCE(s.unposted,0)::numeric(18,2)::text unposted_settlement,
  (o.recognized_on<=$2::date AND own.obligation_id IS NULL AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='obligation' AND j.source_id=COALESCE(o.advance_of_obligation_id,o.id) AND j.status='posted') AND o.recognized_on>=(SELECT start FROM base) AND NOT ${OPENING_OBLIGATION_RECOGNISED}
    AND NOT EXISTS (SELECT 1 FROM ledger_source_authority e WHERE e.company_id=$1 AND e.status='active' AND o.recognized_on BETWEEN e.from_date AND e.to_date)) unposted
FROM obligations o JOIN counterparties c ON c.id=o.counterparty_id AND c.company_id=o.company_id LEFT JOIN settled s ON s.obligation_id=o.id LEFT JOIN own ON own.obligation_id=o.id LEFT JOIN opened ON opened.obligation_id=o.id
WHERE o.company_id=$1 AND (NOT o.is_cancelled OR o.corrected_on>$2::date) AND o.verification_status='confirmed' AND (o.recognized_on<=$2::date OR s.total>0) ORDER BY o.recognized_on,o.id`;

/** The control accounts: mapped for invoices, credited or debited by a posted recognition, or carried by a receivable/payable opening item. */
const ACCOUNTS_SQL = `/* subledger-accounts */ SELECT a.id,a.code,a.name,a.name_ar,a.name_en,CASE a.account_type WHEN 'liability' THEN 'payable' ELSE 'receivable' END direction,x.mapped
FROM (SELECT account_id,BOOL_OR(mapped) mapped FROM (
    SELECT m.account_id,TRUE mapped FROM invoice_account_mappings m WHERE m.company_id=$1 AND m.mapping_key IN ('receivable','payable')
    UNION ALL SELECT l.account_id,FALSE FROM journal_entries j JOIN obligations o ON COALESCE(o.advance_of_obligation_id,o.id)=j.source_id AND o.company_id=j.company_id JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
      WHERE j.company_id=$1 AND j.source_type='obligation' AND j.status='posted' AND CASE o.direction WHEN 'payable' THEN l.credit ELSE l.debit END>0
    UNION ALL SELECT i.account_id,FALSE FROM opening_balance_items i JOIN opening_balance_reviews r ON r.id=i.review_id AND r.company_id=i.company_id AND r.status='approved' WHERE i.company_id=$1 AND i.category IN ('receivable','payable')
  ) u GROUP BY account_id) x JOIN accounts a ON a.id=x.account_id AND a.company_id=$1
WHERE a.account_type IN ('asset','liability') AND a.cash_role='non_cash' AND NOT EXISTS (SELECT 1 FROM vat_accounts v WHERE v.company_id=$1 AND v.account_id=a.id)
  AND NOT EXISTS (SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=$1 AND b.account_id=a.id) ORDER BY a.code`;

const LEDGER_SQL = `/* subledger-ledger */ SELECT l.account_id,j.id,j.accounting_date::text "date",COALESCE(j.reference,j.description) label,(j.source_type IS NULL AND j.entry_type='standard' AND NOT EXISTS (SELECT 1 FROM journal_entries x WHERE x.id=j.reversal_of_journal_id AND x.source_type IS NOT NULL)) manual,SUM(l.debit-l.credit)::numeric(18,2)::text net
FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id
WHERE l.company_id=$1 AND j.status='posted' AND j.accounting_date>=${LEDGER_BASE_START_SQL} AND j.accounting_date<=$2::date AND l.account_id=ANY($3::uuid[])
GROUP BY l.account_id,j.id ORDER BY j.accounting_date,j.id`;

type Register = { id: string; direction: SubledgerKind; date: string; label: string; account_id: string | null; outstanding: string; original: string; unposted_settlement: string; unposted: boolean };
type Account = NonNullable<SubledgerAccount['account']> & { direction: SubledgerKind; mapped: boolean };

export async function loadSubledgerReconciliation(db: QueryRunner, companyId: string, asOf: string): Promise<SubledgerReconciliation> {
  const accounts = (await db.query<Account>(ACCOUNTS_SQL, [companyId])).rows;
  const register = (await db.query<Register>(REGISTER_SQL, [companyId, asOf])).rows;
  const ledger = (await db.query<{ account_id: string; id: string; date: string; label: string; manual: boolean; net: string }>(LEDGER_SQL, [companyId, asOf, accounts.map((a) => a.id)])).rows;
  const side = (kind: SubledgerKind): SubledgerSide => {
    const own = accounts.filter((a) => a.direction === kind), sign = kind === 'payable' ? -1n : 1n;
    // An item without its own entry belongs to the mapped account, or to the only control account there is.
    const mapped = own.filter((a) => a.mapped), fallback = (mapped.length === 1 ? mapped[0] : own.length === 1 ? own[0] : undefined)?.id ?? null;
    const keys = new Set(own.map((a) => a.id)), groups = new Map<string | null, { ledger: bigint; register: bigint; manual: bigint; recognitions: bigint; settlements: bigint; items: SubledgerItem[] }>();
    const group = (key: string | null) => groups.get(key) ?? groups.set(key, { ledger: 0n, register: 0n, manual: 0n, recognitions: 0n, settlements: 0n, items: [] }).get(key)!;
    for (const a of own) group(a.id);
    for (const line of ledger) {
      if (!keys.has(line.account_id)) continue;
      const g = group(line.account_id), net = sign * toHalalas(line.net);
      g.ledger += net;
      if (line.manual && net !== 0n) { g.manual += net; g.items.push({ type: 'manual_entry', id: line.id, date: line.date, label: line.label, amount: fromHalalas(net) }); }
    }
    for (const o of register) {
      if (o.direction !== kind) continue;
      const g = group(o.account_id && keys.has(o.account_id) ? o.account_id : fallback), unpaid = toHalalas(o.unposted_settlement);
      g.register += toHalalas(o.outstanding);
      if (o.unposted) { const v = toHalalas(o.original); g.recognitions -= v; g.items.push({ type: 'unposted_recognition', id: o.id, date: o.date, label: o.label, amount: fromHalalas(-v) }); }
      if (unpaid !== 0n) { g.settlements += unpaid; g.items.push({ type: 'unposted_settlement', id: o.id, date: o.date, label: o.label, amount: fromHalalas(unpaid) }); }
    }
    const rows = [...groups].filter(([key, g]) => key !== null || g.register !== 0n || g.items.length).map(([key, g]): SubledgerAccount => {
      const a = own.find((x) => x.id === key), difference = g.ledger - g.register;
      return {
        account: a ? { id: a.id, code: a.code, name: a.name, name_ar: a.name_ar, name_en: a.name_en } : null, ledger_balance: fromHalalas(g.ledger), register_balance: fromHalalas(g.register), difference: fromHalalas(difference),
        explained: { manual_entries: fromHalalas(g.manual), unposted_recognitions: fromHalalas(g.recognitions), unposted_settlements: fromHalalas(g.settlements), unexplained: fromHalalas(difference - g.manual - g.recognitions - g.settlements) },
        items: g.items.slice(0, ITEM_LIMIT), items_total: g.items.length,
      };
    });
    const sum = (pick: (g: { ledger: bigint; register: bigint }) => bigint) => fromHalalas([...groups.values()].reduce((total, g) => total + pick(g), 0n));
    return { ledger_balance: sum((g) => g.ledger), register_balance: sum((g) => g.register), difference: sum((g) => g.ledger - g.register), accounts: rows };
  };
  return { as_of_date: asOf, receivable: side('receivable'), payable: side('payable') };
}

/** Control accounts whose difference is not only made of items that still wait for their own entry. */
export const subledgerDifferences = (r: SubledgerReconciliation): number => [...r.receivable.accounts, ...r.payable.accounts]
  .filter(({ difference, explained: e }) => toHalalas(difference) !== toHalalas(e.unposted_recognitions) + toHalalas(e.unposted_settlements)).length;

export const subledgerReconciliationRouter = Router();
const route = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler => (req, res, next: NextFunction) => void handler(req, res).catch(next);
subledgerReconciliationRouter.get('/subledger-reconciliation', requireAuth, requireActiveCompany, requireCapability('obligation.view'), requireCapability('accounting.view'), route(async (req, res) => {
  const raw = req.query.as_of_date;
  if (raw !== undefined && (typeof raw !== 'string' || !isCalendarDate(raw))) { res.status(400).json(validationBody(INVALID_DATE, { as_of_date: INVALID_DATE }, 'as_of_date must be a valid calendar date')); return; }
  if (!pool) { res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }); return; }
  res.json(await loadSubledgerReconciliation(pool, getAuthenticatedContext(req)!.activeCompanyId!, raw ?? operationalDate()));
}));
