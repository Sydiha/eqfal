import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './helpers/http-pg';
import { purgeAuditLog } from './helpers/audit-purge';
import { useOwnDatabase } from './helpers/own-database';

// EQFAL-SEC-002 / migration 150: audit_log is append-only in the database itself. Disposable PostgreSQL, synthetic data only.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('audit_log append-only (migration 150)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let dropDatabase = async () => {};
  let company = ''; let userId = ''; let rowId = '';
  // Its own database: TRUNCATE ... CASCADE locks nearly every table before the trigger refuses it, and one test counts every audit row.
  beforeAll(async () => {
    dropDatabase = await useOwnDatabase();
    h = await startHarness();
    expect(await h.count('SELECT COUNT(*) n FROM companies'), 'the harness works in the own database').toBe(0);
    const owner = await h.user('al-own'); userId = owner.id;
    company = await h.company('al', owner.id);
    rowId = (await h.q<{ id: string }>(
      `INSERT INTO audit_log(company_id,actor_user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'test.append','test',gen_random_uuid(),'{"k":1}') RETURNING id`, [company, userId]))[0]!.id;
  }, 120_000);
  afterAll(async () => { await purgeAuditLog(h.db, 'DELETE FROM audit_log WHERE company_id = $1', [company]); h.close(); await h.db.end(); await dropDatabase(); });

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
    await expect(h.q('TRUNCATE audit_log')).rejects.toMatchObject({ code: '23514' });
    await expect(h.q('TRUNCATE companies CASCADE')).rejects.toMatchObject({ code: '23514' });
    await expect(h.q('TRUNCATE users CASCADE')).rejects.toMatchObject({ code: '23514' });
    expect(await h.count('SELECT COUNT(*) n FROM audit_log WHERE id=$1', [rowId])).toBe(1);
  });
  it('blocks deleting a company that has audit rows (no cascade path removes them)', async () => {
    await expect(h.q('DELETE FROM companies WHERE id=$1', [company])).rejects.toThrow();
    expect(await h.count('SELECT COUNT(*) n FROM audit_log WHERE id=$1', [rowId])).toBe(1);
  });
  it('is idempotent and never touches existing rows when the migration runs again', async () => {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/150_audit_log_append_only.sql'), 'utf8');
    const before = await h.count('SELECT COUNT(*) n FROM audit_log');
    await h.q(sql);
    expect(await h.count('SELECT COUNT(*) n FROM audit_log')).toBe(before);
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
