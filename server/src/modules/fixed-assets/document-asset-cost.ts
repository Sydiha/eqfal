import { PoolClient } from 'pg';
import { purchaseLineRecoverable, RecoverabilityLine, toHalalas } from '../vat/vat-invoice';
import { AssetRuleError } from './asset-rule-error';
import { cents, money } from './depreciation-schedule';

type QueryRunner = Pick<PoolClient, 'query'>;
export type DocumentAssetCost = { total: string; vat: string; recoverable_vat: string; cost: string; source: 'approved_invoice' | 'vat_review' | 'no_vat_registration' };

/** SQL predicate (alias `p` = approved profile). True when the company was VAT registered, or its status was not settled yet, on date $2. */
const VAT_APPLIES_SQL = `(p.vat_status='needs_review' OR (p.vat_status='registered' AND (p.vat_registered_from IS NULL OR p.vat_registered_from<=$2::date))
  OR (p.vat_status='deregistered' AND (p.vat_registered_from IS NULL OR p.vat_registered_from<=$2::date) AND (p.vat_deregistered_from IS NULL OR $2::date<p.vat_deregistered_from)))`;

const reviewRequired = () => new AssetRuleError(409, 'ASSET_COST_VAT_REVIEW_REQUIRED', 'Review the VAT of this document first: recoverable VAT is not part of the asset cost');

/**
 * Acquisition cost of an asset bought with this document (IAS 16.16): the document total without the VAT the company recovers; VAT it cannot recover stays in the cost.
 * The recoverable part comes only from a reviewed source: the approved invoice the document supports, or the document's own VAT review. It is never estimated.
 */
export async function documentAssetCost(client: QueryRunner, companyId: string, document: { id: string; total_amount: string; document_date: string }): Promise<DocumentAssetCost> {
  const total = cents(document.total_amount)!;
  const result = (vat: bigint, recoverable: bigint, source: DocumentAssetCost['source']): DocumentAssetCost => ({ total: money(total), vat: money(vat), recoverable_vat: money(recoverable), cost: money(total - recoverable), source });

  const invoices = (await client.query<{ id: string; total_amount: string; vat_amount: string; recoverable: string | null; own: string; asset_lines: boolean }>(
    `SELECT COALESCE((SELECT r.self_vat_amount-r.self_recoverable_vat_amount FROM invoice_vat_reviews r WHERE r.invoice_id=i.id AND r.company_id=i.company_id),0)::text own,EXISTS(SELECT 1 FROM invoice_lines a WHERE a.invoice_id=i.id AND a.company_id=i.company_id AND a.asset_category_id IS NOT NULL) asset_lines,i.id,i.total_amount::text,i.vat_amount::text,(SELECT r.recoverable_vat_amount::text FROM invoice_vat_reviews r WHERE r.invoice_id=i.id AND r.company_id=i.company_id) recoverable
       FROM invoice_source_links l JOIN invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id AND i.status='approved' AND i.direction='purchase'
      WHERE l.company_id=$1 AND l.document_id=$2`, [companyId, document.id])).rows;
  if (invoices.length) {
    if (invoices.some((x) => x.asset_lines)) throw new AssetRuleError(409, 'ASSET_REGISTERED_FROM_INVOICE', 'The invoice this document supports registers its assets from its own lines; use the draft assets it created');
    // Reverse-charge VAT the company cannot recover is not on the document, so the document total alone does not give the cost.
    if (invoices.some((x) => toHalalas(x.own) > 0n)) throw new AssetRuleError(409, 'ASSET_COST_INVOICE_MISMATCH', 'The invoice carries reverse-charge VAT that is part of the cost; register the asset manually with its cost');
    if (invoices.length > 1 || cents(invoices[0]!.total_amount) !== total) {
      throw new AssetRuleError(409, 'ASSET_COST_INVOICE_MISMATCH', 'The document total differs from the approved invoice it supports, so the recoverable VAT of the asset cannot be determined; register the asset manually with its cost');
    }
    const invoice = invoices[0]!, vat = toHalalas(invoice.vat_amount);
    if (vat === 0n) return result(0n, 0n, 'approved_invoice');
    if (invoice.recoverable !== null) return result(vat, toHalalas(invoice.recoverable), 'approved_invoice');
    const lines = (await client.query<RecoverabilityLine>(
      'SELECT vat_treatment,vat_amount::text,vat_recoverability,vat_recoverable_percent::text FROM invoice_lines WHERE company_id=$1 AND invoice_id=$2', [companyId, invoice.id])).rows.map(purchaseLineRecoverable);
    if (!lines.length || lines.some((x) => x === null)) throw reviewRequired();
    return result(vat, lines.reduce<bigint>((sum, x) => sum + x!, 0n), 'approved_invoice');
  }

  const review = (await client.query<{ vat_amount: string | null; recoverability_status: string; recoverable_vat_amount: string | null }>(
    "SELECT vat_amount::numeric(18,2)::text,recoverability_status,recoverable_vat_amount::text FROM document_vat_reviews WHERE company_id=$1 AND document_id=$2 AND review_status='reviewed'", [companyId, document.id])).rows[0];
  if (review) {
    const vat = toHalalas(review.vat_amount);
    if (vat === 0n) return result(0n, 0n, 'vat_review');
    if (review.recoverable_vat_amount === null) throw reviewRequired();
    return result(vat, toHalalas(review.recoverable_vat_amount), 'vat_review');
  }
  const applies = (await client.query(
    `SELECT 1 FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.effective_from<=$2::date AND (p.effective_to IS NULL OR p.effective_to>=$2::date) AND ${VAT_APPLIES_SQL} LIMIT 1`,
    [companyId, document.document_date])).rowCount;
  if (applies) throw reviewRequired();
  return result(0n, 0n, 'no_vat_registration');
}
