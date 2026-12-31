import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';

export const migrationsDir = fileURLToPath(new URL('../../migrations/', import.meta.url));
const read = (file: string) => readFileSync(`${migrationsDir}/${file}`, 'utf8');
const fileOf = (number: string) => readdirSync(migrationsDir).find((f) => f.startsWith(`${number}_`))!;

/** The rollback written in the header of a migration, as SQL. A step "Run again the CREATE FUNCTION statement of x() in migration n" is replaced by that statement. */
export function documentedRollback(file: string): string {
  const lines = read(file).split('\n'), heading = lines.findIndex((l) => l.startsWith('-- Rollback')), from = lines.findIndex((l, i) => i > heading && l.startsWith('--   '));
  const text = lines.slice(from, lines.findIndex((l, i) => i > from && !l.startsWith('--   '))).map((l) => l.slice(5)).join('\n');
  const sql = text.replace(/^Run again the CREATE FUNCTION statement of[\s\S]*?as CREATE OR REPLACE\.$/m, (step) => [...step.matchAll(/(\w+)\(\) in\s+migration (\d+)/g)].map(([, name, number]) => {
    const body = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION ${name}\\(\\)[\\s\\S]*?AS \\$\\$[\\s\\S]*?\\$\\$(?: LANGUAGE plpgsql)?;`).exec(read(fileOf(number!)));
    if (!body) throw new Error(`${name}() is not in migration ${number}`);
    return body[0].replace(/^CREATE FUNCTION/, 'CREATE OR REPLACE FUNCTION');
  }).join('\n'));
  if (!sql.includes(`DELETE FROM _schema_migrations WHERE filename = '${file}'`)) throw new Error(`${file}: the rollback does not remove its own record`);
  return sql;
}

/** Rollbacks from the latest migration back to `file`, in the order an operator runs them. */
export const rollbackThrough = (file: string): string[] =>
  readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && f >= file).sort().reverse().map(documentedRollback);
