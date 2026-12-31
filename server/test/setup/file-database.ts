import { readFileSync } from 'fs';
import { Pool } from 'pg';
import { expect } from 'vitest';
import { CLONE_MARK, TEMPLATE_SUFFIX } from './file-database-names';

/**
 * Runs before each test file is imported. A file that uses PostgreSQL gets its own clone of the migrated database, so files that run in parallel
 * cannot deadlock with each other (TRUNCATE, ALTER TABLE ... DISABLE TRIGGER, advisory locks) or count each other's rows.
 * The global setup has already proven that the source database was created for this run, and it removes the clones that remain at the end.
 */
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

const processRuns = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const url = process.env['DATABASE_URL'];
const file = expect.getState().testPath;
if (url && process.env['EQFAL_TEST_TEMPLATE'] && (!file || /DATABASE_URL|startHarness/.test(readFileSync(file, 'utf8')))) {
  const base = new URL(process.env['EQFAL_TEST_TEMPLATE']);
  const template = base.pathname.slice(1), prefix = template.slice(0, -TEMPLATE_SUFFIX.length) + CLONE_MARK;
  const name = `${prefix}${process.pid}_${process.hrtime.bigint().toString(36)}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  try {
    // Files keep their pools open until their process ends, so a clone is removed by a later file, once its process is gone.
    for (const { datname } of (await admin.query<{ datname: string }>('SELECT datname FROM pg_database WHERE starts_with(datname,$1)', [prefix])).rows) {
      if (!processRuns(Number(datname.slice(prefix.length).split('_')[0]))) await admin.query(`DROP DATABASE IF EXISTS ${quoted(datname)} WITH (FORCE)`);
    }
    await admin.query(`CREATE DATABASE ${quoted(name)} TEMPLATE ${quoted(template)}`);
  } finally { await admin.end(); }
  base.pathname = `/${name}`;
  process.env['DATABASE_URL'] = base.toString();
  process.env['EQFAL_ISOLATED_TEST_DATABASE'] = '1';
}
