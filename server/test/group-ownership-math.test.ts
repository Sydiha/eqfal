import { describe, expect, it } from 'vitest';
import { OwnershipMathError, effectiveInterests, frac, fracToPercentString, parsePercentage, pctToFrac, splitAmount } from '../src/modules/group-accounting/group-ownership-math';
import { POLICY_MATRIX, isPolicyV2, validatePolicy } from '../src/modules/group-accounting/group-policy-rules';

const h = (owner: string, investee: string, e: string, v = e) => ({ owner, investee, economic: parsePercentage(e), voting: parsePercentage(v) });

describe('group ownership math (exact)', () => {
  it('parses percentages exactly and rejects anything else', () => {
    expect(parsePercentage('25.123456')).toBe(25_123_456n);
    expect(parsePercentage('100')).toBe(100_000_000n);
    for (const bad of ['101', '-1', '1e1', '25.1234567', '', ' 5', '5%', '100.1']) expect(() => parsePercentage(bad)).toThrow(OwnershipMathError);
    expect(() => parsePercentage(25 as unknown as string)).toThrow(OwnershipMathError);
  });

  it('multiplies along a chain and adds across several paths without intermediate rounding', () => {
    // P -> A 60%, A -> C 50% (30% via A), P -> B 20%, B -> C 25% (5% via B), P -> C 10% direct: C = 45% exactly.
    const r = effectiveInterests([h('P', 'A', '60'), h('A', 'C', '50'), h('P', 'B', '20'), h('B', 'C', '25'), h('P', 'C', '10')], 'P');
    const c = r.get('C')!;
    expect(c.paths).toBe(3);
    expect(fracToPercentString(c.economic)).toBe('45.000000');
    expect(fracToPercentString(c.direct_economic)).toBe('10.000000');
    expect(fracToPercentString(c.indirect_economic)).toBe('35.000000');
    expect(c.economic).toEqual(frac(45n, 100n));
  });

  it('keeps non-terminating results exact (1/3 x 1/3 chains) and only rounds for display', () => {
    const r = effectiveInterests([h('P', 'A', '33.333333'), h('A', 'B', '33.333333')], 'P');
    const b = r.get('B')!;
    expect(b.economic).toEqual(frac(33_333_333n * 33_333_333n, 100_000_000n * 100_000_000n));
    expect(fracToPercentString(b.economic)).toBe('11.111111');
  });

  it('reports only direct voting and never multiplies it through chains', () => {
    const r = effectiveInterests([h('P', 'A', '60', '80'), h('A', 'B', '50', '90')], 'P');
    expect(r.get('A')!.direct_voting_micro).toBe(80_000_000n);
    expect(r.get('B')!.direct_voting_micro).toBe(0n);
  });

  it('fails closed on cycles, depth, path explosion and totals above 100%', () => {
    expect(() => effectiveInterests([h('P', 'A', '50'), h('A', 'B', '50'), h('B', 'A', '50')], 'P')).toThrow(/OWNERSHIP_CYCLE/);
    expect(() => effectiveInterests([h('P', 'A', '50'), h('A', 'P', '50')], 'P')).toThrow(/OWNERSHIP_CYCLE/);
    const chain = Array.from({ length: 14 }, (_, i) => h(i === 0 ? 'P' : `N${i}`, `N${i + 1}`, '100'));
    expect(() => effectiveInterests(chain, 'P')).toThrow(/OWNERSHIP_DEPTH_EXCEEDED/);
    expect(() => effectiveInterests([h('P', 'A', '60'), h('P', 'B', '60'), h('A', 'C', '100'), h('B', 'C', '100')], 'P')).toThrow(/OWNERSHIP_ABOVE_100/);
    expect(() => effectiveInterests([{ owner: 'P', investee: 'A', economic: 0n, voting: 0n }], 'P')).toThrow(OwnershipMathError);
  });

  it('splits amounts deterministically: one rounding, remainder to the parent, always summing to the original', () => {
    expect(splitAmount(10_000n, pctToFrac(parsePercentage('70')))).toEqual({ parent: 7_000n, other: 3_000n });
    // 1 halala at 50%: other = round half away from zero(0.5) = 1, parent = 0.
    expect(splitAmount(1n, pctToFrac(parsePercentage('50')))).toEqual({ parent: 0n, other: 1n });
    expect(splitAmount(-1n, pctToFrac(parsePercentage('50')))).toEqual({ parent: 0n, other: -1n });
    // 100.01 at 33.333333% parent share.
    const s = splitAmount(10_001n, pctToFrac(parsePercentage('33.333333')));
    expect(s.parent + s.other).toBe(10_001n);
    expect(s.other).toBe(6_667n);
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 500; i++) {
      const amount = BigInt(rnd() % 10_000_000) - 5_000_000n;
      const share = pctToFrac(BigInt(rnd() % 100_000_001));
      const x = splitAmount(amount, share);
      expect(x.parent + x.other).toBe(amount);
      expect(splitAmount(amount, share)).toEqual(x);
      const exactOther = (amount < 0n ? -amount : amount) * (share.den - share.num);
      const lo = (exactOther * 2n - share.den) / (share.den * 2n), hi = lo + 1n;
      const abs = x.other < 0n ? -x.other : x.other;
      expect(abs >= lo && abs <= hi).toBe(true);
    }
    expect(() => splitAmount(1n, { num: 3n, den: 2n })).toThrow(OwnershipMathError);
  });
});

