import * as fc from 'fast-check';
import { describe, it, vi } from 'vitest';
import { employeeLimits, percentOf, proposeAmount } from '../src/modules/payroll/advance-recovery-proposal';
import { buildProspectiveSchedule, buildStraightLineSchedule, replaySchedule, type ScheduleRow } from '../src/modules/fixed-assets/depreciation-schedule';
import { mulDiv } from '../src/modules/group-accounting/group-acquisition-rules';
import { computeLine, computeTotals, recoverablePortion } from '../src/modules/invoices/invoice-math';
import { anchorDayOf, firstOccurrenceOnOrAfter, nextOccurrence } from '../src/modules/invoices/recurrence';
import { groupInvoiceLines } from '../src/modules/vat/vat-invoice';
import { calculatePeriodZakat, parseSarToHalalas } from '../src/modules/zakat-calculation/zakat-calculation';
import { expectedMonthlyPeriods } from '../src/shared/expected-monthly-periods';
import { expectedVatPeriod } from '../src/modules/vat/vat-period-coverage';
import { agree, detect, DETECT_TIMEOUT } from './helpers/detect';
import { halalas, sar } from './helpers/expected-books';

// Invariants of the pure accounting calculations, on random input. Each expected figure is stated by a definition (a sum, a bound, a nearest value), not by repeating the formula.
const money = (max: bigint) => fc.oneof(fc.bigInt({ min: 0n, max: 300n }), fc.bigInt({ min: 0n, max }));
const scaled = (value: bigint, digits: number) => { const text = value.toString().padStart(digits + 1, '0'); return `${text.slice(0, -digits)}.${text.slice(-digits)}`; };
const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
/** `rounded` is the nearest whole number to numerator/denominator, and the larger size at exactly one half. */
const nearest = (operation: string, rounded: bigint, numerator: bigint, denominator: bigint) => {
  const size = (v: bigint) => (v < 0n ? -v : v), twice = 2n * size(numerator), r = size(rounded);
  agree(`${operation}: ${rounded} is ${numerator}/${denominator} rounded to the nearest halala, halves away from zero`, true, twice >= (2n * r - 1n) * denominator && twice < (2n * r + 1n) * denominator && (rounded === 0n || (rounded < 0n) === (numerator < 0n)));
};
const isoDay = (min: string, max: string) => fc.integer({ min: Date.parse(min) / 86_400_000, max: Date.parse(max) / 86_400_000 }).map((n) => new Date(n * 86_400_000).toISOString().slice(0, 10));
const shift = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

