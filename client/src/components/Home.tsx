import { ExportButtons } from "./ExportButtons";
import { useActiveCompanyName } from "../context/CompanyContext";
import { generatedStamp, managementSummaryExport, sumDecimals, type ManagementMetric } from "../export/reportExport";
import { useEffect, useRef, useState } from "react";
import "@fontsource/readex-pro";
import "./HomeApproved.css";
import { useTranslation } from "react-i18next";
import { formatDisplayDate, formatDisplayDateLtr } from "../date-format";
import { isMonthOnlyPeriodId, MONTH_PERIOD_PREFIX, useDateContext } from "../context/DateContext";
import { formatMoney, sumMoney } from '../money-format';
import { describeAlertItem, fetchAlertItems, isActionable, useHomeAlerts, visibleHomeAlerts, type HomeAlert, type HomeAlertItem } from "./homeAlerts";

// Figma Home KPI and status icons (presentation only).
const svgProps = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
const KpiIconCard = () => (<svg {...svgProps}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18M7 15h4" /></svg>);
const KpiIconPeople = () => (<svg {...svgProps}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6" /></svg>);
const KpiIconBook = () => (<svg {...svgProps}><path d="M5 4h11a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2z" /><path d="M5 18a2 2 0 0 1 2-2h11" /></svg>);
const KpiIconArrowIn = () => (<svg {...svgProps}><path d="M17 7 7 17M7 9v8h8" /></svg>);
const KpiIconArrowOut = () => (<svg {...svgProps}><path d="M7 17 17 7M9 7h8v8" /></svg>);
const KpiIconTrend = () => (<svg {...svgProps}><path d="m3 17 6-6 4 4 8-8" /><path d="M15 7h6v6" /></svg>);
const IconFile = () => (<svg {...svgProps} width={16} height={16}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></svg>);
const IconCheckCircle = () => (<svg {...svgProps} width={18} height={18}><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.5 2.5L16 9.5" /></svg>);
const IconRing = () => (<svg {...svgProps} width={18} height={18}><circle cx="12" cy="12" r="8.5" /></svg>);

type HomePage =
  | "fiscalYears"
  | "monthlyClose"
  | "vat"
  | "documents"
  | "banks"
  | "partners"
  | "obligations"
  | "accounting"
  | "sales"
  | "purchases"
  | "assets"
  | "openingBalances"
  | "periodicAdjustments"
  | "sales"
  | "purchases";

type DiscoveryPage =
  | "monthlyPayroll"
  | "corrections"
  | "monthlyClose"
  | "documents"
  | "banks"
  | "obligations"
  | "vat"
  | "accounting"
  | "assets"
  | "openingBalances"
  | "periodicAdjustments"
  | "sales"
  | "purchases";

type Period = {
  id: string;
  fiscal_year_id: string;
  period_start: string;
  period_end: string;
  status: "open" | "closed";
  ready: boolean;
  disclosed_total: number;
  has_hidden_blockers: boolean;
  blockers: {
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
  payroll_pending_approval: { ar: "مسودات رواتب بانتظار الاعتماد", en: "Payroll drafts awaiting approval" },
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
                <span className="home__attention-count">{alert.count}</span>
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
    <section id="home-attention" className="home__attention" aria-labelledby="home-attention-title">
      <h2 id="home-attention-title" className="home__section-title">{isArabic ? "بانتظارك" : "Needs Your Attention"}</h2>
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
}: Props) {
  const { i18n } = useTranslation();
  const isArabic = i18n.language.startsWith("ar");
  const { selectedPeriodId, periodMode, selectedFiscalYearId, availableFiscalYears = [], availablePeriodsForSelectedYear = [] } = useDateContext();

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
      labelAr: "الإيرادات",
      labelEn: "Revenue",
      icon: KpiIconArrowIn,
      colorClass: "kpi-gray-light",
    },
    {
      key: "current_month_purchases_expenses",
      labelAr: "المصروفات",
      labelEn: "Expenses",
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
  const snapshotRequest = useRef(0);
  const loadSnapshot = async () => {
    if (!canViewSnapshot) return;
    const requestId = ++snapshotRequest.current;
    setSnapshot(null);
    try {
      // Period is resolved server-side within the active company; "all" mode scopes to the fiscal year.
      const params = new URLSearchParams();
      if (periodMode === "all" && selectedFiscalYearId) params.set("fiscal_year_id", selectedFiscalYearId);
      else if (periodMode === "specific" && isMonthOnlyPeriodId(selectedPeriodId)) {
        // Month without a monthly-close record: scope the read-only snapshot by calendar month of the fiscal year.
        params.set("month", selectedPeriodId.slice(MONTH_PERIOD_PREFIX.length));
        if (selectedFiscalYearId) params.set("fiscal_year_id", selectedFiscalYearId);
      } else if (periodMode === "specific" && selectedPeriodId) params.set("period_id", selectedPeriodId);
      const query = params.toString();
      const response = await fetch(`/api/manager-financial-snapshot${query ? `?${query}` : ""}`, {
        credentials: "same-origin",
      });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) throw new Error(String(response.status));
      const payload = (await response.json()) as Partial<FinancialSnapshot>;
      if (!payload.metrics) throw new Error("Invalid snapshot");
      if (requestId !== snapshotRequest.current) return;
      setSnapshot(payload as FinancialSnapshot);
    } catch {
      // Snapshot load error - will display unavailable values in KPI cards
    }
  };

  useEffect(() => {
    if (canViewSnapshot) void loadSnapshot();
  }, [canViewSnapshot, periodMode, selectedPeriodId, selectedFiscalYearId]);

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
            blockers: {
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
          { ...yearPeriods[0], blockers: { documents: 0, obligations: 0, bank_transactions: 0, vat: 0, ledger: 0, assets: 0, opening_balances: 0, periodic_adjustments: 0 }, disclosed_total: 0 },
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

  const readyAreas = blockerAreas.filter((item) => item.count === 0).length;
  const totalBlockers = blockerAreas.reduce((sum, item) => sum + item.count, 0);
  const readyPercentage = Math.round((readyAreas / blockerAreas.length) * 100);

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
    ? new Intl.DateTimeFormat("ar-u-ca-gregory", { weekday: "long" }).format(today)
    : new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(today);
  const fullDate = isArabic
    ? `${dayName}، ${new Intl.DateTimeFormat("ar-u-ca-gregory", { day: "numeric", month: "long", year: "numeric" }).format(today)}`
    : `${dayName}, ${new Intl.DateTimeFormat("en-US", { day: "numeric", month: "long", year: "numeric" }).format(today)}`;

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
    if (key === "current_month_sales" || key === "current_month_purchases_expenses") return monthYear;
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

  const renderKPIAmount = (kpi: typeof kpiMetrics[0], value: string) => {
    if (kpi.key === "net_profit" && value === (isArabic ? "غير متاح" : "Unavailable")) {
      return value;
    }
    if (kpi.key === "net_profit") {
      return value;
    }
    return `${value} ${isArabic ? "ر.س" : "SAR"}`;
  };

  const ring = () => {
    const radius = 82;
    const circumference = 2 * Math.PI * radius;
    const filled = (readyPercentage / 100) * circumference;
    return (
      <svg
        className="home__ring"
        viewBox="0 0 210 210"
        role="img"
        aria-label={`${readyAreas}/${blockerAreas.length}`}
      >
        <circle cx="105" cy="105" r={radius} fill="none" stroke="#e4e8ec" strokeWidth="22" />
        <circle
          cx="105"
          cy="105"
          r={radius}
          fill="none"
          stroke="#16b88f"
          strokeWidth="22"
          strokeDasharray={`${filled} ${circumference}`}
          transform="rotate(-90 105 105)"
        />
        <text x="105" y="106" textAnchor="middle" dominantBaseline="middle" className="home__ring-text">
          {readyPercentage}%
        </text>
      </svg>
    );
  };

  return (
    <section
      className="eqfal-home"
      dir={isArabic ? "rtl" : "ltr"}
      data-language={i18n.language}
      aria-labelledby="home-title"
    >
      {/* Page Header */}
      <header className="home__header">
        <h1 id="home-title" className="home__title">
          {isArabic ? "نظرة عامة مالية" : "Financial overview"}
        </h1>
        <div className="home__header-row">
          <p className="home__date">
            {isArabic ? stripDirectionalMarks(fullDate) : fullDate}
          </p>
          <p className="home__greeting">
            {isArabic
              ? "مرحباً. إليك أهم ما يتطلب اهتمامك اليوم"
              : "Hello. Here is what needs your attention today"}
          </p>
        </div>
        <p className="home__subtitle">
          {isArabic
            ? `لمحة مالية مجمعة – ${monthYear}`
            : `Aggregate Financial Summary – ${monthYear}`}
          {periodRange && (
            <>
              {" "}
              <bdi dir="ltr" className="home__subtitle-range" data-testid="home-period-range">
                ({formatDisplayDateLtr(periodRange.from, i18n.language)} – {formatDisplayDateLtr(periodRange.to, i18n.language)})
              </bdi>
            </>
          )}
        </p>
      </header>

      {/* KPI Section - Always Visible */}
      {canViewSnapshot && (
        <section className="home__kpi-section">
          <ExportButtons language={i18n.language} document={exportDoc} />
          <div className="home__kpi-grid">
            {kpiMetrics.map((kpi) => {
              const value = renderKPIValue(kpi);
              const IconComponent = kpi.icon;
              const open = kpiNavigation[kpi.key];
              const label = isArabic ? kpi.labelAr : kpi.labelEn;
              const Card = open ? "button" : "div";
              return (
                <Card
                  key={kpi.key}
                  className={`home__kpi-card ${kpi.colorClass}${open ? " home__kpi-card--action" : ""}`}
                  {...(open ? { type: "button" as const, onClick: open, "aria-label": `${label}: ${value}` } : {})}
                >
                  <div className="home__kpi-text">
                    <div className="home__kpi-label">
                      {isArabic ? kpi.labelAr : kpi.labelEn}
                    </div>
                    <div className="home__kpi-value">
                      {renderKPIAmount(kpi, value)}
                    </div>
                    {kpiScopeLabel(kpi.key) && (
                      <div className="home__kpi-scope">{kpiScopeLabel(kpi.key)}</div>
                    )}
                  </div>
                  <div className="home__kpi-icon">
                    <IconComponent />
                  </div>
                </Card>
              );
            })}
          </div>
        </section>
      )}

      <AttentionSection isArabic={isArabic} navigateToDiscovery={navigateToDiscovery} onUnauthorized={onUnauthorized} />

      {canViewClose && !loading && !error && monthOnlySelected && (
        <p className="home__month-note" role="status">
          {isArabic
            ? "لا يوجد سجل إقفال شهري لهذا الشهر بعد، لذا لا تتوفر بيانات الجاهزية له."
            : "No monthly close record exists for this month yet, so readiness data is not available."}
        </p>
      )}

      {/* Tasks Table - BEFORE Readiness */}
      {canViewClose && !loading && !error && selected && (
        <section className="home__tasks-section">
          <div className="home__tasks-card">
            <div className="home__tasks-header-content">
              <h2 className="home__section-title">
                {isArabic ? "المهام التي تتطلب متابعة" : "Tasks Requiring Follow-up"}
              </h2>
              <p className="home__tasks-subtitle">
                {isArabic ? `${blockerAreas.filter(a => a.count > 0).length} مجالات تتطلب معالجة` : `${blockerAreas.filter(a => a.count > 0).length} areas requiring attention`}
              </p>
            </div>
            <div className="eqfal-home__table-wrap">
              <table className="eqfal-home__table">
                <thead>
                  <tr>
                    <th>{isArabic ? "التصنيف" : "Classification"}</th>
                    <th>{isArabic ? "العنصر" : "Item"}</th>
                    <th>{isArabic ? "العدد" : "Count"}</th>
                    <th>{isArabic ? "المبلغ" : "Amount"}</th>
                    <th>{isArabic ? "المسؤول" : "Responsible"}</th>
                    <th>{isArabic ? "الحالة" : "Status"}</th>
                    <th>{isArabic ? "الأولوية" : "Priority"}</th>
                    <th>
                      <span className="eqfal-home__sr-only">
                        {isArabic ? "الإجراء" : "Action"}
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {blockerAreas.map((item) => (
                    item.count > 0 && (
                      <tr key={item.key} className={item.count >= 3 ? "home__table-row-critical" : ""}>
                        <td>
                          <span className="home__task-category">
                            <IconFile />
                            {isArabic ? item.labelAr : item.labelEn}
                          </span>
                        </td>
                        <td data-empty="true">—</td>
                        <td>{item.count}</td>
                        <td data-empty="true">—</td>
                        <td data-empty="true">—</td>
                        <td>
                          <span className={`home__status-badge ${item.count >= 3 ? "critical" : item.count >= 1 ? "warning" : "neutral"}`}>
                            {item.count >= 3 ? (isArabic ? "حرج" : "Critical") : item.count >= 1 ? (isArabic ? "تحذير" : "Warning") : (isArabic ? "محايد" : "Neutral")}
                          </span>
                        </td>
                        <td data-empty="true">—</td>
                        <td style={{ textAlign: isArabic ? "right" : "left" }}>
                          {item.canOpen && (
                            <button
                              type="button"
                              className="home__action-button"
                              onClick={item.navigate}
                            >
                              {isArabic ? "معالجة" : "Handle"}
                            </button>
                          )}
                        </td>
                      </tr>
                    )
                  ))}
                  {blockerAreas.filter(a => a.count > 0).length > 0 && (
                    <tr className="home__table-totals">
                      <td colSpan={2}><strong>{isArabic ? "الإجمالي" : "Total"}</strong></td>
                      <td><strong>{totalBlockers}</strong></td>
                      <td>—</td>
                      <td colSpan={4}></td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* Closing Readiness Card */}
      {canViewClose && !loading && !error && selected && (
        <section className="home__readiness-section">
          <div className="home__readiness-card">
            <div className="home__readiness-header">
              <div className="home__readiness-header-content">
                <h2 className="home__section-title">
                  {isArabic ? "جاهزية إقفال الفترة الشهرية" : "Monthly Close Readiness"}
                </h2>
                <p className="home__readiness-subtitle">
                  {isArabic
                    ? `مستوى اكتمال مجالات الإقفال ${allYearPeriod ? "لـ" : "لشهر"} ${monthYear}`
                    : `Completion of close areas for ${monthYear}`}
                </p>
              </div>
              <div className="home__readiness-actions">
                <span className="home__readiness-updated">
                  {isArabic
                    ? `آخر تحديث: ${stripDirectionalMarks(formatDisplayDate(today.toISOString().split('T')[0], i18n.language))}`
                    : `Last updated: ${formatDisplayDate(today.toISOString().split('T')[0], i18n.language)}`}
                </span>
                <button
                  onClick={() => navigate("monthlyClose")}
                  className="home__readiness-button"
                >
                  {isArabic ? "عرض معوقات الإقفال" : "View Close Blockers"}
                </button>
              </div>
            </div>

            {totalBlockers > 0 && (
              <div className="home__warning-banner">
                <span>
                  {isArabic
                    ? `الإقفال غير متاح – يوجد ${totalBlockers} ${totalBlockers === 1 ? "معوقة" : "معوقات"}`
                    : `Close unavailable – ${totalBlockers} ${totalBlockers === 1 ? "blocker" : "blockers"}`}
                </span>
                <span className="home__warning-dot" aria-hidden="true"></span>
              </div>
            )}

            <div className="home__readiness-grid">
              {/* Ring Chart */}
              <div className="home__ring-container">
                {ring()}
                <div className="home__ring-caption">
                  <div className="home__ring-title">
                    {isArabic ? "نسبة الإنجاز الكلية" : "Overall Progress"}
                  </div>
                  <div className="home__ring-subtitle">
                    {isArabic
                      ? `${readyAreas} من ${blockerAreas.length} مجالات مكتملة`
                      : `${readyAreas} of ${blockerAreas.length} areas completed`}
                  </div>
                </div>
              </div>

              {/* Steps List */}
              <div className="home__steps-list">
                {blockerAreas.map((item) => (
                  <div
                    key={item.key}
                    className={`home__step ${item.count === 0 ? "completed" : item.count >= 3 ? "critical" : "warning"}`}
                  >
                    <span className="home__step-icon">
                      {item.count === 0 ? <IconCheckCircle /> : <IconRing />}
                    </span>
                    <span className="home__step-label">
                      {isArabic ? item.labelAr : item.labelEn}
                    </span>
                    <span className="home__step-status">
                      {item.count === 0
                        ? (isArabic ? "مكتملة" : "Complete")
                        : item.count >= 3
                          ? (isArabic ? "معوق للإقفال" : "Blocking close")
                          : (isArabic ? "قيد التنفيذ" : "In progress")}
                    </span>
                    <span className="home__step-count">
                      {item.count > 0
                        ? (isArabic ? `${item.count} عناصر مفتوحة` : `${item.count} open items`)
                        : "—"}
                    </span>
                    <span className="home__step-action">
                      {item.canOpen && (
                        <button type="button" className="home__step-link" onClick={item.navigate}>
                          {item.count === 0 ? (isArabic ? "عرض" : "View") : (isArabic ? "متابعة" : "Follow up")}
                        </button>
                      )}
                    </span>
                  </div>
                ))}
              </div>

              {/* Legend Panel */}
              <div className="home__readiness-legend">
                <div className="home__legend-item">
                  <div className="home__legend-dot home__legend-complete"></div>
                  <span>{isArabic ? "مكتمل" : "Complete"}</span>
                </div>
                <div className="home__legend-item">
                  <div className="home__legend-dot home__legend-warning"></div>
                  <span>{isArabic ? "يحتاج إجراء" : "Needs Action"}</span>
                </div>
                <div className="home__legend-item">
                  <div className="home__legend-dot home__legend-critical"></div>
                  <span>{isArabic ? "معوق للإقفال" : "Blocking close"}</span>
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Error State */}
      {canViewClose && error && (
        <div className="home__error">
          <p>{isArabic ? "غير قادر على تحميل البيانات" : "Unable to load data"}</p>
          <button onClick={load} className="home__retry-button">
            {isArabic ? "حاول مجدداً" : "Try Again"}
          </button>
        </div>
      )}

      {/* Last Update Footer */}
      <footer className="home__footer">
        <div className="home__footer-content">
          <span>
            {isArabic
              ? `آخر تحديث: ${stripDirectionalMarks(formatDisplayDate(today.toISOString().split('T')[0], i18n.language))}`
              : `Last updated: ${stripDirectionalMarks(formatDisplayDate(today.toISOString().split('T')[0], i18n.language))}`}
          </span>
        </div>
      </footer>
    </section>
  );
}
