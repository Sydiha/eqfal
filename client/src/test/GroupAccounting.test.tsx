import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import '../i18n';
import i18n from '../i18n';
import { GroupAccounting } from '../components/GroupAccounting';
import { CompanyProvider } from '../context/CompanyContext';
import { groupAccountingAr, groupAccountingEn } from '../i18n/locales/groupAccounting';

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const ALL = ['group.view', 'group.manage', 'group.ownership.manage', 'group.assessment.approve', 'group.chart.manage', 'group.mapping.manage', 'group.run.create', 'group.run.approve', 'group.adjustment.create', 'group.adjustment.approve', 'group.report.export', 'group.elimination.decide', 'group.restatement.create', 'group.restatement.approve'];
const detail = {
  group: { id: 'g1', name: 'Alpha Group', name_ar: 'مجموعة ألفا', description: null, status: 'active', version: 1 }, my_capabilities: ALL,
  hidden_company_count: 1, companies: [
    { id: 'gc1', company_id: 'c1', is_parent: true, is_active: true, name: 'Parent Co', name_ar: 'الشركة الأم', accessible: true },
  ],
  investments: [], assessments: [], members: [],
};
const blockers = [{ code: 'UNMAPPED_ACCOUNT', company_name: 'Parent Co', account_code: 'X1' }, { code: 'NO_ALIGNED_FISCAL_YEAR', company_name: 'Sub Co' }];

function mockApi() {
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    const u = String(url); const method = init?.method ?? 'GET';
    if (u === '/api/groups') return json([{ id: 'g1', name: 'Alpha Group', name_ar: 'مجموعة ألفا', status: 'active', capabilities: ALL }]);
    if (u === '/api/groups/g1') return json(detail);
    if (u.startsWith('/api/groups/g1/readiness')) return json({ ready: false, blockers });
    if (u === '/api/groups/g1/runs' && method === 'GET') return json([]);
    if (u === '/api/groups/g1/runs' && method === 'POST') return json({ code: 'GROUP_RUN_BLOCKED', details: { blockers } }, 409);
    if (u === '/api/groups/g1/accounts') return json([]);
    return json({});
  });
}
beforeEach(() => { vi.restoreAllMocks(); });

describe('group accounting locale', () => {
  it('has identical Arabic and English keys with no empty text', () => {
    const keys = (o: unknown, p = ''): string[] => typeof o === 'object' && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}${k}.`)) : [p];
    expect(keys(groupAccountingAr)).toEqual(keys(groupAccountingEn));
    const empty = (o: unknown): boolean => typeof o === 'string' ? o.trim() === '' : typeof o === 'object' && o ? Object.values(o).some(empty) : false;
    expect(empty(groupAccountingAr) || empty(groupAccountingEn)).toBe(false);
  });
});

describe.each([['en', 'Preliminary group aggregated', '1 group company(ies) you cannot currently access are hidden, with their ownership and control details.', 'Reporting runs', 'Check readiness', 'No fiscal year with exactly these dates.'],
  ['ar', 'قوائم مالية مجمّعة أولية', '1 شركة/شركات في المجموعة لا يمكنك الوصول إليها حاليًا، وقد أُخفيت تفاصيل ملكيتها وسيطرتها.', 'تشغيلات التقارير', 'فحص الجاهزية', 'لا توجد سنة مالية بهذه التواريخ بالضبط.']])('GroupAccounting (%s)', (lng, banner, masked, runsTab, check, blockerText) => {
  it('shows the preliminary-aggregation banner, masks inaccessible companies and explains run blockers', async () => {
    await i18n.changeLanguage(lng as string);
    mockApi();
    render(<CompanyProvider allowedCompanies={[{ id: 'c1', name: 'Parent Co' }]} initialCompanyId="c1"><GroupAccounting onUnauthorized={() => undefined} /></CompanyProvider>);
    expect(await screen.findByText(new RegExp(banner as string))).toBeInTheDocument();
    expect(await screen.findByText(masked as string)).toBeInTheDocument();
    expect(screen.queryByText('Sub Co')).toBeNull();
    fireEvent.click(await screen.findByRole('tab', { name: runsTab as string }));
    fireEvent.click(await screen.findByRole('button', { name: check as string }));
    expect(await screen.findByText(new RegExp(blockerText as string))).toBeInTheDocument();
    await waitFor(() => expect(document.body.textContent).not.toMatch(/groupAccounting\./));
  });

  it('hides management actions for a read-only member', async () => {
    await i18n.changeLanguage(lng as string);
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const u = String(url);
      if (u === '/api/groups') return json([{ id: 'g1', name: 'Alpha Group', name_ar: null, status: 'active', capabilities: ['group.view'] }]);
      if (u === '/api/groups/g1') return json({ ...detail, my_capabilities: ['group.view'] });
      return json([]);
    });
    render(<CompanyProvider allowedCompanies={[{ id: 'c1', name: 'Parent Co' }]} initialCompanyId="c1"><GroupAccounting onUnauthorized={() => undefined} /></CompanyProvider>);
    await screen.findByText(masked as string);
    expect(screen.queryByRole('tab', { name: lng === 'en' ? 'Group access' : 'وصول المجموعة' })).toBeNull();
    expect(screen.queryByRole('button', { name: lng === 'en' ? 'New control assessment' : 'تقييم سيطرة جديد' })).toBeNull();
  });
});

describe.each([['en', 'The end date must be after the start date', 'Reporting runs', 'Check readiness'], ['ar', 'يجب أن يكون تاريخ النهاية بعد تاريخ البداية', 'تشغيلات التقارير', 'فحص الجاهزية']])('group run period validation (%s)', (lng, message, runsTab, check) => {
  it('blocks a reversed range before any request and shows the error beside the end date', async () => {
    await i18n.changeLanguage(lng as string);
    mockApi();
    render(<CompanyProvider allowedCompanies={[{ id: 'c1', name: 'Parent Co' }]} initialCompanyId="c1"><GroupAccounting onUnauthorized={() => undefined} /></CompanyProvider>);
    fireEvent.click(await screen.findByRole('tab', { name: runsTab as string }));
    const dates = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]'));
    fireEvent.change(dates[0]!, { target: { value: '2026-12-31' } });
    fireEvent.change(dates[1]!, { target: { value: '2026-01-01' } });
    const calls = () => (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    fireEvent.click(await screen.findByRole('button', { name: check as string }));
    const alert = await screen.findByText(new RegExp(message as string));
    expect(alert.closest('.ga-field')).toContainElement(dates[1]!);
    expect(dates[1]).toHaveAttribute('aria-invalid', 'true');
    expect(calls().some((u) => u.includes('/readiness'))).toBe(false);
  });
});
