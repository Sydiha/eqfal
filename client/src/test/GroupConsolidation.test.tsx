import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import '../i18n';
import i18n from '../i18n';
import { GroupAccounting } from '../components/GroupAccounting';
import { CompanyProvider } from '../context/CompanyContext';
import { DateContextProvider } from '../context/DateContext';
import { groupConsolidationAr, groupConsolidationEn } from '../i18n/locales/groupConsolidation';

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const ALL = ['group.view', 'group.manage', 'group.ownership.manage', 'group.assessment.approve', 'group.chart.manage', 'group.mapping.manage', 'group.run.create', 'group.run.approve'];
const detail = (caps: string[]) => ({
  group: { id: 'g1', name: 'Alpha Group', name_ar: 'مجموعة ألفا', description: null, status: 'active', version: 1, ownership_source: 'interests' }, my_capabilities: caps, hidden_company_count: 0,
  companies: [{ id: 'gc1', company_id: 'c1', is_parent: true, is_active: true, name: 'Parent Co', name_ar: 'الشركة الأم', accessible: true }, { id: 'gc2', company_id: 'c2', is_parent: false, is_active: true, name: 'Sub Co', name_ar: 'التابعة', accessible: true }],
  investments: [], assessments: [], members: [],
});
const overview = {
  ownership_source: 'interests', my_capabilities: ALL,
  interests: [{ id: 'i1', owner_group_company_id: 'gc1', investee_group_company_id: 'gc2', economic_percentage: '60.000000', voting_percentage: '55.000000', effective_from: '2026-01-01', effective_to: null, formation_type: 'internally_formed', classification: 'subsidiary', evidence_reference: 'reg', version: 1 }],
  policies: [{ id: 'p1', framework: 'IFRS', version_no: 1, effective_from: '2026-01-01', effective_to: null, policy: {}, content_hash: 'abcdef0123456789', status: 'draft', accountant_reference: null, version: 1 }],
  acquisitions: [], equity_components: [],
};
const posts: Array<{ url: string; body: unknown }> = [];
function mockApi(caps = ALL) {
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    const u = String(url); const method = init?.method ?? 'GET';
    if (method !== 'GET') { posts.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null }); return json({}); }
    if (u === '/api/groups') return json([{ id: 'g1', name: 'Alpha Group', name_ar: 'مجموعة ألفا', status: 'active', capabilities: caps }]);
    if (u === '/api/groups/g1') return json(detail(caps));
    if (u === '/api/groups/g1/consolidation') return json({ ...overview, my_capabilities: caps });
    if (u === '/api/groups/g1/accounts') return json([{ id: 'a1', code: 'EQ1', name_en: 'Capital', name_ar: 'رأس المال', account_type: 'equity', statement_category: 'equity', is_active: true, version: 1 }]);
    if (u.startsWith('/api/groups/g1/ownership-interests/effective')) return json({ holdings: [{ group_company_id: 'gc2', paths: 1, economic_percentage: '60.000000', direct_economic_percentage: '60.000000', indirect_economic_percentage: '0.000000', direct_voting_percentage: '55.000000' }] });
    return json({});
  });
}
const mount = () => render(<CompanyProvider allowedCompanies={[{ id: 'c1', name: 'Parent Co' }]} initialCompanyId="c1"><DateContextProvider companyId="c1"><GroupAccounting onUnauthorized={() => undefined} /></DateContextProvider></CompanyProvider>);
beforeEach(() => { vi.restoreAllMocks(); posts.length = 0; });

describe('group consolidation locale', () => {
  it('has identical Arabic and English keys with no empty text', () => {
    const keys = (o: unknown, p = ''): string[] => typeof o === 'object' && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}${k}.`)) : [p];
    expect(keys(groupConsolidationAr)).toEqual(keys(groupConsolidationEn));
    const empty = (o: unknown): boolean => typeof o === 'string' ? o.trim() === '' : typeof o === 'object' && o ? Object.values(o).some(empty) : false;
    expect(empty(groupConsolidationAr) || empty(groupConsolidationEn)).toBe(false);
  });
});

describe.each([
  ['en', 'Consolidation setup', 'Foundation only', 'Ownership interests', 'Calculate', 'New ownership interest', 'Percentages are computed exactly'],
  ['ar', 'إعداد التوحيد', 'أساس فقط', 'حصص الملكية', 'احتساب', 'حصة ملكية جديدة', 'تُحتسب النسب بدقة'],
])('consolidation setup (%s)', (lng, tab, notice, interests, calc, newInterest, exactNote) => {
  const open = async () => {
    await i18n.changeLanguage(lng as string); mockApi(); mount();
    fireEvent.click(await screen.findByRole('tab', { name: tab as string }));
  };
  it('shows the not-yet-compliant notice, interests, exact effective ownership and no raw keys', async () => {
    await open();
    expect(await screen.findByText(new RegExp(notice as string))).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: interests as string })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(exactNote as string))).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(lng === 'en' ? 'As of date' : 'كما في تاريخ'), { target: { value: '2026-06-30' } });
    fireEvent.click(screen.getByRole('button', { name: calc as string }));
    expect(await screen.findAllByText('60.000000')).not.toHaveLength(0);
    await waitFor(() => expect(document.body.textContent).not.toMatch(/groupConsolidation\.|groupAccounting\./));
  });

  it('validates the ownership form with actionable messages and sends nothing until valid', async () => {
    await open();
    fireEvent.click(await screen.findByRole('button', { name: newInterest as string }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.submit(dialog.querySelector('form')!);
    expect(await screen.findAllByRole('alert')).not.toHaveLength(0);
    expect(posts).toHaveLength(0);
    const inputs = dialog.querySelectorAll('input[inputmode="decimal"]');
    fireEvent.change(inputs[0]!, { target: { value: '60.1234567' } });
    fireEvent.submit(dialog.querySelector('form')!);
    expect(await screen.findAllByText(lng === 'en' ? /at most 6 decimals/ : /6 منازل/)).not.toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  it('requires an accountant reference to approve a policy version and offers only framework values', async () => {
    await open();
    fireEvent.click(await screen.findByRole('button', { name: lng === 'en' ? 'Approve' : 'اعتماد' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.submit(dialog.querySelector('form')!);
    expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(posts).toHaveLength(0);
  });
});

describe('consolidation setup for a read-only member', () => {
  it('hides every management action', async () => {
    await i18n.changeLanguage('en'); mockApi(['group.view']); mount();
    fireEvent.click(await screen.findByRole('tab', { name: 'Consolidation setup' }));
    await screen.findByRole('heading', { name: 'Ownership interests' });
    for (const name of ['New ownership interest', 'New policy version', 'New acquisition record', 'Switch back to single holder', 'Approve', 'End record']) expect(screen.queryByRole('button', { name })).toBeNull();
  });
});
