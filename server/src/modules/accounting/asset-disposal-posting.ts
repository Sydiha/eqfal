import { PoolClient } from 'pg';
import { cents, money, signedCents } from '../fixed-assets/depreciation-schedule';
import { pendingLineAssetCost } from '../invoices/purchase-lines';

/**
 * Accounting contract of an asset disposal (EQFAL-REMEDIATION-001, G-02), IAS 16.67-71:
 *   Dr accumulated depreciation (up to the actual disposal date) · Dr the account(s) the linked sale or claim was credited to, by the net proceeds · Dr loss
 *   Cr asset cost · Cr gain
 * The proceeds were recognised once, by the sale invoice or the claim; debiting the same account here leaves only the gain or loss in profit or loss, outside revenue.
 * Nothing is guessed: a proceeds source that is not posted, or proceeds above what it still carries, blocks the posting.
 */
type QueryRunner = Pick<PoolClient, 'query'>;

export const DISPOSAL_ERROR_CODES = [
  'ASSET_DISPOSAL_NOT_FOUND', 'ASSET_DISPOSAL_ALREADY_POSTED', 'ASSET_COST_CORRECTION_REQUIRED', 'ASSET_DISPOSAL_ACCOUNTS_INCOMPLETE', 'ASSET_DISPOSAL_PROCEEDS_SOURCE_REQUIRED', 'ASSET_DISPOSAL_PROCEEDS_NOT_POSTED',
  'ASSET_DISPOSAL_PROCEEDS_EXCEED_SOURCE', 'ASSET_DISPOSAL_EXCESS_DEPRECIATION_NOT_CORRECTED', 'ASSET_RESTATEMENT_REQUIRED', 'ASSET_DISPOSAL_JOURNAL_MISMATCH',
] as const;
export type DisposalErrorCode = (typeof DISPOSAL_ERROR_CODES)[number];
export class DisposalJournalBlockedError extends Error {
  constructor(readonly code: DisposalErrorCode, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export type DisposalRow = {
  id: string; asset_id: string; disposal_type: 'sale' | 'scrap_write_off' | 'other'; disposal_date: string; accounting_date: string; disposal_proceeds: string;
  source_sale_document_id: string | null; source_obligation_id: string | null; proceeds_cash_account_id: string | null;
  prior_period_materiality: 'not_material' | 'material' | null; retained_earnings_account_id: string | null; calculated_gain_loss: string; nbv_at_disposal: string;
  asset_number: string; asset_name: string; acquisition_cost: string; accumulated: string;
  asset_account_id: string | null; accumulated_depreciation_account_id: string | null; depreciation_expense_account_id: string | null; disposal_year_closed: boolean;
};
export type ExcessEntry = { id: string; period_end: string; amount: string; fiscal_year_id: string | null; year_closed: boolean; month_closed: boolean };
export type ClearingAccount = { account_id: string; available: bigint; closed_year: boolean };
export type DisposalPlan = {
  row: DisposalRow; excess: ExcessEntry[]; clearing: ClearingAccount[];
  /** Proposed proceeds lines; the accountant may split the same total differently inside what each account still carries. */
  proceeds: Array<{ account_id: string; amount: string }>;
  gainLoss: bigint; resultCategory: 'other_income' | 'other_expense' | 'retained_earnings' | null;
};

export async function loadDisposal(client: QueryRunner, companyId: string, disposalId: string, lock = false): Promise<DisposalRow> {
  const row = (await client.query<DisposalRow>(
    `SELECT d.id,d.asset_id,d.disposal_type,d.disposal_date::text,COALESCE(d.accounting_date,d.disposal_date)::text accounting_date,d.disposal_proceeds::text,
            d.source_sale_document_id,d.source_obligation_id,d.proceeds_cash_account_id,d.prior_period_materiality,d.retained_earnings_account_id,
            d.calculated_gain_loss::text,d.nbv_at_disposal::text,a.asset_number,a.name asset_name,a.acquisition_cost::text,
            (a.opening_accumulated_depreciation+asset_effective_depreciation(a.company_id,a.id,d.disposal_date))::numeric(18,2)::text accumulated,
            COALESCE(p.asset_account_id,c.asset_account_id) asset_account_id,COALESCE(p.accumulated_depreciation_account_id,c.accumulated_depreciation_account_id) accumulated_depreciation_account_id,
            COALESCE(p.depreciation_expense_account_id,c.depreciation_expense_account_id) depreciation_expense_account_id,
            EXISTS(SELECT 1 FROM fiscal_years f WHERE f.company_id=d.company_id AND f.status='closed' AND d.disposal_date BETWEEN f.start_date AND f.end_date) disposal_year_closed
       FROM asset_disposals d JOIN fixed_assets a ON a.id=d.asset_id AND a.company_id=d.company_id
       JOIN asset_categories c ON c.id=a.asset_category_id AND c.company_id=a.company_id
       LEFT JOIN asset_category_depreciation_policies p ON p.id=a.depreciation_policy_version_id AND p.company_id=a.company_id
      WHERE d.id=$1 AND d.company_id=$2${lock ? ' FOR UPDATE OF d,a' : ''}`, [disposalId, companyId])).rows[0];
  if (!row) throw new DisposalJournalBlockedError('ASSET_DISPOSAL_NOT_FOUND', 'Asset disposal not found');
  return row;
}

/** Depreciation still charged for periods that end after the actual disposal date. */
export async function loadExcessDepreciation(client: QueryRunner, companyId: string, assetId: string, disposalDate: string): Promise<ExcessEntry[]> {
  return (await client.query<ExcessEntry>(
    `SELECT x.* FROM (SELECT e.id,e.period_end::text,(e.depreciation_amount+COALESCE((SELECT SUM(l.amount) FROM asset_depreciation_adjustment_lines l WHERE l.company_id=e.company_id AND l.depreciation_entry_id=e.id),0))::numeric(18,2)::text amount,
            f.id fiscal_year_id,COALESCE(f.status='closed',false) year_closed,
            EXISTS(SELECT 1 FROM monthly_close_periods m WHERE m.company_id=e.company_id AND m.status='closed' AND e.period_end BETWEEN m.period_start AND m.period_end) month_closed
       FROM asset_depreciation_entries e LEFT JOIN fiscal_years f ON f.company_id=e.company_id AND e.period_end BETWEEN f.start_date AND f.end_date
      WHERE e.company_id=$1 AND e.asset_id=$2 AND e.status='posted' AND e.period_end>$3) x WHERE x.amount::numeric<>0 ORDER BY x.period_end`, [companyId, assetId, disposalDate])).rows;
}

/** Obligations of a proceeds source ($2 sale document, $3 receivable): the receivable itself, the document's own, or the one of its approved sales invoice. */
export const PROCEEDS_OBLIGATIONS_SQL = `SELECT o.id FROM obligations o WHERE o.company_id=$1 AND o.direction='receivable' AND NOT o.is_cancelled AND (o.id=$3::uuid OR o.document_id=$2::uuid
  OR o.invoice_id IN (SELECT il.invoice_id FROM invoice_source_links il JOIN invoices i ON i.id=il.invoice_id AND i.company_id=il.company_id AND i.status='approved' AND i.direction='sales' WHERE il.company_id=$1 AND il.document_id=$2::uuid))`;

/** Other disposals ($4 = this one) paid from the same source, whichever way they were linked to it. Needs the CTE `obligation`. */
const SAME_SOURCE_DISPOSALS_SQL = `SELECT x.id,x.disposal_proceeds FROM asset_disposals x WHERE x.company_id=$1 AND x.id<>$4 AND (
  x.source_sale_document_id=$2::uuid OR x.source_obligation_id IN (SELECT id FROM obligation)
  OR x.source_sale_document_id IN (SELECT o.document_id FROM obligations o WHERE o.company_id=$1 AND o.id IN (SELECT id FROM obligation)
    UNION SELECT il.document_id FROM invoice_source_links il JOIN obligations o ON o.invoice_id=il.invoice_id AND o.company_id=il.company_id WHERE il.company_id=$1 AND o.id IN (SELECT id FROM obligation)))`;

const NO_ID = '00000000-0000-0000-0000-000000000000';
type ProceedsSource = { source_sale_document_id: string | null; source_obligation_id: string | null };

/** Serialises every disposal of one source, so together they can never use more than it carries. */
export async function lockProceedsSource(client: QueryRunner, companyId: string, row: ProceedsSource) {
  const key = (await client.query<{ id: string }>(`${PROCEEDS_OBLIGATIONS_SQL} ORDER BY o.id LIMIT 1`, [companyId, row.source_sale_document_id, row.source_obligation_id])).rows[0]?.id ?? row.source_sale_document_id;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`asset-proceeds:${companyId}:${key}`]);
}
/** Proceeds already recorded by other disposals of the same source, posted or not. */
export async function otherProceeds(client: QueryRunner, companyId: string, row: ProceedsSource, disposalId = NO_ID): Promise<bigint> {
  return cents((await client.query<{ total: string }>(`WITH obligation AS (${PROCEEDS_OBLIGATIONS_SQL}) SELECT COALESCE(SUM(disposal_proceeds),0)::numeric(18,2)::text total FROM (${SAME_SOURCE_DISPOSALS_SQL}) s`,
    [companyId, row.source_sale_document_id, row.source_obligation_id, disposalId])).rows[0]!.total)!;
}