vi.setConfig({ testTimeout: DETECT_TIMEOUT });
describe('invariants of the accounting calculations', () => {
  const invoiceLine = fc.record({ quantity: fc.bigInt({ min: 1n, max: 9_999_999n }), price: money(99_999_999n), discount: fc.nat({ max: 100 }), rate: fc.constantFrom(0n, 500n, 1500n, 1234n) });

  it('invoice lines and totals', () => detect(fc.array(invoiceLine, { minLength: 1, maxLength: 12 }), 500, (rows) => {
    const lines = rows.map((row) => {
      const gross = row.quantity * row.price, discount = gross / 10_000n * BigInt(row.discount) / 100n;
      const line = computeLine({ quantity: scaled(row.quantity, 4), unit_price: sar(row.price), discount_amount: sar(discount), vat_rate: scaled(row.rate, 2) });
      nearest('net of a line', line.net, gross - discount * 10_000n, 10_000n);
      nearest('VAT of a line', line.vat, line.net * row.rate, 10_000n);
      agree('total of a line', line.net + line.vat, line.total);
      return { line, rate: scaled(row.rate, 2) };
    });
    const totals = computeTotals(lines.map((x) => x.line));
    agree('invoice totals', { net: sar(sum(lines.map((x) => x.line.net))), vat: sar(sum(lines.map((x) => x.line.vat))), total: sar(sum(lines.map((x) => x.line.net + x.line.vat))) }, { net: totals.subtotal_amount, vat: totals.vat_amount, total: totals.total_amount });
    const groups = groupInvoiceLines(lines.map((x) => ({ vat_treatment: x.rate === '0.00' ? 'zero_rated' as const : 'standard' as const, vat_rate: x.rate, net_amount: x.line.net_amount, vat_amount: x.line.vat_amount })));
    agree('VAT groups of the invoice add up to its totals', { net: totals.subtotal_amount, vat: totals.vat_amount, lines: lines.length },
      { net: sar(sum(groups.map((g) => halalas(g.taxable_amount)))), vat: sar(sum(groups.map((g) => halalas(g.vat_amount)))), lines: groups.reduce((n, g) => n + g.line_count, 0) });
  }));

  it('recoverable VAT never exceeds the VAT', () => detect(fc.tuple(money(10n ** 15n), fc.bigInt({ min: 1n, max: 9_999n })), 500, ([vat, percent]) => {
    const part = recoverablePortion(vat, percent); nearest('recoverable part', part, vat * percent, 10_000n);
    agree('the recoverable part lies between zero and the VAT', true, part >= 0n && part <= vat);
  }));

  const chain = (operation: string, rows: ScheduleRow[], first: { start: string; nbv: bigint; accumulated: bigint }, residual: bigint) => {
    let { start, nbv, accumulated } = first;
    for (const row of rows) {
      const amount = halalas(row.amount);
      agree(`${operation}, period ${row.periodStart}`, { start, opening: sar(nbv), closing: sar(nbv - amount), accumulated: sar(accumulated + amount), charged: true },
        { start: row.periodStart, opening: row.openingNbv, closing: row.closingNbv, accumulated: row.accumulated, charged: amount >= 0n });
      nbv -= amount; accumulated += amount; start = shift(row.periodEnd, 1);
      agree(`${operation}, period ${row.periodStart} ends on the last day of a month`, '01', start.slice(8));
    }
    agree(`${operation}: book value after the last period`, sar(residual), sar(nbv));
  };
  const asset = fc.record({ cost: fc.bigInt({ min: 1n, max: 10n ** 12n }), residualPct: fc.integer({ min: 0, max: 99 }), openingPct: fc.integer({ min: 0, max: 99 }), life: fc.integer({ min: 1, max: 480 }), month: fc.integer({ min: 0, max: 300 }) })
    .map((x) => { const residual = x.cost * BigInt(x.residualPct) / 100n; return { ...x, residual, opening: (x.cost - residual) * BigInt(x.openingPct) / 100n, start: new Date(Date.UTC(2010, x.month, 1)).toISOString().slice(0, 10) }; });

  it('straight-line depreciation charges exactly the depreciable amount within the life', () => detect(asset, 400, (x) => {
    const rows = buildStraightLineSchedule(sar(x.cost), sar(x.residual), sar(x.opening), x.life, x.start);
    chain('straight-line schedule', rows, { start: x.start, nbv: x.cost - x.opening, accumulated: x.opening }, x.residual);
    agree('number of periods is within the useful life', true, rows.length <= x.life);
    if (x.opening === 0n && x.cost - x.residual >= BigInt(x.life)) agree('periods of a new asset', x.life, rows.length);
  }));

  it('an estimate change keeps the past and ends at the new residual value', () => detect(fc.tuple(asset, fc.integer({ min: 1, max: 120 }), fc.integer({ min: 1, max: 120 }), fc.nat({ max: 100 })), 400, ([x, at, months, part]) => {
    const basis = { cost: sar(x.cost), residual: sar(x.residual), opening: sar(x.opening), life: x.life, start: x.start }, original = buildStraightLineSchedule(basis.cost, basis.residual, basis.opening, basis.life, basis.start);
    fc.pre(original.length > at);
    const change = original[at]!, residual = halalas(change.openingNbv) * BigInt(part) / 100n;
    const rows = replaySchedule(basis, [{ effective_from: change.periodStart, new_remaining_useful_life_months: months, new_residual_value: sar(residual) }])!;
    agree('periods before the change', original.slice(0, at), rows.slice(0, at)); agree('periods after the change', months, rows.length - at);
    chain('schedule after an estimate change', rows, { start: x.start, nbv: x.cost - x.opening, accumulated: x.opening }, residual);
    agree('a residual value above the book value is refused', null, buildProspectiveSchedule(change.openingNbv, sar(halalas(change.openingNbv) + 1n), months, change.periodStart, '0.00'));
  }));

  it('recurring dates keep their anchor day', () => detect(fc.tuple(isoDay('2020-01-01', '2032-12-31'), fc.constantFrom('monthly' as const, 'quarterly' as const, 'annual' as const), fc.integer({ min: 1, max: 40 }), fc.integer({ min: 0, max: 2000 })), 400, ([start, frequency, count, ahead]) => {
    const anchor = anchorDayOf(start), step = { monthly: 1, quarterly: 3, annual: 12 }[frequency]; let date = start;
    for (let i = 1; i <= count; i += 1) {
      const next = nextOccurrence(date, frequency, anchor), index = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)), day = Number(next.slice(8));
      agree(`${frequency} occurrence ${i} after ${start}`, { months: step * i, day: true }, { months: index(next) - index(start), day: day === anchor || (day < anchor && shift(next, 1).endsWith('-01')) }); date = next;
    }
    const due = shift(start, ahead), found = firstOccurrenceOnOrAfter(start, due, frequency, anchor);
    agree(`first ${frequency} occurrence of ${start} on or after ${due}`, true, found >= due && (found === start || nextOccurrence(start, frequency, anchor) <= found));
  }));

  it('monthly periods cover every day of a fiscal year once', () => detect(fc.tuple(isoDay('2020-01-01', '2032-12-31'), fc.integer({ min: 0, max: 550 })), 400, ([start, length]) => {
    const end = shift(start, length); let next = start;
    for (const p of expectedMonthlyPeriods(start, end)) { agree(`months of ${start}..${end}`, { start: next, month: p.period_start.slice(0, 7) }, { start: p.period_start, month: p.period_end.slice(0, 7) }); next = shift(p.period_end, 1); }
    agree(`months of ${start}..${end} reach the last day`, shift(end, 1), next);
  }));

  it('tax periods cover every registered day once', () => detect(fc.tuple(isoDay('2024-01-01', '2026-12-31'), fc.nat({ max: 700 }), fc.constantFrom('monthly' as const, 'quarterly' as const), fc.nat({ max: 400 })), 400, ([from, length, frequency, offset]) => {
    const segment = { from, to: shift(from, length), frequency, number: '3' }, cutover = offset % 2 ? { start: shift(from, offset), end: shift(from, offset + 45) } : null, outside = (d: string) => cutover !== null && d >= cutover.start && d <= cutover.end;
    for (let d = from; d <= segment.to;) {
      if (outside(d)) { agree(`tax period of ${d}, kept outside EQFAL`, null, expectedVatPeriod([segment], d, cutover)); d = shift(d, 1); continue; }
      const period = expectedVatPeriod([segment], d, cutover)!;
      agree(`tax period of ${d}`, { start: d, covered: true }, { start: period.start, covered: period.end >= d && period.end <= segment.to && !outside(period.start) && !outside(period.end) });
      for (const inside of [period.end, shift(d, Math.floor((Date.parse(period.end) - Date.parse(d)) / 172_800_000))]) agree(`tax period of ${inside}, a day of the same period`, period, expectedVatPeriod([segment], inside, cutover));
      d = shift(period.end, 1);
    }
  }));

  it('an advance recovery never exceeds what is agreed, owed, allowed or left to pay', () => detect(fc.tuple(money(10n ** 8n), money(10n ** 8n), money(10n ** 8n), fc.bigInt({ min: -1000n, max: 10n ** 8n })), 500, ([agreed, balance, cap, net]) => {
    const { proposed, limitedBy } = proposeAmount(agreed, balance, cap, net), limits = [agreed, balance, cap, net];
    agree('proposed recovery', true, proposed >= 0n && limits.every((l) => proposed <= (l < 0n ? 0n : l)) && (proposed === 0n || limits.includes(proposed)));
    agree('the limit is named exactly when the amount is reduced', proposed < agreed, limitedBy !== 'none');
  }));

  it('payroll limits round down', () => detect(fc.tuple(money(10n ** 8n), money(10n ** 8n), money(10n ** 7n), fc.bigInt({ min: 0n, max: 10_000n })), 400, ([salary, allowances, deductions, percent]) => {
    const part = percentOf(salary, scaled(percent, 2)); agree('a percentage of the salary, rounded down', true, part * 10_000n <= salary * percent && (part + 1n) * 10_000n > salary * percent);
    const limits = employeeLimits({ salary: sar(salary), allowances: sar(allowances), bonus: '0.00', overtime: '0.00', deductions: sar(deductions) }, { id: 'p', wage_base: 'basic', advance_recovery_max_pct: scaled(percent, 2), total_deductions_max_pct: null });
    agree('net pay and cap', { net: sar(salary + allowances - deductions), cap: sar(part) }, { net: sar(limits.net), cap: sar(limits.cap!) });
  }));

  it('group shares are rounded once, symmetrically', () => detect(fc.tuple(fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }), fc.bigInt({ min: 0n, max: 1_000_000n })), 400, ([amount, share]) => {
    nearest('share of an amount', mulDiv(amount, share, 1_000_000n), amount * share, 1_000_000n); agree('the share of the opposite amount', -mulDiv(amount, share, 1_000_000n), mulDiv(-amount, share, 1_000_000n));
  }));

  it('zakat is 2.5% for 354 days, in proportion to the days', () => detect(fc.tuple(money(10n ** 15n), fc.integer({ min: 354, max: 400 })), 400, ([base, days]) => {
    agree('a SAR amount read and written again', base, parseSarToHalalas(sar(base)));
    nearest('zakat', BigInt(calculatePeriodZakat(sar(base), days).finalAmountHalalas!), base * 25n * BigInt(days), 1000n * 354n);
  }));
});
