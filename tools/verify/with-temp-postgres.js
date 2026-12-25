#!/usr/bin/env node
'use strict';
// Runs a command against a throwaway PostgreSQL cluster, then destroys the cluster. No shared server, no cost, synthetic data only.
//
//   node tools/verify/with-temp-postgres.js [--tz Asia/Riyadh] [--at 2026-12-31T22:30:00Z] [--no-migrate] -- <command> [args...]
//
// - Creates a new cluster in a private temp directory, listening on 127.0.0.1 only, on a free port, with a random password.
// - Inherited database settings (DATABASE_URL, PG*, RESTORE_*, object storage) are removed first, so a real database is unreachable by default.
// - Applies every migration to the empty database and applies them again to prove the second run is a no-op.
// - --tz sets the time zone of BOTH Node (TZ) and PostgreSQL. Without it Node keeps the caller's zone and PostgreSQL uses UTC (as in CI).
// - --at starts the clock of PostgreSQL and of the command at that instant (needs libfaketime: apt-get install libfaketime).
//   Use it to check day, month, quarter, year and leap-day boundaries. Only one side of a boundary is wrong when zones are mixed up.
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { assertDisposableConnection } = require('./disposable-db');

const REPO = path.resolve(__dirname, '../..');
const DB_NAME = 'eqfal_test';

function parseArgs(argv) {
  const split = argv.indexOf('--');
  if (split === -1 || split === argv.length - 1) throw new Error('Usage: with-temp-postgres.js [--tz <zone>] [--at <ISO instant>] [--no-migrate] -- <command> [args...]');
  const options = { tz: null, at: null, migrate: true, command: argv.slice(split + 1) };
  const flags = argv.slice(0, split);
  while (flags.length) {
    const flag = flags.shift();
    if (flag === '--no-migrate') options.migrate = false;
    else if (flag === '--tz' && flags.length) options.tz = flags.shift();
    else if (flag === '--at' && flags.length) options.at = flags.shift();
    else throw new Error(`Unknown option ${flag}`);
  }
  if (options.tz) new Intl.DateTimeFormat('en', { timeZone: options.tz }); // throws on an unknown zone
  if (options.at && (!/T.*(Z|[+-]\d{2}:\d{2})$/.test(options.at) || Number.isNaN(Date.parse(options.at)))) throw new Error('--at needs a full ISO instant with a zone, e.g. 2026-12-31T22:30:00Z');
  return options;
}

/** Environment that moves the clock of a child process to `at` and lets it run on from there. */
function clockEnv(at) {
  if (!at) return {};
  const lib = ['/usr/lib/x86_64-linux-gnu', '/usr/lib/aarch64-linux-gnu'].map((d) => `${d}/faketime/libfaketime.so.1`).find((f) => fs.existsSync(f));
  if (!lib) throw new Error('--at needs libfaketime (apt-get install libfaketime)');
  const offset = Math.round((Date.parse(at) - Date.now()) / 1000);
  return { LD_PRELOAD: lib, FAKETIME: `${offset >= 0 ? '+' : ''}${offset}`, FAKETIME_DONT_FAKE_MONOTONIC: '1' };
}

/** The caller's environment without anything that could reach a real database or bucket. */
function isolatedEnv(source) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^PG[A-Z]+$/.test(key) || /DATABASE_URL$/.test(key) || /^(RESTORE_|OBJECT_STORAGE_|EQFAL_)/.test(key) || key === 'STORAGE_BACKEND') continue;
    env[key] = value;
  }
  return env;
}

function findBinDir() {
  const candidates = [];
  if (process.env.PG_BIN_DIR) candidates.push(process.env.PG_BIN_DIR);
  try {
    for (const v of fs.readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) candidates.push(`/usr/lib/postgresql/${v}/bin`);
  } catch { /* not a Debian layout */ }
  candidates.push(...(process.env.PATH ?? '').split(path.delimiter));
  const found = candidates.find((dir) => dir && fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'postgres')));
  if (!found) throw new Error('PostgreSQL server binaries not found (set PG_BIN_DIR). Report database checks as NOT VERIFIED.');
  return found;
}

