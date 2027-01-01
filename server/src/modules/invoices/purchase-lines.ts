import type { Pool, PoolClient } from 'pg';
import type { AuditLogRepository } from '../audit-log/audit-log.repository';
import { recoverableOf, SpecialVatLine, toHalalas, fromHalalas } from '../vat/vat-invoice';
import { loadVatSegments, segmentAt } from '../vat/vat-ledger-integrity';
import { InvoiceError } from './invoice.service';

/**
 * What a purchase line costs and where the cost goes.
 *  - account_id: an expense or asset account chosen on the line; without one the mapped purchase account is used;
 *  - asset_category_id: the line buys a fixed asset. The cost goes to the asset account of the category and the approval creates the draft asset of that line, so the purchase
 *    is entered once: the asset workflow never posts another acquisition entry.
 * Cost = net amount + the VAT the company does not recover (VAT charged by the supplier, VAT paid at customs, or VAT it accounts for itself).
 */
type Runner = Pick<Pool | PoolClient, 'query'>;
export type CostLine = SpecialVatLine & { net_amount: string };

/** Null when the recoverability of the line is not stated. */
export function purchaseLineCost(line: CostLine): bigint | null {
  const supplier = recoverableOf(line, 'supplier'), own = recoverableOf(line, 'self');
  return supplier === null || own === null ? null : toHalalas(line.net_amount) + toHalalas(line.vat_amount) - supplier + toHalalas(line.self_vat_amount) - own;
}

/** Accounts a purchase line may carry. Asset register accounts are reached through the asset category only, so that the register always follows the ledger. */
const LINE_ACCOUNT_SQL = `a.is_active AND a.cash_role='non_cash' AND a.account_type IN ('expense','asset')
  AND NOT EXISTS(SELECT 1 FROM vat_accounts v WHERE v.company_id=a.company_id AND v.account_id=a.id)
  AND NOT EXISTS(SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=a.company_id AND b.account_id=a.id)
  AND NOT EXISTS(SELECT 1 FROM invoice_account_mappings m WHERE m.company_id=a.company_id AND m.account_id=a.id AND m.mapping_key<>'purchase_expense')
  AND NOT EXISTS(SELECT 1 FROM asset_categories c WHERE c.company_id=a.company_id AND a.id IN (c.asset_account_id,c.accumulated_depreciation_account_id))
  AND NOT EXISTS(SELECT 1 FROM asset_category_depreciation_policies p WHERE p.company_id=a.company_id AND a.id IN (p.asset_account_id,p.accumulated_depreciation_account_id))`;

export async function purchaseLineOptions(db: Runner, companyId: string) {
  const accounts = (await db.query(`SELECT a.id,a.code,a.name,a.name_ar,a.name_en,a.account_type FROM accounts a WHERE a.company_id=$1 AND ${LINE_ACCOUNT_SQL} ORDER BY a.code,a.id`, [companyId])).rows;
  const categories = (await db.query(
    `SELECT c.id,c.code,c.name_ar,c.name_en FROM asset_categories c JOIN accounts a ON a.id=c.asset_account_id AND a.company_id=c.company_id AND a.is_active WHERE c.company_id=$1 ORDER BY c.code`, [companyId])).rows;
  return { accounts, asset_categories: categories };
}

