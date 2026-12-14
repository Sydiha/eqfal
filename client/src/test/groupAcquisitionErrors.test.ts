import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { groupAcquisitionAr, groupAcquisitionEn } from '../i18n/locales/groupAcquisition';

// Every 409/404 code the acquisition service can raise must have an actionable message in both languages.
const source = readFileSync(resolve(__dirname, '../../../server/src/modules/group-accounting/group-acquisition.service.ts'), 'utf8');
const thrown = [...new Set([...source.matchAll(/gErr\(\d+, '([A-Z0-9_]+)'/g)].map((m) => m[1]))];
const REQUIRED = ['GROUP_ACQUISITION_FRAMEWORK_MISSING', 'GROUP_NO_PARENT', 'GROUP_RULE_SET_UNSUPPORTED', 'GROUP_POLICY_SCHEMA_REQUIRED', 'GROUP_TAX_SETTING_MISSING'];
const USER_FACING = thrown.filter((c) => !['GROUP_INVALID', 'GROUP_COMPANY_NOT_FOUND', 'GROUP_RUN_NOT_DRAFT', 'GROUP_ADJUSTMENT_UNBALANCED', 'GROUP_ACQUISITION_NOT_FOUND'].includes(c));

const errs = (d: { groupAcquisition: unknown }) => (d.groupAcquisition as { errors: Record<string, string> }).errors;

describe('acquisition error messages', () => {
  it('covers the codes the service raises', () => {
    expect(thrown).toEqual(expect.arrayContaining(REQUIRED));
    for (const code of USER_FACING) {
      const en = errs(groupAcquisitionEn)[code];
      const ar = errs(groupAcquisitionAr)[code];
      expect(en, `${code} EN`).toBeTruthy();
      expect(ar, `${code} AR`).toMatch(/[؀-ۿ]/);
    }
  });
  it('tells the user the corrective action for a missing framework', () => {
    const en = errs(groupAcquisitionEn).GROUP_ACQUISITION_FRAMEWORK_MISSING;
    const ar = errs(groupAcquisitionAr).GROUP_ACQUISITION_FRAMEWORK_MISSING;
    expect(en).toMatch(/accounting profile/i);
    expect(ar).toContain('الملف المحاسبي');
  });
});