/** Net credit per account that the proceeds source has posted (VAT, cash and the receivable excluded), reduced by its credit notes and by other posted disposals. */
export async function loadClearingAccounts(client: QueryRunner, companyId: string, row: Pick<DisposalRow, 'id' | 'source_sale_document_id' | 'source_obligation_id'>): Promise<ClearingAccount[]> {
  const rows = (await client.query<{ account_id: string; net: string; closed_year: boolean }>(
    `WITH obligation AS (${PROCEEDS_OBLIGATIONS_SQL}), recognition AS (
       SELECT j.id,j.fiscal_year_id FROM journal_entries j WHERE j.company_id=$1 AND j.status='posted' AND (
         (j.source_type='obligation' AND j.source_id IN (SELECT id FROM obligation))
         OR (j.source_type='invoice_adjustment' AND j.source_id IN (SELECT n.id FROM invoice_adjustments n JOIN obligations o ON o.invoice_id=n.original_invoice_id AND o.company_id=n.company_id WHERE n.company_id=$1 AND o.id IN (SELECT id FROM obligation)))
         OR (j.source_type='document_settlement' AND NOT EXISTS(SELECT 1 FROM obligation) AND j.source_id IN (SELECT s.id FROM document_settlements s WHERE s.company_id=$1 AND s.document_id=$2::uuid)))
     ), used AS (
       SELECT l.account_id,SUM(l.debit) amount FROM (${SAME_SOURCE_DISPOSALS_SQL}) x JOIN journal_entries j ON j.company_id=$1 AND j.source_type='asset_disposal' AND j.source_id=x.id AND j.status='posted'
         JOIN journal_lines l ON l.journal_entry_id=j.id AND l.company_id=j.company_id GROUP BY l.account_id)
     SELECT l.account_id,(SUM(l.credit-l.debit)-COALESCE(MAX(u.amount),0))::numeric(18,2)::text net,BOOL_OR(f.status='closed') closed_year
       FROM recognition r JOIN fiscal_years f ON f.id=r.fiscal_year_id JOIN journal_lines l ON l.journal_entry_id=r.id AND l.company_id=$1
       JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id LEFT JOIN used u ON u.account_id=l.account_id
      WHERE a.cash_role='non_cash' AND a.account_type<>'asset' AND COALESCE(l.memo,'') NOT IN ('VAT_INPUT','VAT_OUTPUT')
        AND NOT EXISTS(SELECT 1 FROM invoice_account_mappings m WHERE m.company_id=$1 AND m.account_id=a.id AND m.mapping_key LIKE 'vat%')
      GROUP BY l.account_id HAVING SUM(l.credit-l.debit)-COALESCE(MAX(u.amount),0)>0 ORDER BY SUM(l.credit-l.debit) DESC,l.account_id`,
    [companyId, row.source_sale_document_id, row.source_obligation_id, row.id])).rows;
  return rows.map((x) => ({ account_id: x.account_id, available: signedCents(x.net), closed_year: x.closed_year }));
}

