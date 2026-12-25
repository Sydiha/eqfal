'use strict';
// One rule for "is this a disposable test database?", shared by the server test suites and the verification tools.
// Fail closed: a database is accepted only when it is NAMED as a test database AND is local, or its exact name is confirmed explicitly.
// The same two conditions are enforced on the connected session by server/test/helpers/authority-fixture.ts.
const TEST_DATABASE_NAME = /(^|_)(test|tests|ci|scratch)(_|$)/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);

/** Throws unless `url` names a disposable test database. Never prints the URL (it may hold a password). */
function assertDisposableDatabaseUrl(url, env = process.env, label = 'DATABASE_URL') {
  const refuse = (why) => {
    throw new Error(
      `Refusing to run database tests: ${label} ${why}. These suites write and delete data. ` +
      'Use a throwaway database: node tools/verify/with-temp-postgres.js -- <command>',
    );
  };
  if (env.NODE_ENV === 'production') refuse('is set while NODE_ENV=production');
  let parsed;
  try { parsed = new URL(url); } catch { return refuse('is not a valid URL'); }
  // pg lets ?host= override the authority host, so the effective host is the one to check. Repeats are ambiguous.
  const hosts = parsed.searchParams.getAll('host');
  if (hosts.length > 1) refuse('has more than one host parameter');
  const host = hosts.length ? (hosts[0].startsWith('/') ? '' : hosts[0]) : parsed.hostname;
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!TEST_DATABASE_NAME.test(name)) refuse(`points at database "${name}", which is not named as a test database`);
  if (!LOCAL_HOSTS.has(host) && env.EQFAL_TEST_DB_DISPOSABLE !== name) {
    refuse(`points at remote database "${name}", which is not confirmed disposable (EQFAL_TEST_DB_DISPOSABLE=${name})`);
  }
  return name;
}

/** Also checks what the server itself reports, so a pooler or alias cannot present another database under a test name. */
async function assertDisposableConnection(url, env = process.env, label = 'DATABASE_URL') {
  const expected = assertDisposableDatabaseUrl(url, env, label);
  const { Client } = require('pg');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const actual = (await client.query('SELECT current_database() AS name')).rows[0].name;
    if (actual !== expected) throw new Error(`Refusing to run database tests: ${label} names "${expected}" but the server reports "${actual}"`);
  } finally { await client.end(); }
}

module.exports = { assertDisposableDatabaseUrl, assertDisposableConnection };
