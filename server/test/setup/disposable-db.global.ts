import { createRequire } from 'module';
import { Pool } from 'pg';
import { CLONE_MARK, TEMPLATE_SUFFIX } from './file-database-names';

type Guard = { assertDisposableConnection(url: string, env?: NodeJS.ProcessEnv, label?: string): Promise<void> };
const { assertDisposableConnection } = createRequire(__filename)('../../../tools/verify/disposable-db.js') as Guard;

/**
 * Runs once before any server suite. The PostgreSQL suites write and delete data, so the whole run is refused unless every configured
 * database is proven to have been created for this run (see tools/verify/disposable-db.js). A test-like name is not enough.
 *
 * src/config loads the repository's .env, which may name a real database. dotenv never overrides a variable that is already present, so an
 * unset DATABASE_URL is pinned to '' here: only a URL given explicitly in the environment can be used, and that one is checked.
 */
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  process.env['DATABASE_URL'] ??= '';
  for (const label of ['DATABASE_URL', 'EQFAL_MIGRATION_TEST_DATABASE_URL']) {
    const url = process.env[label];
    if (url) await assertDisposableConnection(url, process.env, label);
  }
  return process.env['DATABASE_URL'] ? prepareFileDatabases(process.env['DATABASE_URL']) : undefined;
}

/** Copies the migrated database once; test/setup/file-database.ts then clones that copy for each file. Nothing connects to the copy, as a template requires. */
async function prepareFileDatabases(source: string): Promise<() => Promise<void>> {
  const base = decodeURIComponent(new URL(source).pathname.slice(1)), template = base + TEMPLATE_SUFFIX;
  const run = async (work: (admin: Pool) => Promise<void>) => {
    const url = new URL(source); url.pathname = '/postgres';
    const admin = new Pool({ connectionString: url.toString(), max: 1 });
    try { await work(admin); } finally { await admin.end(); }
  };
  const remove = (admin: Pool) => admin.query<{ datname: string }>('SELECT datname FROM pg_database WHERE datname=$1 OR starts_with(datname,$2)', [template, base + CLONE_MARK])
    .then(async ({ rows }) => { for (const { datname } of rows) await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`); });
  await run(async (admin) => { await remove(admin); await admin.query(`CREATE DATABASE "${template}" TEMPLATE "${base}"`); });
  const url = new URL(source); url.pathname = `/${template}`;
  process.env['EQFAL_TEST_TEMPLATE'] = url.toString();
  return () => run(remove);
}
