import type { Pool, PoolClient } from 'pg';
import { fromHalalas, toHalalas } from './vat-invoice';

/**
 * G-04: the VAT a company reports equals the VAT its ledger recognises, item by item and in both directions.
 *   A. Every reviewed document, invoice and credit/debit note: reviewed VAT (recoverable part for input VAT) plus the applied return adjustments equals what is posted
 *      for it on the VAT accounts, over all dates. VAT posted in another period is a timing difference: it is listed and reconciled, and it blocks nothing.
 *   B. Every posted line on a VAT account belongs to such an item, to an opening or cut-over balance, or to a payment, refund or netting of VAT.
 * Applies to a company with an approved profile that is (or was) registered. Other companies keep the memo-based reconciliation unchanged.
 */
type QueryRunner = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
export type VatSubjectType = 'document' | 'invoice' | 'invoice_adjustment' | 'journal';
export type VatItemStatus = 'reconciled' | 'timing_difference' | 'difference' | 'not_recognised' | 'review_required' | 'outside_registration' | 'untraced';
export interface VatIntegrityItem {
  subject_type: VatSubjectType; subject_id: string; label: string | null; tax_date: string | null; first_posted_on: string | null; status: VatItemStatus;
  /** Signed VAT: output as a credit balance, input as a debit balance. `expected` is what the returns carry, `posted` what the ledger carries, `correction` the difference. */
  expected_output: string; expected_input: string; posted_output: string; posted_input: string; correction_output: string; correction_input: string;
  /** Inside the requested range only: what this range reports and what is posted in it. */
  range: { reported_output: string; reported_input: string; posted_output: string; posted_input: string };
  /** Date of a document that has no open fiscal year for its own entry any more (or never had one): its VAT is recognised by a correction. */
  late_document_date: string | null;
  correctable: boolean;
}
export interface VatLedgerIntegrity {
  missing_accounts: Array<'vat_output' | 'vat_input' | 'vat_settlement'>;
  unresolved: VatIntegrityItem[]; timing: VatIntegrityItem[];
  /** reported - posted = timing + unresolved, exactly. */
  totals: Record<'reported_output' | 'posted_output' | 'timing_output' | 'unresolved_output' | 'reported_input' | 'posted_input' | 'timing_input' | 'unresolved_input' | 'gross_input', string>;
  items: VatIntegrityItem[];
}

export interface VatSegment { from: string; to: string | null; frequency: 'monthly' | 'quarterly' | null; number: string | null }
const day = (date: string, offset: number) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
export const nextDay = (date: string) => day(date, 1);
export const previousDay = (date: string) => day(date, -1);

/** Days on which the company is VAT-registered, from its approved profiles, split only where the filing data change. Empty = never registered here. */
export async function loadVatSegments(db: QueryRunner, companyId: string): Promise<VatSegment[]> {
  const profiles = (await db.query<{ vat_status: string; f: string; t: string | null; reg: string | null; dereg: string | null; frequency: VatSegment['frequency']; number: string | null }>(
    `SELECT vat_status,effective_from::text f,effective_to::text t,vat_registered_from::text reg,vat_deregistered_from::text dereg,vat_filing_frequency frequency,vat_registration_number number
       FROM company_accounting_profiles WHERE company_id=$1 AND workflow_status='approved' ORDER BY effective_from,version_no`, [companyId])).rows;
  const out: VatSegment[] = [];
  for (const p of profiles) {
    if (p.vat_status !== 'registered' && p.vat_status !== 'deregistered') continue;
    const from = p.reg && p.reg > p.f ? p.reg : p.f;
    const last = p.vat_status === 'deregistered' && p.dereg ? previousDay(p.dereg) : null;
    const to = last && (!p.t || last < p.t) ? last : p.t;
    if (to && to < from) continue;
    const previous = out[out.length - 1];
    if (previous?.to && nextDay(previous.to) === from && previous.frequency === p.frequency && previous.number === p.number) previous.to = to;
    else out.push({ from, to, frequency: p.frequency, number: p.number });
  }
  return out;
}
export const segmentAt = (segments: readonly VatSegment[], date: string) => segments.find((s) => s.from <= date && (!s.to || s.to >= date)) ?? null;