/** Checks the account or asset category of every line and returns the account each line posts to (null = the mapped purchase account). */
export async function resolveLineAccounts(client: Runner, companyId: string, lines: ReadonlyArray<{ account_id?: string | null; asset_category_id?: string | null }>): Promise<Array<string | null>> {
  const accounts = [...new Set(lines.filter((l) => l.account_id && !l.asset_category_id).map((l) => l.account_id!))], categories = [...new Set(lines.map((l) => l.asset_category_id).filter((x): x is string => !!x))];
  const valid = new Set(accounts.length ? (await client.query<{ id: string }>(`SELECT a.id FROM accounts a WHERE a.company_id=$1 AND a.id=ANY($2::uuid[]) AND ${LINE_ACCOUNT_SQL}`, [companyId, accounts])).rows.map((x) => x.id) : []);
  const assets = new Map(categories.length ? (await client.query<{ id: string; account_id: string }>(
    'SELECT c.id,a.id account_id FROM asset_categories c JOIN accounts a ON a.id=c.asset_account_id AND a.company_id=c.company_id AND a.is_active WHERE c.company_id=$1 AND c.id=ANY($2::uuid[])', [companyId, categories])).rows.map((x) => [x.id, x.account_id]) : []);
  return lines.map((l, i) => {
    if (l.asset_category_id) {
      const account = assets.get(l.asset_category_id);
      if (!account) throw new InvoiceError(409, 'INVOICE_LINE_ASSET_CATEGORY_INVALID', 'Choose an asset category that has an active asset account', { line_number: i + 1 });
      return account;
    }
    if (l.account_id && !valid.has(l.account_id)) throw new InvoiceError(409, 'INVOICE_LINE_ACCOUNT_INVALID', 'Choose an active expense or asset account that is not a cash, bank, VAT, receivable or fixed asset account', { line_number: i + 1 });
    return l.account_id ?? null;
  });
}

/** Reverse charge needs a VAT-registered company on the tax point date; so does recovering import VAT. */
export async function assertSelfAssessment(client: PoolClient, companyId: string, taxPoint: string | null, lines: ReadonlyArray<{ vat_treatment: string | null; vat_recoverability?: string | null }>) {
  if (!taxPoint || !lines.some((l) => l.vat_treatment === 'reverse_charge' || (l.vat_treatment === 'import' && l.vat_recoverability !== null && l.vat_recoverability !== 'non_recoverable'))) return;
  if (segmentAt(await loadVatSegments(client, companyId), taxPoint)) return;
  throw new InvoiceError(409, 'INVOICE_VAT_REGISTRATION_REQUIRED', 'The company is not VAT-registered on the tax point date: reverse-charge VAT cannot be reported, and import VAT cannot be recovered');
}

export const assetLineReference = (invoiceNumber: string, lineNumber: number) => `Purchase invoice ${invoiceNumber}, line ${lineNumber}`;

/** The draft asset of an approved asset line. The asset team completes and approves it in the fixed assets screen; it never posts an acquisition entry. */
export async function createLineAsset(client: PoolClient, audit: AuditLogRepository, companyId: string, actor: string, line: { id: string; line_number: number; description: string; asset_category_id: string }, invoice: { number: string; date: string }, cost: string) {
  const asset = (await client.query(
    `INSERT INTO fixed_assets(company_id,asset_category_id,name,source_type,source_invoice_line_id,source_reference,acquisition_cost,acquisition_date,placed_in_service_date,depreciation_start_date,useful_life_months,residual_value,opening_accumulated_depreciation,created_by)
     SELECT $1,c.id,LEFT($3,300),'invoice_line',$4,$5,$6,$7,$7,CASE WHEN c.depreciable THEN $7::date END,CASE WHEN c.depreciable THEN c.default_useful_life_months END,0,0,$8 FROM asset_categories c WHERE c.id=$2 AND c.company_id=$1
     RETURNING *,acquisition_date::text,placed_in_service_date::text,depreciation_start_date::text`,
    [companyId, line.asset_category_id, line.description, line.id, assetLineReference(invoice.number, line.line_number), cost, invoice.date, actor])).rows[0];
  await audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'asset.create.from_invoice_line', entity_type: 'fixed_asset', entity_id: asset.id, before_data: null, after_data: asset as never }, client);
  return asset as { id: string };
}

export type LineAsset = { line_id: string; line_number: number; description: string; asset_category_id: string; account_id: string; invoice_id: string; invoice_number: string; date: string; cost: string };

