'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../risk-triage');

const tests = ['server/test/custody-historical-balance.postgres.test.ts', 'server/test/vat.test.ts'];

test('UI-only change is low risk and loads no financial areas', () => {
  const r = classify(['client/src/pages/Home.css', 'client/src/test/Home.test.tsx'], tests);
  assert.equal(r.risk, 'low');
  assert.deepEqual(r.areas, []);
});

test('docs and skills never raise risk', () => {
  assert.equal(classify(['docs/X.md', '.claude/skills/eqfal-verify/SKILL.md'], tests).risk, 'low');
});

test('custody service change without a test change is flagged; with one it is not', () => {
  const f = 'server/src/modules/banking/custody-payment.service.ts';
  const a = classify([f], tests);
  assert.equal(a.risk, 'sensitive');
  assert.ok(a.areas.some((x) => x.area === 'custody-personal'));
  assert.ok(a.warnings.some((w) => /custody-personal: no related test changed/.test(w)));
  const b = classify([f, 'server/test/custody-historical-balance.postgres.test.ts'], tests);
  assert.equal(b.warnings.filter((w) => /custody-personal/.test(w)).length, 0);
});

test('migrations require the Owner-approval warning', () => {
  const r = classify(['server/migrations/150_x.sql'], tests);
  assert.ok(r.warnings.some((w) => /Owner approval/.test(w)));
});