export async function currentVatAccounts(db: QueryRunner, companyId: string): Promise<Partial<Record<'output' | 'input' | 'settlement', string>>> {
  const rows = (await db.query<{ kind: 'output' | 'input' | 'settlement'; account_id: string }>(
    `SELECT substring(m.mapping_key FROM 5) kind,m.account_id FROM invoice_account_mappings m JOIN accounts a ON a.id=m.account_id AND a.company_id=m.company_id AND a.is_active
      WHERE m.company_id=$1 AND ((m.mapping_key='vat_input' AND a.account_type='asset') OR (m.mapping_key IN ('vat_output','vat_settlement') AND a.account_type='liability'))`, [companyId])).rows;
  return Object.fromEntries(rows.map((r) => [r.kind, r.account_id]));
}

/**
 * SQL predicate (journal alias `b`): the journal only pays, refunds or nets VAT. Every line is on a VAT account, the settlement account, or a cash/bank account; output VAT is
 * only debited and input VAT only credited. It changes the balance due, never the VAT recognised for a document.
 */
export const VAT_SETTLEMENT_JOURNAL_SQL = `(NOT EXISTS (SELECT 1 FROM journal_lines sl JOIN accounts sa ON sa.id=sl.account_id AND sa.company_id=sl.company_id
    LEFT JOIN vat_accounts sv ON sv.company_id=sl.company_id AND sv.account_id=sl.account_id
   WHERE sl.journal_entry_id=b.id AND sl.company_id=b.company_id
     AND ((sv.kind IS NULL AND sa.cash_role='non_cash' AND NOT EXISTS (SELECT 1 FROM bank_account_ledger_links sb WHERE sb.company_id=sl.company_id AND sb.account_id=sl.account_id))
       OR (sv.kind='output' AND sl.credit>0) OR (sv.kind='input' AND sl.debit>0))))`;

