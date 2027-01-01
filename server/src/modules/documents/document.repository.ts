import { Pool, PoolClient } from 'pg';
import { ListFilters, ListPage, servedPage } from '../../shared/list-page';
import { CreateDocumentInput, DocumentCounterparty, DocumentDuplicate, DocumentIntakeUpdate, DocumentRecord, DocumentStatus } from './document.types';

type QueryRunner = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export const DOCUMENT_BUCKETS = ['uploaded', 'needs_review', 'approved', 'issues'] as const;
export const DOCUMENT_STATUSES = ['uploaded', 'needs_review', 'approved', 'incomplete', 'rejected'] as const;
export const DOCUMENT_TYPES = ['purchase', 'expense', 'sale', 'other'] as const;
export type DocumentListFilters = { search: string | null; bucket: string | null; status: string | null; type: string | null; counterparty: string | null; from: string | null; to: string | null; id: string | null };

export class DocumentRepository {
  constructor(private readonly pool: Pool) {}

  async create(input: CreateDocumentInput, runner: QueryRunner): Promise<DocumentRecord> {
    const { rows } = await runner.query<DocumentRecord>(
      `INSERT INTO documents
         (company_id, uploaded_by_user_id, original_filename, mime_type,
          size_bytes, storage_key, sha256)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *, document_date::text`,
      [
        input.company_id,
        input.uploaded_by_user_id,
        input.original_filename,
        input.mime_type,
        input.size_bytes,
        input.storage_key,
        input.sha256,
      ],
    );
    return rows[0]!;
  }

  async findByCompany(companyId: string): Promise<DocumentRecord[]> {
    const { rows } = await this.pool.query<DocumentRecord>(
      `SELECT d.*, d.document_date::text, c.name AS relational_counterparty_name
       FROM documents d
       LEFT JOIN counterparties c ON c.id = d.counterparty_id AND c.company_id = d.company_id
       WHERE d.company_id = $1
       ORDER BY d.created_at DESC`,
      [companyId],
    );
    return rows;
  }

  /** One page of the documents that match the filters, with the counts the screen shows beside the list (whole company, unfiltered). */
  async findPage(companyId: string, page: ListPage, f: DocumentListFilters) {
    const where = new ListFilters(companyId)
      .search(f.search, ['d.original_filename', 'd.reference_number', 'COALESCE(c.name,d.counterparty_name)', 'd.intake_note', 'd.review_note'])
      .add(f.bucket, (p) => `(CASE WHEN d.status IN ('uploaded','needs_review','approved') THEN d.status ELSE 'issues' END)=${p}`)
      .add(f.status, (p) => `d.status=${p}`)
      .add(f.type, (p) => `d.document_type=${p}`)
      .add(f.counterparty, (p) => `(d.counterparty_id=${p} OR NOT EXISTS (SELECT 1 FROM counterparties x WHERE x.id=${p} AND x.company_id=d.company_id))`)
      .add(f.from, (p) => `d.document_date>=${p}::date`)
      .add(f.to, (p) => `d.document_date<=${p}::date`)
      .add(f.id, (p) => `d.id=${p}`);
    const from = 'FROM documents d LEFT JOIN counterparties c ON c.id=d.counterparty_id AND c.company_id=d.company_id WHERE d.company_id=$1';
    const columns = 'd.*, d.document_date::text, c.name AS relational_counterparty_name';
    const [matched, groups] = await Promise.all([
      this.pool.query<{ n: number }>(`SELECT COUNT(*)::int n ${from}${where.sql}`, where.values),
      this.pool.query<{ status: string; document_type: string | null; n: number }>('SELECT status,document_type,COUNT(*)::int n FROM documents WHERE company_id=$1 GROUP BY status,document_type', [companyId]),
    ]);
    const { paging, offset } = servedPage(page, matched.rows[0]!.n);
    const [rows, included] = await Promise.all([
      this.pool.query<DocumentRecord>(`SELECT ${columns} ${from}${where.sql} ORDER BY d.document_date DESC NULLS LAST,d.created_at DESC,d.id LIMIT ${page.size} OFFSET ${offset}`, where.values),
      page.include ? this.pool.query<DocumentRecord>(`SELECT ${columns} ${from}${where.sql} AND d.id=$${where.values.length + 1}`, [...where.values, page.include]) : null,
    ]);
    const counts = { all: 0, uploaded: 0, needs_review: 0, approved: 0, issues: 0 }, typeCounts: Record<string, number> = { purchase: 0, expense: 0, sale: 0, other: 0 };
    for (const g of groups.rows) {
      counts.all += g.n;
      counts[g.status === 'uploaded' || g.status === 'needs_review' || g.status === 'approved' ? g.status : 'issues'] += g.n;
      if (g.document_type) typeCounts[g.document_type] = (typeCounts[g.document_type] ?? 0) + g.n;
    }
    return { documents: rows.rows, included: included?.rows[0] ?? null, paging, counts, type_counts: typeCounts };
  }

