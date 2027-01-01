import type { Pool, PoolClient } from 'pg';
import { fromHalalas, toHalalas } from './vat-invoice';
import { currentVatAccounts, loadVatItem, VatIntegrityItem, VatSubjectType } from './vat-ledger-integrity';
import type { RequiredRestatement } from '../accounting/asset-disposal-posting';

/**
 * Contract of a VAT correction journal (G-04). It moves the ledger to the VAT the returns carry for ONE item, in one entry dated in an open period; the journal, review or
 * return that was wrong is never edited. An error first posted in a fiscal year that is already closed follows IAS 8: a written materiality assessment, and for a material
 * error the retained earnings account instead of the income account, plus an approved restatement of every closed year it affects.
 */
type Runner = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
export const VAT_CORRECTION_COLUMN: Record<VatSubjectType, string> = { document: 'document_id', invoice: 'invoice_id', invoice_adjustment: 'invoice_adjustment_id', journal: 'subject_journal_id' };

export interface VatCorrectionPlan {
  item: VatIntegrityItem;
  /** Signed net debit per VAT account. */
  vatLines: Array<{ account_id: string; amount: bigint }>;
  /** Net debit of the balancing line; zero when the VAT only moves between the VAT accounts. */
  offset: bigint;
  /** Set when the error was first posted in a fiscal year that is closed now. */
  errorYear: { id: string; name: string; start_date: string; end_date: string } | null;
}

/** Null when the ledger already agrees with the returns for this item, or when it must first be reviewed or posted. */
export async function planVatCorrection(client: Runner, companyId: string, type: VatSubjectType, id: string): Promise<VatCorrectionPlan | { item: VatIntegrityItem | null; missing: Array<'vat_output' | 'vat_input'> } | null> {
  const item = await loadVatItem(client, companyId, type, id);
  if (!item?.correctable) return { item, missing: [] };
  const output = toHalalas(item.correction_output), input = toHalalas(item.correction_input);
  let vatLines: VatCorrectionPlan['vatLines'];
  if (type === 'journal') {
    // An entry without a source document is undone on the very accounts it used, also when one of them is no longer the mapped VAT account.
    vatLines = (await client.query<{ account_id: string; net: string }>(
      `SELECT l.account_id,SUM(l.debit-l.credit)::numeric(18,2)::text net FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id
         JOIN vat_accounts v ON v.company_id=l.company_id AND v.account_id=l.account_id AND v.kind IN ('output','input')
        WHERE j.company_id=$1 AND j.status='posted' AND (j.id=$2 OR j.reversal_of_journal_id=$2 OR EXISTS(SELECT 1 FROM vat_corrections c WHERE c.company_id=$1 AND c.subject_journal_id=$2 AND c.journal_entry_id IN (j.id,j.reversal_of_journal_id)))
        GROUP BY l.account_id HAVING SUM(l.debit-l.credit)<>0 ORDER BY l.account_id`, [companyId, id])).rows.map((x) => ({ account_id: x.account_id, amount: -toHalalas(x.net) }));
  } else {
    const accounts = await currentVatAccounts(client, companyId);
    const missing = [...(output !== 0n && !accounts.output ? ['vat_output' as const] : []), ...(input !== 0n && !accounts.input ? ['vat_input' as const] : [])];
    if (missing.length) return { item, missing };
    vatLines = [...(output !== 0n ? [{ account_id: accounts.output!, amount: -output }] : []), ...(input !== 0n ? [{ account_id: accounts.input!, amount: input }] : [])];
  }
  const errorYear = (await client.query<{ id: string; name: string; start_date: string; end_date: string }>(
    "SELECT id,name,start_date::text,end_date::text FROM fiscal_years WHERE company_id=$1 AND status='closed' AND $2::date BETWEEN start_date AND end_date", [companyId, item.first_posted_on ?? item.late_document_date])).rows[0] ?? null;
  return { item, vatLines, offset: output - input, errorYear };
}
export const isVatCorrectionPlan = (plan: Awaited<ReturnType<typeof planVatCorrection>>): plan is VatCorrectionPlan => !!plan && 'vatLines' in plan;

