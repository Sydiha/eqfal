import { types } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import '../src/db/pool';
import { OPERATIONAL_TIME_ZONE, OPERATIONAL_TODAY_SQL } from '../src/operational-date';

describe('PostgreSQL DATE values stay calendar days', () => {
  const zone = process.env['TZ'];
  afterEach(() => { if (zone === undefined) delete process.env['TZ']; else process.env['TZ'] = zone; });

  it.each(['UTC', 'Asia/Riyadh', 'America/New_York'])('Node in %s keeps the exact day, including in JSON', (tz) => {
    process.env['TZ'] = tz;
    const parse = types.getTypeParser(types.builtins.DATE);
    for (const day of ['2024-01-01', '2024-02-29', '2026-12-31']) expect(JSON.stringify(parse(day))).toBe(`"${day}"`);
  });

  it('leaves timestamps as instants', () => {
    expect(types.getTypeParser(types.builtins.TIMESTAMPTZ)('2026-12-31 22:30:00+00')).toEqual(new Date('2026-12-31T22:30:00Z'));
  });

  it('the SQL "today" is taken in the operational time zone', () => {
    expect(OPERATIONAL_TODAY_SQL).toBe(`(NOW() AT TIME ZONE '${OPERATIONAL_TIME_ZONE}')::date`);
  });
});
