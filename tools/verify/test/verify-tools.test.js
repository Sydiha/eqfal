'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { assertDisposableDatabaseUrl } = require('../disposable-db');
const { parseArgs, isolatedEnv } = require('../with-temp-postgres');

const REPO = path.resolve(__dirname, '../../..');

test('accepts only local test-named databases (CI and temporary cluster)', () => {
  assert.equal(assertDisposableDatabaseUrl('postgresql://eqfal:eqfal_ci@127.0.0.1:5432/eqfal_ci', {}), 'eqfal_ci');
  assert.equal(assertDisposableDatabaseUrl('postgresql://eqfal@localhost/eqfal_test?host=/var/run/pg', {}), 'eqfal_test');
});

test('refuses real-looking, remote, overridden, malformed and production targets, without printing credentials', () => {
  const cases = [
    ['postgresql://u:hunter2@127.0.0.1/eqfal', {}, /not named as a test database/],
    ['postgresql://u:hunter2@db.example.com/neondb', {}, /not named as a test database/],
    ['postgresql://u:hunter2@db.example.com/latest', {}, /not named as a test database/],
    ['postgresql://u:hunter2@db.example.com/eqfal_test', {}, /not confirmed disposable/],
    ['postgresql://u:hunter2@db.example.com/eqfal_test', { EQFAL_TEST_DB_DISPOSABLE: 'other_test' }, /not confirmed disposable/],
    ['postgresql://u:hunter2@localhost/eqfal_test?host=db.example.com', {}, /not confirmed disposable/],
    ['postgresql://u:hunter2@localhost/eqfal_test?host=/tmp&host=db.example.com', {}, /more than one host/],
    ['postgresql://u:hunter2@localhost/eqfal_test', { NODE_ENV: 'production' }, /production/],
    ['not a url hunter2', {}, /not a valid URL/],
  ];
  for (const [url, env, message] of cases) {
    assert.throws(() => assertDisposableDatabaseUrl(url, env), (error) => message.test(error.message) && !error.message.includes('hunter2'), url);
  }
  assert.equal(assertDisposableDatabaseUrl('postgresql://u@db.example.com/eqfal_test', { EQFAL_TEST_DB_DISPOSABLE: 'eqfal_test' }), 'eqfal_test');
});

test('the temporary database runner drops every inherited database and bucket setting', () => {
  const env = isolatedEnv({ PATH: '/bin', DATABASE_URL: 'x', RESTORE_DATABASE_URL: 'x', PGHOST: 'x', PGPASSWORD: 'x', PGSERVICE: 'x', OBJECT_STORAGE_BUCKET_ID: 'x', STORAGE_BACKEND: 'object', EQFAL_TEST_DB_DISPOSABLE: 'x' });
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