/** Cost of an asset bought on an approved invoice line: the line, plus its approved debit notes, less its approved credit notes. A note registered after the disposal belongs to the disposal result, not to the cost. */
export async function lineAssetCost(client: Runner, companyId: string, lineId: string): Promise<LineAsset | null> {
  const line = (await client.query<CostLine & { line_number: number; description: string; asset_category_id: string; account_id: string; invoice_id: string; invoice_number: string; date: string }>(
    `SELECT l.line_number,l.description,l.asset_category_id,l.account_id,l.net_amount::text,l.vat_amount::text,l.vat_treatment,l.self_vat_amount::text,l.vat_recoverability,l.vat_recoverable_percent::text,i.id invoice_id,i.internal_number::text invoice_number,i.issue_date::text date
       FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id AND i.status='approved' AND i.direction='purchase' WHERE l.id=$2 AND l.company_id=$1 AND l.asset_category_id IS NOT NULL`, [companyId, lineId])).rows[0];
  if (!line) return null;
  const notes = (await client.query<CostLine & { adjustment_type: string }>(
    `SELECT a.adjustment_type,l.net_amount::text,l.vat_amount::text,l.vat_treatment,l.self_vat_amount::text,l.vat_recoverability,l.vat_recoverable_percent::text FROM invoice_adjustment_lines l JOIN invoice_adjustments a ON a.id=l.adjustment_id AND a.company_id=l.company_id AND a.status='approved'
      WHERE l.company_id=$1 AND l.invoice_line_id=$2 AND EXISTS(SELECT 1 FROM journal_entries j JOIN journal_lines x ON x.journal_entry_id=j.id AND x.company_id=j.company_id WHERE j.company_id=$1 AND j.source_type='invoice_adjustment' AND j.source_id=a.id AND x.account_id=$3)`,
    [companyId, lineId, line.account_id])).rows;
  const cost = notes.reduce((sum, n) => sum + (n.adjustment_type === 'credit' ? -1n : 1n) * (purchaseLineCost(n) ?? 0n), purchaseLineCost(line) ?? 0n);
  return { line_id: lineId, line_number: line.line_number, description: line.description, asset_category_id: line.asset_category_id, account_id: line.account_id, invoice_id: line.invoice_id, invoice_number: line.invoice_number, date: line.date, cost: fromHalalas(cost) };
}

/** The cost the register must carry for an asset bought on an invoice line, when a note changed it and the asset was not corrected yet. Null = the register is right (or the asset has another source). */
export async function pendingLineAssetCost(client: Runner, companyId: string, assetId: string): Promise<string | null> {
  const asset = (await client.query<{ line_id: string | null; cost: string }>('SELECT source_invoice_line_id line_id,acquisition_cost::text cost FROM fixed_assets WHERE company_id=$1 AND id=$2', [companyId, assetId])).rows[0];
  const line = asset?.line_id ? await lineAssetCost(client, companyId, asset.line_id) : null;
  return line && toHalalas(line.cost) !== toHalalas(asset!.cost) ? line.cost : null;
}

/** Posting check: the entry of a purchase invoice carries, on every fixed asset account, exactly the cost of its asset lines. */
export async function invoiceAssetLinesAreExact(client: Runner, companyId: string, journalId: string, invoiceId: string): Promise<boolean> {
  const lines = (await client.query<CostLine & { account_id: string }>(
    'SELECT account_id,net_amount::text,vat_amount::text,vat_treatment,self_vat_amount::text,vat_recoverability,vat_recoverable_percent::text FROM invoice_lines WHERE company_id=$1 AND invoice_id=$2 AND asset_category_id IS NOT NULL', [companyId, invoiceId])).rows;
  if (!lines.length) return true;
  const expected = new Map<string, bigint>();
  for (const l of lines) expected.set(l.account_id, (expected.get(l.account_id) ?? 0n) + (purchaseLineCost(l) ?? 0n));
  const posted = new Map((await client.query<{ account_id: string; net: string }>('SELECT account_id,SUM(debit-credit)::text net FROM journal_lines WHERE company_id=$1 AND journal_entry_id=$2 AND account_id=ANY($3::uuid[]) GROUP BY account_id', [companyId, journalId, [...expected.keys()]])).rows.map((x) => [x.account_id, toHalalas(x.net)]));
  return [...expected].every(([account, cost]) => posted.get(account) === cost);
}

