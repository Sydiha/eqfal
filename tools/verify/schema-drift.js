#!/usr/bin/env node
'use strict';
// Compares the structure of a database with what its applied migrations should have produced, BEFORE new migrations run. Read-only: one READ ONLY transaction that reads the
// system catalog and the list of applied migrations, never a business row. It needs no PostgreSQL programs on the machine.
//
//   DATABASE_URL=... npm run db:drift            (add -- --json for a machine-readable report)
//   exit code 0 = no drift, 1 = drift found, 2 = the check could not run
//
// Expected structure: tools/verify/schema-manifest.json, the history of every object per migration, so a database at ANY applied migration can be judged.
// After adding a migration:  node tools/verify/with-temp-postgres.js --no-migrate -- node tools/verify/schema-drift.js --update-manifest
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MIGRATIONS = path.resolve(__dirname, '../../server/migrations');
const MANIFEST = path.join(__dirname, 'schema-manifest.json');
const short = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
const migrationFiles = (dir = MIGRATIONS) => fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
/** One object of the tracking table would only repeat what the tool reads anyway. */
const TRACKING = '_schema_migrations';

// Key = kind, table, name. A disabled trigger and an invalid index have a definition of their own, because they protect nothing. Not covered: owners, grants, comments and column order.
// NOT NULL is compared on the column: PostgreSQL 18 also lists it as a constraint, older servers do not.
const CATALOG = `
  SELECT 'table' kind, c.relname tbl, '' name, '' def FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
  UNION ALL SELECT 'view', c.relname, '', c.relkind::text FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('v','m')
  UNION ALL SELECT 'column', c.relname, a.attname, format_type(a.atttypid,a.atttypmod)||CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END||COALESCE(CASE WHEN a.attgenerated<>'' THEN ' GENERATED ' ELSE ' DEFAULT ' END||pg_get_expr(d.adbin,d.adrelid),'')
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m') AND a.attnum>0 AND NOT a.attisdropped
  UNION ALL SELECT 'constraint', c.relname, k.conname, pg_get_constraintdef(k.oid) FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace='public'::regnamespace AND k.contype IN ('c','f','p','u','x')
  UNION ALL SELECT 'index', t.relname, i.relname, pg_get_indexdef(i.oid)||CASE WHEN x.indisvalid THEN '' ELSE ' INVALID' END FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class t ON t.oid=x.indrelid
    WHERE t.relnamespace='public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid=i.oid AND k.contype IN ('p','u','x'))
  UNION ALL SELECT 'trigger', c.relname, g.tgname, pg_get_triggerdef(g.oid)||CASE WHEN g.tgenabled='O' THEN '' ELSE ' ENABLED='||g.tgenabled::text END FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT g.tgisinternal
  UNION ALL SELECT 'function', '', p.proname||'('||pg_get_function_identity_arguments(p.oid)||')', pg_get_functiondef(p.oid) FROM pg_proc p
    WHERE p.pronamespace='public'::regnamespace AND p.prokind IN ('f','p') AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid='pg_proc'::regclass AND x.objid=p.oid AND x.deptype='e')
  UNION ALL SELECT 'type', '', t.typname, COALESCE((SELECT string_agg(e.enumlabel,',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid=t.oid),'')||COALESCE(format_type(NULLIF(t.typbasetype,0),t.typtypmod),'') FROM pg_type t
    WHERE t.typnamespace='public'::regnamespace AND t.typtype IN ('e','d') AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid='pg_type'::regclass AND x.objid=t.oid AND x.deptype='e')`;

/** Map of "kind table.name" to { kind, table, name, def, hash }. */
async function readSchema(client) {
  const out = new Map();
  for (const { kind, tbl, name, def } of (await client.query(CATALOG)).rows) {
    if (tbl === TRACKING) continue;
    out.set(`${kind} ${[tbl, name].filter(Boolean).join('.')}`, { kind, table: tbl, name: name || tbl, def, hash: short(def.replace(/\r\n/g, '\n')) });
  }
  return out;
}

const serverMajor = async (client) => Math.floor((await client.query("SELECT current_setting('server_version_num')::int AS n")).rows[0].n / 10000);