export async function planAssetDisposal(client: QueryRunner, companyId: string, disposalId: string, lock = false): Promise<DisposalPlan> {
  const row = await loadDisposal(client, companyId, disposalId, lock);
  if (!row.asset_account_id || !row.accumulated_depreciation_account_id) throw new DisposalJournalBlockedError('ASSET_DISPOSAL_ACCOUNTS_INCOMPLETE', 'The asset category accounts are incomplete');
  const cost = await pendingLineAssetCost(client, companyId, row.asset_id);
  if (cost !== null) throw new DisposalJournalBlockedError('ASSET_COST_CORRECTION_REQUIRED', 'A note changed the cost of this asset after its disposal was recorded: cancel the disposal, correct the cost, then record it again', { expected_cost: cost });
  const proceeds = cents(row.disposal_proceeds)!, material = row.prior_period_materiality === 'material';
  const excess = await loadExcessDepreciation(client, companyId, row.asset_id, row.disposal_date);
  let clearing: ClearingAccount[] = [];
  const lines: Array<{ account_id: string; amount: string }> = [];
  if (proceeds > 0n) {
    if (row.proceeds_cash_account_id) lines.push({ account_id: row.proceeds_cash_account_id, amount: money(proceeds) });
    else {
      if (!row.source_sale_document_id && !row.source_obligation_id) throw new DisposalJournalBlockedError('ASSET_DISPOSAL_PROCEEDS_SOURCE_REQUIRED', 'Proceeds need a sale document, a recognised receivable or a cash account; cancel this disposal and record it again');
      if (lock) await lockProceedsSource(client, companyId, row);
      clearing = await loadClearingAccounts(client, companyId, row);
      if (!clearing.length) throw new DisposalJournalBlockedError('ASSET_DISPOSAL_PROCEEDS_NOT_POSTED', 'Post the journal of the linked sale or receivable first; the disposal clears the amount it recognised');
      if (clearing.reduce((sum, x) => sum + x.available, 0n) < proceeds) {
        throw new DisposalJournalBlockedError('ASSET_DISPOSAL_PROCEEDS_EXCEED_SOURCE', 'The proceeds exceed the net amount, without VAT, that the linked sale or receivable still carries', { available: money(clearing.reduce((sum, x) => sum + x.available, 0n)) });
      }
      let left = proceeds;
      for (const account of clearing) {
        const amount = account.available < left ? account.available : left;
        if (amount > 0n) lines.push({ account_id: material && account.closed_year ? row.retained_earnings_account_id! : account.account_id, amount: money(amount) });
        left -= amount;
      }
    }
  }
  const gainLoss = proceeds - (cents(row.acquisition_cost)! - signedCents(row.accumulated));
  const resultCategory = gainLoss === 0n ? null : material && row.disposal_year_closed ? 'retained_earnings' as const : gainLoss > 0n ? 'other_income' as const : 'other_expense' as const;
  return { row, excess, clearing, proceeds: lines, gainLoss, resultCategory };
}

