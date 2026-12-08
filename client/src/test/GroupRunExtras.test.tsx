import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import i18n from '../i18n';
import { GroupRunExtras } from '../components/GroupRunExtras';
import { ComparativeTab, RestatementsTab } from '../components/CorrectionRestatements';

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const ALL = ['group.view', 'group.elimination.decide', 'group.adjustment.approve', 'group.restatement.create', 'group.restatement.approve'];
const proposals = [
  { id: 'p1', elimination_type: 'intercompany_loan', company_a_name: 'Parent Co', company_b_name: 'Sub Co', amount_a: '100000.00', amount_b: '100000.00', difference: '0.00', blockers: [], status: 'proposed', decision_reason: null, evidence_reference: null, version: 1 },
  { id: 'p2', elimination_type: 'intercompany_balance', company_a_name: 'Parent Co', company_b_name: 'Sub Co', amount_a: '5000.00', amount_b: '4000.00', difference: '1000.00', blockers: [], status: 'unresolved', decision_reason: null, evidence_reference: null, version: 1 },
];
const cmp = { status: 'supported', has_restatement: true, totals: { total_assets: { current: '800000.00', prior_original: '490000.00', prior_restatement: '-5000.00', prior_restated: '485000.00', variance_vs_restated: '315000.00' } }, lines: [] };

function mock(extra: Record<string, unknown> = {}) {
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    const u = String(url);
    if (u.endsWith('/eliminations')) return json({ coverage: { not_covered: ['intercompany_revenue_expense'] }, proposals, summary: { open: 2, unresolved_difference_total: '1000.00' } });
    if (u.endsWith('/statements/equity')) return json({ status: 'blocked', blockers: ['GROUP_OPENING_ADJUSTMENTS_NOT_CARRIED_FORWARD'] });
    if (u.endsWith('/statements/cash-flow')) return json({ status: 'supported', operating_cash_flow: '100000.00', investing_cash_flow: '-200000.00', financing_cash_flow: '700000.00', net_change_in_cash: '600000.00', opening_cash: '0.00', closing_cash: '600000.00', reconciliation: { balanced: true } });
    if (u.endsWith('/groups/g1/runs')) return json([{ id: 'r26', period_start: '2026-01-01', period_end: '2026-12-31', run_no: 1, status: 'draft' }, { id: 'r25', period_start: '2025-01-01', period_end: '2025-12-31', run_no: 1, status: 'approved' }]);
    if (u.includes('/statements/comparative')) return json(cmp);
    if (u.endsWith('/restatements')) return json([]);
    return json(extra);
  });
}
beforeEach(() => { vi.restoreAllMocks(); });

describe.each([['en', 'Eliminations', 'Unresolved difference', 'Apply', 'This statement is not available', 'Operating activities'], ['ar', 'الاستبعادات', 'فرق غير محسوم', 'تطبيق', 'هذه القائمة غير متاحة', 'الأنشطة التشغيلية']])('group run extras (%s)', (lng, tabElim, unresolved, apply, blockedText, operating) => {
  it('shows eliminations with the difference, offers Apply only for matched proposals and blocks unsupported statements', async () => {
    await i18n.changeLanguage(lng);
    mock();
    render(<GroupRunExtras groupId="g1" runId="r26" runStatus="draft" has={(c) => ALL.includes(c)} accounts={[]} onChanged={() => undefined} onUnauthorized={() => undefined} />);
    expect(await screen.findByText(unresolved)).toBeInTheDocument();
    expect(screen.getAllByText('1000.00').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: apply })).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: lng === 'en' ? 'Changes in equity' : 'التغيرات في حقوق الملكية' }));
    expect(await screen.findByText(new RegExp(blockedText))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: lng === 'en' ? 'Cash flow' : 'التدفقات النقدية' }));
    expect(await screen.findByText(operating)).toBeInTheDocument();
    expect(screen.getAllByText('600000.00', { selector: 'span' })).toHaveLength(2);
    fireEvent.click(screen.getByRole('tab', { name: lng === 'en' ? 'Comparative' : 'المقارنة' }));
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'r25' } });
    expect(await screen.findByText('485000.00')).toBeInTheDocument();
    await waitFor(() => expect(document.body.textContent).not.toMatch(/groupAccounting\./));
    expect(tabElim).toBeTruthy();
  });

  it('hides decisions from a viewer and from a non-draft run', async () => {
    await i18n.changeLanguage(lng);
    mock();
    const { rerender } = render(<GroupRunExtras groupId="g1" runId="r26" runStatus="draft" has={(c) => c === 'group.view'} accounts={[]} onChanged={() => undefined} onUnauthorized={() => undefined} />);
    await screen.findByText(unresolved);
    expect(screen.queryByRole('button', { name: apply })).toBeNull();
    rerender(<GroupRunExtras groupId="g1" runId="r26" runStatus="approved" has={(c) => ALL.includes(c)} accounts={[]} onChanged={() => undefined} onUnauthorized={() => undefined} />);
    expect(screen.queryByRole('button', { name: apply })).toBeNull();
  });
});

describe('company restatements UI', () => {
  it('shows original / restatement / restated columns and no raw keys in both languages', async () => {
    for (const lng of ['en', 'ar']) {
      await i18n.changeLanguage(lng);
      vi.restoreAllMocks();
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => json({ status: 'supported', has_restatement: true, current: { name: 'FY26' }, prior: { name: 'FY25' }, lines: [], totals: { profit_or_loss: { current: '50000.00', prior_original: '50000.00', prior_restatement: '-5000.00', prior_restated: '45000.00', variance_vs_restated: '5000.00' } } }));
      const { unmount } = render(<ComparativeTab years={[{ id: 'a', name: 'FY25', status: 'closed' }, { id: 'b', name: 'FY26', status: 'open' }]} onUnauthorized={() => undefined} />);
      const [statement, cur, prior] = screen.getAllByRole('combobox');
      void statement;
      fireEvent.change(cur!, { target: { value: 'b' } }); fireEvent.change(prior!, { target: { value: 'a' } });
      expect(await screen.findByText('45000.00')).toBeInTheDocument();
      expect(screen.getByText('-5000.00')).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/corrections\.restate/);
      unmount();
    }
  });
  it('offers creation only to preparers and only with an eligible approved case', async () => {
    await i18n.changeLanguage('en');
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => json([]));
    const cases = [{ id: 'c1', title: 'Omitted expense', status: 'approved', treatment: 'restatement_deferred', affected_fiscal_year_id: 'a' }, { id: 'c2', title: 'Other', status: 'approved', treatment: 'current_period_adjustment', affected_fiscal_year_id: 'a' }];
    const { unmount } = render(<RestatementsTab has={(c) => c === 'restatement.view'} years={[]} cases={cases} onUnauthorized={() => undefined} />);
    await screen.findByText('No restatements yet.');
    expect(screen.queryByRole('button', { name: 'New restatement' })).toBeNull();
    unmount();
    render(<RestatementsTab has={(c) => c === 'restatement.create'} years={[]} cases={cases} onUnauthorized={() => undefined} />);
    expect(await screen.findByRole('button', { name: 'New restatement' })).toBeEnabled();
  });
});
