import type { PoolClient } from 'pg';

type Runner = Pick<PoolClient, 'query'>;

/**
 * Can the cash flow statement classify a custody payment of this obligation? Only an asset purchase is restricted:
 *   - custody account classified as cash     : funding is an internal transfer and the payment is the outflow, its asset share shown as investing;
 *   - custody account not classified as cash : the whole outflow was already reported when the custody was funded, so the asset share cannot be shown as
 *     investing without counting the cash twice or inventing a movement. The payment is refused.
 * A long-term asset account without a cash flow category is refused too, because its share cannot be determined. Expenses are never restricted.
 */
export async function custodyPaymentCashFlowIssue(client: Runner, companyId: string, obligationId: string, custodyAccountId: string | null): Promise<{ code: string; message: string } | null> {
  const assets = (await client.query<{ code: string; cash_flow_category: string }>(
    `SELECT DISTINCT a.code,a.cash_flow_category FROM journal_entries r
       JOIN journal_lines l ON l.journal_entry_id=r.id AND l.company_id=r.company_id AND l.debit>0
       JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
      WHERE r.company_id=$1 AND r.source_type='obligation' AND r.source_id=$2 AND r.status='posted' AND a.cash_role='non_cash'
        AND (a.cash_flow_category='investing' OR (a.statement_category='non_current_asset' AND a.cash_flow_category='unmapped'))
      ORDER BY a.code`, [companyId, obligationId])).rows;
  if (!assets.length) return null;
  const unmapped = assets.find((a) => a.cash_flow_category === 'unmapped');
  if (unmapped) return { code: 'CUSTODY_PAYMENT_ASSET_UNCLASSIFIED', message: `Set the cash flow category of the long-term asset account ${unmapped.code} before paying its invoice from custody` };
  const role = custodyAccountId
    ? (await client.query<{ cash_role: string }>('SELECT cash_role FROM accounts WHERE id=$1 AND company_id=$2', [custodyAccountId, companyId])).rows[0]?.cash_role : undefined;
  if (role === 'cash' || role === 'cash_equivalent') return null;
  return { code: 'CUSTODY_PAYMENT_ASSET_UNSUPPORTED', message: 'An asset purchase can be paid from custody only when the custody ledger account is classified as cash; pay this invoice from the bank instead' };
}