/** Every closed fiscal year from the disposal to the posting whose statements a MATERIAL late disposal affects, with the balances its restatement must carry. */
export async function requiredDisposalRestatements(client: QueryRunner, companyId: string, plan: DisposalPlan) {
  if (plan.row.prior_period_materiality !== 'material') return [];
  const years = (await client.query<{ id: string; name: string; end_date: string; charged: string }>(
    `SELECT f.id,f.name,f.end_date::text,asset_effective_depreciation($1,$2,f.end_date)::numeric(18,2)::text charged FROM fiscal_years f
      WHERE f.company_id=$1 AND f.status='closed' AND f.end_date>=$3::date AND f.end_date<$4::date ORDER BY f.end_date`, [companyId, plan.row.asset_id, plan.row.disposal_date, plan.row.accounting_date])).rows;
  const opening = signedCents(plan.row.accumulated) - signedCents((await client.query<{ v: string }>('SELECT asset_effective_depreciation($1,$2,$3)::numeric(18,2)::text v', [companyId, plan.row.asset_id, plan.row.disposal_date])).rows[0]!.v);
  return years.map((year) => {
    const inYear = plan.excess.filter((e) => e.fiscal_year_id === year.id).reduce((sum, e) => sum + signedCents(e.amount), 0n);
    return { fiscal_year_id: year.id, name: year.name, balances: [
      { account_id: plan.row.asset_account_id!, amount: -cents(plan.row.acquisition_cost)! },
      { account_id: plan.row.accumulated_depreciation_account_id!, amount: opening + signedCents(year.charged) },
      ...(inYear ? [{ account_id: plan.row.depreciation_expense_account_id!, amount: -inYear }] : []),
    ].filter((x) => x.amount !== 0n) };
  });
}
export type RequiredRestatement = Awaited<ReturnType<typeof requiredDisposalRestatements>>[number];