describe('group policy validation (framework-specific, fail closed)', () => {
  const ifrs = { nci_measurement: 'fair_value', goodwill_subsequent: 'impairment_only', unrealized_profit_method: 'manual_evidenced', deferred_tax_on_eliminations: 'recognise_with_evidence', common_control_treatment: 'unsupported', investment_entity_treatment: 'unsupported' };
  it('accepts a complete, allowed policy per framework', () => {
    expect(validatePolicy('IFRS', ifrs)).toEqual([]);
    expect(validatePolicy('IFRS for SMEs', { ...ifrs, nci_measurement: 'proportionate_share_of_net_assets', goodwill_subsequent: 'amortise_over_useful_life' })).toEqual([]);
  });
  it('rejects a value valid for another framework, unknown frameworks, missing and unknown fields', () => {
    expect(validatePolicy('IFRS for SMEs', ifrs).map((i) => i.field).sort()).toEqual(['goodwill_subsequent', 'nci_measurement']);
    expect(validatePolicy('Other / accountant-reviewed', ifrs)[0]!.code).toBe('POLICY_FRAMEWORK_UNSUPPORTED');
    expect(validatePolicy('IFRS', { nci_measurement: 'fair_value' }).length).toBe(Object.keys(POLICY_MATRIX.IFRS).length - 1);
    expect(validatePolicy('IFRS', { ...ifrs, extra: 'x' })[0]).toEqual({ field: 'extra', code: 'POLICY_FIELD_UNKNOWN' });
    expect(validatePolicy('IFRS', { ...ifrs, common_control_treatment: 'consolidate' })[0]!.code).toBe('POLICY_VALUE_NOT_ALLOWED');
    expect(validatePolicy('IFRS', null).length).toBe(1);
  });
});

describe('policy matrix schema 2 (Batch 2A correction)', () => {
  const v2 = { policy_schema: '2', goodwill_subsequent: 'impairment_only', unrealized_profit_method: 'manual_evidenced', deferred_tax_applicability: 'applies_evidenced', common_control_treatment: 'unsupported', investment_entity_treatment: 'unsupported' };
  it('NCI basis is not a group policy; goodwill treatment is fixed by the framework; the SMEs edition date is validated by pattern', () => {
    expect(validatePolicy('IFRS', v2)).toEqual([]);
    expect(validatePolicy('IFRS', { ...v2, nci_measurement: 'fair_value' }).map((i) => i.code)).toEqual(['POLICY_FIELD_UNKNOWN']);
    expect(validatePolicy('IFRS', { ...v2, goodwill_subsequent: 'amortise_over_useful_life' }).map((i) => i.code)).toEqual(['POLICY_VALUE_NOT_ALLOWED']);
    const smes = { ...v2, goodwill_subsequent: 'amortise_over_useful_life' };
    expect(validatePolicy('IFRS for SMEs', smes).map((i) => i.field)).toEqual(['smes_third_edition_application_date']);
    for (const ok of ['2027-01-01', 'not_applied']) expect(validatePolicy('IFRS for SMEs', { ...smes, smes_third_edition_application_date: ok })).toEqual([]);
    for (const bad of ['2027-13-01', '2027-1-1', 'soon', '']) expect(validatePolicy('IFRS for SMEs', { ...smes, smes_third_edition_application_date: bad }).map((i) => i.code)).toEqual(['POLICY_VALUE_NOT_ALLOWED']);
  });
  it('a schema-1 (Batch 1) policy still validates against the original matrix, unchanged', () => {
    expect(isPolicyV2({ nci_measurement: 'fair_value' })).toBe(false);
    expect(validatePolicy('IFRS', { nci_measurement: 'fair_value', goodwill_subsequent: 'impairment_only', unrealized_profit_method: 'manual_evidenced', deferred_tax_on_eliminations: 'recognise_with_evidence', common_control_treatment: 'unsupported', investment_entity_treatment: 'unsupported' })).toEqual([]);
  });
});