/** Balances a restatement of each closed year must carry: the VAT accounts in every year since the error, an income account only in the year of the error. */
export async function requiredVatRestatements(client: Runner, companyId: string, plan: VatCorrectionPlan, offset: { account_id: string; income: boolean } | null, accountingDate: string): Promise<RequiredRestatement[]> {
  if (!plan.errorYear) return [];
  const years = (await client.query<{ id: string; name: string }>("SELECT id,name FROM fiscal_years WHERE company_id=$1 AND status='closed' AND end_date>=$2::date AND end_date<$3::date ORDER BY end_date", [companyId, plan.errorYear.end_date, accountingDate])).rows;
  return years.map((year) => ({ fiscal_year_id: year.id, name: year.name,
    balances: [...plan.vatLines, ...(offset && plan.offset !== 0n && (!offset.income || year.id === plan.errorYear!.id) ? [{ account_id: offset.account_id, amount: plan.offset }] : [])] }));
}

const INCOME = ['revenue', 'expense'];
export const isIncomeAccount = (accountType: string) => INCOME.includes(accountType);

/** Posting-time contract: exactly the lines that close the difference as it stands now, for the recorded correction and nothing else. */
export async function vatCorrectionIsExact(client: PoolClient, companyId: string, journalId: string, correctionId: string): Promise<boolean> {
  const row = (await client.query<{ type: VatSubjectType; subject_id: string; output: string; input: string; offset_account_id: string | null; offset_type: string | null; retained: string | null; materiality: string | null; date: string; journal_entry_id: string; same_date: boolean }>(
    `SELECT CASE WHEN c.document_id IS NOT NULL THEN 'document' WHEN c.invoice_id IS NOT NULL THEN 'invoice' WHEN c.invoice_adjustment_id IS NOT NULL THEN 'invoice_adjustment' ELSE 'journal' END type,
            COALESCE(c.document_id,c.invoice_id,c.invoice_adjustment_id,c.subject_journal_id) subject_id,c.output_vat_amount::text output,c.input_vat_amount::text input,c.offset_account_id,a.account_type offset_type,
            c.retained_earnings_account_id retained,c.prior_period_materiality materiality,c.accounting_date::text date,c.journal_entry_id,c.accounting_date=j.accounting_date same_date
       FROM vat_corrections c JOIN journal_entries j ON j.id=c.journal_entry_id AND j.company_id=c.company_id LEFT JOIN accounts a ON a.id=c.offset_account_id AND a.company_id=c.company_id
      WHERE c.id=$1 AND c.company_id=$2`, [correctionId, companyId])).rows[0];
  if (!row || row.journal_entry_id !== journalId || !row.same_date) return false;
  const plan = await planVatCorrection(client, companyId, row.type, row.subject_id);
  if (!isVatCorrectionPlan(plan) || plan.item.correction_output !== fromHalalas(toHalalas(row.output)) || plan.item.correction_input !== fromHalalas(toHalalas(row.input))) return false;
  if ((plan.errorYear !== null) !== (row.materiality !== null)) return false;
  const income = row.offset_type !== null && isIncomeAccount(row.offset_type);
  if (row.materiality === 'material') {
    if ((row.retained !== null) !== income) return false;
    const required = await requiredVatRestatements(client, companyId, plan, row.offset_account_id ? { account_id: row.offset_account_id, income } : null, row.date);
    const linked = (await client.query<{ fiscal_year_id: string }>('SELECT fiscal_year_id FROM asset_restatement_links WHERE company_id=$1 AND vat_correction_id=$2', [companyId, correctionId])).rows.map((x) => x.fiscal_year_id);
    if (required.some((year) => !linked.includes(year.fiscal_year_id))) return false;
  }
  const expected = new Map(plan.vatLines.map((x) => [x.account_id, x.amount]));
  if (plan.offset !== 0n) expected.set(row.retained ?? row.offset_account_id!, plan.offset);
  const lines = (await client.query<{ account_id: string; net: string }>('SELECT account_id,(debit-credit)::numeric(18,2)::text net FROM journal_lines WHERE journal_entry_id=$1 AND company_id=$2', [journalId, companyId])).rows;
  return lines.length === expected.size && lines.every((x) => expected.get(x.account_id) === toHalalas(x.net));
}
