import { describe, expect, it } from 'vitest';
import { cents, decimal, employeeLimits, percentOf, proposeAmount, wageBase, type DeductionPolicy, type PayrollLine } from '../src/modules/payroll/advance-recovery-proposal';

// ADVANCE-PLAN-01 PR-C: the design examples 1-9 (ADVANCE_PLAN_01_FINAL_FLEXIBLE_INSTALLMENTS section 5), in halalas.
const line = (o: Partial<PayrollLine> = {}): PayrollLine => ({ salary: '4000.00', allowances: '1000.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', ...o });
const policy = (o: Partial<DeductionPolicy> = {}): DeductionPolicy => ({ id: 'p', wage_base: 'basic_plus_fixed_allowances', advance_recovery_max_pct: '10.00', total_deductions_max_pct: null, ...o });
const run = (agreed: string, balance: string, l: PayrollLine, p: DeductionPolicy) => {
  const lim = employeeLimits(l, p);
  const r = proposeAmount(cents(agreed), cents(balance), lim.cap!, lim.net);
  return [decimal(r.proposed), r.limitedBy];
};

describe('installment proposal calculation', () => {
  it('derives the wage base from the policy definition', () => {
    const l = line({ bonus: '200.00', overtime: '50.00' });
    expect([wageBase(l, 'basic'), wageBase(l, 'basic_plus_fixed_allowances'), wageBase(l, 'gross_earnings')].map(decimal)).toEqual(['4000.00', '5000.00', '5250.00']);
  });
  it('rounds percentages down to the halala', () => {
    expect(decimal(percentOf(cents('4333.33'), '6.00'))).toBe('259.99'); // 259.9998
    expect(decimal(percentOf(cents('5000.00'), '6.00'))).toBe('300.00');
    expect(decimal(percentOf(cents('0.01'), '99.99'))).toBe('0.00');
    expect(decimal(percentOf(cents('-5.00'), '10.00'))).toBe('0.00');
  });
  it.each([
    ['1 fixed 300, balance 700', '300.00', '700.00', line(), policy(), ['300.00', 'none']],
    ['1c balance ends the advance', '300.00', '100.00', line(), policy(), ['100.00', 'balance']],
    ['2 percentage 6%', decimal(percentOf(cents('5000.00'), '6.00')), '700.00', line(), policy(), ['300.00', 'none']],
    ['3 percentage 6% of 4,333.33', decimal(percentOf(cents('4333.33'), '6.00')), '700.00', line({ salary: '3333.33' }), policy(), ['259.99', 'none']],
    ['4 percentage 50% capped by policy, no catch-up', '2500.00', '3000.00', line(), policy(), ['500.00', 'policy']],
    ['5 other deductions leave 100 net', '300.00', '700.00', line({ deductions: '4900.00' }), policy(), ['100.00', 'net']],
    ['8 total deductions cap 50%', '300.00', '700.00', line({ deductions: '2400.00' }), policy({ total_deductions_max_pct: '50.00' }), ['100.00', 'policy']],
    ['9 posted correction raised the balance', '300.00', '700.00', line(), policy(), ['300.00', 'none']],
  ])('example %s', (_n, agreed, balance, l, p, want) => { expect(run(agreed, balance, l, p)).toEqual(want); });

  it('example 7: two advances share the cap in priority order', () => {
    const lim = employeeLimits(line(), policy());
    const a = proposeAmount(cents('300.00'), cents('5000.00'), lim.cap!, lim.net);
    const b = proposeAmount(cents('500.00'), cents('5000.00'), lim.cap! - a.proposed, lim.net - a.proposed);
    expect([decimal(a.proposed), a.limitedBy, decimal(b.proposed), b.limitedBy]).toEqual(['300.00', 'none', '200.00', 'policy']);
  });
  it('never proposes a negative amount and reports no cap without a policy', () => {
    expect(employeeLimits(line(), null).cap).toBeNull();
    const lim = employeeLimits(line({ deductions: '4000.00' }), policy({ total_deductions_max_pct: '50.00' }));
    expect(lim.cap).toBe(0n);
    expect(decimal(proposeAmount(cents('300.00'), cents('700.00'), lim.cap!, lim.net).proposed)).toBe('0.00');
  });
});