/** Links approved restatements to a correction. Each affected closed year needs one that carries exactly the expected balances on the asset accounts. */
export async function linkRestatements(client: QueryRunner, companyId: string, required: RequiredRestatement[], restatementIds: string[], owner: { disposal_id: string } | { cost_correction_id: string } | { vat_correction_id: string }) {
  for (const year of required) {
    const rows = (await client.query<{ id: string; account_id: string; amount: string }>(
      `SELECT r.id,l.account_id,SUM(l.debit-l.credit)::numeric(18,2)::text amount FROM restatements r JOIN restatement_lines l ON l.restatement_id=r.id
        WHERE r.scope='company' AND r.company_id=$1 AND r.fiscal_year_id=$2 AND r.status='approved' AND r.id=ANY($3::uuid[])
          AND NOT EXISTS(SELECT 1 FROM asset_restatement_links k WHERE k.restatement_id=r.id) GROUP BY r.id,l.account_id`, [companyId, year.fiscal_year_id, restatementIds])).rows;
    const match = [...new Set(rows.map((x) => x.id))].find((id) => year.balances.every((b) => rows.some((x) => x.id === id && x.account_id === b.account_id && signedCents(x.amount) === b.amount)));
    if (!match) {
      throw new DisposalJournalBlockedError('ASSET_RESTATEMENT_REQUIRED', `An approved restatement of ${year.name} with the expected balances is required first`, {
        required: required.map((y) => ({ fiscal_year_id: y.fiscal_year_id, name: y.name, balances: y.balances.map((b) => ({ account_id: b.account_id, debit: b.amount > 0n ? money(b.amount) : '0.00', credit: b.amount < 0n ? money(-b.amount) : '0.00' })) })) });
    }
    await client.query('INSERT INTO asset_restatement_links(restatement_id,company_id,fiscal_year_id,disposal_id,cost_correction_id,vat_correction_id) VALUES($1,$2,$3,$4,$5,$6)',
      [match, companyId, year.fiscal_year_id, 'disposal_id' in owner ? owner.disposal_id : null, 'cost_correction_id' in owner ? owner.cost_correction_id : null, 'vat_correction_id' in owner ? owner.vat_correction_id : null]);
  }
}

/** Posting-time contract, whatever screen created the journal: exactly the derecognition lines, nothing else. */
export async function verifyAssetDisposalJournal(client: PoolClient, companyId: string, journalId: string, disposalId: string): Promise<void> {
  const plan = await planAssetDisposal(client, companyId, disposalId, true);
  const { row } = plan;
  if (plan.excess.length) throw new DisposalJournalBlockedError('ASSET_DISPOSAL_EXCESS_DEPRECIATION_NOT_CORRECTED', 'Depreciation was posted after the disposal date; post this disposal from the fixed assets screen, which also posts the correction');
  const required = await requiredDisposalRestatements(client, companyId, plan);
  if (required.length) {
    const linked = (await client.query<{ fiscal_year_id: string }>('SELECT fiscal_year_id FROM asset_restatement_links WHERE company_id=$1 AND disposal_id=$2', [companyId, disposalId])).rows.map((x) => x.fiscal_year_id);
    if (required.some((year) => !linked.includes(year.fiscal_year_id))) throw new DisposalJournalBlockedError('ASSET_RESTATEMENT_REQUIRED', 'A material prior-period disposal needs an approved restatement of every affected closed year');
  }
  const lines = (await client.query<{ account_id: string; debit: string; credit: string; statement_category: string; cash_role: string }>(
    `SELECT l.account_id,l.debit::text,l.credit::text,a.statement_category,a.cash_role FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
      WHERE l.journal_entry_id=$1 AND l.company_id=$2`, [journalId, companyId])).rows.map((x) => ({ ...x, debit: cents(x.debit)!, credit: cents(x.credit)! }));
  const mismatch = (message: string) => new DisposalJournalBlockedError('ASSET_DISPOSAL_JOURNAL_MISMATCH', message);
  const take = (test: (x: (typeof lines)[number]) => boolean) => { const at = lines.findIndex(test); return at < 0 ? null : lines.splice(at, 1)[0]!; };
  const cost = cents(row.acquisition_cost)!, accumulated = signedCents(row.accumulated);
  if (!take((x) => x.account_id === row.asset_account_id && x.credit === cost)) throw mismatch('The journal must credit the asset account by the full registered cost');
  if (accumulated > 0n && !take((x) => x.account_id === row.accumulated_depreciation_account_id && x.debit === accumulated)) throw mismatch('The journal must debit accumulated depreciation by the amount accumulated to the disposal date');
  if (plan.gainLoss !== 0n) {
    const size = plan.gainLoss > 0n ? plan.gainLoss : -plan.gainLoss, retained = plan.resultCategory === 'retained_earnings';
    const result = take((x) => (plan.gainLoss > 0n ? x.credit : x.debit) === size && (retained ? x.account_id === row.retained_earnings_account_id : x.statement_category === plan.resultCategory));
    if (!result) throw mismatch(retained ? 'The gain or loss of a material prior-period disposal must be posted to the retained earnings account' : plan.gainLoss > 0n ? 'The gain must be credited to an "other income" account' : 'The loss must be debited to an "other expense" account');
  }
  // What is left must be the proceeds, on the cash account or on the accounts the source credited, inside what each still carries.
  const allowed = new Map<string, bigint>();
  if (row.proceeds_cash_account_id) allowed.set(row.proceeds_cash_account_id, cents(row.disposal_proceeds)!);
  else for (const account of plan.clearing) {
    const id = row.prior_period_materiality === 'material' && account.closed_year ? row.retained_earnings_account_id! : account.account_id;
    allowed.set(id, (allowed.get(id) ?? 0n) + account.available);
  }
  let proceeds = 0n;
  for (const line of lines) {
    const available = allowed.get(line.account_id);
    if (line.credit !== 0n || available === undefined || line.debit > available) throw mismatch('The journal carries a line that does not belong to this disposal');
    allowed.set(line.account_id, available - line.debit); proceeds += line.debit;
  }
  if (proceeds !== cents(row.disposal_proceeds)!) throw mismatch('The proceeds lines must equal the recorded proceeds');
}

