'use strict';
// One rule for "is this a disposable test database?", shared by the server and backup test suites and the verification tools.
// A name proves nothing: a development database can be called "eqfal_test". A database is accepted only when it is local, named as a test
// database AND its origin is proven, in one of two ways:
//   1. The temporary runner (with-temp-postgres.js) started the server. It gives the server a random `cluster_name` and passes the same value in
//      EQFAL_TEMP_PG_CLUSTER. cluster_name is fixed at server start, so neither a client, a URL nor a leftover variable can imitate it.
//   2. The run is a GitHub-hosted Actions job: the whole machine, with any local database on it, is created for the job and destroyed after it.
// There is no manual override.
const TEST_DATABASE_NAME = /(^|_)(test|tests|ci|scratch)(_|$)/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);
const TEMP_CLUSTER = /^eqfal-temp-[0-9a-f]{32}$/;

function refuse(label, why) {
  throw new Error(
    `Refusing to run database tests: ${label} ${why}. These suites write and delete data. ` +
    'Use a throwaway database: node tools/verify/with-temp-postgres.js -- <command>',
  );
}

/** First layer only, without connecting: throws unless `url` is a local test-named database. Never prints the URL (it may hold a password). */
function assertTestDatabaseUrl(url, env = process.env, label = 'DATABASE_URL') {
  if (env.NODE_ENV === 'production') refuse(label, 'is set while NODE_ENV=production');
  let parsed;
  try { parsed = new URL(url); } catch { return refuse(label, 'is not a valid URL'); }
  // pg lets ?host= override the authority host, so the effective host is the one to check. Repeats are ambiguous.
  const hosts = parsed.searchParams.getAll('host');
  if (hosts.length > 1) refuse(label, 'has more than one host parameter');
  const host = hosts.length ? (hosts[0].startsWith('/') ? '' : hosts[0]) : parsed.hostname;
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!TEST_DATABASE_NAME.test(name)) refuse(label, `points at database "${name}", which is not named as a test database`);
  if (!LOCAL_HOSTS.has(host)) refuse(label, `points at remote database "${name}"`);
  return name;
}

/** The full check, on a live connection. Throws unless the database is proven to have been created for this run. */
async function assertDisposableConnection(url, env = process.env, label = 'DATABASE_URL') {
  const expected = assertTestDatabaseUrl(url, env, label);
  const cluster = env.EQFAL_TEMP_PG_CLUSTER;
  const hostedCi = env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted';
  if (!cluster && !hostedCi) refuse(label, `points at "${expected}", which was not created by the temporary database runner`);
  if (cluster && !TEMP_CLUSTER.test(cluster)) refuse(label, `points at "${expected}" with an invalid EQFAL_TEMP_PG_CLUSTER`);

  const { Client } = require('pg');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const row = (await client.query("SELECT current_database() AS name, current_setting('cluster_name') AS cluster")).rows[0];
    if (row.name !== expected) refuse(label, `names "${expected}" but the server reports "${row.name}"`);
    if (cluster && row.cluster !== cluster) refuse(label, `points at "${expected}" on a server that this run of the temporary database runner did not start`);
  } finally { await client.end(); }
}

module.exports = { assertTestDatabaseUrl, assertDisposableConnection };

// `node disposable-db.js` checks DATABASE_URL, for callers that cannot await (tools/backup/test/helpers.js).
if (require.main === module) {
  assertDisposableConnection(process.env.DATABASE_URL ?? '').catch((error) => { console.error(error.message); process.exitCode = 1; });
}
