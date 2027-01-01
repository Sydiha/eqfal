import { ExportButtons } from "./ExportButtons";
import { useActiveCompanyName } from "../context/CompanyContext";
import { generatedStamp, managementSummaryExport, sumDecimals, type ManagementMetric } from "../export/reportExport";
import { useEffect, useRef, useState } from "react";
import "@fontsource/readex-pro";
import "./HomeApproved.css";
import { useTranslation } from "react-i18next";
import { formatDisplayDate, formatDisplayDateLtr } from "../date-format";
import { isMonthOnlyPeriodId, MONTH_PERIOD_PREFIX, useDateContext } from "../context/DateContext";
import { formatMinorUnits, formatMoney, moneyToMinorUnits, sumMoney } from "../money-format";
import type { NavigationPage } from "./navigationVisibility";
import { HomeShortcuts } from "./HomeShortcuts";
import { describeAlertItem, fetchAlertItems, isActionable, useHomeAlerts, visibleHomeAlerts, type HomeAlert, type HomeAlertItem } from "./homeAlerts";
import { fetchManagerSnapshot } from "./homeSnapshotRequests";
import { OPERATIONAL_TIME_ZONE, operationalToday } from '../operational-date';

// Figma Home KPI and status icons (presentation only).
const svgProps = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
const KpiIconCard = () => (<svg {...svgProps}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18M7 15h4" /></svg>);
const KpiIconPeople = () => (<svg {...svgProps}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6" /></svg>);
const KpiIconBook = () => (<svg {...svgProps}><path d="M5 4h11a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2z" /><path d="M5 18a2 2 0 0 1 2-2h11" /></svg>);
const KpiIconArrowIn = () => (<svg {...svgProps}><path d="M17 7 7 17M7 9v8h8" /></svg>);
const KpiIconArrowOut = () => (<svg {...svgProps}><path d="M7 17 17 7M9 7h8v8" /></svg>);
const KpiIconTrend = () => (<svg {...svgProps}><path d="m3 17 6-6 4 4 8-8" /><path d="M15 7h6v6" /></svg>);

const KpiIconTrendDown = () => (<svg {...svgProps}><path d="m3 7 6 6 4-4 8 8" /><path d="M15 17h6v-6" /></svg>);
const KpiIconFlat = () => (<svg {...svgProps}><path d="M4 12h16M16 8l4 4-4 4" /></svg>);

type HomePage = NavigationPage;
type DiscoveryPage = NavigationPage;

type Period = {
  id: string;
  fiscal_year_id: string;
  period_start: string;
  period_end: string;
  status: "open" | "closed";
  ready: boolean;
  disclosed_total: number;
  has_hidden_blockers: boolean;
  /** Month kept outside EQFAL (cut-over range): it cannot be closed here, so it is never "ready". */
  external_period?: boolean;
  blockers: {
    bank_reconciliation?: number;
    documents: number;
    obligations: number;
    bank_transactions: number;
    vat: number;
    ledger: number;
    assets: number;
    opening_balances: number;
    periodic_adjustments: number;
  };
};

type SnapshotMetric =
  | { state: "available"; amount: string }
  | { state: "hidden" };
type FinancialSnapshot = {
  metrics: {
    bank_balances:
      | { state: "hidden" }
      | {
          state: "available";
          accounts: Array<{
            id: string;
            display_name: string;
            currency_code: string;
            balance:
              | { state: "available"; amount: string }
              | { state: "unavailable" };
          }>;
        };
    amounts_to_collect: SnapshotMetric;
    amounts_to_pay: SnapshotMetric;
    current_month_sales: SnapshotMetric;
    current_month_purchases_expenses: SnapshotMetric;
  };
};

type Props = {
  capabilities: readonly string[];
  navigate: (page: HomePage) => void;
  navigateToDiscovery: (
    page: DiscoveryPage,
    parameters: Record<string, string>,
  ) => void;
  onUnauthorized: () => void;
  userId?: string;
};


const ALERT_LABELS: Record<string, { ar: string; en: string }> = {
  overdue_obligations: { ar: "التزامات متأخرة", en: "Overdue obligations" },
  upcoming_obligations: { ar: "التزامات مستحقة خلال 30 يوماً", en: "Obligations due in 30 days" },
  unconfirmed_obligations: { ar: "التزامات غير مؤكدة", en: "Unconfirmed obligations" },
  documents_uploaded: { ar: "مستندات مرفوعة بانتظار المراجعة", en: "Uploaded documents awaiting review" },
  documents_needs_review: { ar: "مستندات تحتاج مراجعة", en: "Documents needing review" },
  documents_incomplete: { ar: "مستندات غير مكتملة", en: "Incomplete documents" },
  bank_transactions_unmatched: { ar: "حركات بنكية غير مطابقة", en: "Unmatched bank transactions" },
  bank_transactions_matched: { ar: "حركات بنكية مطابقة بانتظار التسوية", en: "Matched transactions awaiting reconciliation" },
  policy_activation_pending: { ar: "المطابقة البنكية الإلزامية لم تُفعّل", en: "Mandatory bank reconciliation is not active" },
  payroll_pending_approval: { ar: "مسودات رواتب بانتظار الاعتماد", en: "Payroll drafts awaiting approval" },
  sales_invoices_pending_approval: { ar: "فواتير مبيعات بانتظار الاعتماد", en: "Sales invoices awaiting approval" },
  purchase_invoices_pending_approval: { ar: "فواتير مشتريات بانتظار الاعتماد", en: "Purchase invoices awaiting approval" },
  payroll_unposted: { ar: "رواتب معتمدة لم تُرحَّل", en: "Approved payroll not posted" },
  vat_periods_incomplete: { ar: "فترات ضريبية منتهية لم تكتمل", en: "Ended VAT periods not completed" },
  zakat_tax_pending: { ar: "سنوات منتهية بلا ورقة زكاة أو ضريبة معتمدة", en: "Ended years without an approved Zakat or tax working paper" },
  custody_open_balance: { ar: "عهد مفتوحة عليها رصيد", en: "Open custodies with a balance" },
  corrections_pending_assessment: { ar: "تصحيحات بانتظار التقييم", en: "Corrections awaiting assessment" },
  corrections_pending_approval: { ar: "تصحيحات بانتظار الاعتماد", en: "Corrections awaiting approval" },
  corrections_pending_posting: { ar: "تصحيحات معتمدة بانتظار الترحيل", en: "Approved corrections awaiting posting" },
  monthly_close_blocked: { ar: "فترات منتهية يمنع الإقفال فيها بنود مفتوحة", en: "Ended periods blocked from closing" },
  monthly_close_ready: { ar: "فترات منتهية جاهزة للإقفال", en: "Ended periods ready to close" },
};

function AlertDetails({ alert, companyId, isArabic, navigateToDiscovery, onUnauthorized }: { alert: HomeAlert; companyId: string; isArabic: boolean; navigateToDiscovery: Props["navigateToDiscovery"]; onUnauthorized: () => void }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "error" | "denied" } | { status: "ok"; items: HomeAlertItem[] }>({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    void fetchAlertItems(alert.key, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.status === "unauthorized") { onUnauthorized(); return; }
      setState(result.status === "ok" ? { status: "ok", items: result.items } : { status: result.status });
    });
    return () => controller.abort();
  }, [alert.key, alert.count, companyId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (state.status === "loading") return <p role="status" className="home__attention-note">{isArabic ? "جارٍ تحميل السجلات…" : "Loading records…"}</p>;
  if (state.status !== "ok") return <p role="alert" className="home__attention-note">{isArabic ? "تعذر تحميل السجلات المتأثرة." : "Could not load the affected records."}</p>;
  const hidden = Math.max(0, alert.count - state.items.length);
  return (
    <ul className="home__attention-details" data-testid={`alert-details-${alert.key}`}>
      {state.items.map((item) => {
        const text = describeAlertItem(item, isArabic);
        return (
          <li key={item.id}>
            <button type="button" className="home__attention-record" onClick={() => navigateToDiscovery(item.destination, item.parameters)}>
              <span className="home__attention-record-title" dir="auto">{item.label || (isArabic ? "بدون وصف" : "No description")}{item.date ? ` · ${item.date}` : ""}{item.amount ? ` · ${formatMoney(item.amount)}` : ""}</span>
              <span className="home__attention-record-reason">{text.reason}{text.blockers.length ? ` (${text.blockers.join(isArabic ? "، " : ", ")})` : ""}</span>
              <span className="home__attention-record-action">{isArabic ? "المطلوب: " : "Required: "}{text.action}</span>
            </button>
          </li>
        );
      })}
      {hidden > 0 && <li className="home__attention-note">{isArabic ? `و${hidden} سجلات أخرى. افتح القائمة الكاملة من الصفحة.` : `and ${hidden} more. Open the full list on the page.`}</li>}
    </ul>
  );
}

// Red is reserved for genuine blockers and overdue items; ready periods are green; the rest need follow-up (amber) or are informational.
const alertTone = (alert: HomeAlert) =>
  alert.key === "overdue_obligations" || alert.key === "monthly_close_blocked" ? "danger"
    : alert.key === "monthly_close_ready" ? "ok"
      : alert.class === "upcoming_due" ? "neutral" : "warn";

function AttentionSection({ isArabic, navigateToDiscovery, onUnauthorized }: { isArabic: boolean; navigateToDiscovery: Props["navigateToDiscovery"]; onUnauthorized: () => void }) {
  const state = useHomeAlerts();
  const [expanded, setExpanded] = useState<string | null>(null);
  const reload = state?.reload;
  const alertsCompany = state?.companyId;
  // A company switch closes any open record list: it belongs to the previous company.
  useEffect(() => { setExpanded(null); }, [alertsCompany]);
  const settled = state?.status === "ready" || state?.status === "error";
  // Refresh when returning to Home; the first load is already started by the provider.
  useEffect(() => { if (settled) reload?.(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!state || state.status === "idle") return null;
  const items = visibleHomeAlerts(state.alerts).filter((alert) => ALERT_LABELS[alert.key]);
  const rank = (alert: HomeAlert) => (alert.class === "needs_action_now" ? 0 : 1);
  const mine = items.filter((a) => isActionable(a) && a.ownership === "current_user").sort((a, b) => rank(a) - rank(b));
  const team = items.filter((a) => isActionable(a) && a.ownership !== "current_user").sort((a, b) => rank(a) - rank(b));
  const upcoming = items.filter((a) => !isActionable(a));
  const groups = [
    { id: "mine", title: isArabic ? "مسندة إليك" : "Assigned to you", rows: mine },
    { id: "team", title: isArabic ? "بانتظار الفريق أو المحاسب" : "Waiting on team or accountant", rows: team },
    { id: "upcoming", title: isArabic ? "قريباً" : "Coming up", rows: upcoming },
  ].filter((g) => g.rows.length > 0);
  let body;
  if (state.status === "loading" && state.alerts.length === 0) body = <p role="status" className="home__attention-note">{isArabic ? "جارٍ تحميل العناصر…" : "Loading items…"}</p>;
  else if (state.status === "denied") body = <p role="status" className="home__attention-note">{isArabic ? "ليست لديك صلاحية لعرض العناصر المطلوبة." : "You do not have permission to view action items."}</p>;
  else if (state.status === "error") body = (
    <p role="alert" className="home__attention-note">
      {isArabic ? "تعذر تحميل العناصر." : "Could not load action items."}{" "}
      <button type="button" className="home__action-button" onClick={state.reload}>{isArabic ? "إعادة المحاولة" : "Retry"}</button>
    </p>
  );
  else if (groups.length === 0) body = <p role="status" className="home__attention-note">{isArabic ? "لا توجد عناصر بانتظارك حالياً." : "Nothing needs your attention right now."}</p>;
  else body = groups.map((group) => (
    <div key={group.id} className="home__attention-group">
      <h3 className="home__attention-group-title">{group.title}</h3>
      <ul className="home__attention-list">
        {group.rows.map((alert) => (
          <li key={alert.key}>
            <div className="home__attention-row">
              <button type="button" className="home__attention-item" data-alert-key={alert.key} onClick={() => navigateToDiscovery(alert.destination, alert.parameters)}>
                <span className="home__attention-count" data-tone={alertTone(alert)}>{alert.count}</span>
                <span className="home__attention-label">{isArabic ? ALERT_LABELS[alert.key].ar : ALERT_LABELS[alert.key].en}</span>
              </button>
              <button type="button" className="home__attention-toggle" aria-expanded={expanded === alert.key} aria-controls={`alert-details-${alert.key}`} onClick={() => setExpanded(expanded === alert.key ? null : alert.key)}>
                {expanded === alert.key ? (isArabic ? "إخفاء السجلات" : "Hide records") : (isArabic ? "عرض السجلات" : "Show records")}
              </button>
            </div>
            {expanded === alert.key && <div id={`alert-details-${alert.key}`}><AlertDetails alert={alert} companyId={state.companyId} isArabic={isArabic} navigateToDiscovery={navigateToDiscovery} onUnauthorized={onUnauthorized} /></div>}
          </li>
        ))}
      </ul>
    </div>
  ));
  return (
    <section id="home-attention" className="home__card home__attention" aria-labelledby="home-attention-title">
      <div className="home__card-head">
        <div>
          <h2 id="home-attention-title" className="home__card-title">{isArabic ? "مركز الإجراءات" : "Action Center"}</h2>
          <p className="home__card-subtitle">{isArabic ? "المهام التي تتطلب متابعتك" : "Items that need your follow-up"}</p>
        </div>
      </div>
      {body}
    </section>
  );
}

const stripDirectionalMarks = (value: string) =>
  value.replace(/[؜‎‏]/g, "");

const formatFinancialAmount = (value: string) => formatMoney(value);

export function Home({
  capabilities,
  navigate,
  navigateToDiscovery,
  onUnauthorized,
  userId,
}: Props) {
  const { i18n } = useTranslation();
  const isArabic = i18n.language.startsWith("ar");
  const { companyId: dateCompanyId, isLoading: dateContextLoading = false, selectedPeriodId, periodMode, selectedFiscalYearId, availableFiscalYears = [], availablePeriodsForSelectedYear = [] } = useDateContext();

  const company = useActiveCompanyName() ?? "";
  const canViewClose = capabilities.includes("monthly_close.view");
  const [periods, setPeriods] = useState<Period[]>([]);
  const [loading, setLoading] = useState(canViewClose);
  const [error, setError] = useState(false);
  const canViewSnapshot = capabilities.some((capability) =>
    ["bank.view", "obligation.view", "document.view"].includes(capability),
  );
  const [snapshot, setSnapshot] = useState<FinancialSnapshot | null>(null);

  // KPI metrics in Figma order with icons
  const kpiMetrics = [
    {
      key: "bank_balances",
      labelAr: "النقد والبنوك",
      labelEn: "Cash and Banks",
      icon: KpiIconCard,
      colorClass: "kpi-blue",
    },
    {
      key: "amounts_to_collect",
      labelAr: "الذمم المدينة",
      labelEn: "Receivables",
      icon: KpiIconPeople,
      colorClass: "kpi-blue-light",
    },
    {
      key: "amounts_to_pay",
      labelAr: "الذمم الدائنة",
      labelEn: "Payables",
      icon: KpiIconBook,
      colorClass: "kpi-gray",
    },
    {
      key: "current_month_sales",
      labelAr: "الإيرادات التشغيلية",
      labelEn: "Operational Revenue",
      icon: KpiIconArrowIn,
      colorClass: "kpi-gray-light",
    },
    {
      key: "current_month_purchases_expenses",
      labelAr: "المصروفات التشغيلية",
      labelEn: "Operational Expenses",
      icon: KpiIconArrowOut,
      colorClass: "kpi-green-light",
    },
    {
      key: "net_profit",
      labelAr: "صافي الربح",
      labelEn: "Net Profit",
      icon: KpiIconTrend,
      colorClass: "kpi-green",
    },
  ];

  const load = async () => {
    if (!canViewClose) return;
    setLoading(true);
    setError(false);
    try {
      const response = await fetch("/api/monthly-close-periods", {
        credentials: "same-origin",
      });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) throw new Error(String(response.status));
      const payload = (await response.json()) as { periods?: Period[] };
      const fetchedPeriods = Array.isArray(payload.periods) ? payload.periods : [];
      setPeriods(fetchedPeriods);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (canViewClose) void load();
  }, [canViewClose]);

  // AUD-07: only the response for the CURRENT period may populate the KPIs; a slower earlier response is dropped
  // and the previous period's figures are cleared at once so they never sit under another period's label.
  // EQFAL-PERF-001: no request while the date context is still settling (fiscal years -> periods -> default period),
  // otherwise an unscoped request and requests for transient period lists are sent and thrown away.
  const snapshotRequest = useRef(0);
  const loadSnapshot = async (signal: AbortSignal) => {
    if (!canViewSnapshot) return;
    const requestId = ++snapshotRequest.current;
    setSnapshot(null);
    if (dateContextLoading || (periodMode === "specific" && selectedFiscalYearId && !selectedPeriodId)) return;
    try {
      // Period is resolved server-side within the active company; "all" mode scopes to the fiscal year.
      const params = new URLSearchParams();
      if (periodMode === "all" && selectedFiscalYearId) params.set("fiscal_year_id", selectedFiscalYearId);
      else if (periodMode === "specific" && isMonthOnlyPeriodId(selectedPeriodId)) {
        // Month without a monthly-close record: scope the read-only snapshot by calendar month of the fiscal year.
        params.set("month", selectedPeriodId.slice(MONTH_PERIOD_PREFIX.length));
        if (selectedFiscalYearId) params.set("fiscal_year_id", selectedFiscalYearId);
      } else if (periodMode === "specific" && selectedPeriodId) params.set("period_id", selectedPeriodId);
      const response = await fetchManagerSnapshot(dateCompanyId, params.toString(), signal);
      if (response.status === 401) onUnauthorized();
      if (!response.ok) throw new Error(String(response.status));
      const payload = response.payload as Partial<FinancialSnapshot>;
      if (!payload.metrics) throw new Error("Invalid snapshot");
      if (requestId !== snapshotRequest.current) return;
      setSnapshot(payload as FinancialSnapshot);
    } catch {
      // Snapshot load error - will display unavailable values in KPI cards
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    if (canViewSnapshot) void loadSnapshot(controller.signal);
    // A superseded or unmounted run must never write its (late) response into state, and its request is dropped.
    return () => { snapshotRequest.current++; controller.abort(); };
  }, [canViewSnapshot, periodMode, selectedPeriodId, selectedFiscalYearId, dateContextLoading, dateCompanyId]); // eslint-disable-line react-hooks/exhaustive-deps

  const yearPeriods = selectedFiscalYearId
    ? periods.filter((p) => p.fiscal_year_id === selectedFiscalYearId)
    : periods;
  // "All / Full Year" aggregates every period of the selected fiscal year instead of staying on one month.
  const allYearPeriod: Period | null =
    periodMode === "all" && yearPeriods.length > 0
      ? yearPeriods.reduce<Period>(
          (acc, p) => ({
            ...acc,
            period_start: p.period_start < acc.period_start ? p.period_start : acc.period_start,
            period_end: p.period_end > acc.period_end ? p.period_end : acc.period_end,
            status: acc.status === "open" || p.status === "open" ? "open" : "closed",
            ready: acc.ready && p.ready,
            disclosed_total: acc.disclosed_total + p.disclosed_total,
            has_hidden_blockers: acc.has_hidden_blockers || p.has_hidden_blockers,
            external_period: acc.external_period === true || p.external_period === true,
            blockers: {
              bank_reconciliation: acc.blockers.bank_reconciliation === undefined && p.blockers.bank_reconciliation === undefined ? undefined : (acc.blockers.bank_reconciliation ?? 0) + (p.blockers.bank_reconciliation ?? 0),
              documents: acc.blockers.documents + p.blockers.documents,
              obligations: acc.blockers.obligations + p.blockers.obligations,
              bank_transactions: acc.blockers.bank_transactions + p.blockers.bank_transactions,
              vat: acc.blockers.vat + p.blockers.vat,
              ledger: acc.blockers.ledger + p.blockers.ledger,
              assets: acc.blockers.assets + p.blockers.assets,
              opening_balances: acc.blockers.opening_balances + p.blockers.opening_balances,
              periodic_adjustments: acc.blockers.periodic_adjustments + p.blockers.periodic_adjustments,
            },
          }),
          { ...yearPeriods[0], blockers: { bank_reconciliation: yearPeriods[0].blockers.bank_reconciliation === undefined ? undefined : 0, documents: 0, obligations: 0, bank_transactions: 0, vat: 0, ledger: 0, assets: 0, opening_balances: 0, periodic_adjustments: 0 }, disclosed_total: 0 },
        )
      : null;
  // A selected calendar month with no monthly-close record has no readiness data; never fall back to another month.
  const monthOnlySelected = periodMode === "specific" && isMonthOnlyPeriodId(selectedPeriodId);
  const selected = monthOnlySelected ? null :
    allYearPeriod ??
    periods.find((p) => p.id === selectedPeriodId) ??
    yearPeriods[0] ??
    periods[0] ??
    null;
  const can = (capability: string) => capabilities.includes(capability);
  const periodParameters = selected
    ? { from: selected.period_start, to: selected.period_end }
    : null;

  // Narrowest date scope the global selector supports: one calendar month, or the whole fiscal year.
  const scopeRange = (() => {
    if (periodMode === "all") {
      const year = availableFiscalYears.find((y) => y.id === selectedFiscalYearId);
      return year ? { from: year.start_date.slice(0, 10), to: year.end_date.slice(0, 10) } : null;
    }
    const period = availablePeriodsForSelectedYear.find((p) => p.id === selectedPeriodId);
    return period ? { from: period.period_start.slice(0, 10), to: period.period_end.slice(0, 10) } : null;
  })();
  const canViewDocumentSummaries = can("document.view") && can("obligation.view");
  // Receivables/payables are all-time open balances (not period-scoped on the server), so the drill-down opts out of the global month.
  // Only metrics backed by a real destination are actionable; net profit has no data source, so it stays informational.
  const kpiNavigation: Record<string, (() => void) | null> = {
    bank_balances: can("bank.view") ? () => navigateToDiscovery("banks", { section: "accounts" }) : null,
    amounts_to_collect: can("obligation.view")
      ? () => navigateToDiscovery("obligations", { direction: "receivable", confirmation: "confirmed", scope: "all" })
      : null,
    amounts_to_pay: can("obligation.view")
      ? () => navigateToDiscovery("obligations", { direction: "payable", confirmation: "confirmed", scope: "all" })
      : null,
    current_month_sales: canViewDocumentSummaries
      ? () => navigateToDiscovery("sales", scopeRange ? { salesFrom: scopeRange.from, salesTo: scopeRange.to } : {})
      : null,
    current_month_purchases_expenses: canViewDocumentSummaries
      ? () => navigateToDiscovery("purchases", scopeRange ? { purchaseFrom: scopeRange.from, purchaseTo: scopeRange.to } : {})
      : null,
    net_profit: null,
  };

  // Build 8 steps from blocker areas
  const blockerAreas = [
    {
      key: "documents",
      labelAr: "المستندات",
      labelEn: "Documents",
      count: selected?.blockers.documents ?? 0,
      canOpen: can("document.view"),
      navigate: () => navigateToDiscovery("documents", periodParameters!),
    },
    {
      key: "obligations",
      labelAr: "الالتزامات",
      labelEn: "Obligations",
      count: selected?.blockers.obligations ?? 0,
      canOpen: can("obligation.view"),
      navigate: () =>
        navigateToDiscovery("obligations", {
          confirmation: "unconfirmed",
          recognizedFrom: selected?.period_start ?? "",
          recognizedTo: selected?.period_end ?? "",
        }),
    },
    {
      key: "banks",
      labelAr: "البنوك",
      labelEn: "Banks",
      count: selected?.blockers.bank_transactions ?? 0,
      canOpen: can("bank.view"),
      navigate: () =>
        navigateToDiscovery("banks", {
          section: "transactions",
          ...periodParameters!,
        }),
    },
    {
      key: "bank_reconciliation",
      labelAr: "تسوية البنوك",
      labelEn: "Bank Reconciliation",
      count: selected?.blockers.bank_reconciliation ?? 0,
      applicable: selected?.blockers.bank_reconciliation !== undefined,
      canOpen: can("bank.view"),
      navigate: () => navigateToDiscovery("banks", { section: "reconciliation" }),
    },
    {
      key: "vat",
      labelAr: "ضريبة القيمة المضافة",
      labelEn: "VAT",
      count: selected?.blockers.vat ?? 0,
      canOpen: can("vat.view"),
      navigate: () =>
        navigateToDiscovery("vat", {
          vatFrom: selected?.period_start ?? "",
          vatTo: selected?.period_end ?? "",
        }),
    },
    {
      key: "ledger",
      labelAr: "الدفاتر المحاسبية",
      labelEn: "Ledger",
      count: selected?.blockers.ledger ?? 0,
      canOpen: can("accounting.view"),
      navigate: () =>
        navigateToDiscovery("accounting", {
          accountingTab: "sources",
          sourceFrom: selected?.period_start ?? "",
          sourceTo: selected?.period_end ?? "",
        }),
    },
    {
      key: "assets",
      labelAr: "الأصول الثابتة",
      labelEn: "Fixed Assets",
      count: selected?.blockers.assets ?? 0,
      canOpen: can("asset.view"),
      navigate: () =>
        navigateToDiscovery("assets", {
          assetFrom: selected?.period_start ?? "",
          assetTo: selected?.period_end ?? "",
        }),
    },
    {
      key: "opening_balances",
      labelAr: "الأرصدة الافتتاحية",
      labelEn: "Opening Balances",
      count: selected?.blockers.opening_balances ?? 0,
      canOpen: can("opening_balance.view"),
      navigate: () =>
        navigateToDiscovery("openingBalances", {
          fiscalYear: selected?.fiscal_year_id ?? "",
        }),
    },
    {
      key: "periodic_adjustments",
      labelAr: "التسويات الدورية",
      labelEn: "Periodic Adjustments",
      count: selected?.blockers.periodic_adjustments ?? 0,
      canOpen: can("periodic_adjustment.view"),
      navigate: () =>
        navigateToDiscovery("periodicAdjustments", {
          adjustmentFrom: selected?.period_start ?? "",
          adjustmentTo: selected?.period_end ?? "",
        }),
    },
  ];

  // The server decides readiness (`ready`: no blockers and not an external period). Every counted item blocks the close;
  // there is no severity threshold. Blockers the user may not see are never shown as "complete".
  const blockingAreas = blockerAreas.filter((item) => item.count > 0);
  // Applicable and visible areas only: reconciliation is absent from the response when not enforced.
  const visibleAreas = blockerAreas.filter((item) => item.canOpen && (item as { applicable?: boolean }).applicable !== false);
  const restrictedAreas = blockerAreas.filter((item) => !item.canOpen).length;
  const readyAreas = visibleAreas.filter((item) => item.count === 0).length;
  const totalBlockers = blockerAreas.reduce((sum, item) => sum + item.count, 0);
  const periodClosed = selected?.status === "closed";
  const periodExternal = selected?.external_period === true;
  const periodReady = selected?.ready === true && !periodExternal;
  // The server only reports counts for areas the user may view. Hidden areas are unknown, so a percentage over the visible
  // areas alone would overstate readiness. It is exact only when the server says the whole period is ready (100%) or every
  // area is visible; otherwise it is unavailable. External periods cannot be closed here, so they have no percentage either.
  const readyPercentage: number | null = periodExternal ? null
    : periodReady ? 100
      : restrictedAreas > 0 || selected?.has_hidden_blockers || visibleAreas.length === 0 ? null
        : Math.round((readyAreas / visibleAreas.length) * 100);

  const today = new Date();
  const periodRange = selected
    ? { from: selected.period_start.slice(0, 10), to: selected.period_end.slice(0, 10) }
    : scopeRange;
  const contextMonth = monthOnlySelected
    ? availablePeriodsForSelectedYear.find((p) => p.id === selectedPeriodId)
    : undefined;
  // Without monthly-close access there is no readiness period, but the selected scope still labels the cards.
  const displayDate = selected
    ? new Date(selected.period_start)
    : contextMonth
      ? new Date(contextMonth.period_start)
      : periodRange
        ? new Date(periodRange.from)
        : today;
  // The header date is today's date; the selected period is shown separately in the subtitle so the two are never confused.
  const dayName = isArabic
    ? new Intl.DateTimeFormat("ar-u-ca-gregory", { weekday: "long", timeZone: OPERATIONAL_TIME_ZONE }).format(today)
    : new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: OPERATIONAL_TIME_ZONE }).format(today);
  const fullDate = isArabic
    ? `${dayName}، ${new Intl.DateTimeFormat("ar-u-ca-gregory", { day: "numeric", month: "long", year: "numeric", timeZone: OPERATIONAL_TIME_ZONE }).format(today)}`
    : `${dayName}, ${new Intl.DateTimeFormat("en-US", { day: "numeric", month: "long", year: "numeric", timeZone: OPERATIONAL_TIME_ZONE }).format(today)}`;

  const monthYear = allYearPeriod || periodMode === "all"
    ? isArabic
      ? `السنة كاملة ${displayDate.getUTCFullYear()}`
      : `Full Year ${displayDate.getUTCFullYear()}`
    : isArabic
      ? `${new Intl.DateTimeFormat("ar-u-ca-gregory", { month: "long", year: "numeric" }).format(displayDate)}`
      : `${new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" }).format(displayDate)}`;

  // Receivables/payables are all-time open balances; revenue/expenses follow the selected period. Other cards state no scope.
  const kpiScopeLabel = (key: string): string | null => {
    if (key === "amounts_to_collect" || key === "amounts_to_pay") return isArabic ? "كل الأرصدة المفتوحة" : "All open balances";
    // Operational figures are totals of approved documents and invoices (VAT-inclusive, net of credit/debit notes); net profit is the ledger statement.
    if (key === "current_month_sales" || key === "current_month_purchases_expenses") return `${monthYear} · ${isArabic ? "مستندات وفواتير معتمدة شاملة الضريبة" : "approved documents and invoices, incl. VAT"}`;
    if (key === "net_profit") return `${monthYear} · ${isArabic ? "محاسبي (دفتر الأستاذ)" : "accounting (ledger)"}`;
    return null;
  };

  // Management summary export: only the values the snapshot endpoint already returned (net profit has no data source, so it is not exported).
  const exportDoc = (() => {
    if (!snapshot || !canViewSnapshot) return null;
    const stamp = generatedStamp();
    const metrics: ManagementMetric[] = kpiMetrics.filter((k) => k.key !== "net_profit").map((k) => {
      const m = (snapshot.metrics as Record<string, any>)[k.key];
      const label = isArabic ? k.labelAr : k.labelEn;
      const scope = kpiScopeLabel(k.key);
      if (!m) return { label, scope, state: "unavailable" as const };
      if (m.state === "hidden") return { label, scope, state: "hidden" as const };
      if (k.key === "bank_balances") {
        // Never add balances of different currencies into one exported amount (no FX conversion here).
        const available = (m.accounts ?? []).filter((a: any) => a.balance.state === "available");
        const currencies = [...new Set<string>(available.map((a: any) => a.currency_code))];
        if (currencies.length > 1) return { label, scope, state: "mixed" as const };
        return { label, scope: currencies[0] ?? scope, state: "available" as const, amount: sumDecimals(available.map((a: any) => a.balance.amount)) };
      }
      return { label, scope, state: "available" as const, amount: m.amount };
    });
    const bank = snapshot.metrics.bank_balances as FinancialSnapshot["metrics"]["bank_balances"] | undefined;
    const bankAccounts = bank?.state === "available" ? bank.accounts.map((a) => ({ name: a.display_name, currency: a.currency_code, amount: a.balance.state === "available" ? a.balance.amount : null })) : [];
    const closeRows: Array<[string, string | { num: string; int?: boolean }]> = [];
    if (canViewClose && selected) {
      closeRows.push([isArabic ? "حالة الفترة" : "Period status", selected.status === "closed" ? (isArabic ? "مغلقة" : "Closed") : (isArabic ? "مفتوحة" : "Open")]);
      closeRows.push([isArabic ? "الجاهزية" : "Readiness", selected.ready ? (isArabic ? "جاهز للإقفال" : "Ready to close") : (isArabic ? "غير جاهز" : "Not ready")]);
      if (selected.has_hidden_blockers) closeRows.push([isArabic ? "المعوقات" : "Blockers", isArabic ? "مقيّدة" : "Restricted"]);
      else for (const area of blockerAreas) closeRows.push([isArabic ? area.labelAr : area.labelEn, { num: String(area.count), int: true }]);
    }
    return managementSummaryExport({ ar: isArabic, company, generatedAt: stamp, asOf: stamp.slice(0, 10), periodLabel: monthYear, from: periodRange?.from, to: periodRange?.to, metrics, bankAccounts, closeRows, hiddenText: isArabic ? "مقيّد" : "Restricted", unavailableText: isArabic ? "غير متاح" : "Unavailable", mixedText: isArabic ? "غير متاح – عملات مختلفة" : "Unavailable – mixed currencies" });
  })();

  const renderKPIValue = (kpi: typeof kpiMetrics[0]) => {
    if (kpi.key === "net_profit") return netProfit === null ? (isArabic ? "غير متاح" : "Unavailable") : formatFinancialAmount(netProfit);
    if (!snapshot) {
      return isArabic ? "غير متاح" : "Unavailable";
    }

    const metric = (snapshot.metrics as Record<string, any>)[kpi.key];
    if (!metric) return isArabic ? "غير متاح" : "Unavailable";
    if (metric.state === "hidden") return isArabic ? "مقيّد" : "Restricted";
    if (metric.state === "available") {
      if (kpi.key === "bank_balances" && metric.accounts) {
        const total = metric.accounts
          .filter((acc: any) => acc.balance.state === "available")
          .map((acc: any) => acc.balance.amount as string);
        return formatFinancialAmount(sumMoney(total));
      }
      return formatFinancialAmount(metric.amount);
    }
    return isArabic ? "غير متاح" : "Unavailable";
  };

  // Amount and sign always render left-to-right in their own isolate, so a minus sign never jumps to the wrong side in RTL.
  const renderKPIAmount = (value: string) => (
    <>
      <bdi dir="ltr" className="home__money">{value}</bdi>{" "}
      <span className="home__currency">{isArabic ? "ر.س" : "SAR"}</span>
    </>
  );
  const kpiLabelFor = (kpi: typeof kpiMetrics[0]) => {
    if (kpi.key === "net_profit") {
      if (profitTone === "profit") return isArabic ? "صافي الربح" : "Net Profit";
      if (profitTone === "loss") return isArabic ? "صافي الخسارة" : "Net Loss";
    }
    return isArabic ? kpi.labelAr : kpi.labelEn;
  };

  const ring = () => {
    const radius = 82;
    const circumference = 2 * Math.PI * radius;
    const filled = ((readyPercentage ?? 0) / 100) * circumference;
    return (
      <svg
        className="home__ring"
        viewBox="0 0 210 210"
        role="img"
        aria-label={readyPercentage === null ? unavailableText : `${readyAreas}/${visibleAreas.length}`}
      >
        <circle cx="105" cy="105" r={radius} fill="none" stroke="#e5e9f0" strokeWidth="22" />
        <circle
          cx="105"
          cy="105"
          r={radius}
          fill="none"
          stroke="#00b894"
          strokeWidth="22"
          strokeDasharray={`${filled} ${circumference}`}
          transform="rotate(-90 105 105)"
        />
        <text x="105" y="106" textAnchor="middle" dominantBaseline="middle" className="home__ring-text">
          {readyPercentage === null ? "—" : `${readyPercentage}%`}
        </text>
      </svg>
    );
  };

  const unavailableText = isArabic ? "غير متاح" : "Unavailable";
  const currency = isArabic ? "ر.س" : "SAR";

  // Monthly performance: the same read-only snapshot endpoint, one request per month of the selected fiscal year.
  // A month whose figures are hidden or unavailable is shown as a gap, never as zero.
  // A month that fails to load is a labelled gap of its own; the other months keep their figures. Superseded requests are aborted.
  type MonthPoint = { key: string; start: string; failed: boolean; sales: string | null; expenses: string | null };
  const [chart, setChart] = useState<{ status: "idle" | "loading" | "ready"; points: MonthPoint[] }>({ status: "idle", points: [] });
  const chartMonthsKey = availablePeriodsForSelectedYear.map((p) => p.id).join(",");
  useEffect(() => {
    if (dateContextLoading) return; // wait for the real period list: the transient one would be requested and discarded
    if (!canViewDocumentSummaries || !selectedFiscalYearId || availablePeriodsForSelectedYear.length === 0) { setChart({ status: "idle", points: [] }); return; }
    const controller = new AbortController();
    setChart({ status: "loading", points: [] });
    const months = availablePeriodsForSelectedYear.slice(0, 12);
    void Promise.all(months.map(async (p): Promise<MonthPoint> => {
      const gap = { key: p.id, start: p.period_start.slice(0, 10), failed: true, sales: null, expenses: null };
      try {
        const params = new URLSearchParams();
        if (isMonthOnlyPeriodId(p.id)) { params.set("month", p.id.slice(MONTH_PERIOD_PREFIX.length)); params.set("fiscal_year_id", selectedFiscalYearId); }
        else params.set("period_id", p.id);
        const response = await fetchManagerSnapshot(dateCompanyId, params.toString(), controller.signal);
        if (response.status === 401 && !controller.signal.aborted) onUnauthorized();
        if (!response.ok) return gap;
        const payload = response.payload as Partial<FinancialSnapshot>;
        const pick = (m: SnapshotMetric | undefined) => (m && m.state === "available" ? m.amount : null);
        return { key: p.id, start: gap.start, failed: false, sales: pick(payload.metrics?.current_month_sales), expenses: pick(payload.metrics?.current_month_purchases_expenses) };
      } catch {
        return gap;
      }
    })).then((points) => { if (!controller.signal.aborted) setChart({ status: "ready", points }); });
    return () => controller.abort();
  }, [canViewDocumentSummaries, selectedFiscalYearId, chartMonthsKey, dateContextLoading, dateCompanyId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Net profit: the ledger profit-or-loss statement for exactly the selected scope (never derived from sales and expenses).
  // Any refusal (permission, unmapped accounts, external period, error) leaves it unavailable.
  const [netProfit, setNetProfit] = useState<string | null>(null);
  const profitMinor = netProfit === null ? null : moneyToMinorUnits(netProfit);
  const profitTone: "profit" | "loss" | "zero" | null = profitMinor === null ? null : profitMinor > 0n ? "profit" : profitMinor < 0n ? "loss" : "zero";
  const profitFrom = scopeRange?.from;
  const profitTo = scopeRange?.to;
  const canViewProfit = can("accounting.view");
  useEffect(() => {
    setNetProfit(null);
    if (!canViewProfit || !selectedFiscalYearId || !profitFrom || !profitTo) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ fiscal_year_id: selectedFiscalYearId, start_date: profitFrom, end_date: profitTo });
    fetch(`/api/financial-statements/profit-or-loss?${params.toString()}`, { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401 && !controller.signal.aborted) onUnauthorized();
        if (!response.ok) return;
        const body = (await response.json()) as { statement?: string; profit_or_loss?: unknown };
        if (!controller.signal.aborted && body.statement === "profit_or_loss" && typeof body.profit_or_loss === "string" && moneyToMinorUnits(body.profit_or_loss) !== null) setNetProfit(body.profit_or_loss);
      })
      .catch(() => { /* stays unavailable */ });
    return () => controller.abort();
  }, [canViewProfit, selectedFiscalYearId, profitFrom, profitTo, company]); // eslint-disable-line react-hooks/exhaustive-deps

  // Recent bank transactions within the selected scope (read-only list the banking page already uses).
  type BankTx = { id: string; transaction_date: string; description: string | null; amount: string; currency_code?: string };
  const canViewBank = can("bank.view");
  const [transactions, setTransactions] = useState<{ status: "loading" | "ready" | "error"; rows: BankTx[] }>({ status: "loading", rows: [] });
  useEffect(() => {
    if (!canViewBank) return;
    const controller = new AbortController();
    setTransactions({ status: "loading", rows: [] });
    fetch("/api/bank-transactions", { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401) onUnauthorized();
        if (!response.ok) throw new Error(String(response.status));
        const payload = (await response.json()) as { transactions?: BankTx[] };
        if (!controller.signal.aborted) setTransactions({ status: "ready", rows: Array.isArray(payload.transactions) ? payload.transactions : [] });
      })
      .catch(() => { if (!controller.signal.aborted) setTransactions({ status: "error", rows: [] }); });
    return () => controller.abort();
  }, [canViewBank, company]); // eslint-disable-line react-hooks/exhaustive-deps
  const recentTransactions = transactions.rows
    .filter((tx) => !periodRange || (tx.transaction_date.slice(0, 10) >= periodRange.from && tx.transaction_date.slice(0, 10) <= periodRange.to))
    .sort((a, b) => (a.transaction_date < b.transaction_date ? 1 : a.transaction_date > b.transaction_date ? -1 : 0))
    .slice(0, 5);

  const metricAmount = (key: "amounts_to_collect" | "amounts_to_pay"): string | null | "hidden" => {
    const m = snapshot?.metrics[key];
    if (!m) return null;
    return m.state === "available" ? m.amount : "hidden";
  };
  const receivable = metricAmount("amounts_to_collect");
  const payable = metricAmount("amounts_to_pay");
  const netPosition = (() => {
    if (!receivable || !payable || receivable === "hidden" || payable === "hidden") return null;
    const r = moneyToMinorUnits(receivable); const p = moneyToMinorUnits(payable);
    return r === null || p === null ? null : formatMinorUnits(r - p);
  })();
  const amountText = (value: string | null | "hidden") =>
    value === "hidden" ? (isArabic ? "مقيّد" : "Restricted") : value === null ? unavailableText : renderKPIAmount(formatMoney(value));


  const chartView = () => {
    if (chart.status === "loading") return <p role="status" className="home__muted">{isArabic ? "جارٍ تحميل الأداء الشهري…" : "Loading monthly performance…"}</p>;
    if (chart.status !== "ready" || chart.points.length === 0) return <p className="home__muted">{unavailableText}</p>;
    const values = chart.points.flatMap((p) => [p.sales, p.expenses]).filter((v): v is string => v !== null).map(Number);
    if (values.length === 0) return <p className="home__muted" role={chart.points.some((p) => p.failed) ? "alert" : undefined}>{chart.points.every((p) => p.failed) ? (isArabic ? "تعذر تحميل الأداء الشهري." : "Could not load monthly performance.") : (isArabic ? "لا تتوفر بيانات مالية لهذه السنة." : "No financial data is available for this year.")}</p>;
    const peak = Math.max(...values, 1);
    // Round the axis up to a readable scale (1/2/2.5/5 x 10^n) with four equal gridline steps.
    const rawStep = peak / 4;
    const magnitude = 10 ** Math.floor(Math.log10(rawStep));
    const step = ([1, 2, 2.5, 5, 10].find((m) => m * magnitude >= rawStep) ?? 10) * magnitude;
    const max = step * 4;
    const axisTicks = [4, 3, 2, 1, 0].map((i) => ({ pct: (i / 4) * 100, text: new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(step * i) }));
    const monthName = (start: string) => new Intl.DateTimeFormat(isArabic ? "ar-u-ca-gregory-nu-latn" : "en-US", { month: isArabic ? "2-digit" : "short", timeZone: "UTC" }).format(new Date(`${start}T00:00:00Z`));
    return (
      <>
        <div className="home__chart-legend">
          <span><i className="home__chart-swatch home__chart-swatch--sales" />{isArabic ? "الإيرادات التشغيلية" : "Operational revenue"}</span>
          <span><i className="home__chart-swatch home__chart-swatch--expenses" />{isArabic ? "المصروفات التشغيلية" : "Operational expenses"}</span>
        </div>
        <div className="home__chart-frame">
        <div className="home__chart-axis" aria-hidden="true">
          <div className="home__chart-axis-scale">{axisTicks.map((t) => <span key={t.pct} style={{ bottom: `${t.pct}%` }}>{t.text}</span>)}</div>
        </div>
        <div className="home__chart-plot">
        <div className="home__chart-grid" aria-hidden="true">
          {axisTicks.map((t) => <i key={t.pct} style={{ bottom: `${t.pct}%` }} />)}
        </div>
        <div className="home__chart" role="img" aria-label={isArabic ? "الإيرادات والمصروفات الشهرية" : "Monthly revenue and expenses"} data-testid="home-monthly-chart">
          {chart.points.map((p) => (
            <div key={p.key} className="home__chart-col" title={p.failed ? `${monthName(p.start)} · ${isArabic ? "تعذر تحميل هذا الشهر" : "Could not load this month"}` : `${monthName(p.start)} · ${isArabic ? "الإيرادات" : "Revenue"}: ${p.sales === null ? unavailableText : formatMoney(p.sales)} · ${isArabic ? "المصروفات" : "Expenses"}: ${p.expenses === null ? unavailableText : formatMoney(p.expenses)}`}>
              <div className={`home__chart-bars${p.failed ? " is-failed" : ""}`}>
                <span className={`home__chart-bar home__chart-bar--sales${p.sales === null ? " is-missing" : ""}`} style={{ height: p.sales === null ? undefined : `${Math.max(0, (Number(p.sales) / max) * 100)}%` }} />
                <span className={`home__chart-bar home__chart-bar--expenses${p.expenses === null ? " is-missing" : ""}`} style={{ height: p.expenses === null ? undefined : `${Math.max(0, (Number(p.expenses) / max) * 100)}%` }} />
              </div>
              <span className="home__chart-month">{monthName(p.start)}</span>
            </div>
          ))}
        </div>
        </div>
        </div>
        {chart.points.some((p) => p.failed) && <p className="home__muted" role="status">{isArabic ? "تعذر تحميل بعض الأشهر (الأشرطة المخططة)." : "Some months could not be loaded (hatched bars)."}</p>}
        <p className="home__chart-max">{isArabic ? "أعلى قيمة" : "Peak"}: <bdi dir="ltr">{formatMoney(String(peak))}</bdi> {currency}</p>
      </>
    );
  };

  return (
    <section
      className="eqfal-home"
      dir={isArabic ? "rtl" : "ltr"}
      data-language={i18n.language}
      aria-labelledby="home-title"
    >
      <header className="home__hero">
        <div className="home__hero-main">
          <span className="home__hero-mark" aria-hidden="true"><i /><i /><i /></span>
          <div>
            <h1 id="home-title" className="home__title">{isArabic ? "نظرة عامة مالية" : "Financial overview"}</h1>
            <p className="home__subtitle">
              {isArabic ? `لمحة مالية مجمعة – ${monthYear}` : `Aggregate Financial Summary – ${monthYear}`}
              {periodRange && (
                <>
                  {" "}
                  <bdi dir="ltr" className="home__subtitle-range" data-testid="home-period-range">
                    ({formatDisplayDateLtr(periodRange.from, i18n.language)} – {formatDisplayDateLtr(periodRange.to, i18n.language)})
                  </bdi>
                </>
              )}
            </p>
          </div>
        </div>
        <div className="home__hero-side">
          <p className="home__date">{isArabic ? stripDirectionalMarks(fullDate) : fullDate}</p>
          {canViewSnapshot && <div className="home__hero-export"><ExportButtons language={i18n.language} document={exportDoc} /></div>}
        </div>
      </header>

      {canViewSnapshot && (
        <section className="home__kpi-section" aria-label={isArabic ? "المؤشرات المالية" : "Financial indicators"}>
          <div className="home__kpi-grid">
            {kpiMetrics.map((kpi) => {
              const value = renderKPIValue(kpi);
              const isProfit = kpi.key === "net_profit";
              const IconComponent = isProfit ? (profitTone === "loss" ? KpiIconTrendDown : profitTone === "zero" ? KpiIconFlat : kpi.icon) : kpi.icon;
              const open = kpiNavigation[kpi.key];
              const label = kpiLabelFor(kpi);
              const Card = open ? "button" : "div";
              const isUnavailable = value === unavailableText || value === (isArabic ? "مقيّد" : "Restricted");
              return (
                <Card
                  key={kpi.key}
                  className={`home__kpi-card ${kpi.colorClass}${isProfit && profitTone ? ` is-${profitTone}` : ""}${open ? " home__kpi-card--action" : ""}${isUnavailable ? " is-unavailable" : ""}`}
                  {...(open ? { type: "button" as const, onClick: open, "aria-label": `${label}: ${value}` } : {})}
                >
                  <div className="home__kpi-text">
                    <div className="home__kpi-label">{label}</div>
                    <div className="home__kpi-value">{isUnavailable ? value : renderKPIAmount(value)}</div>
                    {kpiScopeLabel(kpi.key) && <div className="home__kpi-scope">{kpiScopeLabel(kpi.key)}</div>}
                  </div>
                  <div className="home__kpi-icon"><IconComponent /></div>
                </Card>
              );
            })}
          </div>
        </section>
      )}

      <HomeShortcuts capabilities={capabilities} userId={userId} navigate={navigate} navigateToDestination={navigateToDiscovery} />

      <div className="home__row home__row--main">
        <AttentionSection isArabic={isArabic} navigateToDiscovery={navigateToDiscovery} onUnauthorized={onUnauthorized} />

        {canViewDocumentSummaries && (
          <section className="home__card home__performance" aria-labelledby="home-performance-title">
            <div className="home__card-head">
              <div>
                <h2 id="home-performance-title" className="home__card-title">{isArabic ? "الأداء المالي الشهري" : "Monthly Financial Performance"}</h2>
                <p className="home__card-subtitle">{isArabic ? `مؤشرات تشغيلية: إجمالي المستندات والفواتير المعتمدة شاملة الضريبة (${currency}) – ليست ربحاً محاسبياً` : `Operational indicators: approved document and invoice totals incl. VAT (${currency}) – not accounting profit`}</p>
              </div>
            </div>
            {chartView()}
          </section>
        )}

        {canViewClose && monthOnlySelected && !loading && !error && (
          <p className="home__month-note" role="status">
            {isArabic ? "لا يوجد سجل إقفال شهري لهذا الشهر بعد، لذا لا تتوفر بيانات الجاهزية له." : "No monthly close record exists for this month yet, so readiness data is not available."}
          </p>
        )}

        {canViewClose && !monthOnlySelected && (
          <section className="home__card home__readiness-card" aria-labelledby="home-readiness-title">
            <div className="home__card-head">
              <div>
                <h2 id="home-readiness-title" className="home__card-title">{allYearPeriod ? (isArabic ? "جاهزية الإقفال الشهري – السنة كاملة" : "Monthly Close Readiness – Full Year") : (isArabic ? "جاهزية إقفال الفترة الشهرية" : "Monthly Close Readiness")}</h2>
                <p className="home__card-subtitle">
                  {allYearPeriod
                    ? (isArabic ? `المجالات الخالية من معوقات الإقفال، مجمّعة عبر أشهر ${monthYear} (ليست إقفال السنة المالية)` : `Close areas with no blockers, aggregated across the months of ${monthYear} (not the fiscal-year close)`)
                    : (isArabic ? `المجالات الخالية من معوقات الإقفال لشهر ${monthYear}` : `Close areas with no blockers for ${monthYear}`)}
                </p>
              </div>
            </div>
            {loading && <p role="status" className="home__muted">{isArabic ? "جارٍ التحميل…" : "Loading…"}</p>}
            {error && (
              <div className="home__error">
                <p>{isArabic ? "غير قادر على تحميل البيانات" : "Unable to load data"}</p>
                <button onClick={load} className="home__retry-button">{isArabic ? "حاول مجدداً" : "Try Again"}</button>
              </div>
            )}
            {!loading && !error && selected && (
              <>
                <div className="home__readiness-top">
                  <div className="home__ring-container">
                    {ring()}
                    <div className="home__ring-subtitle" data-testid="home-ring-subtitle">{readyPercentage === null
                      ? (isArabic ? "النسبة غير متاحة: توجد مجالات خارج صلاحيتك" : "Percentage unavailable: some areas are outside your access")
                      : (isArabic ? `${readyAreas} من ${visibleAreas.length} مجالات بلا معوقات` : `${readyAreas} of ${visibleAreas.length} areas with no blockers`)}</div>
                  </div>
                  <ul className="home__readiness-legend">
                    <li><i className="home__legend-dot home__legend-complete" /><span>{isArabic ? "مكتمل" : "Complete"}</span><b>{readyAreas}</b></li>
                    <li><i className="home__legend-dot home__legend-critical" /><span>{isArabic ? "معوق للإقفال" : "Blocking close"}</span><b>{blockingAreas.length}</b></li>
                    {(restrictedAreas > 0 || selected?.has_hidden_blockers) && (
                      <li><i className="home__legend-dot home__legend-restricted" /><span>{isArabic ? "مقيّد" : "Restricted"}</span><b>{restrictedAreas}</b></li>
                    )}
                  </ul>
                </div>
                {blockingAreas.length > 0 && (
                  <table className="home__blockers-table">
                    <caption className="eqfal-home__sr-only">{isArabic ? "معوقات الإقفال حسب المجال" : "Close blockers by area"}</caption>
                    <tbody>
                      {blockingAreas.map((item) => (
                        <tr key={item.key} className="is-critical">
                          <th scope="row"><i className="home__legend-dot home__legend-critical" />{isArabic ? item.labelAr : item.labelEn}</th>
                          <td>{item.count}</td>
                          <td>{item.canOpen && <button type="button" className="home__link-button" onClick={item.navigate}>{isArabic ? "معالجة" : "Handle"}</button>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <div className={`home__readiness-footer${periodReady && !periodClosed ? " is-ready" : ""}${!periodClosed && !periodReady && !periodExternal ? " has-blockers" : ""}`}>
                  <span className={periodClosed || periodExternal ? "home__neutral-text" : periodReady ? "home__ok-text" : "home__warning-text"}>
                    {periodClosed
                      ? (isArabic ? "الفترة مقفلة" : "Period closed")
                      : periodExternal
                        ? (isArabic ? "هذه الفترة تُدار خارج إقفال ولا يمكن إقفالها هنا" : "This period is maintained outside EQFAL and cannot be closed here")
                        : periodReady
                          ? (isArabic ? "الفترة جاهزة للإقفال" : "Ready to close")
                          : totalBlockers > 0
                            ? (isArabic
                              ? `الإقفال غير متاح – يوجد ${totalBlockers} ${totalBlockers === 1 ? "معوقة" : "معوقات"}`
                              : `Close unavailable – ${totalBlockers} ${totalBlockers === 1 ? "blocker" : "blockers"}`)
                            : (isArabic ? "الإقفال غير متاح – توجد معوقات في مجالات لا تملك صلاحية عرضها" : "Close unavailable – blockers exist in areas you cannot view")}
                  </span>
                  <button type="button" onClick={() => navigate("monthlyClose")} className="home__link-button">
                    {isArabic ? "عرض تفاصيل الإقفال" : "View close details"}
                  </button>
                </div>
              </>
            )}
          </section>
        )}
      </div>

      <div className="home__row home__row--secondary">
        {canViewBank && (
          <section className="home__card home__transactions" aria-labelledby="home-transactions-title">
            <div className="home__card-head">
              <h2 id="home-transactions-title" className="home__card-title">{isArabic ? "آخر الحركات" : "Recent Transactions"}</h2>
              <button type="button" className="home__link-button" onClick={() => navigateToDiscovery("banks", { section: "transactions", ...(periodRange ?? {}) })}>
                {isArabic ? "عرض جميع الحركات" : "View all transactions"}
              </button>
            </div>
            {transactions.status === "loading" && <p role="status" className="home__muted">{isArabic ? "جارٍ التحميل…" : "Loading…"}</p>}
            {transactions.status === "error" && <p role="alert" className="home__muted">{isArabic ? "تعذر تحميل الحركات البنكية." : "Could not load bank transactions."}</p>}
            {transactions.status === "ready" && recentTransactions.length === 0 && <p className="home__muted">{isArabic ? "لا توجد حركات بنكية في الفترة المحددة." : "No bank transactions in the selected period."}</p>}
            {transactions.status === "ready" && recentTransactions.length > 0 && (
              <table className="home__tx-table">
                <thead>
                  <tr>
                    <th>{isArabic ? "التاريخ" : "Date"}</th>
                    <th>{isArabic ? "البيان" : "Description"}</th>
                    <th>{isArabic ? "النوع" : "Type"}</th>
                    <th>{isArabic ? "المبلغ" : "Amount"}</th>
                  </tr>
                </thead>
                <tbody>
                  {recentTransactions.map((tx) => {
                    const negative = tx.amount.trim().startsWith("-");
                    return (
                      <tr key={tx.id}>
                        <td><bdi dir="ltr">{formatDisplayDateLtr(tx.transaction_date.slice(0, 10), i18n.language)}</bdi></td>
                        <td dir="auto">{tx.description || "—"}</td>
                        <td><span className={`home__tx-type ${negative ? "is-out" : "is-in"}`}>{negative ? (isArabic ? "صرف" : "Payment") : (isArabic ? "تحصيل" : "Receipt")}</span></td>
                        <td className="home__num"><bdi dir="ltr">{formatMoney(tx.amount.replace(/^-/, ""))}{tx.currency_code ? ` ${tx.currency_code}` : ""}</bdi></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>
        )}

        {can("obligation.view") && canViewSnapshot && (
          <section className="home__card home__balances" aria-labelledby="home-balances-title">
            <div className="home__card-head">
              <div>
                <h2 id="home-balances-title" className="home__card-title">{isArabic ? "ملخص الذمم" : "Balances Summary"}</h2>
                <p className="home__card-subtitle">{isArabic ? "الأرصدة القائمة لجميع الفترات" : "Outstanding across all periods"}</p>
              </div>
              <button type="button" className="home__link-button" onClick={() => navigateToDiscovery("obligations", { obligationsView: "aging", agingSide: "receivables" })}>
                {isArabic ? "تقرير الأعمار" : "Aging report"}
              </button>
            </div>
            <ul className="home__balances-list">
              <li className="is-in"><span>{isArabic ? "العملاء" : "Customers"}</span><b>{snapshot ? amountText(receivable) : unavailableText}</b></li>
              <li className="is-out"><span>{isArabic ? "الموردون" : "Suppliers"}</span><b>{snapshot ? amountText(payable) : unavailableText}</b></li>
              <li className={`is-net${netPosition !== null && netPosition.startsWith("-") ? " is-negative" : ""}`}><span>{isArabic ? "صافي الذمم" : "Net position"}</span><b><bdi>{netPosition === null ? unavailableText : renderKPIAmount(netPosition)}</bdi></b></li>
            </ul>
          </section>
        )}
      </div>

      <footer className="home__footer">
        <span>
          {isArabic
            ? `آخر تحديث: ${stripDirectionalMarks(formatDisplayDate(operationalToday(today), i18n.language))}`
            : `Last updated: ${stripDirectionalMarks(formatDisplayDate(operationalToday(today), i18n.language))}`}
        </span>
      </footer>
    </section>
  );
}