const ITEMS_SQL = `WITH raw AS (
  SELECT l.journal_entry_id id,
    SUM(CASE WHEN v.kind='output' THEN l.credit-l.debit ELSE 0 END) o, SUM(CASE WHEN v.kind='input' THEN l.debit-l.credit ELSE 0 END) i
  FROM vat_accounts v JOIN journal_lines l ON l.company_id=v.company_id AND l.account_id=v.account_id
  WHERE v.company_id=$1 AND v.kind IN ('output','input') GROUP BY l.journal_entry_id
), lines AS (
  SELECT r.o,r.i,j.accounting_date,j.company_id,COALESCE(orig.id,j.id) id,CASE WHEN orig.id IS NULL THEN j.source_type ELSE orig.source_type END source_type,
    CASE WHEN orig.id IS NULL THEN j.source_id ELSE orig.source_id END source_id
  FROM raw r JOIN journal_entries j ON j.id=r.id AND j.company_id=$1 AND j.status='posted' AND j.entry_type='standard'
  LEFT JOIN journal_entries orig ON orig.id=j.reversal_of_journal_id AND orig.company_id=j.company_id
), subject AS (
  SELECT b.o,b.i,b.accounting_date,b.id,b.company_id,
    COALESCE(c.document_id,o.document_id,ca.document_id,pc.document_id,pp.document_id,ds.document_id,oo.document_id,ad.source_sale_document_id) document_id,
    COALESCE(c.invoice_id,o.invoice_id,oo.invoice_id) invoice_id,
    COALESCE(c.invoice_adjustment_id,CASE WHEN b.source_type='invoice_adjustment' THEN b.source_id END) note_id, c.subject_journal_id
  FROM lines b
  LEFT JOIN vat_corrections c ON b.source_type='vat_correction' AND c.id=b.source_id AND c.company_id=b.company_id
  LEFT JOIN obligations o ON b.source_type='obligation' AND o.id=b.source_id AND o.company_id=b.company_id
  LEFT JOIN custody_document_allocations ca ON b.source_type='custody_allocation' AND ca.id=b.source_id AND ca.company_id=b.company_id
  LEFT JOIN posted_source_corrections pc ON pc.original_journal_id=b.id AND pc.company_id=b.company_id
  LEFT JOIN personal_payments pp ON b.source_type='personal_payment' AND pp.id=b.source_id AND pp.company_id=b.company_id
  LEFT JOIN document_settlements ds ON b.source_type='document_settlement' AND ds.id=b.source_id AND ds.company_id=b.company_id
  LEFT JOIN obligation_settlements os ON b.source_type='obligation_settlement' AND os.id=b.source_id AND os.company_id=b.company_id
  LEFT JOIN obligations oo ON oo.id=os.obligation_id AND oo.company_id=os.company_id
  LEFT JOIN asset_disposals ad ON b.source_type='asset_disposal' AND ad.id=b.source_id AND ad.company_id=b.company_id
), keyed AS (
  SELECT b.o,b.i,b.accounting_date,
    CASE WHEN b.document_id IS NOT NULL THEN 'document' WHEN b.invoice_id IS NOT NULL THEN 'invoice' WHEN b.note_id IS NOT NULL THEN 'invoice_adjustment' ELSE 'journal' END subject_type,
    COALESCE(b.document_id,b.invoice_id,b.note_id,b.subject_journal_id,b.id) subject_id
  FROM subject b WHERE COALESCE(b.document_id,b.invoice_id,b.note_id,b.subject_journal_id) IS NOT NULL OR NOT ${VAT_SETTLEMENT_JOURNAL_SQL}
), posted AS (
  SELECT subject_type,subject_id,SUM(o) o,SUM(i) i,COALESCE(SUM(o) FILTER (WHERE accounting_date BETWEEN $2::date AND $3::date),0) ro,
    COALESCE(SUM(i) FILTER (WHERE accounting_date BETWEEN $2::date AND $3::date),0) ri,MIN(accounting_date) first_on,BOOL_OR(accounting_date BETWEEN $2::date AND $3::date) in_range
  FROM keyed GROUP BY subject_type,subject_id
), adjusted AS (
  SELECT a.document_vat_review_id review_id,SUM(a.vat_amount_delta) vat,SUM(a.recoverable_vat_amount_delta) rec,BOOL_OR(p.period_start<=$3::date AND p.period_end>=$2::date) in_range,
    COALESCE(SUM(a.vat_amount_delta) FILTER (WHERE p.period_end BETWEEN $2::date AND $3::date),0) range_vat,
    COALESCE(SUM(a.recoverable_vat_amount_delta) FILTER (WHERE p.period_end BETWEEN $2::date AND $3::date),0) range_rec
  FROM vat_adjustments a JOIN vat_periods p ON p.id=a.adjustment_vat_period_id AND p.company_id=a.company_id WHERE a.company_id=$1 AND a.status='applied' GROUP BY a.document_vat_review_id
), items AS (
  SELECT 'document' subject_type,d.id subject_id,d.original_filename label,r.tax_date,
    d.status='approved' AND d.document_type IN ('sale','purchase','expense') reviewable,
    COALESCE(r.review_status='reviewed' AND (d.document_type='sale' OR r.vat_amount=0 OR r.recoverability_status NOT IN ('needs_review','not_applicable')),FALSE) reviewed,
    CASE WHEN d.document_type='sale' THEN r.vat_amount ELSE 0 END bo,CASE WHEN d.document_type<>'sale' THEN COALESCE(r.recoverable_vat_amount,0) ELSE 0 END bi,CASE WHEN d.document_type<>'sale' THEN r.vat_amount ELSE 0 END bg,
    CASE WHEN d.document_type='sale' THEN COALESCE(x.vat,0) ELSE 0 END ao,CASE WHEN d.document_type<>'sale' THEN COALESCE(x.rec,0) ELSE 0 END ai,
    CASE WHEN d.document_type='sale' THEN COALESCE(x.range_vat,0) ELSE 0 END aro,CASE WHEN d.document_type<>'sale' THEN COALESCE(x.range_rec,0) ELSE 0 END ari,
    CASE WHEN d.document_type<>'sale' THEN COALESCE(x.range_vat,0) ELSE 0 END arg,COALESCE(x.in_range,FALSE) adjusted_in_range
  FROM documents d LEFT JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id LEFT JOIN adjusted x ON x.review_id=r.id
  WHERE d.company_id=$1 AND (r.review_status='reviewed' OR EXISTS (SELECT 1 FROM posted p WHERE p.subject_type='document' AND p.subject_id=d.id))
  UNION ALL
  SELECT 'invoice',i.id,i.internal_number::text,r.tax_date,FALSE,TRUE,CASE WHEN r.direction='sales' THEN r.vat_amount ELSE r.self_vat_amount END,CASE WHEN r.direction='purchase' THEN COALESCE(r.recoverable_vat_amount,0)+r.self_recoverable_vat_amount ELSE 0 END,
    CASE WHEN r.direction='purchase' THEN r.vat_amount+r.self_vat_amount ELSE 0 END,0,0,0,0,0,FALSE
  FROM invoice_vat_reviews r JOIN invoices i ON i.id=r.invoice_id AND i.company_id=r.company_id WHERE r.company_id=$1
  UNION ALL
  SELECT 'invoice_adjustment',a.id,a.external_number,a.adjustment_date,FALSE,TRUE,CASE WHEN a.direction='sales' THEN s.sign*a.vat_amount ELSE s.sign*x.self END,
    CASE WHEN a.direction='purchase' THEN s.sign*x.rec ELSE 0 END,
    CASE WHEN a.direction='purchase' THEN s.sign*(a.vat_amount+x.self) ELSE 0 END,0,0,0,0,0,FALSE
  FROM invoice_adjustments a CROSS JOIN LATERAL (SELECT CASE WHEN a.adjustment_type='credit' THEN -1 ELSE 1 END sign) s
    CROSS JOIN LATERAL (SELECT COALESCE(SUM(l.self_vat_amount),0) self,COALESCE(SUM(COALESCE(line_recoverable(a.direction,CASE WHEN l.self_vat_amount IS NULL THEN l.vat_treatment ELSE 'standard' END,COALESCE(l.self_vat_amount,l.vat_amount),l.vat_recoverability,l.vat_recoverable_percent),0)),0) rec
      FROM invoice_adjustment_lines l WHERE l.adjustment_id=a.id AND l.company_id=a.company_id) x
    WHERE a.company_id=$1 AND a.status='approved'
), joined AS (
  SELECT COALESCE(t.subject_type,p.subject_type) subject_type,COALESCE(t.subject_id,p.subject_id) subject_id,t.label,t.tax_date,COALESCE(t.reviewable,FALSE) reviewable,COALESCE(t.reviewed,FALSE) reviewed,
    CASE WHEN t.reviewed AND (t.reviewable OR t.subject_type<>'document') THEN COALESCE(t.bo,0)+COALESCE(t.ao,0) ELSE 0 END eo,CASE WHEN t.reviewed AND (t.reviewable OR t.subject_type<>'document') THEN COALESCE(t.bi,0)+COALESCE(t.ai,0) ELSE 0 END ei,
    COALESCE(p.o,0) po,COALESCE(p.i,0) pi,COALESCE(p.ro,0) pro,COALESCE(p.ri,0) pri,p.first_on,
    CASE WHEN t.tax_date BETWEEN $2::date AND $3::date AND t.reviewed THEN COALESCE(t.bo,0) ELSE 0 END+COALESCE(t.aro,0) ro,CASE WHEN t.tax_date BETWEEN $2::date AND $3::date AND t.reviewed THEN COALESCE(t.bi,0) ELSE 0 END+COALESCE(t.ari,0) ri,
    CASE WHEN t.tax_date BETWEEN $2::date AND $3::date THEN COALESCE(t.bg,0) ELSE 0 END+COALESCE(t.arg,0) rg
  FROM items t FULL JOIN posted p ON p.subject_type=t.subject_type AND p.subject_id=t.subject_id
  WHERE CASE WHEN $4::text IS NULL THEN t.tax_date BETWEEN $2::date AND $3::date OR COALESCE(t.adjusted_in_range,FALSE) OR COALESCE(p.in_range,FALSE)
    ELSE COALESCE(t.subject_type,p.subject_type)=$4 AND COALESCE(t.subject_id,p.subject_id)=$5::uuid END
)
SELECT x.subject_type,x.subject_id,CASE WHEN x.subject_type='journal' THEN (SELECT COALESCE(j.reference,j.description) FROM journal_entries j WHERE j.id=x.subject_id) ELSE x.label END label,
  x.tax_date::text,x.first_on::text,x.reviewable,x.reviewed,x.eo::numeric(18,2)::text eo,x.ei::numeric(18,2)::text ei,x.po::numeric(18,2)::text po,x.pi::numeric(18,2)::text pi,
  x.ro::numeric(18,2)::text ro,x.ri::numeric(18,2)::text ri,x.rg::numeric(18,2)::text rg,x.pro::numeric(18,2)::text pro,x.pri::numeric(18,2)::text pri
FROM joined x ORDER BY COALESCE(x.tax_date,x.first_on),x.subject_type,x.subject_id`;

