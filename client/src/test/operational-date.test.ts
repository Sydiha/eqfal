import { describe, expect, it } from 'vitest';
import { operationalToday } from '../operational-date';

describe('operationalToday', () => {
  it.each([
    ['2026-12-31T20:59:59Z', '2026-12-31'],
    ['2026-12-31T21:00:00Z', '2027-01-01'],
    ['2028-02-28T21:30:00Z', '2028-02-29'],
    ['2027-01-01T09:00:00Z', '2027-01-01'],
  ])('%s is %s in Riyadh', (instant, day) => expect(operationalToday(new Date(instant))).toBe(day));
});
