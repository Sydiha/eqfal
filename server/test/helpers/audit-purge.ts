import type { Pool } from 'pg';

/**
 * Test-only cleanup of audit_log (append-only since migration 150). Runs on ONE client with session_replication_role = replica, which skips the
 * append-only triggers and needs a superuser: the disposable test database always is. Never use outside disposable test databases.
 */
export async function purgeAuditLog(pool: Pick<Pool, 'connect'>, sql: string, params: unknown[] = []): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    await client.query(sql, params);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
