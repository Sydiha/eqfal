import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { purgeAuditLog } from './helpers/audit-purge';

// EQFAL-SEC-002 / migration 150: audit_log is append-only in the database itself. Disposable PostgreSQL, synthetic data only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('audit_log append-only (migration 150)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let company = ''; let userId = ''; let rowId = '';
  beforeAll(async () => {
    h = await startHarness();
    const owner = await h.user('al-own'); userId = owner.id;
    company = await h.company('al', owner.id);
    rowId = (await h.q<{ id: string }>(
      `INSERT INTO audit_log(company_id,actor_user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'test.append','test',gen_random_uuid(),'{"k":1}') RETURNING id`, [company, userId]))[0]!.id;
  });
  afterAll(async () => { await purgeAuditLog(h.db, 'DELETE FROM audit_log WHERE company_id = $1', [company]); h.close(); });

  it('still accepts INSERT', async () => {
    expect(await h.count('SELECT COUNT(*) n FROM audit_log WHERE id=$1', [rowId])).toBe(1);
  });
  it('refuses UPDATE and DELETE of an existing row with 23514', async () => {
    await expect(h.q(`UPDATE audit_log SET action='tampered' WHERE id=$1`, [rowId])).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(/append-only/) });
    await expect(h.q('DELETE FROM audit_log WHERE id=$1', [rowId])).rejects.toMatchObject({ code: '23514' });
    await expect(h.q('DELETE FROM audit_log WHERE company_id=$1', [company])).rejects.toMatchObject({ code: '23514' });
    expect((await h.q<{ action: string }>('SELECT action FROM audit_log WHERE id=$1', [rowId]))[0]!.action).toBe('test.append');
  });
  it('refuses TRUNCATE, directly and through CASCADE from companies or users', async () => {
    // The cascade locks nearly every table while other test files write to the same database, so PostgreSQL may pick it as a deadlock victim (40P01) before the trigger answers: ask again.
    const refusal = async (sql: string) => { for (;;) { const code = await h.q(sql).then(() => 'accepted', (e: { code?: string }) => e.code); if (code !== '40P01') return code; } };
    expect(await refusal('TRUNCATE audit_log')).toBe('23514');
    expect(await refusal('TRUNCATE companies CASCADE')).toBe('23514');
    expect(await refusal('TRUNCATE users CASCADE')).toBe('23514');
    expect(await h.count('SELECT COUNT(*) n FROM audit_log WHERE id=$1', [rowId])).toBe(1);
  });
  it('blocks deleting a company that has audit rows (no cascade path removes them)', async () => {
    await expect(h.q('DELETE FROM companies WHERE id=$1', [company])).rejects.toThrow();
    expect(await h.count('SELECT COUNT(*) n FROM audit_log WHERE id=$1', [rowId])).toBe(1);
  });
  it('is idempotent and never touches existing rows when the migration runs again', async () => {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/150_audit_log_append_only.sql'), 'utf8');
    // Other test files write to the same table, so the comparison holds the table: every row, with its content, is the same before and after.
    const client = await h.db.connect();
    try {
      const rows = async () => (await client.query<{ n: string; content: string | null }>(`SELECT COUNT(*) n, md5(string_agg(md5(a::text), '' ORDER BY id)) content FROM audit_log a`)).rows[0]!;
      await client.query('BEGIN'); await client.query('LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE');
      const before = await rows(); await client.query(sql); expect(await rows()).toEqual(before); expect(Number(before.n)).toBeGreaterThan(0);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    await expect(h.q('DELETE FROM audit_log WHERE id=$1', [rowId])).rejects.toMatchObject({ code: '23514' });
    expect(await h.count(`SELECT COUNT(*) n FROM pg_trigger WHERE tgrelid='audit_log'::regclass AND NOT tgisinternal AND tgname IN ('audit_log_append_only','audit_log_no_truncate')`)).toBe(2);
  });
  it('real application writes still work (password change writes an audit row inside its transaction)', async () => {
    const u = await h.user('al-pw'); const co = await h.company('al-pw', u.id); await u.client.login();
    const res = await u.client.req('POST', '/auth/change-password', { currentPassword: 'Year-End-1!', newPassword: 'Another-Pass-2!' });
    expect(res.status).toBe(200);
    expect(await h.count(`SELECT COUNT(*) n FROM audit_log WHERE company_id=$1 AND action='auth.password.change'`, [co])).toBe(1);
    await purgeAuditLog(h.db, 'DELETE FROM audit_log WHERE company_id = $1', [co]);
  });
});
