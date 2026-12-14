import { screen, waitFor, fireEvent } from './test-utils';
import { render } from './test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../components/Home';
import { HomeAlertsProvider, actionableCount, type HomeAlert } from '../components/homeAlerts';
import { CompanyProvider } from '../context/CompanyContext';
import i18n from '../i18n';
import { MantineProvider } from '@mantine/core';

const alert = (key: string, ownership: HomeAlert['ownership'], count: number, extra: Partial<HomeAlert> = {}): HomeAlert => ({
  key, class: 'needs_review_completion', ownership, count, destination: 'documents', parameters: { status: 'needs_review' }, ...extra,
});
const navigateToDiscovery = vi.fn();

let itemsResponse: (url: string) => Promise<Response> = () => Promise.resolve(new Response('{"items":[]}', { status: 200 }));
function renderHome(capabilities: string[], response: () => Promise<Response>) {
  const fetchMock = vi.fn((url: string) => (url === '/api/home-alerts' ? response() : url.startsWith('/api/home-alerts/') ? itemsResponse(url) : Promise.resolve(new Response('{}', { status: 200 }))));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <HomeAlertsProvider capabilities={capabilities} companyId="co-1" onUnauthorized={vi.fn()}>
      <Home capabilities={capabilities} navigate={vi.fn()} navigateToDiscovery={navigateToDiscovery} onUnauthorized={vi.fn()} />
    </HomeAlertsProvider>,
  );
  return fetchMock;
}
const ok = (alerts: HomeAlert[]) => () => Promise.resolve(new Response(JSON.stringify({ as_of: '2026-10-30', alerts }), { status: 200 }));

describe('Home needs-attention section', () => {
  beforeEach(async () => { await i18n.changeLanguage('en'); vi.clearAllMocks(); });

  it('shows own items first, hides zero counts, and navigates with parameters', async () => {
    renderHome(['document.view'], ok([
      alert('documents_incomplete', 'waiting_for_team', 2, { parameters: { status: 'incomplete' } }),
      alert('documents_needs_review', 'current_user', 3),
      alert('documents_uploaded', 'current_user', 0, { parameters: { status: 'uploaded' } }),
    ]));
    // The Documents quick-access shortcut also matches; only action-center rows carry an alert key.
    const items = await waitFor(() => {
      const rows = screen.getAllByRole('button', { name: /documents/i }).filter(b => b.hasAttribute('data-alert-key'));
      expect(rows).toHaveLength(2);
      return rows;
    });
    expect(items.map(i => i.getAttribute('data-alert-key'))).toEqual(['documents_needs_review', 'documents_incomplete']);
    expect(screen.queryByText('Uploaded documents awaiting review')).toBeNull();
    fireEvent.click(items[0]);
    expect(navigateToDiscovery).toHaveBeenCalledWith('documents', { status: 'needs_review' });
  });

  it('opens an alert to the affected record, the actual reason and the required action', async () => {
    itemsResponse = (url) => {
      expect(url).toBe('/api/home-alerts/overdue_obligations/items');
      return Promise.resolve(new Response(JSON.stringify({ items: [{ id: 'o1', label: 'Gulf Supplies', date: '2026-09-01', amount: '1500.00', reason: 'obligation_overdue', action: 'settle_obligation', days: 16, destination: 'obligations', parameters: { obligation: 'o1' } }] }), { status: 200 }));
    };
    renderHome(['obligation.view'], ok([alert('overdue_obligations', 'current_user', 3, { class: 'needs_action_now', destination: 'obligations', parameters: { overdue: '1' } })]));
    fireEvent.click(await screen.findByRole('button', { name: 'Show records' }));
    expect(await screen.findByText(/Gulf Supplies · 2026-09-01/)).toBeInTheDocument();
    expect(screen.getByText('16 days past its due date')).toBeInTheDocument();
    expect(screen.getByText(/Record a settlement or review the due date/)).toBeInTheDocument();
    expect(screen.getByText('and 2 more. Open the full list on the page.')).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Gulf Supplies/));
    expect(navigateToDiscovery).toHaveBeenCalledWith('obligations', { obligation: 'o1' });
  });

  it('describes closing blockers by category in Arabic', async () => {
    await i18n.changeLanguage('ar');
    itemsResponse = () => Promise.resolve(new Response(JSON.stringify({ items: [{ id: 'p1', label: '2026-08-01 → 2026-08-31', date: '2026-08-31', amount: null, reason: 'monthly_close_blocked', action: 'clear_blockers', days: null, destination: 'monthlyClose', parameters: {}, blockers: { documents: 2, vat: 1, hidden: 1 } }] }), { status: 200 }));
    renderHome(['monthly_close.view'], ok([alert('monthly_close_blocked', 'current_user', 1, { class: 'needs_action_now', destination: 'monthlyClose', parameters: {} })]));
    fireEvent.click(await screen.findByRole('button', { name: 'عرض السجلات' }));
    expect(await screen.findByText(/انتهت الفترة وفيها بنود تمنع الإقفال \(2 مستندات، 1 ضريبة القيمة المضافة، بنود أخرى لا تملك صلاحية عرضها\)/)).toBeInTheDocument();
    expect(screen.getByText(/عالج البنود المانعة ثم أقفل الفترة/)).toBeInTheDocument();
  });

  it('shows empty state when nothing needs attention', async () => {
    renderHome(['document.view'], ok([alert('documents_needs_review', 'current_user', 0)]));
    expect(await screen.findByText('Nothing needs your attention right now.')).toBeInTheDocument();
  });

  it('shows error state with retry', async () => {
    const fetchMock = renderHome(['document.view'], () => Promise.resolve(new Response('{}', { status: 500 })));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(c => c[0] === '/api/home-alerts').length).toBe(2));
  });

  it('makes no request and shows permission state without view capabilities', async () => {
    const fetchMock = renderHome(['fiscal_year.view'], ok([]));
    expect(await screen.findByText('You do not have permission to view action items.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/home-alerts', expect.anything());
  });

  it('renders Arabic labels with RTL', async () => {
    await i18n.changeLanguage('ar');
    renderHome(['document.view'], ok([alert('documents_needs_review', 'current_user', 1)]));
    expect(await screen.findByText('مركز الإجراءات')).toBeInTheDocument();
    expect(screen.getByText('مستندات تحتاج مراجعة')).toBeInTheDocument();
  });
});

