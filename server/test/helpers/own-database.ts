import { randomBytes } from 'crypto';
import { Pool } from 'pg';

/**
 * A migrated database for one test file, next to the disposable one of the run. For checks that lock many tables at once (TRUNCATE ... CASCADE) or count
 * every row: in the shared database they deadlock with, or count the writes of, the files that run in parallel. Call it before startHarness(): the
 * application reads DATABASE_URL when any of it is first imported (vitest gives each file its own modules). Returns the function that drops the database.
 */
export async function useOwnDatabase(): Promise<() => Promise<void>> {
  const shared = process.env['DATABASE_URL']!, name = `eqfal_own_${randomBytes(6).toString('hex')}`, url = new URL(shared);
  url.pathname = `/${name}`;
  const run = async (sql: string) => { const admin = new Pool({ connectionString: shared, max: 1 }); try { await admin.query(sql); } finally { await admin.end(); } };
  await run(`CREATE DATABASE ${name}`);
  process.env['DATABASE_URL'] = url.toString();
  const { runMigrations } = await import('../../src/db/migrate');
  const pool = new Pool({ connectionString: url.toString(), max: 4 }); // runMigrations holds its lock on one connection and works on another
  try { await runMigrations(pool); } finally { await pool.end(); }
  return async () => { process.env['DATABASE_URL'] = shared; await run(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); };
}
