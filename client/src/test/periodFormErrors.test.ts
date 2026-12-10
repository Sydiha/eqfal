import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../i18n';
import { periodFormErrors } from '../forms/apiFieldErrors';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options) as string;

describe('period form validation (VAT and monthly close)', () => {
  beforeEach(async () => { await i18n.changeLanguage('ar'); });
  it('tells the user which field is missing', () => {
    const e = periodFormErrors({ fiscal_year_id: '', period_start: '', period_end: '2026-01-31' }, t);
    expect(Object.keys(e).sort()).toEqual(['fiscal_year_id', 'period_start']);
    expect(e['period_start']).toBe(t('errors.fieldIssues.REQUIRED'));
    expect(e['fiscal_year_id']).toBe(t('errors.fieldIssues.FISCAL_YEAR_REQUIRED'));
  });
  it('shows the reversed range once, on the end field, in both languages', async () => {
    const v = { fiscal_year_id: 'fy', period_start: '2026-02-01', period_end: '2026-01-31' };
    expect(periodFormErrors(v, t)).toEqual({ period_start: '', period_end: 'تاريخ النهاية يجب ألا يسبق تاريخ البداية.' });
    await i18n.changeLanguage('en');
    expect(periodFormErrors(v, t)['period_end']).toBe('The end date must not precede the start date.');
  });
  it('passes a valid period', () => expect(periodFormErrors({ fiscal_year_id: 'fy', period_start: '2026-01-01', period_end: '2026-01-31' }, t)).toEqual({}));
});
