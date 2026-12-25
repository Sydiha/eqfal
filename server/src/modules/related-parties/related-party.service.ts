import { Pool, PoolClient } from 'pg';
import { AuditLogRepository } from '../audit-log/audit-log.repository';
import { postJournalInTransaction } from '../accounting/journal-posting';
import { assertAccountingDateWritable } from '../monthly-close/accounting-period.guard';
import { MembershipRepository } from '../memberships/membership.repository';
import {
  BALANCE_EFFECT, MIRROR_TYPE, RELATED_PARTY_ACCOUNT_TYPES, RelatedPartyMappingKey, RelatedPartyType, isRelatedPartyMappingKey, loadRelatedPartyPostingAccounts, relatedInflow,
} from '../accounting/related-party-posting';
import { operationalDate } from '../../operational-date';

export class RelatedPartyError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const invalid = (message: string, code = 'RELATED_PARTY_INVALID') => new RelatedPartyError(400, code, message);
const conflict = (code: string, message: string) => new RelatedPartyError(409, code, message);
const notFound = (what = 'Not found', code = 'RELATED_PARTY_NOT_FOUND') => new RelatedPartyError(404, code, what);
const forbidden = (message: string) => new RelatedPartyError(403, 'FORBIDDEN', message);

export const RELATIONSHIPS = ['parent', 'subsidiary', 'sister', 'other'] as const;
export type Relationship = (typeof RELATIONSHIPS)[number];
export type TxInput = {
  relatedPartyId: string; type: RelatedPartyType; date: string; amount: string; channel: 'bank' | 'cash'; bankAccountId: string | null;
  bankTransactionId: string | null; documentId: string | null; reference: string | null; description: string | null;
};
type TxRow = {
  id: string; company_id: string; related_party_id: string; transaction_type: RelatedPartyType; transaction_date: string; amount: string; channel: 'bank' | 'cash';
  bank_account_id: string | null; bank_transaction_id: string | null; document_id: string | null; reference: string | null; description: string | null;
  status: 'draft' | 'posted' | 'reversed'; journal_entry_id: string | null; reversal_journal_id: string | null; version: number; related_party_name?: string;
};
const COLUMNS = `t.id,t.company_id,t.related_party_id,t.transaction_type,t.transaction_date::text,t.amount::text,t.channel,t.bank_account_id,t.bank_transaction_id,t.document_id,
  t.reference,t.description,t.status,t.journal_entry_id,t.reversal_journal_id,t.reversal_date::text,t.reversal_reason,t.posted_at,t.version,t.created_at`;
const cents = (v: string): bigint => { const neg = v.startsWith('-'); const [w, f = ''] = v.replace('-', '').split('.'); const n = BigInt(w!) * 100n + BigInt(f.padEnd(2, '0').slice(0, 2)); return neg ? -n : n; };
const money = (h: bigint): string => { const neg = h < 0n; const a = neg ? -h : h; return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };

type Cls = (typeof BALANCE_EFFECT)[RelatedPartyType]['cls'];
const CLASSES: Cls[] = ['loan_receivable', 'loan_payable', 'current_receivable', 'current_payable', 'investment', 'dividends_received', 'dividends_paid'];
const zero = (): Record<Cls, bigint> => ({ loan_receivable: 0n, loan_payable: 0n, current_receivable: 0n, current_payable: 0n, investment: 0n, dividends_received: 0n, dividends_paid: 0n });

