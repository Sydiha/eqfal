import type { startHarness } from './http-pg';
import { LedgerCompany, ok } from './ledger-company';

type Harness = Awaited<ReturnType<typeof startHarness>>;
export type Asset = { id: string; asset_number: string };

/** Fixed-asset steps through the real API on a `ledgerCompany`. */
export function assetFixture(h: Harness, co: LedgerCompany) {
  let category = '';
  async function setup() {
    category = (await h.q<{ id: string }>("SELECT id FROM asset_categories WHERE company_id=$1 AND depreciable ORDER BY code LIMIT 1", [co.id]))[0]!.id;
    // Category accounts reach the register only through an approved, dated policy version (migration 050).
    const c = await h.db.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL eqfal.asset_policy_sync='on'");
      await c.query('UPDATE asset_categories SET default_useful_life_months=NULL,asset_account_id=$2,accumulated_depreciation_account_id=$3,depreciation_expense_account_id=$4 WHERE id=$1', [category, co.a.fa, co.a.accdep, co.a.dep]);
      await c.query(`INSERT INTO asset_category_depreciation_policies(company_id,asset_category_id,version_number,effective_from,depreciation_method,useful_life_mode,residual_value_policy,depreciation_start_basis,asset_account_id,accumulated_depreciation_account_id,depreciation_expense_account_id,status,reviewed_by,reviewed_at,approved_by,approved_at,created_by)
        VALUES($1,$2,1,'2024-01-01','straight_line','asset_specific','asset_specific','explicit_date',$3,$4,$5,'approved',$6,NOW(),$6,NOW(),$6)`, [co.id, category, co.a.fa, co.a.accdep, co.a.dep, co.owner.id]);
      await c.query('COMMIT');
    } catch (error) { await c.query('ROLLBACK'); throw error; } finally { c.release(); }
  }
  const body = (cost: string, start: string, extra: Record<string, unknown> = {}) => ({ asset_category_id: category, name: 'Machine', description: null, acquisition_cost: cost, acquisition_date: start, placed_in_service_date: start,
    depreciation_start_date: `${start.slice(0, 7)}-01`, useful_life_months: 60, residual_value: '0.00', opening_accumulated_depreciation: '0.00', ...extra });
  async function approved(cost: string, start = '2026-01-01', extra: Record<string, unknown> = {}): Promise<Asset> {
    const draft = ok(await co.req('POST', '/assets/manual', { ...body(cost, start, extra), manual_reason: 'fixture', source_reference: 'FX' }));
    return ok(await co.req('POST', `/assets/${draft.id}/approve`, {}), 200);
  }
  /** Posts the depreciation of every month ending on or before `through`. */
  async function depreciate(asset: Asset, through: string, fiscalYears: Record<string, string> = {}) {
    for (const row of ok(await co.req('GET', `/assets/${asset.id}/depreciation`), 200).entries as any[]) {
      if (row.status !== 'pending' || row.period_end > through) continue;
      ok(await co.journal(row.period_end, [[co.a.dep, row.depreciation_amount, '0'], [co.a.accdep, '0', row.depreciation_amount]],
        { source_type: 'asset_depreciation', source_id: row.id, fiscal_year_id: fiscalYears[row.period_end.slice(0, 4)] ?? co.fy }), 200);
    }
  }
  const dispose = (asset: Asset, extra: Record<string, unknown>) => co.req('POST', `/assets/${asset.id}/dispose`, { disposal_type: 'other', disposal_proceeds: '0.00', source_sale_document_id: null, reason: 'fixture', ...extra });
  const post = (asset: Asset, extra: Record<string, unknown> = {}) => co.req('POST', `/assets/${asset.id}/disposal/post`, extra);
  const preview = async (asset: Asset) => ok(await co.req('GET', `/assets/${asset.id}/disposal`), 200);
  const register = async () => ok(await co.req('GET', '/asset-ledger-reconciliation'), 200);
  const read = async (asset: Asset) => ok(await co.req('GET', `/assets/${asset.id}`), 200);
  /** Sale document with a reviewed VAT amount and a confirmed receivable; returns the ids and posts the recognition on demand. */
  async function sale(date: string, net: string, vat: string, revenueAccount = co.a.revenue) {
    const total = (Number(net) + Number(vat)).toFixed(2), document = await co.document('sale', total, date, co.customer);
    await h.q("INSERT INTO document_vat_reviews(company_id,document_id,tax_date,treatment,taxable_amount,vat_amount,review_status,recoverability_status,reviewed_by_user_id,reviewed_at) VALUES($1,$2,$5,$7,$6,$3,'reviewed','not_applicable',$4,NOW())", [co.id, document, vat, co.owner.id, date, net, Number(vat) ? 'standard' : 'out_of_scope']);
    const obligation = (await h.q<{ id: string }>("INSERT INTO obligations(company_id,direction,counterparty_id,document_id,original_amount,recognized_on,verification_status,source_type,created_by_user_id) VALUES($1,'receivable',$2,$3,$4,$5,'confirmed','document',$6) RETURNING id", [co.id, co.customer, document, total, date, co.owner.id]))[0]!.id;
    const recognise = () => co.journal(date, [[co.a.ar, total, '0'], [revenueAccount, '0', net], ...(Number(vat) ? [[co.a.vatOut, '0', vat, 'VAT_OUTPUT'] as [string, string, string, string]] : [])], { source_type: 'obligation', source_id: obligation });
    return { document, obligation, total, recognise };
  }
  /** Bank receipt that settles an obligation, with its posted settlement journal. */
  async function collect(obligation: string, amount: string, date: string) {
    const tx = await co.bankTx(date, amount);
    const settlement = (await h.q<{ id: string }>('INSERT INTO obligation_settlements(company_id,obligation_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,$4,$5) RETURNING id', [co.id, obligation, tx, amount, co.owner.id]))[0]!.id;
    ok(await co.journal(date, [[co.a.bank, amount, '0'], [co.a.ar, '0', amount]], { source_type: 'obligation_settlement', source_id: settlement }), 200);
  }
  return { setup, body, approved, depreciate, dispose, post, preview, register, read, sale, collect, category: () => category };
}