/**
 * Dates looked up only for items whose VAT differs: the date of the item's own recognition entry (an entry without any VAT line leaves no trace on the VAT accounts), and the date
 * of a document that can no longer be posted on its own date. Kept out of ITEMS_SQL: its cost estimate made PostgreSQL compile the query (JIT) for seconds on a few thousand items.
 */
const DATES_SQL = `SELECT x.subject_type,x.subject_id,
  CASE WHEN x.subject_type='document' THEN (SELECT MIN(j.accounting_date) FROM journal_entries j WHERE j.company_id=$1 AND j.status='posted' AND ((j.source_type='obligation' AND j.source_id IN (SELECT o.id FROM obligations o WHERE o.company_id=$1 AND o.document_id=x.subject_id))
      OR (j.source_type='custody_allocation' AND (j.source_id IN (SELECT a.id FROM custody_document_allocations a WHERE a.company_id=$1 AND a.document_id=x.subject_id) OR j.id IN (SELECT pc.original_journal_id FROM posted_source_corrections pc WHERE pc.company_id=$1 AND pc.document_id=x.subject_id)))
      OR (j.source_type='personal_payment' AND j.source_id IN (SELECT q.id FROM personal_payments q WHERE q.company_id=$1 AND q.document_id=x.subject_id))))
    WHEN x.subject_type='invoice' THEN (SELECT MIN(j.accounting_date) FROM obligations o JOIN journal_entries j ON j.company_id=o.company_id AND j.source_type='obligation' AND j.source_id=o.id AND j.status='posted' WHERE o.company_id=$1 AND o.invoice_id=x.subject_id)
    ELSE (SELECT MIN(j.accounting_date) FROM journal_entries j WHERE j.company_id=$1 AND j.source_type='invoice_adjustment' AND j.source_id=x.subject_id AND j.status='posted') END::text recognised_on,
  CASE WHEN x.subject_type='document' THEN (SELECT d.document_date::text FROM documents d WHERE d.id=x.subject_id AND d.company_id=$1 AND (NOT EXISTS (SELECT 1 FROM fiscal_years f WHERE f.company_id=$1 AND f.status='open' AND d.document_date BETWEEN f.start_date AND f.end_date)
    OR EXISTS (SELECT 1 FROM ledger_source_authority a WHERE a.company_id=$1 AND a.status='active' AND d.document_date BETWEEN a.from_date AND a.to_date))) END late
FROM unnest($2::text[],$3::uuid[]) x(subject_type,subject_id)`;

