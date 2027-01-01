import { spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// tools/verify/schema-drift.js: the structure check that runs before migrations. Requires a disposable DATABASE_URL (each test file has its own copy).
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;
const TOOL = path.resolve(__dirname, '../../tools/verify/schema-drift.js');
const drift = createRequire(__filename)(TOOL);
const manifest = JSON.parse(fs.readFileSync(drift.MANIFEST, 'utf8')) as { migrations: Array<{ file: string }>; objects: Record<string, Array<[number, string | null]>> };
const sqlOf = (file: string) => fs.readFileSync(path.resolve(__dirname, '../migrations', file), 'utf8');
type Problem = { problem: string; object: string; detail: string; named_by_pending?: string[] };

describe('schema drift, comparison', () => {
  it('the manifest describes the migration files of this version', () => { expect(drift.staleManifest(manifest)).toBeNull(); });

  /** A database right after `last`, rebuilt from the manifest. */
  const databaseAt = (last: string) => {
    const at = manifest.migrations.findIndex((m) => m.file === last), applied = manifest.migrations.slice(0, at + 1).map((m) => m.file);
    const actual = new Map([...drift.expectedSchema(manifest, new Set(applied))].map(([key, { hash }]: [string, { hash: string }]) => [key, { hash, def: '' }]));
    return { applied, actual, pending: Object.fromEntries(manifest.migrations.slice(at + 1).map((m) => [m.file, sqlOf(m.file)])) };
  };
  const before154 = manifest.migrations.find((m) => m.file.startsWith('153_'))!.file;

  it('judges a database that is some migrations behind', () => { const { applied, actual, pending } = databaseAt(before154); expect(drift.compare(manifest, applied, actual, pending).problems).toEqual([]); });
  // Confirmed defect of PR #691: an index was missing on one database and stopped migration 154 half way through the update.
  it('names a missing index and the waiting migration that depends on it', () => {
    const { applied, actual, pending } = databaseAt(before154), key = 'index obligations.obligations_one_document_idx'; expect(actual.delete(key)).toBe(true);
    const result = drift.compare(manifest, applied, actual, pending), [found] = result.problems as Problem[];
    expect(result.problems).toHaveLength(1); expect(found).toMatchObject({ problem: 'missing', object: key }); expect(found!.named_by_pending!.some((f) => f.startsWith('154_'))).toBe(true);
    expect(drift.report(result)).toMatch(/DRIFT[\s\S]*obligations_one_document_idx[\s\S]*154_/);
  });
  it('reports a skipped and an unknown migration', () => {
    const { applied, actual, pending } = databaseAt(before154), skipped = applied[10]!;
    const problems = drift.compare(manifest, [...applied.filter((f) => f !== skipped), '999_other.sql'], actual, pending).problems as Problem[];
    expect(problems.map((p) => `${p.problem}: ${p.object}`)).toEqual(expect.arrayContaining([`skipped migration: ${skipped}`, 'unknown migration: 999_other.sql']));
  });
});

describeDatabase('schema drift on a real database (PostgreSQL)', () => {
  let client: pg.Client;
  beforeAll(async () => { client = new pg.Client({ connectionString: process.env['DATABASE_URL'] }); await client.connect(); });
  afterAll(() => client.end());
  const problems = async () => ((await drift.checkDrift(client)).problems as Problem[]).map((p) => `${p.problem} ${p.object}`).sort();

  it('a migrated database has no drift, and the check sends nothing but reads in a READ ONLY transaction', async () => {
    const sent: string[] = [], spy = { query: (sql: string, p?: unknown[]) => { sent.push(sql.trim()); return client.query(sql, p as never); } };
    expect((await drift.checkDrift(spy)).problems).toEqual([]);
    expect(sent[0]).toMatch(/^BEGIN .*READ ONLY$/); expect(sent.at(-1)).toBe('ROLLBACK');
    for (const sql of sent.slice(1, -1)) expect(sql).toMatch(/^(SELECT|SET LOCAL)\b/);
    // The only table it reads is the list of applied migrations.
    expect(sent.join('\n').match(/\b(?:FROM|JOIN)\s+(?!pg_|public\._schema_migrations)\w+/g)).toBeNull();
  });

  it('finds every kind of manual change', async () => {
    await client.query(`DROP INDEX obligations_one_document_idx; ALTER TABLE accounts ADD COLUMN extra text; ALTER TABLE journal_lines ALTER COLUMN debit DROP NOT NULL; ALTER TABLE document_settlements DISABLE TRIGGER posted_document_settlement_guard;
      DROP TRIGGER posted_obligation_settlement_guard ON obligation_settlements; CREATE TABLE left_over(id int PRIMARY KEY); CREATE OR REPLACE FUNCTION guard_posted_custody_match() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN COALESCE(NEW,OLD); END; $$;
      ALTER TABLE custody_document_allocations DROP CONSTRAINT custody_document_allocations_pkey CASCADE`);
    expect(await problems()).toEqual(['changed column journal_lines.debit', 'changed function guard_posted_custody_match()', 'changed trigger document_settlements.posted_document_settlement_guard', 'missing constraint custody_document_allocations.custody_document_allocations_pkey',
      'missing index obligations.obligations_one_document_idx', 'missing trigger obligation_settlements.posted_obligation_settlement_guard', 'unexpected column accounts.extra', 'unexpected table left_over']);
  });

  it('the command answers 1 on drift and 2 when it cannot run, and never prints the address of the database', () => {
    const run = (url: string) => { const r = spawnSync(process.execPath, [TOOL], { env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8' }); return { code: r.status, text: r.stdout + r.stderr }; };
    const found = run(process.env['DATABASE_URL']!); expect(found.code).toBe(1); expect(found.text).toContain('obligations_one_document_idx'); expect(found.text).not.toContain(process.env['DATABASE_URL']!);
    const failed = run('postgresql://someone:top-secret@127.0.0.1:1/eqfal_test'); expect(failed.code).toBe(2); expect(failed.text).toContain('could not run'); expect(failed.text).not.toContain('top-secret');
  });
});
