import { Pool, PoolClient } from 'pg';
import { LEDGER_BASE_START_SQL } from '../banking/bank-reconciliation-core';
import { money, signedCents } from './depreciation-schedule';

type QueryRunner = Pick<Pool | PoolClient, 'query'>;
export type AssetLedgerRow = {
  account_id: string; code: string; name: string; name_ar: string | null; name_en: string | null; side: 'cost' | 'accumulated_depreciation'; asset_count: number; register: string; ledger: string; difference: string; reconciled: boolean;
};

/**
 * Asset register against the general ledger, per account, at today's posted position (read only; a difference is information, it never blocks).
 * An asset leaves the register side only when its disposal journal is posted, exactly when it leaves the ledger. Ledger balances start at the latest opening journal.
 */
export async function assetLedgerReconciliation(db: QueryRunner, companyId: string): Promise<{ accounts: AssetLedgerRow[]; reconciled: boolean }> {
  const rows = (await db.query<{ account_id: string; code: string; name: string; name_ar: string | null; name_en: string | null; side: AssetLedgerRow['side']; asset_count: number; register: string; ledger: string }>(
    `WITH asset AS (
       SELECT a.id,a.acquisition_cost cost,a.opening_accumulated_depreciation+asset_effective_depreciation(a.company_id,a.id,NULL) accumulated,
              COALESCE(p.asset_account_id,c.asset_account_id) cost_account,COALESCE(p.accumulated_depreciation_account_id,c.accumulated_depreciation_account_id) accumulated_account
         FROM fixed_assets a JOIN asset_categories c ON c.id=a.asset_category_id AND c.company_id=a.company_id
         LEFT JOIN asset_category_depreciation_policies p ON p.id=a.depreciation_policy_version_id AND p.company_id=a.company_id
        WHERE a.company_id=$1 AND a.status IN ('active','fully_depreciated','disposed')
          AND NOT EXISTS(SELECT 1 FROM asset_disposals d JOIN journal_entries j ON j.company_id=d.company_id AND j.source_type='asset_disposal' AND j.source_id=d.id AND j.status='posted' WHERE d.company_id=a.company_id AND d.asset_id=a.id)
     ), account AS (
       SELECT asset_account_id id,'cost' side FROM asset_categories WHERE company_id=$1 AND asset_account_id IS NOT NULL UNION SELECT accumulated_depreciation_account_id,'accumulated_depreciation' FROM asset_categories WHERE company_id=$1 AND accumulated_depreciation_account_id IS NOT NULL
       UNION SELECT cost_account,'cost' FROM asset WHERE cost_account IS NOT NULL UNION SELECT accumulated_account,'accumulated_depreciation' FROM asset WHERE accumulated_account IS NOT NULL
     )
     SELECT x.id account_id,a.code,a.name,a.name_ar,a.name_en,x.side,
            (SELECT COUNT(*)::int FROM asset s WHERE CASE x.side WHEN 'cost' THEN s.cost_account ELSE s.accumulated_account END=x.id) asset_count,
            COALESCE((SELECT SUM(CASE x.side WHEN 'cost' THEN s.cost ELSE s.accumulated END) FROM asset s WHERE CASE x.side WHEN 'cost' THEN s.cost_account ELSE s.accumulated_account END=x.id),0)::numeric(18,2)::text register,
            COALESCE((SELECT SUM(CASE x.side WHEN 'cost' THEN l.debit-l.credit ELSE l.credit-l.debit END) FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id
                       WHERE l.company_id=$1 AND l.account_id=x.id AND j.status='posted' AND j.accounting_date>=${LEDGER_BASE_START_SQL}),0)::numeric(18,2)::text ledger
       FROM account x JOIN accounts a ON a.id=x.id AND a.company_id=$1 ORDER BY a.code,x.side`, [companyId, new Date().toISOString().slice(0, 10)])).rows;
  const accounts = rows.map((x) => { const difference = signedCents(x.ledger) - signedCents(x.register); return { ...x, difference: money(difference), reconciled: difference === 0n }; });
  return { accounts, reconciled: accounts.every((x) => x.reconciled) };
}
