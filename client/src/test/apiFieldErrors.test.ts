import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/apiError';
import { apiFieldErrors, dateRangeErrors } from '../forms/apiFieldErrors';
import i18n from '../i18n';

const t = (key: string) => i18n.t(key);

describe('shared field-error helpers (AUD-04)', () => {
  it('shows a range error once, on the end field, and marks both fields invalid', async () => {
    await i18n.changeLanguage('ar');
    const r = apiFieldErrors(new ApiError({ status: 400, code: 'DATE_RANGE_INVALID', fields: { from: 'DATE_RANGE_INVALID', to: 'DATE_RANGE_INVALID' } }), t);
    expect(r?.messages).toEqual({ to: 'تاريخ النهاية يجب ألا يسبق تاريخ البداية.' });
    expect(r?.invalid).toEqual(['from', 'to']);
  });
  it('localizes per-field issues in English and returns null when no field is named', async () => {
    await i18n.changeLanguage('en');
    const r = apiFieldErrors(new ApiError({ status: 400, fields: { amount: 'INVALID_AMOUNT', note: 'VALUE_TOO_LONG' } }), t);
    expect(r?.messages['amount']).toMatch(/valid number/);
    expect(r?.messages['note']).toBe('This value is too long.');
    expect(apiFieldErrors(new ApiError({ status: 400, code: 'VALIDATION_FAILED' }), t)).toBeNull();
  });
  it('never renders the raw server text', () => {
    const r = apiFieldErrors(new ApiError({ status: 400, message: 'SELECT * FROM x', fields: { a: 'UNKNOWN_ISSUE' } }), t);
    expect(JSON.stringify(r)).not.toContain('SELECT');
  });
  it('checks a range and fiscal-year bounds on the client', () => {
    expect(dateRangeErrors({ from: '2026-03-01', to: '2026-01-01', fromName: 'a', toName: 'b' }, t)).toHaveProperty('b');
    expect(dateRangeErrors({ from: '2026-01-01', to: '2027-02-01', fromName: 'a', toName: 'b' }, t, { start: '2026-01-01', end: '2026-12-31' })).toEqual({ b: t('errors.REPORT_DATE_OUT_OF_YEAR') });
    expect(dateRangeErrors({ from: '2026-01-01', to: '2026-02-01', fromName: 'a', toName: 'b' }, t, { start: '2026-01-01', end: '2026-12-31' })).toEqual({});
  });
});