/** What the applied migrations leave behind: key -> { hash, by: the migration that gave the object its present form }. */
function expectedSchema(manifest, applied) {
  const out = new Map();
  for (const [key, history] of Object.entries(manifest.objects)) {
    let last = null;
    for (const [index, hash] of history) if (applied.has(manifest.migrations[index].file)) last = { hash, by: manifest.migrations[index].file };
    if (last?.hash) out.set(key, last);
  }
  return out;
}

const tableOf = (key) => key.split(' ')[1].split('.')[0];
const nameOf = (key) => { const rest = key.slice(key.indexOf(' ') + 1); return rest.includes('(') ? rest.slice(0, rest.indexOf('(')) : rest.slice(rest.indexOf('.') + 1); };

/** Pure comparison. `pending` maps each migration that is still to run to its SQL. */
function compare(manifest, appliedFiles, actual, pending) {
  const known = new Set(manifest.migrations.map((m) => m.file)), applied = new Set(appliedFiles), problems = [];
  const lastApplied = Math.max(-1, ...manifest.migrations.map((m, i) => (applied.has(m.file) ? i : -1)));
  for (const file of appliedFiles) if (!known.has(file)) problems.push({ problem: 'unknown migration', object: file, detail: 'recorded in the database but not part of this version of the code: the database is newer or belongs to another version' });
  manifest.migrations.forEach((m, i) => { if (i < lastApplied && !applied.has(m.file)) problems.push({ problem: 'skipped migration', object: m.file, detail: `never applied, although ${manifest.migrations[lastApplied].file} is` }); });

  const expected = expectedSchema(manifest, applied);
  const absent = (from, key) => !/^(table|view|function|type) /.test(key) && !from.has(`table ${tableOf(key)}`) && !from.has(`view ${tableOf(key)}`);
  const add = (problem, key, detail) => {
    const word = new RegExp(`(^|[^a-zA-Z0-9_])${nameOf(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-zA-Z0-9_]|$)`);
    problems.push({ problem, object: key, detail, ...(Object.keys(pending).length ? { named_by_pending: Object.keys(pending).filter((f) => word.test(pending[f])) } : {}) });
  };
  for (const [key, { hash, by }] of expected) {
    const found = actual.get(key);
    if (!found) { if (!absent(actual, key)) add('missing', key, `expected from ${by}`); } // the columns of a missing table say nothing new
    else if (found.hash !== hash) add('changed', key, `expected from ${by}; the database has: ${found.def.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  for (const key of actual.keys()) if (!expected.has(key) && !absent(expected, key)) add('unexpected', key, 'not created by any applied migration');
  return { applied: appliedFiles.length, pending: Object.keys(pending), objects: expected.size, problems };
}

function report({ applied, pending, objects, problems, servers }) {
  const lines = [`Applied migrations: ${applied}. Still to run: ${pending.length}${pending.length ? ` (${pending[0]}${pending.length > 1 ? ` to ${pending.at(-1)}` : ''})` : ''}. Objects checked: ${objects}.`];
  if (!problems.length) return [...lines, 'RESULT: no drift. The structure is what the applied migrations produce.'].join('\n');
  const urgent = problems.filter((p) => p.named_by_pending?.length);
  if (servers && servers.manifest !== servers.database) lines.push(`Note: the manifest was made on PostgreSQL ${servers.manifest} and this server is ${servers.database}. A "changed" line may then be only another wording of the same definition.`);
  lines.push(`RESULT: DRIFT, ${problems.length} difference(s). Do not run migrations before they are understood.`);
  if (urgent.length) lines.push(`${urgent.length} of them concern objects that a waiting migration names, so that migration may stop or do the wrong thing.`);
  for (const p of [...urgent, ...problems.filter((x) => !urgent.includes(x))]) lines.push(`- ${p.problem.toUpperCase()}: ${p.object}`, `    ${p.detail}`, ...(p.named_by_pending?.length ? [`    named by: ${p.named_by_pending.join(', ')}`] : []));
  return lines.join('\n');
}

/** The whole check on an open client. Everything happens in one READ ONLY transaction, so the server itself refuses any change. */
async function checkDrift(client, manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')), dir = MIGRATIONS) {
  const stale = staleManifest(manifest, dir);
  if (stale) throw new Error(stale);
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout='30s'; SET LOCAL lock_timeout='5s'; SET LOCAL search_path=public,pg_catalog");
    const tracked = (await client.query('SELECT to_regclass($1) IS NOT NULL AS yes', [`public.${TRACKING}`])).rows[0].yes;
    const applied = tracked ? (await client.query(`SELECT filename FROM public.${TRACKING} ORDER BY id`)).rows.map((r) => r.filename) : [];
    const pending = Object.fromEntries(manifest.migrations.filter((m) => !applied.includes(m.file)).map((m) => [m.file, fs.readFileSync(path.join(dir, m.file), 'utf8')]));
    return { ...compare(manifest, applied, await readSchema(client), pending), servers: { manifest: manifest.server, database: await serverMajor(client) } };
  } finally { await client.query('ROLLBACK'); }
}

/** Why the manifest does not describe the migration files next to it, or null. */
function staleManifest(manifest, dir = MIGRATIONS) {
  const listed = new Map(manifest.migrations.map((m) => [m.file, m.sha])), files = migrationFiles(dir);
  const wrong = [...files.filter((f) => listed.get(f) !== short(fs.readFileSync(path.join(dir, f), 'utf8'))), ...[...listed.keys()].filter((f) => !files.includes(f))];
  return wrong.length ? `schema-manifest.json does not describe these migrations: ${wrong.join(', ')}. Update it: node tools/verify/with-temp-postgres.js --no-migrate -- node tools/verify/schema-drift.js --update-manifest` : null;
}

/** Applies the migrations one by one to an EMPTY throwaway database and records what each one changes. */
async function buildManifest(client) {
  const objects = {}, migrations = [];
  let before = new Map();
  await client.query(`CREATE TABLE ${TRACKING} (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  for (const [index, file] of migrationFiles().entries()) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, file), 'utf8');
    await client.query('BEGIN'); await client.query(sql); await client.query(`INSERT INTO ${TRACKING}(filename) VALUES($1)`, [file]); await client.query('COMMIT');
    migrations.push({ file, sha: short(sql) });
    const after = await readSchema(client);
    for (const key of new Set([...before.keys(), ...after.keys()])) if (before.get(key)?.hash !== after.get(key)?.hash) (objects[key] ??= []).push([index, after.get(key)?.hash ?? null]);
    before = after;
  }
  return { server: await serverMajor(client), migrations, objects };
}
/** One line per migration and per object, so that a change reads well in a pull request. */
function writeManifest({ server, migrations, objects }) {
  const line = (x) => JSON.stringify(x);
  fs.writeFileSync(MANIFEST, `{"server":${server},"migrations":[\n${migrations.map(line).join(',\n')}\n],"objects":{\n${Object.keys(objects).sort().map((k) => `${line(k)}:${line(objects[k])}`).join(',\n')}\n}}\n`);
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const update = process.argv.includes('--update-manifest');
  if (update) await require('./disposable-db').assertDisposableConnection(url); // this mode writes: only ever to a throwaway database
  const { Client } = require('pg');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    if (update) { const manifest = await buildManifest(client); writeManifest(manifest); console.log(`schema-manifest.json: ${manifest.migrations.length} migrations, ${Object.keys(manifest.objects).length} objects`); return; }
    const result = await checkDrift(client);
    console.log(process.argv.includes('--json') ? JSON.stringify(result, null, 2) : report(result));
    if (result.problems.length) process.exitCode = 1;
  } finally { await client.end(); }
}

module.exports = { checkDrift, compare, expectedSchema, readSchema, report, staleManifest, MANIFEST };
// Only the message: a stack or the connection settings could show the address of the database.
if (require.main === module) main().catch((error) => { console.error(`The structure check could not run: ${String(error.message || error.code).replaceAll(process.env.DATABASE_URL || '\0', '[database]')}`); process.exitCode = 2; });