/** A correction of posted depreciation: accumulated depreciation against the expense account, or against retained earnings for a material closed-year part. */
export async function depreciationAdjustmentIsExact(client: QueryRunner, companyId: string, journalId: string, adjustmentId: string): Promise<boolean> {
  const row = (await client.query<{ amount: string; journal_entry_id: string; same_date: boolean; accumulated_account: string; expense_account: string; retained_account: string | null; prior: string; lines_total: string }>(
    `SELECT x.amount::text,x.journal_entry_id,(x.accounting_date=j.accounting_date) same_date,COALESCE(p.accumulated_depreciation_account_id,c.accumulated_depreciation_account_id) accumulated_account,
            COALESCE(p.depreciation_expense_account_id,c.depreciation_expense_account_id) expense_account,COALESCE(d.retained_earnings_account_id,k.retained_earnings_account_id) retained_account,
            (SELECT COALESCE(SUM(l.amount),0) FROM asset_depreciation_adjustment_lines l WHERE l.adjustment_id=x.id)::numeric(18,2)::text lines_total,
            (SELECT COALESCE(SUM(l.amount),0) FROM asset_depreciation_adjustment_lines l JOIN asset_depreciation_entries e ON e.id=l.depreciation_entry_id JOIN fiscal_years f ON f.company_id=x.company_id AND e.period_end BETWEEN f.start_date AND f.end_date AND f.status='closed' WHERE l.adjustment_id=x.id)::numeric(18,2)::text prior
       FROM asset_depreciation_adjustments x JOIN journal_entries j ON j.id=x.journal_entry_id AND j.company_id=x.company_id JOIN fixed_assets a ON a.id=x.asset_id AND a.company_id=x.company_id
       JOIN asset_categories c ON c.id=a.asset_category_id AND c.company_id=a.company_id LEFT JOIN asset_category_depreciation_policies p ON p.id=a.depreciation_policy_version_id AND p.company_id=a.company_id
       LEFT JOIN asset_disposals d ON d.id=x.disposal_id AND d.company_id=x.company_id LEFT JOIN asset_cost_corrections k ON k.id=x.cost_correction_id AND k.company_id=x.company_id
      WHERE x.id=$1 AND x.company_id=$2`, [adjustmentId, companyId])).rows[0];
  if (!row || row.journal_entry_id !== journalId || !row.same_date || row.lines_total !== row.amount) return false;
  const total = signedCents(row.amount), retained = row.retained_account ? signedCents(row.prior) : 0n;
  // Net debit expected per account: reducing accumulated depreciation debits it and credits the other side.
  const expected = new Map<string, bigint>([[row.accumulated_account, -total]]);
  if (total - retained !== 0n) expected.set(row.expense_account, total - retained);
  if (retained !== 0n) expected.set(row.retained_account!, retained);
  const lines = (await client.query<{ account_id: string; net: string }>('SELECT account_id,(debit-credit)::numeric(18,2)::text net FROM journal_lines WHERE journal_entry_id=$1 AND company_id=$2', [journalId, companyId])).rows;
  return lines.length === expected.size && lines.every((x) => expected.get(x.account_id) === signedCents(x.net));
}