type Row = { subject_type: VatSubjectType; subject_id: string; label: string | null; tax_date: string | null; first_on: string | null; reviewable: boolean; reviewed: boolean; recognised_on: string | null; late: string | null }
  & Record<'eo' | 'ei' | 'po' | 'pi' | 'ro' | 'ri' | 'rg' | 'pro' | 'pri', string>;

function toItem(row: Row, segments: readonly VatSegment[], start: string, end: string): VatIntegrityItem {
  const [eo, ei, po, pi] = [toHalalas(row.eo), toHalalas(row.ei), toHalalas(row.po), toHalalas(row.pi)];
  const needsReview = row.subject_type === 'document' && row.reviewable && !row.reviewed && (po !== 0n || pi !== 0n);
  const outside = (eo !== 0n || ei !== 0n) && !!row.tax_date && row.tax_date >= start && row.tax_date <= end && !segmentAt(segments, row.tax_date);
  const equal = eo === po && ei === pi;
  const status: VatItemStatus = needsReview ? 'review_required' : outside ? 'outside_registration' : !equal ? (row.subject_type === 'journal' ? 'untraced' : row.recognised_on || po !== 0n || pi !== 0n ? 'difference' : 'not_recognised')
    : row.ro === row.pro && row.ri === row.pri ? 'reconciled' : 'timing_difference';
  return {
    subject_type: row.subject_type, subject_id: row.subject_id, label: row.label, tax_date: row.tax_date, first_posted_on: [row.first_on, row.recognised_on].filter((x): x is string => x !== null).sort()[0] ?? null, status,
    expected_output: row.eo, expected_input: row.ei, posted_output: row.po, posted_input: row.pi, correction_output: fromHalalas(eo - po), correction_input: fromHalalas(ei - pi),
    range: { reported_output: row.ro, reported_input: row.ri, posted_output: row.pro, posted_input: row.pri }, late_document_date: row.late,
    correctable: status === 'difference' || status === 'untraced' || (status === 'not_recognised' && row.late !== null),
  };
}

