#!/usr/bin/env node
'use strict';
// Read-only triage: maps changed files to risk class, financial impact areas and
// existing tests worth running. No network, no database, no dependencies.
// Usage: node tools/verify/risk-triage.js [--base origin/main] [--files a,b] [--json]
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');

// Order matters only for display. A file may match several areas.
const AREAS = [
  { id: 'banking-settlement', re: /^(?!.*(custody|personal-payments)).*(server\/src\/modules\/(banking|obligations)\/|obligation|settlement)/i, tests: /(bank|settle|obligation)/i },
  { id: 'custody-personal', re: /custody|personal-payments/i, tests: /(custody|personal)/i },
  { id: 'accounting-ledger', re: /server\/src\/modules\/(accounting|ledger|accounting-corrections|periodic-adjustments|fixed-assets)\//, tests: /(accounting|journal|ledger)/i },
  { id: 'periods-closing', re: /server\/src\/modules\/(fiscal-years|monthly-close|annual-closing|opening-balances)\/|monthly-close|annual-clos/i, tests: /(clos|fiscal|period)/i },
  { id: 'statements-vat-group', re: /server\/src\/modules\/(vat|zakat-|tax-working|group-accounting|restatements|manager-financial)|financial-statement|consolidat/i, tests: /(vat|zakat|statement|group|restat|consolid)/i },
  { id: 'schema', re: /server\/(migrations|src\/db)\//, tests: /migration/i },
  { id: 'authz-tenant', re: /server\/src\/modules\/(auth|memberships|companies|audit-log)\/|permission|authoriz|tenant/i, tests: /(auth|permission|tenant|audit)/i },
  { id: 'infra-secrets', re: /(^|\/)(\.env|\.github\/|Dockerfile|\.replit|\.claude\/settings)/, tests: null },
];
const SENSITIVE = new Set(AREAS.map((a) => a.id));
const isTest = (f) => /(^|\/)(test|__tests__)\//.test(f) || /\.test\.(ts|tsx|js)$/.test(f);
const isDocOnly = (f) => /\.(md|png|jpg|svg)$/.test(f) || /^docs\//.test(f) || /^\.claude\/skills\//.test(f);

function classify(files, allTests) {
  const areas = new Map();
  for (const f of files) {
    if (isTest(f) || isDocOnly(f)) continue;
    for (const a of AREAS) if (a.re.test(f)) (areas.get(a.id) || areas.set(a.id, new Set()).get(a.id)).add(f);
  }
  const changedTests = files.filter(isTest);
  const result = [];
  for (const a of AREAS) {
    if (!areas.has(a.id)) continue;
    const related = a.tests ? allTests.filter((t) => a.tests.test(path.basename(t))) : [];
    const touched = changedTests.filter((t) => related.includes(t) || (a.tests && a.tests.test(path.basename(t))));
    result.push({ area: a.id, files: [...areas.get(a.id)], relatedTests: related, regressionTestChanged: touched.length > 0 });
  }
  const risk = result.length ? 'sensitive' : 'low';
  const warnings = result
    .filter((r) => !r.regressionTestChanged)
    .map((r) => `${r.area}: no related test changed — add regression coverage for the changed invariant or state why none applies`);
  if (result.some((r) => r.area === 'schema' || r.area === 'infra-secrets')) warnings.push('schema/infra change: Owner approval required before implementation (AGENTS.md §4)');
  return { risk, areas: result, warnings };
}

function git(args) {
  const r = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.split('\n').filter(Boolean);
}

function main(argv) {
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const base = get('--base') || 'origin/main';
  const files = get('--files') ? get('--files').split(',') : [...new Set([...git(['diff', '--name-only', `${base}...HEAD`]), ...git(['diff', '--name-only', 'HEAD']), ...git(['ls-files', '--others', '--exclude-standard'])])];
  const testDir = path.join(REPO, 'server/test');
  const allTests = fs.existsSync(testDir) ? fs.readdirSync(testDir).filter((f) => /\.test\.ts$/.test(f)).map((f) => `server/test/${f}`) : [];
  const out = { base, files: files.length, ...classify(files, allTests) };
  if (argv.includes('--json')) return console.log(JSON.stringify(out, null, 2));
  console.log(`risk: ${out.risk} (${out.files} files vs ${base})`);
  for (const a of out.areas) {
    console.log(`- ${a.area}: ${a.files.length} file(s); regression test changed: ${a.regressionTestChanged ? 'yes' : 'NO'}`);
    if (a.relatedTests.length) console.log(`    candidate tests: ${a.relatedTests.slice(0, 8).join(', ')}${a.relatedTests.length > 8 ? ', …' : ''}`);
  }
  for (const w of out.warnings) console.log(`! ${w}`);
  if (out.risk === 'low') console.log('No sensitive area touched: targeted tests only; load no financial guidance.');
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { classify };
