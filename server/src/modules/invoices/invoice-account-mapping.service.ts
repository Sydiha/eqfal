import { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { InvoiceError } from './invoice.service';

/**
 * Company-specific account mappings for invoice accounting (owner decision A1). This service only stores explicit
 * choices made by an authorized person: it never proposes, defaults or infers an account. Each key accepts only
 * accounts of the matching type. Invoice approval reads them to prepare its draft journal and is rejected when a
 * required mapping is missing, inactive or of the wrong type. Exposed by invoice-account-mapping.router.ts behind invoice.mapping.view / invoice.mapping.manage.
 */
export const MAPPING_KEYS = ['receivable', 'payable', 'sales_revenue', 'purchase_expense', 'vat_output', 'vat_input', 'vat_settlement'] as const;
export type MappingKey = (typeof MAPPING_KEYS)[number];

/** Account type each key accepts. purchase_expense accepts expense only; asset purchases are not supported yet. */
export const MAPPING_ACCOUNT_TYPE: Record<MappingKey, string> = {
  receivable: 'asset', payable: 'liability', sales_revenue: 'revenue', purchase_expense: 'expense', vat_output: 'liability', vat_input: 'asset', vat_settlement: 'liability',
};
const isVatKey = (key: MappingKey) => key.startsWith('vat_');

/** Keys an invoice of this direction needs. VAT keys only when the invoice carries VAT. */
export function requiredKeys(direction: 'sales' | 'purchase', hasVat: boolean): MappingKey[] {
  return direction === 'sales'
    ? ['receivable', 'sales_revenue', ...(hasVat ? ['vat_output' as const] : [])]
    : ['payable', 'purchase_expense', ...(hasVat ? ['vat_input' as const] : [])];
}

const VALID_MAPPINGS_SQL = `SELECT m.mapping_key, m.account_id FROM invoice_account_mappings m
  JOIN accounts a ON a.id = m.account_id AND a.company_id = m.company_id
  WHERE m.company_id = $1 AND a.is_active AND a.account_type = (CASE m.mapping_key
    WHEN 'receivable' THEN 'asset' WHEN 'payable' THEN 'liability' WHEN 'sales_revenue' THEN 'revenue'
    WHEN 'purchase_expense' THEN 'expense' WHEN 'vat_output' THEN 'liability' WHEN 'vat_input' THEN 'asset' WHEN 'vat_settlement' THEN 'liability' END)`;

/** Valid mapped accounts by key (active, same company, matching type). Locks the mapping rows for the transaction. */
export async function loadValidMappings(client: PoolClient, companyId: string): Promise<Partial<Record<MappingKey, string>>> {
  const rows = (await client.query<{ mapping_key: MappingKey; account_id: string }>(`${VALID_MAPPINGS_SQL} FOR SHARE OF m, a`, [companyId])).rows;
  return Object.fromEntries(rows.map((r) => [r.mapping_key, r.account_id]));
}

const isKey = (k: unknown): k is MappingKey => typeof k === 'string' && (MAPPING_KEYS as readonly string[]).includes(k);

export class InvoiceAccountMappingService {
  private readonly audit = new AuditLogRepository();
  constructor(private readonly db: Pool) {}

  async list(companyId: string) {
    const rows = (await this.db.query<{ mapping_key: MappingKey; account_id: string }>(
      'SELECT mapping_key, account_id FROM invoice_account_mappings WHERE company_id = $1 ORDER BY mapping_key', [companyId])).rows;
    return rows;
  }

  /** Per key: the current mapping with its account and a status, plus the accounts that may be chosen. Read-only; never proposes a default. */
  async overview(companyId: string) {
    const mappings = (await this.db.query<{ mapping_key: MappingKey; account_id: string; code: string; name: string; name_ar: string | null; name_en: string | null; is_active: boolean; account_type: string }>(
      `SELECT m.mapping_key, m.account_id, a.code, a.name, a.name_ar, a.name_en, a.is_active, a.account_type FROM invoice_account_mappings m
       JOIN accounts a ON a.id = m.account_id AND a.company_id = m.company_id WHERE m.company_id = $1`, [companyId])).rows;
    const byKey = new Map(mappings.map((m) => [m.mapping_key, m]));
    const accounts = (await this.db.query<{ id: string; code: string; name: string; name_ar: string | null; name_en: string | null; account_type: string }>(
      `SELECT id, code, name, name_ar, name_en, account_type FROM accounts WHERE company_id = $1 AND is_active AND account_type = ANY($2::text[]) ORDER BY code, id`,
      [companyId, [...new Set(Object.values(MAPPING_ACCOUNT_TYPE))]])).rows;
    return MAPPING_KEYS.map((key) => {
      const m = byKey.get(key);
      const status = !m ? 'missing' : (!m.is_active || m.account_type !== MAPPING_ACCOUNT_TYPE[key]) ? 'invalid' : 'configured';
      return {
        key, section: key === 'vat_settlement' ? 'vat' : key === 'receivable' || key === 'sales_revenue' || key === 'vat_output' ? 'sales' : 'purchases', required_account_type: MAPPING_ACCOUNT_TYPE[key], status,
        account: m ? { id: m.account_id, code: m.code, name: m.name, name_ar: m.name_ar, name_en: m.name_en, is_active: m.is_active, account_type: m.account_type } : null,
        eligible_accounts: accounts.filter((a) => a.account_type === MAPPING_ACCOUNT_TYPE[key]).map(({ id, code, name, name_ar, name_en }) => ({ id, code, name, name_ar, name_en })),
      };
    });
  }

  /** Keys with no usable mapping (absent, deactivated account, or account type changed) for this company. */
  async missingKeys(companyId: string): Promise<MappingKey[]> {
    const ok = new Set((await this.db.query<{ mapping_key: string }>(VALID_MAPPINGS_SQL, [companyId])).rows.map((r) => r.mapping_key));
    return MAPPING_KEYS.filter((k) => !ok.has(k));
  }

  /**
   * `formerByMistake`: the VAT account being replaced was never a VAT account. What was posted on it then stops counting as recognised VAT, so each affected item shows as a
   * difference and is corrected by a VAT correction journal. Without it a former VAT account keeps counting (the usual case: a new account from now on).
   */
  async set(companyId: string, actorUserId: string, key: unknown, accountId: unknown, formerByMistake = false) {
    if (!isKey(key)) throw new InvoiceError(400, 'INVOICE_VALIDATION', 'Unknown mapping key');
    if (typeof accountId !== 'string') throw new InvoiceError(400, 'INVOICE_VALIDATION', 'account_id is required');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const acct = (await client.query<{ is_active: boolean; account_type: string }>(
        'SELECT is_active, account_type FROM accounts WHERE id::text = $1 AND company_id = $2', [accountId, companyId])).rows[0];
      if (!acct || !acct.is_active) throw new InvoiceError(400, 'INVOICE_VALIDATION', 'Account not found or inactive for this company');
      if (acct.account_type !== MAPPING_ACCOUNT_TYPE[key]) throw new InvoiceError(400, 'INVOICE_VALIDATION', `Mapping ${key} requires an account of type ${MAPPING_ACCOUNT_TYPE[key]}`);
      if (formerByMistake && !isVatKey(key)) throw new InvoiceError(400, 'INVOICE_VALIDATION', 'Only a VAT account can be marked as mapped by mistake');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`invoice-account-mapping:${companyId}`]);
      // G-04: a VAT account carries VAT only, otherwise its balance could never be compared with the returns.
      const clash = (await client.query<{ shared: boolean; vat: string | null; bank: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM invoice_account_mappings m WHERE m.company_id=$1 AND m.account_id=$2 AND m.mapping_key<>$3) shared,
                (SELECT v.kind FROM vat_accounts v WHERE v.company_id=$1 AND v.account_id=$2) vat,
                (SELECT a.cash_role<>'non_cash' FROM accounts a WHERE a.id=$2 AND a.company_id=$1) OR EXISTS(SELECT 1 FROM bank_account_ledger_links b WHERE b.company_id=$1 AND b.account_id=$2) bank`, [companyId, accountId, key])).rows[0]!;
      if (isVatKey(key) ? clash.shared || clash.bank || (clash.vat !== null && `vat_${clash.vat}` !== key) : clash.vat !== null) {
        throw new InvoiceError(409, 'VAT_ACCOUNT_SHARED', 'A VAT account must be used for this VAT purpose only; choose a separate account');
      }
      const before = (await client.query('SELECT account_id FROM invoice_account_mappings WHERE company_id = $1 AND mapping_key = $2 FOR UPDATE', [companyId, key])).rows[0] ?? null;
      await client.query(
        `INSERT INTO invoice_account_mappings (company_id, mapping_key, account_id, updated_by_user_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (company_id, mapping_key) DO UPDATE SET account_id = EXCLUDED.account_id, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = NOW()`,
        [companyId, key, accountId, actorUserId]);
      const removed = formerByMistake && before && before.account_id !== accountId
        ? (await client.query('DELETE FROM vat_accounts WHERE company_id=$1 AND account_id=$2 RETURNING account_id,kind', [companyId, before.account_id])).rows[0] ?? null : null;
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actorUserId, action: 'invoice.account_mapping.set', entity_type: 'invoice_account_mapping', entity_id: companyId,
        before_data: before as never, after_data: { mapping_key: key, account_id: accountId, ...(removed ? { former_account_mapped_by_mistake: removed } : {}) } as never }, client);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async clear(companyId: string, actorUserId: string, key: unknown) {
    if (!isKey(key)) throw new InvoiceError(400, 'INVOICE_VALIDATION', 'Unknown mapping key');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const before = (await client.query('DELETE FROM invoice_account_mappings WHERE company_id = $1 AND mapping_key = $2 RETURNING account_id', [companyId, key])).rows[0];
      if (before) {
        await this.audit.logEvent({ company_id: companyId, actor_user_id: actorUserId, action: 'invoice.account_mapping.clear', entity_type: 'invoice_account_mapping', entity_id: companyId,
          before_data: { mapping_key: key, account_id: before.account_id } as never, after_data: null as never }, client);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
}
