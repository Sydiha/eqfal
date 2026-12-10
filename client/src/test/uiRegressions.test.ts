import { describe, expect, it } from 'vitest';
import i18n from '../i18n';
import { formatDisplayDateLtr } from '../date-format';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('confirmed browser defects (before/after evidence in the PR)', () => {
  it('Arabic blocked-domain count agrees with the number (1, 2, 3, 11)', async () => {
    await i18n.changeLanguage('ar');
    const t = (n: number) => i18n.t('annualClosing.blockedDomains', { count: n });
    expect(t(1)).toBe('مجال متعثر واحد');
    expect(t(2)).toBe('مجالان متعثران');
    expect(t(3)).toBe('3 مجالات متعثرة');
    expect(t(11)).toBe('11 مجالًا متعثرًا');
    await i18n.changeLanguage('en');
    expect(i18n.t('annualClosing.blockedDomains', { count: 1 })).toBe('1 blocked domain');
  });
  it('an Arabic date range inside an LTR run carries no directional marks that scramble it', () => {
    const text = `${formatDisplayDateLtr('2026-12-01', 'ar')} – ${formatDisplayDateLtr('2026-12-31', 'ar')}`;
    expect(text).toBe('01/12/2026 – 31/12/2026');
  });
  it('muted text token and the mobile tab rule keep their accessible values', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/shared-ui.css'), 'utf8');
    expect(css).toContain('--muted: #566474');
    expect(css).toMatch(/max-width: 640px[\s\S]*\[role="tablist"\][\s\S]*flex-wrap: wrap/);
  });
});
