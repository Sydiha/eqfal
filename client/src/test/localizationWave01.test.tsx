/**
 * Wave 01 localization integrity (L-01/L-02/L-03).
 *  · L-02: the Employee Cost Center bonus tab, including the direct bank settlement block, renders no Arabic in English
 *    and no English labels in Arabic, and switching language at runtime leaves no stale labels.
 *  · Parity: every key migrated from label(ar,en)/tx(ar,en) exists in both languages with identical interpolation names.
 *  · Dates: shared display helpers keep the Gregorian calendar and Latin digits in Arabic.
 */
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import i18n from '../i18n';
import { wave01Ar, wave01En } from '../i18n/locales/localizationWave01';
import { EmployeeBonusBalances } from '../components/EmployeeBonusBalances';
import { formatDisplayDateTime } from '../date-format';

const ARABIC = /[؀-ۿ]/;
const caps = ['employee_cost.payment.allocate', 'payroll.view', 'payroll.settlement.view', 'payroll.settlement.create', 'bank.view', 'bank.reconcile'];
const bonus = {
  id: 'b1', display_name: 'Test Employee', period_start: '2026-01-01', period_end: '2026-03-31', amount: '1000.00',
  approved_at: '2026-04-01', accounting_date: '2026-04-02', settled: '0.00', outstanding: '1000.00', pending_payroll: '0.00',
  liability_line_id: 'line-1', schedule: [],
};
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/accounts' ? { accounts: [] } : { bonuses: [bonus] }), { status: 200 })));
});

async function open() {
  const view = render(<MantineProvider><EmployeeBonusBalances onUnauthorized={vi.fn()} capabilities={caps} employees={[]} /></MantineProvider>);
  const buttons = await screen.findAllByRole('button', { name: /View details|عرض التفاصيل/ });
  await act(async () => { buttons[0]!.click(); });
  return view;
}

describe('L-02 bank settlement label follows the selected language', () => {
  it('renders English only in English, Arabic only in Arabic, and updates on runtime switch', async () => {
    await act(async () => { await i18n.changeLanguage('en'); });
    const { container } = await open();
    expect(screen.getByText('Direct bank settlement')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(ARABIC);
    await act(async () => { await i18n.changeLanguage('ar'); });
    expect(screen.getByText('تسوية بنكية مباشرة')).toBeInTheDocument();
    expect(screen.queryByText('Direct bank settlement')).not.toBeInTheDocument();
    expect(container.querySelector('section')).toHaveAttribute('dir', 'rtl');
    await act(async () => { await i18n.changeLanguage('en'); });
    expect(screen.getByText('Direct bank settlement')).toBeInTheDocument();
    expect(screen.queryByText('تسوية بنكية مباشرة')).not.toBeInTheDocument();
    expect(container.querySelector('section')).toHaveAttribute('dir', 'ltr');
  });
});

const names = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]).sort().join(',');
describe('Wave 01 migrated keys', () => {
  const flat = (o: Record<string, unknown>, pre = ''): (readonly [string, string])[] => Object.entries(o).flatMap(([k, v]) => typeof v === 'string' ? [[`${pre}${k}`, v] as const] : flat(v as Record<string, unknown>, `${pre}${k}.`));
  const arEntries = new Map(flat(wave01Ar)), enEntries = new Map(flat(wave01En));
  it('has identical key sets in Arabic and English', () => {
    expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());
    expect(arEntries.size).toBeGreaterThan(400);
  });
  it('keeps Arabic text Arabic, English text Latin, non-empty, with matching interpolation names', () => {
    // Documented exceptions: strings that are legitimately language-neutral (technical abbreviations / symbols only).
    const neutral = (v: string) => !/[A-Za-z؀-ۿ]/.test(v);
    for (const [key, ar] of arEntries) {
      const en = enEntries.get(key)!;
      expect(ar.trim(), key).not.toBe('');
      expect(en.trim(), key).not.toBe('');
      if (!neutral(ar)) expect(ARABIC.test(ar), `${key} Arabic value has no Arabic`).toBe(true);
      expect(ARABIC.test(en), `${key} English value contains Arabic`).toBe(false);
      expect(names(ar), key).toBe(names(en));
    }
  });
  it('resolves every migrated key in both languages without falling back to the key', async () => {
    for (const lng of ['ar', 'en']) {
      await act(async () => { await i18n.changeLanguage(lng); });
      for (const key of arEntries.keys()) expect(i18n.t(key), `${lng}:${key}`).not.toBe(key);
    }
  });
});

describe('L-03 display dates', () => {
  it('uses Gregorian calendar and Latin digits in Arabic', () => {
    const out = formatDisplayDateTime('2026-12-06T10:00:00Z', 'ar');
    expect(out).toMatch(/2026/);
    expect(out).not.toMatch(/[٠-٩]|١٤/);
  });
});

describe('regression guard: no new inline label(ar,en) / tx(ar,en) pairs', () => {
  it('keeps user-facing pairs in the locale files', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = path.resolve(__dirname, '../components');
    // Documented exceptions: none. Static {ar,en} dictionaries keyed by server code (CUTOVER_MESSAGES, STATEMENT_TYPES, Home KPI tables)
    // are not inline call pairs and are tracked as remaining work in SESSION_HANDOFF.md.
    const offenders: string[] = [];
    for (const f of fs.readdirSync(dir, { recursive: true }) as string[]) {
      if (!/\.tsx$/.test(f)) continue;
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      if (/(?<![\w.$])(label|tx)\(\s*['"`][^'"`]*[؀-ۿ]/.test(src)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });
});

describe('asset policy enum display values', () => {
  const enums = ['fixed', 'asset_specific', 'zero', 'placed_in_service', 'explicit_date', 'legacy', 'approved', 'draft', 'superseded', 'reviewed'];
  it('translates every internal enum value in both languages and never shows the raw token', async () => {
    for (const lng of ['ar', 'en']) {
      await act(async () => { await i18n.changeLanguage(lng); });
      for (const v of enums) {
        const text = i18n.t(`assetPolicyOperations.enums.${v}`);
        expect(text, `${lng}:${v}`).not.toBe(`assetPolicyOperations.enums.${v}`);
        expect(text, `${lng}:${v}`).not.toBe(v);
        expect(text).not.toMatch(/_/);
      }
    }
  });
  it('renders dates unambiguously as dd/mm/yyyy with Gregorian Latin digits in both languages', () => {
    const clean = (v: string) => v.replace(/[\u200e\u200f]/g, '');
    expect(clean(formatDisplayDateTime('2026-12-06T10:00:00Z', 'en'))).toMatch(/^06\/12\/2026/);
    expect(clean(formatDisplayDateTime('2026-12-06T10:00:00Z', 'ar'))).toMatch(/^06\/12\/2026/);
  });
});
