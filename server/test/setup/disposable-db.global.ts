import { createRequire } from 'module';

type Guard = { assertDisposableConnection(url: string, env?: NodeJS.ProcessEnv, label?: string): Promise<void> };
const { assertDisposableConnection } = createRequire(__filename)('../../../tools/verify/disposable-db.js') as Guard;

/**
 * Runs once before any server suite. The PostgreSQL suites write and delete data, so the whole run is refused unless every configured
 * database is proven to have been created for this run (see tools/verify/disposable-db.js). A test-like name is not enough.
 *
 * src/config loads the repository's .env, which may name a real database. dotenv never overrides a variable that is already present, so an
 * unset DATABASE_URL is pinned to '' here: only a URL given explicitly in the environment can be used, and that one is checked.
 */
export default async function setup(): Promise<void> {
  process.env['DATABASE_URL'] ??= '';
  for (const label of ['DATABASE_URL', 'EQFAL_MIGRATION_TEST_DATABASE_URL']) {
    const url = process.env[label];
    if (url) await assertDisposableConnection(url, process.env, label);
  }
}
