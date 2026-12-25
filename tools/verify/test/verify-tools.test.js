'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { assertDisposableConnection, assertTestDatabaseUrl } = require('../disposable-db');
const { parseArgs, isolatedEnv } = require('../with-temp-postgres');

const REPO = path.resolve(__dirname, '../../..');

test('the URL check accepts only local test-named databases', () => {
  assert.equal(assertTestDatabaseUrl('postgresql://eqfal:eqfal_ci@127.0.0.1:5432/eqfal_ci', {}), 'eqfal_ci');
  assert.equal(assertTestDatabaseUrl('postgresql://eqfal@localhost/eqfal_test?host=/var/run/pg', {}), 'eqfal_test');
});

test('refuses real-looking, remote, overridden, malformed and production targets, without printing credentials', () => {
  const cases = [
    ['postgresql://u:hunter2@127.0.0.1/eqfal', {}, /not named as a test database/],
    ['postgresql://u:hunter2@db.example.com/neondb', {}, /not named as a test database/],
    ['postgresql://u:hunter2@db.example.com/latest', {}, /not named as a test database/],
    ['postgresql://u:hunter2@db.example.com/eqfal_test', {}, /remote database/],
    ['postgresql://u:hunter2@db.example.com/eqfal_test', { EQFAL_TEST_DB_DISPOSABLE: 'eqfal_test' }, /remote database/],
    ['postgresql://u:hunter2@localhost/eqfal_test?host=db.example.com', {}, /remote database/],
    ['postgresql://u:hunter2@localhost/eqfal_test?host=/tmp&host=db.example.com', {}, /more than one host/],
    ['postgresql://u:hunter2@localhost/eqfal_test', { NODE_ENV: 'production' }, /production/],
    ['not a url hunter2', {}, /not a valid URL/],
  ];
  for (const [url, env, message] of cases) {
    assert.throws(() => assertTestDatabaseUrl(url, env), (error) => message.test(error.message) && !error.message.includes('hunter2'), url);
  }
});

test('a local test-like name without proof of origin is refused before connecting', async () => {
  // Port 1 has no server: reaching it would fail with ECONNREFUSED instead of the refusal.
  const url = 'postgresql://u:hunter2@127.0.0.1:1/eqfal_test';
  const cases = [
    [{}, /was not created by the temporary database runner/],
    [{ EQFAL_TEST_DB_DISPOSABLE: 'eqfal_test', EQFAL_ISOLATED_TEST_DATABASE: '1' }, /was not created by/],
    [{ GITHUB_ACTIONS: 'true' }, /was not created by/],
    [{ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }, /was not created by/],
    [{ EQFAL_TEMP_PG_CLUSTER: '16/main' }, /invalid EQFAL_TEMP_PG_CLUSTER/],
  ];
  for (const [env, message] of cases) {
    await assert.rejects(assertDisposableConnection(url, env), (error) => message.test(error.message) && !error.message.includes('hunter2'), JSON.stringify(env));
  }
});

// Uses the run's own database as the "existing database with a test-like name" by taking its proof away.
test('a live database is refused without its own proof, and by every suite entry point', { skip: !process.env.DATABASE_URL && 'no database', timeout: 60000 }, async () => {
  const url = process.env.DATABASE_URL;
  await assertDisposableConnection(url);
  const stale = `eqfal-temp-${'0'.repeat(32)}`;
  await assert.rejects(assertDisposableConnection(url, {}), /was not created by the temporary database runner/);
  await assert.rejects(assertDisposableConnection(url, { EQFAL_TEMP_PG_CLUSTER: stale }), /did not start/);
  // The proof cannot be supplied by the client through the URL.
  const forged = new URL(url);
  forged.searchParams.set('options', `-c cluster_name=${stale}`);
  await assert.rejects(assertDisposableConnection(forged.toString(), { EQFAL_TEMP_PG_CLUSTER: stale }), /cannot be changed without restarting/);

  const env = { ...process.env };
  for (const key of ['EQFAL_TEMP_PG_CLUSTER', 'GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT']) delete env[key];
  for (const [command, args, cwd] of [
    ['npx', ['vitest', 'run', 'test/recurrence.test.ts'], path.join(REPO, 'server')],
    ['npx', ['vitest', 'run', 'server/test/recurrence.test.ts'], REPO],
    [process.execPath, ['-e', "require('./tools/backup/test/helpers.js')"], REPO],
    ['npx', ['tsx', 'tools/verify/visual-check.ts', '--only', 'home'], REPO],
  ]) {
    const run = spawnSync(command, args, { cwd, encoding: 'utf8', env });
    assert.notEqual(run.status, 0, args.join(' '));
    assert.match(run.stdout + run.stderr, /was not created by the temporary database runner/, args.join(' '));
  }
});

test('the temporary database runner drops every inherited database and bucket setting', () => {
  const env = isolatedEnv({ PATH: '/bin', DATABASE_URL: 'x', RESTORE_DATABASE_URL: 'x', PGHOST: 'x', PGPASSWORD: 'x', PGSERVICE: 'x', OBJECT_STORAGE_BUCKET_ID: 'x', STORAGE_BACKEND: 'object', EQFAL_TEMP_PG_CLUSTER: 'x' });
  assert.deepEqual(env, { PATH: '/bin' });
});

test('argument parsing rejects unknown options, zones and ambiguous instants', () => {
  assert.deepEqual(parseArgs(['--tz', 'Asia/Riyadh', '--', 'npm', 'test']), { tz: 'Asia/Riyadh', at: null, migrate: true, command: ['npm', 'test'] });
  for (const bad of [[], ['--'], ['--nope', '--', 'x'], ['--tz', 'Mars/Base', '--', 'x'], ['--at', '2026-12-31', '--', 'x'], ['--at', '2026-12-31T22:30:00', '--', 'x']]) assert.throws(() => parseArgs(bad), undefined, JSON.stringify(bad));
});

test('the server suite refuses to start against a database that is not disposable', { timeout: 60000 }, () => {
  const run = spawnSync('npx', ['vitest', 'run', 'test/recurrence.test.ts'], { cwd: path.join(REPO, 'server'), encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'postgresql://u:hunter2@127.0.0.1:1/eqfal' } });
  const output = run.stdout + run.stderr;
  assert.notEqual(run.status, 0);
  assert.match(output, /Refusing to run database tests/);
  assert.ok(!output.includes('hunter2'));
});