async function loadRows(db: QueryRunner, companyId: string, start: string, end: string, subject: { type: string; id: string } | null = null): Promise<Row[]> {
  const rows = (await db.query<Row>(ITEMS_SQL, [companyId, start, end, subject?.type ?? null, subject?.id ?? null])).rows;
  const open = rows.filter((r) => r.subject_type !== 'journal' && (toHalalas(r.eo) !== toHalalas(r.po) || toHalalas(r.ei) !== toHalalas(r.pi)));
  const dates = open.length ? (await db.query<Pick<Row, 'subject_type' | 'subject_id' | 'recognised_on' | 'late'>>(DATES_SQL, [companyId, open.map((r) => r.subject_type), open.map((r) => r.subject_id)])).rows : [];
  const found = new Map(dates.map((x) => [`${x.subject_type}:${x.subject_id}`, x]));
  return rows.map((r) => { const x = found.get(`${r.subject_type}:${r.subject_id}`); return { ...r, recognised_on: x?.recognised_on ?? null, late: x?.late ?? null }; });
}

/** Null when the company has no approved registered (or formerly registered) profile. */
export async function loadVatLedgerIntegrity(db: QueryRunner, companyId: string, start: string, end: string): Promise<VatLedgerIntegrity | null> {
  const segments = await loadVatSegments(db, companyId);
  if (!segments.some((s) => s.from <= end)) return null;
  const mapped = await currentVatAccounts(db, companyId);
  const rows = await loadRows(db, companyId, start, end);
  const items = rows.map((row) => toItem(row, segments, start, end));
  const sum = (list: VatIntegrityItem[], pick: (x: VatIntegrityItem) => bigint) => fromHalalas(list.reduce((total, x) => total + pick(x), 0n));
  const ok = (x: VatIntegrityItem) => x.status === 'reconciled' || x.status === 'timing_difference';
  const timing = items.filter((x) => x.status === 'timing_difference'), unresolved = items.filter((x) => !ok(x));
  const gap = (side: 'output' | 'input') => (x: VatIntegrityItem) => toHalalas(x.range[`reported_${side}`]) - toHalalas(x.range[`posted_${side}`]);
  const side = <S extends 'output' | 'input'>(s: S) => ({
    [`reported_${s}`]: sum(items, (x) => toHalalas(x.range[`reported_${s}`])), [`posted_${s}`]: sum(items, (x) => toHalalas(x.range[`posted_${s}`])),
    [`timing_${s}`]: sum(timing, gap(s)), [`unresolved_${s}`]: sum(unresolved, gap(s)),
  });
  return {
    missing_accounts: (['output', 'input', 'settlement'] as const).filter((k) => !mapped[k]).map((k) => `vat_${k}` as const), unresolved, timing, items,
    totals: { ...side('output'), ...side('input'), gross_input: fromHalalas(rows.reduce((total, r) => total + toHalalas(r.rg), 0n)) } as VatLedgerIntegrity['totals'],
  };
}

/** One item over all dates, for its correction journal and for posting controls. */
export async function loadVatItem(db: QueryRunner, companyId: string, type: VatSubjectType, id: string): Promise<VatIntegrityItem | null> {
  const row = (await loadRows(db, companyId, '0001-01-01', '9999-12-31', { type, id }))[0];
  return row ? toItem(row, [{ from: '0001-01-01', to: null, frequency: null, number: null }], '0001-01-01', '9999-12-31') : null;
}

/** The part a user sees and a return stores: every difference and timing item, without the reconciled ones. */
export const integrityView = ({ items, ...rest }: VatLedgerIntegrity) => ({ ...rest, checked_items: items.length });
export type VatIntegrityView = ReturnType<typeof integrityView>;
export const vatLedgerBlockers = (integrity: VatLedgerIntegrity) => integrity.unresolved.length + integrity.missing_accounts.length;