export type NoteLineTarget = { account_id: string | null };
const recoverability = (l: CostLine) => (l.vat_recoverability === null || l.vat_recoverability === undefined ? null : `${l.vat_recoverability}:${l.vat_recoverability === 'partially_recoverable' ? Number(l.vat_recoverable_percent) : ''}`);
type OriginalLine = CostLine & { id: string; line_number: number; vat_rate: string; self_vat_rate: string | null; account_id: string | null; asset_category_id: string | null; vat_base_amount: string | null };

/**
 * The account of a note on an asset that was disposed of without gain or loss: a credit gives a gain, a debit gives a loss. Only accounts of that category are eligible; the single
 * one is used directly, and with several the user names one of them.
 */
async function disposedNoteAccount(client: Runner, companyId: string, type: 'credit' | 'debit', chosen: string | null, line: number): Promise<string> {
  const category = type === 'credit' ? 'other_income' : 'other_expense';
  const accounts = (await client.query<{ id: string; code: string; name: string; name_ar: string | null }>(
    `SELECT a.id,a.code,a.name,a.name_ar FROM accounts a WHERE a.company_id=$1 AND a.is_active AND a.statement_category=$2 AND a.account_type=$3
        AND NOT EXISTS(SELECT 1 FROM accounts child WHERE child.company_id=a.company_id AND child.parent_account_id=a.id) ORDER BY a.code`, [companyId, category, type === 'credit' ? 'revenue' : 'expense'])).rows;
  if (chosen) {
    if (!accounts.some((a) => a.id === chosen)) throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_INVALID', `Only an active account of ${category === 'other_income' ? 'other income' : 'other expense'} takes a note on an asset that was disposed of`, { line_number: line, category, accounts });
    return chosen;
  }
  if (accounts.length !== 1) throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_REQUIRED', `The asset left without gain or loss: choose the ${category === 'other_income' ? 'other income' : 'other expense'} account of this note`, { line_number: line, category, accounts });
  return accounts[0]!.id;
}

/**
 * The invoice line each purchase note line corrects, and the account it posts to. A line has to be named only where it matters: when the lines of the same VAT group use
 * different accounts or buy assets. A credit on an asset line lowers the cost of that asset, unless the asset was disposed of: then it belongs to the
 * result of the disposal (other income or other expense) in the period of the note, never to purchases.
 */