describe('company scope of alerts', () => {
  it('never shows the previous company\'s alerts while the next company loads', async () => {
    await i18n.changeLanguage('en');
    let release!: () => void;
    const pending = new Promise<Response>((resolve) => { release = () => resolve(new Response(JSON.stringify({ as_of: '2026-10-30', alerts: [alert('documents_needs_review', 'current_user', 7)] }), { status: 200 })); });
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      calls.push(url);
      if (url !== '/api/home-alerts') return Promise.resolve(new Response('{}', { status: 200 }));
      return calls.filter((u) => u === '/api/home-alerts').length === 1
        ? Promise.resolve(new Response(JSON.stringify({ as_of: '2026-10-30', alerts: [alert('documents_needs_review', 'current_user', 3)] }), { status: 200 }))
        : pending;
    }));
    const tree = (companyId: string) => (
      <HomeAlertsProvider capabilities={['document.view']} companyId={companyId} onUnauthorized={vi.fn()}>
        <Home capabilities={['document.view']} navigate={vi.fn()} navigateToDiscovery={vi.fn()} onUnauthorized={vi.fn()} />
      </HomeAlertsProvider>
    );
    const view = render(tree('co-1'));
    expect(await screen.findByText('3')).toBeInTheDocument();
    view.rerender(tree('co-2'));
    await waitFor(() => expect(screen.queryByText('3')).toBeNull());
    expect(screen.queryByText('Documents needing review')).toBeNull();
    release();
    expect(await screen.findByText('7')).toBeInTheDocument();
  });
});

describe('actionableCount (bell)', () => {
  it('counts only the current user\'s actionable items', () => {
    expect(actionableCount([
      alert('documents_needs_review', 'current_user', 3),
      alert('documents_incomplete', 'waiting_for_team', 5),
      alert('upcoming_obligations', 'current_user', 4, { class: 'upcoming_due' }),
      alert('documents_uploaded', 'current_user', 0),
    ])).toBe(3);
  });
});

describe('notification bell', () => {
  it('shows a count only for the user\'s own actionable items', async () => {
    const { AppShell } = await import('../components/AppShell');
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ alerts: [alert('documents_needs_review', 'current_user', 3), alert('documents_incomplete', 'waiting_for_team', 9)] }), { status: 200 }))));
    render(
      <MantineProvider><CompanyProvider allowedCompanies={[{ id: 'co-1', name: 'Company One' }]} initialCompanyId="co-1"><HomeAlertsProvider capabilities={['document.view']} companyId="co-1" onUnauthorized={vi.fn()}>
        <AppShell page="home" setPage={vi.fn()} capabilities={['document.view']} email="a@b.c" onSwitch={async () => true} onLogout={async () => {}}><div /></AppShell>
      </HomeAlertsProvider></CompanyProvider></MantineProvider>,
    );
    expect((await screen.findByTestId('bell-count')).textContent).toBe('3');
  });
});