  async findCounterpartiesByCompany(companyId: string): Promise<DocumentCounterparty[]> {
    const { rows } = await this.pool.query<DocumentCounterparty>(
      `SELECT id, name, type, is_active FROM counterparties
       WHERE company_id = $1
       ORDER BY is_active DESC, name`,
      [companyId],
    );
    return rows;
  }

  /** T7.1: exact-file duplicates inside one company only, by the server-computed SHA-256. Returns minimal metadata. */
  async findDuplicatesBySha256(companyId: string, sha256: string): Promise<DocumentDuplicate[]> {
    const { rows } = await this.pool.query<DocumentDuplicate>(
      `SELECT id, original_filename, status, created_at FROM documents
       WHERE company_id = $1 AND sha256 = $2
       ORDER BY created_at DESC LIMIT 5`,
      [companyId, sha256],
    );
    return rows;
  }

  async findById(id: string, companyId: string): Promise<DocumentRecord | null> {
    const { rows } = await this.pool.query<DocumentRecord>(
      `SELECT d.*, d.document_date::text, c.name AS relational_counterparty_name
       FROM documents d
       LEFT JOIN counterparties c ON c.id = d.counterparty_id AND c.company_id = d.company_id
       WHERE d.id = $1 AND d.company_id = $2`,
      [id, companyId],
    );
    return rows[0] ?? null;
  }

  async findByIdForUpdate(id: string, companyId: string, runner: QueryRunner): Promise<DocumentRecord | null> {
    const { rows } = await runner.query<DocumentRecord>(
      `SELECT *, document_date::text FROM documents WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [id, companyId],
    );
    return rows[0] ?? null;
  }

  async updateIntake(id: string, companyId: string, intake: DocumentIntakeUpdate, runner: QueryRunner): Promise<DocumentRecord> {
    const fields = Object.keys(intake) as (keyof DocumentIntakeUpdate)[];
    const assignments = fields.map((field, index) => `${field} = $${index + 3}`);
    const { rows } = await runner.query<DocumentRecord>(
      `UPDATE documents SET ${assignments.join(', ')}, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING *, document_date::text`,
      [id, companyId, ...fields.map((field) => intake[field])],
    );
    return rows[0]!;
  }

  async submitForReview(id: string, companyId: string, runner: QueryRunner): Promise<DocumentRecord> {
    const { rows } = await runner.query<DocumentRecord>(
      `UPDATE documents
       SET status = 'needs_review', updated_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING *, document_date::text`,
      [id, companyId],
    );
    return rows[0]!;
  }

  async updateReview(id: string, companyId: string, status: DocumentStatus, actorUserId: string, note: string | null, runner: QueryRunner): Promise<DocumentRecord> {
    const { rows } = await runner.query<DocumentRecord>(
      `UPDATE documents
       SET status = $3, reviewed_by_user_id = $4, reviewed_at = NOW(), review_note = $5, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING *, document_date::text`,
      [id, companyId, status, actorUserId, note],
    );
    return rows[0]!;
  }

  /** Recovery: an incomplete document returns to an editable state. Review metadata is kept as history until the next review overwrites it. */
  async reopen(id: string, companyId: string, runner: QueryRunner): Promise<DocumentRecord> {
    const { rows } = await runner.query<DocumentRecord>(
      `UPDATE documents SET status = 'uploaded', updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status = 'incomplete' RETURNING *, document_date::text`,
      [id, companyId],
    );
    return rows[0]!;
  }

  /** R6: swaps the stored file of one document. The caller holds the row lock and has checked status, revision and period. */
  async replaceFile(id: string, companyId: string, file: { original_filename: string; mime_type: string; size_bytes: number; storage_key: string; sha256: string }, runner: QueryRunner): Promise<DocumentRecord> {
    const { rows } = await runner.query<DocumentRecord>(
      `UPDATE documents SET original_filename = $3, mime_type = $4, size_bytes = $5, storage_key = $6, sha256 = $7, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING *, document_date::text`,
      [id, companyId, file.original_filename, file.mime_type, file.size_bytes, file.storage_key, file.sha256],
    );
    return rows[0]!;
  }
}
