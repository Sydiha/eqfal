import { randomUUID } from 'crypto';
import type { Pool } from 'pg';

type Q = (sql: string, params?: unknown[]) => Promise<any[]>;

/** Funds a fixture custody the way the application does (an outbound bank transaction matched as custody_funding), so legacy allocations dated on or after it are valid. */
export async function fundCustodyFixture(q: Q, companyId: string, custodyId: string, userId: string, date: string, amount: string): Promise<void> {
  const bank = (await q("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Fixture','SAR',$2) RETURNING id", [companyId, userId]))[0].id;
  const batch = (await q(
    "INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'f.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id",
    [companyId, bank, `fx-${randomUUID()}`, userId]))[0].id;
  const tx = (await q(
    "INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR',1,$6,'strong') RETURNING id",
    [companyId, bank, batch, date, `-${amount}`, `fp-${randomUUID()}`]))[0].id;
  await q("INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,document_id,custody_id,match_type,matched_by_user_id) VALUES($1,$2,NULL,$3,'custody_funding',$4)", [companyId, tx, custodyId, userId]);
}

/** Inserts a legacy custody allocation of a row that predates the date rule (an undated document). Triggers are skipped for this one insert only (SET LOCAL, one transaction, needs the superuser of the disposable database). */
export async function insertLegacyUndatedAllocation(db: Pool, companyId: string, custodyId: string, documentId: string, amount: string, userId: string, createdAt: string): Promise<void> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query('INSERT INTO custody_document_allocations(company_id,custody_id,document_id,amount,created_by_user_id,created_at) VALUES($1,$2,$3,$4,$5,$6)', [companyId, custodyId, documentId, amount, userId, createdAt]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