export async function resolveNoteLines(client: PoolClient, companyId: string, invoiceId: string, type: 'credit' | 'debit', noteId: string | null,
  lines: ReadonlyArray<CostLine & { vat_rate: string; self_vat_rate: string | null; vat_base_amount: string | null; invoice_line_id: string | null; result_account_id: string | null }>): Promise<Array<{ invoice_line_id: string | null; account_id: string | null }>> {
  const originals = (await client.query<OriginalLine>(
    `SELECT id,line_number,vat_treatment,vat_rate::text,self_vat_rate::text,net_amount::text,vat_amount::text,vat_base_amount::text,self_vat_amount::text,vat_recoverability,vat_recoverable_percent::text,account_id,asset_category_id
       FROM invoice_lines WHERE invoice_id=$1 AND company_id=$2 ORDER BY line_number`, [invoiceId, companyId])).rows;
  const credited = new Map<string, bigint>();
  const result: Array<{ invoice_line_id: string | null; account_id: string | null }> = [];
  for (const [i, line] of lines.entries()) {
    const same = originals.filter((o) => o.vat_treatment === line.vat_treatment && Number(o.vat_rate) === Number(line.vat_rate) && Number(o.self_vat_rate ?? 0) === Number(line.self_vat_rate ?? 0));
    // A note takes back what the line recorded. Another recoverability would change VAT that was already recovered, or leave it recovered after the return.
    const named = line.invoice_line_id ? same.filter((o) => o.id === line.invoice_line_id) : same;
    if (named.length && !named.some((o) => recoverability(o) === null || recoverability(o) === recoverability(line))) {
      throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_RECOVERABILITY_MISMATCH', 'The VAT recoverability of the note must be the one of the invoice line it corrects', { line_number: i + 1, vat_recoverability: named[0]!.vat_recoverability, vat_recoverable_percent: named[0]!.vat_recoverable_percent });
    }
    let target = line.invoice_line_id ? same.find((o) => o.id === line.invoice_line_id) : same.length === 1 ? same[0] : undefined;
    if (!same.length || (line.invoice_line_id && !target)) throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_GROUP_UNSUPPORTED', 'The original invoice has no line with this VAT treatment and rate');
    if (!target) {
      if (new Set(same.map((o) => o.account_id)).size > 1 || new Set(same.map(recoverability)).size > 1 || line.result_account_id || same.some((o) => o.asset_category_id)) throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_LINE_REQUIRED', 'Choose the invoice line this note corrects: the lines of the invoice use different accounts', { line_number: i + 1 });
      result.push({ invoice_line_id: null, account_id: same[0]!.account_id }); continue;
    }
    const amount = (l: { net_amount: string; vat_base_amount: string | null }) => toHalalas(l.vat_base_amount ?? l.net_amount);
    if (type === 'credit') {
      const before = (await client.query<{ net: string }>(
        `SELECT COALESCE(SUM(CASE a.adjustment_type WHEN 'credit' THEN -1 ELSE 1 END*COALESCE(l.vat_base_amount,l.net_amount)),0)::numeric(18,2)::text net FROM invoice_adjustment_lines l JOIN invoice_adjustments a ON a.id=l.adjustment_id AND a.company_id=l.company_id
          WHERE l.company_id=$1 AND l.invoice_line_id=$2 AND a.status='approved' AND a.id IS DISTINCT FROM $3::uuid`, [companyId, target.id, noteId])).rows[0]!.net;
      const total = (credited.get(target.id) ?? 0n) + amount(line);
      if (total > amount(target) + toHalalas(before)) throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_EXCEEDS_ORIGINAL', 'The credit exceeds what remains of the invoice line', { line_number: i + 1 });
      credited.set(target.id, total);
    }
    let account = target.account_id, disposed = false;
    if (target.asset_category_id) {
      const asset = (await client.query<{ status: string; disposed: boolean; result_account_id: string | null }>(
        `SELECT a.status,j.id IS NOT NULL disposed,(SELECT l.account_id FROM journal_lines l JOIN accounts x ON x.id=l.account_id AND x.company_id=l.company_id WHERE l.journal_entry_id=j.id AND l.company_id=a.company_id AND x.statement_category IN ('other_income','other_expense') ORDER BY l.sequence DESC LIMIT 1) result_account_id
           FROM fixed_assets a LEFT JOIN asset_disposals d ON d.asset_id=a.id AND d.company_id=a.company_id LEFT JOIN journal_entries j ON j.company_id=a.company_id AND j.source_type='asset_disposal' AND j.source_id=d.id AND j.status='posted'
          WHERE a.company_id=$1 AND a.source_invoice_line_id=$2 AND a.status<>'cancelled' FOR SHARE OF a`, [companyId, target.id])).rows[0];
      if (asset?.disposed) { disposed = true; account = asset.result_account_id ?? await disposedNoteAccount(client, companyId, type, line.result_account_id, i + 1); }
      else if (asset && type === 'credit') {
        // The register never keeps an asset without a cost: a returned asset leaves it first (cancel the draft, or dispose of the asset), then the credit is registered.
        const own = lines.filter((l, n) => n <= i && (l.invoice_line_id ?? (same.length === 1 ? target!.id : null)) === target!.id).reduce((sum, l) => sum + (purchaseLineCost(l) ?? 0n), 0n);
        const cost = toHalalas((await lineAssetCost(client, companyId, target.id))!.cost);
        if (cost - own <= 0n) throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_ASSET_RETURN', 'The credit covers the whole cost of the asset: cancel its draft or record its disposal first, then register the note', { line_number: i + 1 });
      }
    }
    // The account is a question only for an asset that left without gain or loss; elsewhere the record itself decides it.
    if (line.result_account_id && (!disposed || account !== line.result_account_id)) throw new InvoiceError(409, 'INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_INVALID', 'The account of this line follows from the invoice and the disposal; it is not chosen', { line_number: i + 1 });
    result.push({ invoice_line_id: target.id, account_id: account });
  }
  return result;
}
