import { describe, expect, it } from 'vitest';
import ar from '../i18n/locales/ar';
import en from '../i18n/locales/en';

// Corrections.tsx builds tab labels dynamically (`corrections.tabs.${key}`), so a missing key only shows as raw text in the UI.
describe('Corrections tab labels exist in both languages', () => {
  for (const key of ['cases', 'addenda', 'restatements', 'comparative']) {
    it(key, () => {
      const a = (ar as any).corrections.tabs[key];
      const e = (en as any).corrections.tabs[key];
      expect(typeof a).toBe('string');
      expect(typeof e).toBe('string');
      expect(a).not.toBe(e);
    });
  }
});