/** PostgreSQL refuses to run as root; use the packaged "postgres" account then. */
function serverIdentity() {
  if (process.getuid?.() !== 0) return {};
  const row = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith('postgres:'));
  if (!row) throw new Error('Running as root and no "postgres" system user exists');
  const [, , uid, gid] = row.split(':');
  return { uid: Number(uid), gid: Number(gid) };
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const bin = findBinDir();
  const identity = serverIdentity();
  const env = isolatedEnv(process.env);
  if (options.tz) env.TZ = options.tz;
  env.PATH = `${bin}${path.delimiter}${env.PATH ?? ''}`; // pg_dump/pg_restore of the same version for the backup round trip

  const clock = clockEnv(options.at);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eqfal-pg-'));
  const dataDir = path.join(work, 'data');
  let server = null;
  let child = null;
  let interrupted = null;

  // The command runs in its own process group so that npx/vitest/browser grandchildren stop with it.
  const killTree = (signal) => { if (child) try { process.kill(-child.pid, signal); } catch { /* already gone */ } };

  const cleanup = async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const gone = new Promise((resolve) => server.once('exit', resolve));
      server.kill('SIGQUIT'); // immediate shutdown: the cluster is about to be deleted
      const timer = setTimeout(() => server.kill('SIGKILL'), 10_000);
      await gone;
      clearTimeout(timer);
    }
    fs.rmSync(work, { recursive: true, force: true });
    console.log(`[temp-postgres] removed ${work} (server stopped, directory gone: ${!fs.existsSync(work)})`);
  };
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, () => { interrupted = code; killTree(signal); });
  }
  const run = (command, args, extra = {}) => new Promise((resolve, reject) => {
    if (interrupted) return resolve(interrupted);
    child = spawn(command, args, { stdio: 'inherit', cwd: process.cwd(), env, detached: true, ...extra });
    child.on('error', reject);
    child.on('exit', (code, signal) => { child = null; resolve(interrupted ?? code ?? (signal ? 1 : 0)); });
  });

  try {
    const password = crypto.randomBytes(18).toString('hex');
    const pwFile = path.join(work, 'pw');
    fs.writeFileSync(pwFile, password, { mode: 0o600 });
    if (identity.uid !== undefined) for (const p of [work, pwFile]) fs.chownSync(p, identity.uid, identity.gid);
    const init = spawnSync(path.join(bin, 'initdb'), ['-D', dataDir, '-U', 'eqfal', '--pwfile', pwFile, '-A', 'scram-sha-256', '-E', 'UTF8', '--locale=C.UTF-8', '--no-sync'], { ...identity, env, cwd: work, encoding: 'utf8' });
    if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr || init.error}`);
    fs.rmSync(pwFile);

    // Proof of origin for disposable-db.js: fixed at server start, unique to this run.
    const cluster = `eqfal-temp-${crypto.randomBytes(16).toString('hex')}`;
    const port = await freePort();
    const logFile = path.join(work, 'server.log');
    const log = fs.openSync(logFile, 'w');
    server = spawn(path.join(bin, 'postgres'), ['-D', dataDir, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', `unix_socket_directories=${work}`,
      '-c', `cluster_name=${cluster}`, '-c', 'fsync=off', '-c', 'max_connections=200', '-c', `timezone=${options.tz ?? 'UTC'}`], { ...identity, env: { ...env, ...clock }, cwd: work, stdio: ['ignore', log, log] });
    fs.closeSync(log);

    const urlFor = (db) => `postgresql://eqfal:${password}@127.0.0.1:${port}/${db}`;
    const { Client } = require('pg');
    for (let attempt = 0; ; attempt++) {
      const admin = new Client({ connectionString: urlFor('postgres') });
      try {
        await admin.connect();
        await admin.query(`CREATE DATABASE ${DB_NAME}`);
        await admin.end();
        break;
      } catch (error) {
        await admin.end().catch(() => undefined);
        if (server.exitCode !== null || attempt >= 100) throw new Error(`PostgreSQL did not start: ${error.message}\n${fs.readFileSync(logFile, 'utf8')}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const url = urlFor(DB_NAME);
    env.EQFAL_TEMP_PG_CLUSTER = cluster;
    await assertDisposableConnection(url, env);
    Object.assign(env, {
      DATABASE_URL: url,
      REQUIRE_POSTGRES_TESTS: 'true', // a database exists, so a silently skipped database suite is a failure
      EQFAL_ISOLATED_TEST_DATABASE: '1',
      EQFAL_MIGRATION_TEST_DATABASE_URL: url,
      EQFAL_ALLOW_TEST_DATABASE_CREATE: '1',
      STORAGE_BACKEND: 'local',
      DOCUMENT_STORAGE_DIR: path.join(work, 'documents'),
      BANK_STORAGE_DIR: path.join(work, 'bank-imports'),
    });
    // The command runs as the caller, not as the server account.
    for (const dir of [env.DOCUMENT_STORAGE_DIR, env.BANK_STORAGE_DIR]) fs.mkdirSync(dir);
    console.log(`[temp-postgres] ${spawnSync(path.join(bin, 'postgres'), ['--version'], { encoding: 'utf8' }).stdout.trim()} on 127.0.0.1:${port}, database ${DB_NAME}, TZ=${env.TZ || '(system)'}, server timezone=${options.tz ?? 'UTC'}`);

    if (options.migrate) {
      const files = fs.readdirSync(path.join(REPO, 'server/migrations')).filter((f) => f.endsWith('.sql')).length;
      const applied = async () => {
        const c = new Client({ connectionString: url });
        await c.connect();
        try { return (await c.query('SELECT count(*)::int AS n, max(id) AS last FROM _schema_migrations')).rows[0]; } finally { await c.end(); }
      };
      const migrate = () => run('npx', ['tsx', 'server/src/db/migrate-cli.ts'], { cwd: REPO, env: { ...env, LOG_LEVEL: 'error' } });
      let code = await migrate();
      if (code !== 0) return code;
      const first = await applied();
      code = await migrate();
      if (code !== 0) return code;
      const second = await applied();
      if (first.n !== files || second.n !== first.n || second.last !== first.last) throw new Error(`Migration check failed: ${files} files, ${first.n} applied, ${second.n} after the second run`);
      console.log(`[temp-postgres] migrations: ${first.n}/${files} applied to an empty database; second run was a no-op`);
    }
    if (options.at) console.log(`[temp-postgres] clock starts at ${options.at}`);
    return await run(options.command[0], options.command.slice(1), { env: { ...env, ...clock } });
  } finally {
    await cleanup();
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => { console.error(`[temp-postgres] ${error.message}`); process.exitCode = 1; });
}
module.exports = { parseArgs, isolatedEnv, clockEnv };