export class RelatedPartyService {
  private readonly audit = new AuditLogRepository();
  private readonly memberships: MembershipRepository;
  constructor(private readonly db: Pool) { this.memberships = new MembershipRepository(db); }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN'); const v = await fn(c); await c.query('COMMIT'); return v;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      const code = (e as { code?: string }).code;
      if (code === '23505') {
        const constraint = (e as { constraint?: string }).constraint ?? '';
        if (constraint.startsWith('related_parties')) throw conflict('RELATED_PARTY_DUPLICATE', 'A related party with this name or linked company already exists');
        if (constraint === 'rpl_transaction_uidx' || constraint === 'rpl_counterpart_uidx') throw conflict('RELATED_PARTY_ALREADY_LINKED', 'One of the transactions is already linked');
        throw conflict('RELATED_PARTY_BANK_TRANSACTION_ALREADY_EXPLAINED', 'The bank transaction is already linked or explained');
      }
      if (code === '23503') throw notFound();
      throw e;
    } finally { c.release(); }
  }

  // ---------------------------------------------------------------- related parties
  async listParties(companyId: string) {
    const { rows } = await this.db.query(
      `SELECT p.id, p.name, p.relationship_type, p.linked_company_id, p.is_active, p.version,
              (p.linked_company_id IS NOT NULL) AS is_registered_company
         FROM related_parties p WHERE p.company_id=$1 ORDER BY p.is_active DESC, p.name`, [companyId]);
    return { related_parties: rows };
  }

  /** Linking to a registered company is allowed only to a user who can reconcile in that company too, so a relationship can never be used to probe or reach it. */
  private async assertMayLink(actor: string, linkedCompanyId: string) {
    const caps = await this.memberships.getActiveCapabilities(actor, linkedCompanyId);
    if (!caps.includes('related_party.reconcile')) throw forbidden('Linking to a registered company needs reconcile permission in that company as well');
  }

  async createParty(companyId: string, actor: string, input: { name: string; relationship: Relationship; linkedCompanyId: string | null }) {
    if (input.linkedCompanyId) {
      if (input.linkedCompanyId === companyId) throw invalid('A company cannot be its own related party', 'RELATED_PARTY_SELF');
      await this.assertMayLink(actor, input.linkedCompanyId);
    }
    return this.tx(async (c) => {
      const row = (await c.query('INSERT INTO related_parties(company_id,name,relationship_type,linked_company_id,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id,name,relationship_type,linked_company_id,is_active,version',
        [companyId, input.name, input.relationship, input.linkedCompanyId, actor])).rows[0];
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party.create', entity_type: 'related_party', entity_id: row.id, before_data: null, after_data: row as never }, c);
      return row;
    });
  }

  async updateParty(companyId: string, actor: string, id: string, input: { name: string; relationship: Relationship; isActive: boolean; version: number }) {
    return this.tx(async (c) => {
      const before = (await c.query('SELECT id,name,relationship_type,linked_company_id,is_active,version FROM related_parties WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
      if (!before) throw notFound();
      if (before.version !== input.version) throw conflict('RELATED_PARTY_VERSION_CONFLICT', 'Changed by someone else; reload and retry');
      const row = (await c.query('UPDATE related_parties SET name=$3,relationship_type=$4,is_active=$5,version=version+1,updated_at=NOW() WHERE id=$1 AND company_id=$2 RETURNING id,name,relationship_type,linked_company_id,is_active,version',
        [id, companyId, input.name, input.relationship, input.isActive])).rows[0];
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party.update', entity_type: 'related_party', entity_id: id, before_data: before as never, after_data: row as never }, c);
      return row;
    });
  }

  // ---------------------------------------------------------------- mappings (accountant configuration)
  async mappings(companyId: string, includeAccounts: boolean) {
    const rows = (await this.db.query(
      `SELECT m.related_party_id, p.name related_party_name, m.mapping_key, m.account_id, a.code account_code, a.name account_name, a.account_type, a.is_active,
              (a.is_active AND a.account_type = ANY (CASE m.mapping_key WHEN 'loan_receivable' THEN ARRAY['asset'] WHEN 'current_receivable' THEN ARRAY['asset'] WHEN 'investment' THEN ARRAY['asset']
                 WHEN 'dividend_income' THEN ARRAY['revenue'] WHEN 'distribution' THEN ARRAY['equity'] ELSE ARRAY['liability'] END)) AS valid
         FROM related_party_account_mappings m JOIN related_parties p ON p.id=m.related_party_id AND p.company_id=m.company_id JOIN accounts a ON a.id=m.account_id AND a.company_id=m.company_id
        WHERE m.company_id=$1 ORDER BY p.name, m.mapping_key`, [companyId])).rows;
    const accounts = includeAccounts ? (await this.db.query('SELECT id, code, name, account_type FROM accounts WHERE company_id=$1 AND is_active ORDER BY code', [companyId])).rows : undefined;
    return { mappings: rows, ...(accounts ? { accounts } : {}) };
  }

  async setMapping(companyId: string, actor: string, partyId: string, key: unknown, accountId: string) {
    if (!isRelatedPartyMappingKey(key)) throw invalid('Unknown mapping key', 'RELATED_PARTY_MAPPING_KEY_INVALID');
    return this.tx(async (c) => {
      if (!(await c.query('SELECT 1 FROM related_parties WHERE id=$1 AND company_id=$2 FOR SHARE', [partyId, companyId])).rowCount) throw notFound('Related party not found');
      const account = (await c.query<{ is_active: boolean; account_type: string }>('SELECT is_active, account_type FROM accounts WHERE id=$1 AND company_id=$2 FOR SHARE', [accountId, companyId])).rows[0];
      if (!account || !account.is_active) throw invalid('Account not found or inactive for this company', 'RELATED_PARTY_MAPPING_ACCOUNT_INVALID');
      if (!RELATED_PARTY_ACCOUNT_TYPES[key].includes(account.account_type)) throw invalid(`Mapping ${key} requires an account of type ${RELATED_PARTY_ACCOUNT_TYPES[key].join(' or ')}`, 'RELATED_PARTY_MAPPING_ACCOUNT_TYPE');
      const before = (await c.query('SELECT account_id FROM related_party_account_mappings WHERE company_id=$1 AND related_party_id=$2 AND mapping_key=$3 FOR UPDATE', [companyId, partyId, key])).rows[0] ?? null;
      await c.query(`INSERT INTO related_party_account_mappings(company_id,related_party_id,mapping_key,account_id,updated_by_user_id) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT (company_id,related_party_id,mapping_key) DO UPDATE SET account_id=EXCLUDED.account_id, updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=NOW()`, [companyId, partyId, key, accountId, actor]);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party_mapping.set', entity_type: 'related_party', entity_id: partyId,
        before_data: before as never, after_data: { mapping_key: key, account_id: accountId } as never }, c);
    });
  }

  async clearMapping(companyId: string, actor: string, partyId: string, key: unknown) {
    if (!isRelatedPartyMappingKey(key)) throw invalid('Unknown mapping key', 'RELATED_PARTY_MAPPING_KEY_INVALID');
    return this.tx(async (c) => {
      const before = (await c.query('DELETE FROM related_party_account_mappings WHERE company_id=$1 AND related_party_id=$2 AND mapping_key=$3 RETURNING account_id', [companyId, partyId, key])).rows[0];
      if (before) await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party_mapping.clear', entity_type: 'related_party', entity_id: partyId,
        before_data: { mapping_key: key, account_id: before.account_id } as never, after_data: null as never }, c);
    });
  }

  // ---------------------------------------------------------------- transactions
  private async validate(c: PoolClient, companyId: string, input: TxInput) {
    const party = (await c.query<{ is_active: boolean }>('SELECT is_active FROM related_parties WHERE id=$1 AND company_id=$2 FOR SHARE', [input.relatedPartyId, companyId])).rows[0];
    if (!party) throw notFound('Related party not found');
    if (!party.is_active) throw conflict('RELATED_PARTY_INACTIVE', 'The related party is inactive');
    if (!input.reference && !input.documentId) throw invalid('A supporting reference or document is required (for example the agreement or transfer number)', 'RELATED_PARTY_SUPPORT_REQUIRED');
    const years = (await c.query<{ status: string }>('SELECT status FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [companyId, input.date])).rows;
    if (years.length !== 1) throw conflict('RELATED_PARTY_FISCAL_YEAR_UNRESOLVED', years.length === 0 ? 'No fiscal year covers the transaction date' : 'More than one fiscal year covers the transaction date');
    if (years[0]!.status !== 'open') throw conflict('RELATED_PARTY_FISCAL_YEAR_CLOSED', 'The fiscal year of the transaction date is closed');
    await assertAccountingDateWritable(companyId, input.date, c);
    if (input.channel === 'bank') {
      if (!input.bankAccountId) throw invalid('A bank transaction needs its bank account');
      const bank = (await c.query<{ is_active: boolean; currency_code: string }>('SELECT is_active, currency_code FROM bank_accounts WHERE id=$1 AND company_id=$2 FOR SHARE', [input.bankAccountId, companyId])).rows[0];
      if (!bank) throw notFound('Bank account not found', 'RELATED_PARTY_BANK_ACCOUNT_NOT_FOUND');
      if (!bank.is_active) throw conflict('RELATED_PARTY_BANK_ACCOUNT_INACTIVE', 'The bank account is inactive');
      const profile = (await c.query<{ functional_currency: string }>(
        `SELECT functional_currency FROM company_accounting_profiles WHERE company_id=$1 AND workflow_status='approved' AND effective_from<=$2::date AND (effective_to IS NULL OR effective_to>=$2::date) ORDER BY version_no DESC LIMIT 1`, [companyId, input.date])).rows[0];
      if (profile && profile.functional_currency.trim() !== bank.currency_code.trim()) throw conflict('RELATED_PARTY_CURRENCY_MISMATCH', 'The bank account currency differs from the functional currency; foreign-currency related-party transactions are not supported');
    } else if (input.bankAccountId || input.bankTransactionId) throw invalid('A cash transaction cannot name a bank account or bank transaction');
    if (input.bankTransactionId) {
      const bt = (await c.query<{ bank_account_id: string; amount: string; transaction_date: string }>(
        'SELECT bank_account_id, amount::text, transaction_date::text FROM bank_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE', [input.bankTransactionId, companyId])).rows[0];
      if (!bt) throw notFound('Bank transaction not found', 'RELATED_PARTY_BANK_TRANSACTION_NOT_FOUND');
      if (bt.bank_account_id !== input.bankAccountId) throw conflict('RELATED_PARTY_BANK_TRANSACTION_MISMATCH', 'The bank transaction belongs to a different bank account');
      if (cents(bt.amount.replace('-', '')) !== cents(input.amount)) throw conflict('RELATED_PARTY_BANK_TRANSACTION_MISMATCH', 'The bank transaction amount differs from the transaction amount');
      if (!bt.amount.startsWith('-') !== relatedInflow(input.type)) throw conflict('RELATED_PARTY_BANK_TRANSACTION_MISMATCH', 'The bank transaction direction does not match the transaction type');
      if (bt.transaction_date !== input.date) throw conflict('RELATED_PARTY_BANK_TRANSACTION_MISMATCH', 'The bank transaction date differs from the transaction date');
      const explained = await c.query(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM bank_transaction_matches WHERE bank_transaction_id=$1) OR EXISTS (SELECT 1 FROM document_settlements WHERE bank_transaction_id=$1)
           OR EXISTS (SELECT 1 FROM obligation_settlements WHERE bank_transaction_id=$1) OR EXISTS (SELECT 1 FROM partner_transactions WHERE bank_transaction_id=$1 AND status IN ('draft','posted'))
           OR EXISTS (SELECT 1 FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id WHERE l.bank_transaction_id=$1 AND j.status IN ('draft','posted'))`, [input.bankTransactionId]);
      if (explained.rowCount) throw conflict('RELATED_PARTY_BANK_TRANSACTION_ALREADY_EXPLAINED', 'The bank transaction is already explained by another record');
    }
    if (input.documentId && !(await c.query('SELECT 1 FROM documents WHERE id=$1 AND company_id=$2 FOR SHARE', [input.documentId, companyId])).rowCount) throw notFound('Document not found', 'RELATED_PARTY_DOCUMENT_NOT_FOUND');
  }

  async list(companyId: string, f: { partyId?: string; status?: string; from?: string; to?: string; limit: number }) {
    const { rows } = await this.db.query<TxRow>(
      `SELECT ${COLUMNS}, p.name related_party_name,
              EXISTS(SELECT 1 FROM related_party_links l WHERE l.company_id=t.company_id AND l.transaction_id=t.id) AS linked
         FROM related_party_transactions t JOIN related_parties p ON p.id=t.related_party_id AND p.company_id=t.company_id
        WHERE t.company_id=$1 AND ($2::uuid IS NULL OR t.related_party_id=$2) AND ($3::text IS NULL OR t.status=$3)
          AND ($4::date IS NULL OR t.transaction_date>=$4) AND ($5::date IS NULL OR t.transaction_date<=$5)
        ORDER BY t.transaction_date DESC, t.created_at DESC, t.id LIMIT $6`, [companyId, f.partyId ?? null, f.status ?? null, f.from ?? null, f.to ?? null, f.limit]);
    return { transactions: rows };
  }

  async get(companyId: string, id: string, c?: PoolClient): Promise<TxRow> {
    const row = (await (c ?? this.db).query<TxRow>(`SELECT ${COLUMNS}, p.name related_party_name FROM related_party_transactions t JOIN related_parties p ON p.id=t.related_party_id AND p.company_id=t.company_id WHERE t.id=$1 AND t.company_id=$2`, [id, companyId])).rows[0];
    if (!row) throw notFound('Not found', 'RELATED_PARTY_TRANSACTION_NOT_FOUND');
    return row;
  }
  private snap(r: TxRow) { return { related_party_id: r.related_party_id, transaction_type: r.transaction_type, transaction_date: r.transaction_date, amount: r.amount, channel: r.channel, bank_account_id: r.bank_account_id, bank_transaction_id: r.bank_transaction_id, reference: r.reference, status: r.status, version: r.version }; }
  private async lockRow(c: PoolClient, companyId: string, id: string): Promise<TxRow> {
    const row = (await c.query<TxRow>(`SELECT ${COLUMNS} FROM related_party_transactions t WHERE t.id=$1 AND t.company_id=$2 FOR UPDATE`, [id, companyId])).rows[0];
    if (!row) throw notFound('Not found', 'RELATED_PARTY_TRANSACTION_NOT_FOUND');
    return row;
  }

  async create(companyId: string, actor: string, input: TxInput) {
    return this.tx(async (c) => {
      await this.validate(c, companyId, input);
      const id = (await c.query<{ id: string }>(
        `INSERT INTO related_party_transactions(company_id,related_party_id,transaction_type,transaction_date,amount,channel,bank_account_id,bank_transaction_id,document_id,reference,description,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [companyId, input.relatedPartyId, input.type, input.date, input.amount, input.channel, input.bankAccountId, input.bankTransactionId, input.documentId, input.reference, input.description, actor])).rows[0]!.id;
      const row = await this.get(companyId, id, c);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party_transaction.create', entity_type: 'related_party_transaction', entity_id: id, before_data: null, after_data: this.snap(row) as never }, c);
      return row;
    });
  }

  async update(companyId: string, actor: string, id: string, input: TxInput, version: number) {
    return this.tx(async (c) => {
      const before = await this.lockRow(c, companyId, id);
      if (before.status !== 'draft') throw conflict('RELATED_PARTY_TRANSACTION_NOT_DRAFT', 'Only a draft can be edited');
      if (before.version !== version) throw conflict('RELATED_PARTY_VERSION_CONFLICT', 'Changed by someone else; reload and retry');
      await this.validate(c, companyId, input);
      await c.query(`UPDATE related_party_transactions SET related_party_id=$3,transaction_type=$4,transaction_date=$5,amount=$6,channel=$7,bank_account_id=$8,bank_transaction_id=$9,document_id=$10,reference=$11,description=$12,version=version+1,updated_at=NOW()
        WHERE id=$1 AND company_id=$2 AND status='draft'`, [id, companyId, input.relatedPartyId, input.type, input.date, input.amount, input.channel, input.bankAccountId, input.bankTransactionId, input.documentId, input.reference, input.description]);
      const after = await this.get(companyId, id, c);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party_transaction.update', entity_type: 'related_party_transaction', entity_id: id, before_data: this.snap(before) as never, after_data: this.snap(after) as never }, c);
      return after;
    });
  }

  async remove(companyId: string, actor: string, id: string, version: number) {
    return this.tx(async (c) => {
      const before = await this.lockRow(c, companyId, id);
      if (before.status !== 'draft') throw conflict('RELATED_PARTY_TRANSACTION_NOT_DRAFT', 'Only a draft can be deleted');
      if (before.version !== version) throw conflict('RELATED_PARTY_VERSION_CONFLICT', 'Changed by someone else; reload and retry');
      await c.query("DELETE FROM related_party_transactions WHERE id=$1 AND company_id=$2 AND status='draft'", [id, companyId]);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party_transaction.delete', entity_type: 'related_party_transaction', entity_id: id, before_data: this.snap(before) as never, after_data: null as never }, c);
    });
  }

  /** Explicit, idempotent posting in THIS company's books only. The journal is built from validated mappings and re-checked by the canonical posting contract. */
  async post(companyId: string, actor: string, id: string) {
    return this.tx(async (c) => {
      const row = await this.lockRow(c, companyId, id);
      if (row.status === 'posted') return { transaction: await this.get(companyId, id, c), replayed: true };
      if (row.status === 'reversed') throw conflict('RELATED_PARTY_TRANSACTION_REVERSED', 'A reversed transaction cannot be posted again');
      const party = (await c.query<{ is_active: boolean; name: string }>('SELECT is_active, name FROM related_parties WHERE id=$1 AND company_id=$2 FOR UPDATE', [row.related_party_id, companyId])).rows[0];
      if (!party) throw notFound('Related party not found');
      if (!party.is_active) throw conflict('RELATED_PARTY_INACTIVE', 'The related party is inactive');
      await this.assertBalanceAllows(c, companyId, row.related_party_id, row.transaction_type, row.amount, 'post');
      if (!row.reference && !row.document_id) throw conflict('RELATED_PARTY_SUPPORT_REQUIRED', 'A supporting reference or document is required before posting');
      const accounts = await loadRelatedPartyPostingAccounts(c, companyId, row.related_party_id, row.transaction_type, row.bank_account_id, true);
      if (accounts.missing.length) throw conflict('RELATED_PARTY_MAPPING_MISSING', `Missing or invalid account mappings: ${accounts.missing.join(', ')}`);
      if (accounts.debitAccountId === accounts.creditAccountId) throw conflict('RELATED_PARTY_MAPPING_CONFLICT', 'The debit and credit accounts must differ');
      const years = (await c.query<{ id: string }>('SELECT id FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [companyId, row.transaction_date])).rows;
      if (years.length !== 1) throw conflict('RELATED_PARTY_FISCAL_YEAR_UNRESOLVED', 'No single fiscal year covers the transaction date');
      const journal = (await c.query<{ id: string }>(
        `INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,reference,source_type,source_id,entry_type,status,created_by)
         VALUES($1,$2,$3,$4,$5,'related_party_transaction',$6,'standard','draft',$7) RETURNING id`,
        [companyId, years[0]!.id, row.transaction_date, `Related party ${row.transaction_type.replace(/_/g, ' ')}: ${party.name}`.slice(0, 500), (row.reference ?? `RPT ${row.id.slice(0, 8)}`).slice(0, 200), id, actor])).rows[0]!;
      await c.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,0,$5,1),($1,$2,$6,0,$4,$5,2)',
        [companyId, journal.id, accounts.debitAccountId, row.amount, row.transaction_type, accounts.creditAccountId]);
      await postJournalInTransaction(c, companyId, actor, journal.id);
      const updated = await c.query(`UPDATE related_party_transactions SET status='posted', journal_entry_id=$3, posted_by=$4, posted_at=NOW(), version=version+1, updated_at=NOW() WHERE id=$1 AND company_id=$2 AND status='draft'`, [id, companyId, journal.id, actor]);
      if (!updated.rowCount) throw conflict('RELATED_PARTY_TRANSACTION_NOT_DRAFT', 'The transaction is no longer a draft');
      const after = await this.get(companyId, id, c);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party_transaction.post', entity_type: 'related_party_transaction', entity_id: id,
        before_data: { status: 'draft', version: row.version }, after_data: { status: 'posted', journal_entry_id: journal.id, version: after.version } }, c);
      return { transaction: after, replayed: false };
    });
  }

  /** A repayment, collection or recovery can never exceed what is outstanding on that account class, and a reversal can never leave the class negative. */
  private async assertBalanceAllows(c: PoolClient, companyId: string, partyId: string, type: RelatedPartyType, amount: string, op: 'post' | 'reverse') {
    const eff = BALANCE_EFFECT[type];
    const reducing = eff.sign < 0;
    if (op === 'post' && !reducing) return;
    if (op === 'reverse' && reducing) return;
    if (eff.cls === 'dividends_received' || eff.cls === 'dividends_paid') return;
    const rows = (await c.query<{ transaction_type: RelatedPartyType; amount: string }>("SELECT transaction_type, amount::text FROM related_party_transactions WHERE company_id=$1 AND related_party_id=$2 AND status='posted'", [companyId, partyId])).rows;
    let bal = 0n;
    for (const r of rows) { const e = BALANCE_EFFECT[r.transaction_type]; if (e.cls === eff.cls) bal += e.sign > 0 ? cents(r.amount) : -cents(r.amount); }
    const next = op === 'post' ? bal - cents(amount) : bal - cents(amount);
    if (next < 0n) throw conflict(op === 'post' ? 'RELATED_PARTY_REPAYMENT_EXCEEDS_BALANCE' : 'RELATED_PARTY_REVERSAL_BREAKS_BALANCE',
      op === 'post' ? 'The amount exceeds the outstanding balance of this account' : 'Reversing this transaction would leave the account balance negative');
  }

  async reverse(companyId: string, actor: string, id: string, input: { date: string; reason: string }) {
    return this.tx(async (c) => {
      const row = await this.lockRow(c, companyId, id);
      if (row.status !== 'posted') throw conflict('RELATED_PARTY_TRANSACTION_NOT_POSTED', 'Only a posted transaction can be reversed');
      await c.query('SELECT 1 FROM related_parties WHERE id=$1 AND company_id=$2 FOR UPDATE', [row.related_party_id, companyId]);
      await this.assertBalanceAllows(c, companyId, row.related_party_id, row.transaction_type, row.amount, 'reverse');
      if (input.date < row.transaction_date) throw invalid('Reversal date cannot precede the transaction date', 'RELATED_PARTY_REVERSAL_DATE_INVALID');
      // A matched transaction may be reversed: the match rows stay as immutable evidence and the reciprocal reconciliation then reports the resulting difference.
      const years = (await c.query<{ id: string }>('SELECT id FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [companyId, input.date])).rows;
      if (years.length !== 1) throw conflict('RELATED_PARTY_FISCAL_YEAR_UNRESOLVED', 'No single fiscal year covers the reversal date');
      const lines = (await c.query<{ account_id: string; debit: string; credit: string; memo: string | null; sequence: number }>(
        'SELECT account_id,debit::text,credit::text,memo,sequence FROM journal_lines WHERE journal_entry_id=$1 AND company_id=$2 ORDER BY sequence,id', [row.journal_entry_id, companyId])).rows;
      if (lines.length !== 2) throw conflict('RELATED_PARTY_JOURNAL_UNEXPECTED', 'The original journal has an unexpected shape');
      const reversal = (await c.query<{ id: string }>(
        `INSERT INTO journal_entries(company_id,fiscal_year_id,accounting_date,description,reference,source_type,source_id,entry_type,status,created_by)
         VALUES($1,$2,$3,$4,$5,'related_party_transaction_reversal',$6,'standard','draft',$7) RETURNING id`,
        [companyId, years[0]!.id, input.date, `Reversal of related-party transaction ${row.id.slice(0, 8)}`, `REV RPT ${row.id.slice(0, 8)}`, id, actor])).rows[0]!;
      for (const l of lines) await c.query('INSERT INTO journal_lines(company_id,journal_entry_id,account_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,$5,$6,$7)', [companyId, reversal.id, l.account_id, l.credit, l.debit, l.memo, l.sequence]);
      await c.query(`UPDATE related_party_transactions SET status='reversed', reversal_journal_id=$3, reversed_by=$4, reversed_at=NOW(), reversal_date=$5, reversal_reason=$6, version=version+1, updated_at=NOW() WHERE id=$1 AND company_id=$2 AND status='posted'`,
        [id, companyId, reversal.id, actor, input.date, input.reason]);
      await postJournalInTransaction(c, companyId, actor, reversal.id);
      const after = await this.get(companyId, id, c);
      await this.audit.logEvent({ company_id: companyId, actor_user_id: actor, action: 'related_party_transaction.reverse', entity_type: 'related_party_transaction', entity_id: id,
        before_data: { status: 'posted', version: row.version }, after_data: { status: 'reversed', reversal_journal_id: reversal.id, version: after.version }, reason: input.reason }, c);
      return after;
    });
  }

  // ---------------------------------------------------------------- statements and balances (this company's own books only)
  private async movements(companyId: string, partyId: string | null, to: string) {
    return (await this.db.query<{ related_party_id: string; transaction_id: string; transaction_type: RelatedPartyType; kind: 'transaction' | 'reversal'; eff_date: string; amount: string; reference: string | null; journal_entry_id: string | null; bank_transaction_id: string | null; linked: boolean }>(
      `SELECT * FROM (
         SELECT t.related_party_id, t.id transaction_id, t.transaction_type, 'transaction'::text kind, t.transaction_date::text eff_date, t.amount::text, t.reference, t.journal_entry_id, t.bank_transaction_id, 1 ord, t.created_at,
                EXISTS(SELECT 1 FROM related_party_links l WHERE l.company_id=t.company_id AND l.transaction_id=t.id) linked
           FROM related_party_transactions t WHERE t.company_id=$1 AND ($2::uuid IS NULL OR t.related_party_id=$2) AND t.status IN ('posted','reversed')
         UNION ALL
         SELECT t.related_party_id, t.id, t.transaction_type, 'reversal', t.reversal_date::text, t.amount::text, t.reference, t.reversal_journal_id, t.bank_transaction_id, 2, t.reversed_at, false
           FROM related_party_transactions t WHERE t.company_id=$1 AND ($2::uuid IS NULL OR t.related_party_id=$2) AND t.status='reversed'
       ) x WHERE x.eff_date <= $3 ORDER BY x.eff_date, x.ord, x.created_at`, [companyId, partyId, to])).rows;
  }

  async statement(companyId: string, partyId: string, from: string, to: string) {
    const party = (await this.db.query('SELECT id,name,relationship_type,linked_company_id,is_active FROM related_parties WHERE id=$1 AND company_id=$2', [partyId, companyId])).rows[0];
    if (!party) throw notFound();
    const running = zero(), opening = zero(), inc = zero(), dec = zero();
    const out: unknown[] = [];
    for (const r of await this.movements(companyId, partyId, to)) {
      const eff = BALANCE_EFFECT[r.transaction_type];
      const delta = (r.kind === 'reversal' ? -eff.sign : eff.sign) > 0 ? cents(r.amount) : -cents(r.amount);
      running[eff.cls] += delta;
      if (r.eff_date < from) { opening[eff.cls] += delta; continue; }
      if (delta > 0n) inc[eff.cls] += delta; else dec[eff.cls] += -delta;
      out.push({ date: r.eff_date, kind: r.kind, transaction_id: r.transaction_id, transaction_type: r.transaction_type, class: eff.cls, effect: money(delta), running_balance: money(running[eff.cls]), reference: r.reference, journal_entry_id: r.journal_entry_id, bank_transaction_id: r.bank_transaction_id, linked: r.linked });
    }
    const drafts = Number((await this.db.query<{ n: string }>("SELECT COUNT(*)::text n FROM related_party_transactions WHERE company_id=$1 AND related_party_id=$2 AND status='draft' AND transaction_date<=$3", [companyId, partyId, to])).rows[0]!.n);
    const classes = Object.fromEntries(CLASSES.map((k) => [k, { opening_balance: money(opening[k]), increases: money(inc[k]), decreases: money(dec[k]), closing_balance: money(running[k]) }]));
    return { related_party: party, from, to, classes, movements: out, draft_transactions_excluded: drafts };
  }

  async balances(companyId: string, asOf: string) {
    const by = new Map<string, Record<Cls, bigint>>();
    for (const r of await this.movements(companyId, null, asOf)) {
      const eff = BALANCE_EFFECT[r.transaction_type];
      const e = by.get(r.related_party_id) ?? zero();
      e[eff.cls] += (r.kind === 'reversal' ? -eff.sign : eff.sign) > 0 ? cents(r.amount) : -cents(r.amount);
      by.set(r.related_party_id, e);
    }
    const parties = (await this.db.query<{ id: string; name: string; relationship_type: string; linked_company_id: string | null }>('SELECT id,name,relationship_type,linked_company_id FROM related_parties WHERE company_id=$1 ORDER BY name', [companyId])).rows;
    return { as_of: asOf, related_parties: parties.filter((p) => by.has(p.id)).map((p) => ({ related_party_id: p.id, name: p.name, relationship_type: p.relationship_type, linked_company_id: p.linked_company_id,
      ...Object.fromEntries(CLASSES.map((k) => [k, money(by.get(p.id)![k])])) })) };
  }

  // ---------------------------------------------------------------- reciprocal matching and reconciliation (both entities explicitly authorized)
  /** Both entities must grant the actor reconcile permission. Nothing about the other company is read before this passes. */
  /** Equal numbers are only comparable when both entities report in the same functional currency; no conversion treatment exists yet. */
  private async assertSameFunctionalCurrency(a: string, b: string, asOf: string) {
    const cur = async (co: string) => (await this.db.query<{ f: string }>(
      `SELECT functional_currency f FROM company_accounting_profiles WHERE company_id=$1 AND workflow_status='approved' AND effective_from<=$2::date AND (effective_to IS NULL OR effective_to>=$2::date) ORDER BY version_no DESC LIMIT 1`, [co, asOf])).rows[0]?.f?.trim() ?? null;
    const [x, y] = [await cur(a), await cur(b)];
    if (x && y && x !== y) throw conflict('RELATED_PARTY_CROSS_CURRENCY', 'The two companies use different functional currencies; reciprocal matching and comparison need a conversion treatment that is not supported yet');
  }

  private async assertBoth(actor: string, a: string, b: string) {
    const [ca, cb] = await Promise.all([this.memberships.getActiveCapabilities(actor, a), this.memberships.getActiveCapabilities(actor, b)]);
    if (!ca.includes('related_party.reconcile') || !cb.includes('related_party.reconcile')) {
      throw forbidden('Reciprocal matching needs reconcile permission in both companies');
    }
  }

  /** The counterpart party row in the other company that points back at this company (reciprocal relationship declaration). */
  private async counterpartParty(companyId: string, partyId: string) {
    const mine = (await this.db.query<{ linked_company_id: string | null; name: string }>('SELECT linked_company_id, name FROM related_parties WHERE id=$1 AND company_id=$2', [partyId, companyId])).rows[0];
    if (!mine) throw notFound();
    if (!mine.linked_company_id) throw conflict('RELATED_PARTY_NOT_REGISTERED', 'This related party is an external entity; reciprocal matching needs a registered EQFAL company');
    const theirs = (await this.db.query<{ id: string; name: string }>('SELECT id, name FROM related_parties WHERE company_id=$1 AND linked_company_id=$2 AND is_active', [mine.linked_company_id, companyId])).rows[0] ?? null;
    return { companyId: mine.linked_company_id, party: theirs };
  }

  async link(companyId: string, actor: string, transactionId: string, counterpartCompanyId: string, counterpartTransactionId: string) {
    await this.assertBoth(actor, companyId, counterpartCompanyId);
    await this.assertSameFunctionalCurrency(companyId, counterpartCompanyId, operationalDate());
    return this.tx(async (c) => {
      // Lock both rows in a stable order so concurrent matches cannot deadlock or double-link.
      const keys = [[companyId, transactionId], [counterpartCompanyId, counterpartTransactionId]].sort((x, y) => x[1]!.localeCompare(y[1]!));
      const rows = new Map<string, TxRow & { linked_company_id: string | null }>();
      for (const [co, id] of keys) {
        const r = (await c.query<TxRow & { linked_company_id: string | null }>(
          `SELECT ${COLUMNS}, p.linked_company_id FROM related_party_transactions t JOIN related_parties p ON p.id=t.related_party_id AND p.company_id=t.company_id WHERE t.id=$1 AND t.company_id=$2 FOR UPDATE OF t`, [id, co])).rows[0];
        if (!r) throw notFound('Transaction not found', 'RELATED_PARTY_TRANSACTION_NOT_FOUND');
        rows.set(co!, r);
      }
      const mine = rows.get(companyId)!, theirs = rows.get(counterpartCompanyId)!;
      if (mine.linked_company_id !== counterpartCompanyId || theirs.linked_company_id !== companyId) throw conflict('RELATED_PARTY_NOT_RECIPROCAL', 'Each company must register the other as a related party');
      if (mine.status !== 'posted' || theirs.status !== 'posted') throw conflict('RELATED_PARTY_LINK_NOT_POSTED', 'Only posted transactions can be matched; each entity approves and posts its own record');
      if (MIRROR_TYPE[mine.transaction_type] !== theirs.transaction_type) throw conflict('RELATED_PARTY_LINK_TYPE_MISMATCH', 'The two records are not mirror types (for example a loan given must match a loan received)');
      if (cents(mine.amount) !== cents(theirs.amount)) throw conflict('RELATED_PARTY_LINK_AMOUNT_MISMATCH', 'The amounts differ; resolve the difference before matching');
      for (const [co, tx, cc, ct] of [[companyId, transactionId, counterpartCompanyId, counterpartTransactionId], [counterpartCompanyId, counterpartTransactionId, companyId, transactionId]] as const) {
        await c.query('INSERT INTO related_party_links(company_id,transaction_id,counterpart_company_id,counterpart_transaction_id,linked_by) VALUES($1,$2,$3,$4,$5)', [co, tx, cc, ct, actor]);
        await this.audit.logEvent({ company_id: co, actor_user_id: actor, action: 'related_party_transaction.link', entity_type: 'related_party_transaction', entity_id: tx, before_data: null, after_data: { counterpart_company_id: cc, counterpart_transaction_id: ct } as never }, c);
      }
      return { linked: true, date_difference_days: Math.abs((Date.parse(`${mine.transaction_date}T00:00:00Z`) - Date.parse(`${theirs.transaction_date}T00:00:00Z`)) / 86400000) };
    });
  }

  /** Balance comparison, unmatched posted transactions on both sides and suggested matches. Requires reconcile permission in both companies. */
  async reconciliation(companyId: string, actor: string, partyId: string, asOf: string) {
    const other = await this.counterpartParty(companyId, partyId);
    await this.assertBoth(actor, companyId, other.companyId);
    await this.assertSameFunctionalCurrency(companyId, other.companyId, asOf);
    if (!other.party) return { status: 'reciprocal_party_missing', as_of: asOf, message: 'The other company has not registered this company as a related party', discrepancies: [], unmatched_mine: [], unmatched_theirs: [], suggestions: [] };
    const mine = (await this.statement(companyId, partyId, '1900-01-01', asOf)).classes as unknown as Record<Cls, { closing_balance: string }>;
    const theirs = (await this.statement(other.companyId, other.party.id, '1900-01-01', asOf)).classes as unknown as Record<Cls, { closing_balance: string }>;
    const pairs: [Cls, Cls][] = [['loan_receivable', 'loan_payable'], ['loan_payable', 'loan_receivable'], ['current_receivable', 'current_payable'], ['current_payable', 'current_receivable'], ['dividends_received', 'dividends_paid'], ['dividends_paid', 'dividends_received']];
    const discrepancies = pairs.map(([a, b]) => ({ mine_class: a, theirs_class: b, mine: mine[a].closing_balance, theirs: theirs[b].closing_balance, difference: money(cents(mine[a].closing_balance) - cents(theirs[b].closing_balance)) }));
    const unmatched = async (co: string, party: string) => (await this.db.query(
      `SELECT t.id, t.transaction_type, t.transaction_date::text, t.amount::text, t.reference FROM related_party_transactions t
        WHERE t.company_id=$1 AND t.related_party_id=$2 AND t.status='posted' AND t.transaction_date<=$3
          AND NOT EXISTS(SELECT 1 FROM related_party_links l WHERE l.company_id=t.company_id AND l.transaction_id=t.id) ORDER BY t.transaction_date, t.id`, [co, party, asOf])).rows as { id: string; transaction_type: RelatedPartyType; transaction_date: string; amount: string; reference: string | null }[];
    const um = await unmatched(companyId, partyId), ut = await unmatched(other.companyId, other.party.id);
    const suggestions = um.flatMap((m) => ut.filter((t) => MIRROR_TYPE[m.transaction_type] === t.transaction_type && cents(m.amount) === cents(t.amount))
      .map((t) => ({ mine_transaction_id: m.id, theirs_transaction_id: t.id, amount: m.amount, mine_date: m.transaction_date, theirs_date: t.transaction_date, same_reference: !!m.reference && m.reference === t.reference })));
    const balanced = discrepancies.every((d) => d.difference === '0.00');
    return { status: balanced && !um.length && !ut.length ? 'reconciled' : 'differences', as_of: asOf, counterpart_company_id: other.companyId, counterpart_party_id: other.party.id, discrepancies, unmatched_mine: um, unmatched_theirs: ut, suggestions };
  }
}
export { isRelatedPartyMappingKey };
export type { RelatedPartyMappingKey };
