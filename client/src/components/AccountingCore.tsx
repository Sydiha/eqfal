import { ListPager, PageNumbers, usePagedRows } from './listPaging';
import { apiFieldErrors, dateRangeErrors, focusFirstInvalid, type FieldErrors } from "../forms/apiFieldErrors";
import { FieldError, fieldA11y } from "./FieldError";
import { localizeJournalDescription, sourceTypeLabel } from "../labels/generatedText";
import { formatMoney, sumMoney } from "../money-format";
import { ApiError, apiErrorMessage, parseApiError, toApiError } from "../api/apiError";
import { BankJournalUncertainties } from "./BankJournalUncertainties";
import { DeleteRecordAction } from "./DeleteRecordAction";
import { ReverseJournalAction } from "./ReverseJournalAction";
import { CORRECTABLE_SOURCES, CorrectPostedSource } from "./CorrectPostedSource";
import { JournalLineBankLink, useJournalBankRows } from "./JournalLineBankLink";
import { FormEvent, Fragment, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExportButtons } from "./ExportButtons";
import { AccountImportDialog } from "./AccountImportDialog";
import { useActiveCompanyName } from "../context/CompanyContext";
import { useFinancialScope } from "../context/financialScope";
import { reportRequest, resolveReportScope, type ProfitBasis, type ReportKind } from "./accounting-report-scope";
import { externalPeriodNotice, isExternalPeriodError, type ExternalPeriodNotice } from "./report-external-period";
import { generalLedgerExport, generatedStamp, preCutoverLines, showsVatNote, statementExport, statementRowLabel, trialBalanceExport, type PreCutover, type StatementKind } from "../export/reportExport";
import { FirstCashFlowClassification, type ClassifiableAccount } from "./FirstCashFlowClassification";
import "./AccountingApproved.css";
import "./AccountEdit.css";
import "./AccountingTabs.css";
import {
  PageHeader,
  StatusBadge,
  WorkspaceState,
  WorkspaceToolbar,
} from "./SharedUI";
import {
  AccountResponse,
  JournalLineEditor,
  JournalLineResponse,
  JournalResponse,
  journalLineToEditor,
  localizedAccountName,
  normalizeFinancialAmount,
  serializeJournalLines,
} from "./accounting-contracts";
import {
  clearQueryParameters,
  readQueryParameter,
  writeQueryParameters,
} from "../navigation/queryState";
import { destinationsFor } from "../navigation/pageDestinations";
import { DateInput } from './DateInput';

type Account = AccountResponse;
type Year = { id: string; name: string; start_date: string; end_date: string; status?: string };
type Journal = JournalResponse;
type Line = JournalLineEditor;
type TrialRow = Account & {
  account_id?: string;
  debit_movement: string;
  credit_movement: string;
  debit_balance: string;
  credit_balance: string;
};
// Sums server-provided decimal strings in integer cents so report totals never drift.
const sumAmounts = (values: string[]) => sumMoney(values);
type LedgerRow = {
  accounting_date: string;
  journal_id: string;
  reference: string | null;
  description: string;
  debit: string;
  credit: string;
  running_balance: string;
  line_id?: string;
};
type StatementSection = {
  category: string;
  accounts: Array<{ account_id: string; code: string; name: string; name_ar?: string | null; name_en?: string | null; amount: string; kind?: string; imported_amount?: string; native_amount?: string }>;
  total: string;
  imported_total?: string;
  native_total?: string;
  pre_cutover_total?: string;
  pre_cutover_lines?: Array<{ label: string; amount: string }>;
};
type StatementReport = { statement: "financial_position" | "profit_or_loss" | "changes_in_equity" | "cash_flow"; pre_cutover?: PreCutover; fx_effect?: string; pre_cutover_equity?: { movements_by_type: Record<string, string> }; profit_or_loss_split?: { imported: string; native: string }; sections?: StatementSection[]; equity_accounts?: StatementSection["accounts"]; profit_or_loss?: string; opening_equity?: string; direct_equity_movements?: string; current_period_earnings?: string; prior_period_adjustments?: string; restated_opening_equity?: string; closing_equity?: string; operating_cash_flow?: string; investing_cash_flow?: string; financing_cash_flow?: string; net_change_in_cash_and_cash_equivalents?: string; opening_cash_and_cash_equivalents?: string; closing_cash_and_cash_equivalents?: string; total_assets?: string; total_liabilities?: string; total_equity?: string; accounting_equation?: { assets: string; liabilities_and_equity: string; difference: string; balanced: boolean }; reconciliation?: { expected: string; actual: string; difference: string; balanced: boolean } };
type CashFlowBlockerView = { journal_id: string; accounting_date: string; reference: string | null; reason: "unmapped" | "ambiguous"; accounts: Array<{ account_id: string; code: string; name: string; name_ar: string | null; name_en: string | null }> };
type OperationalSource = {
  source_type: string;
  source_id: string;
  accounting_date: string;
  amount: string;
  description: string;
  reference: string | null;
  context?: Record<string, unknown>;
};
type Tab = "accounts" | "journals" | "sources" | "trial" | "ledger" | "financialPosition" | "profitOrLoss" | "changesInEquity" | "cashFlow";
type AccountTypeFilter = "" | Account["account_type"];
type AccountStatusFilter = "" | "active" | "inactive";
type AccountDraft = { accountId: string; code: string; name_ar: string; name_en: string; account_type: Account["account_type"]; parent_account_id: string; is_active: boolean };
// Mirrors the server guard: code/parent lock once an account is used; type also locks with children or statement mapping.
const accountLocks = (a: Account) => {
  const used = a.is_used === true;
  const mapped = (a.statement_category ?? "unmapped") !== "unmapped" || (a.cash_role ?? "non_cash") !== "non_cash" || (a.cash_flow_category ?? "unmapped") !== "unmapped";
  return { code: used, parent: used, type: used || a.has_children === true || mapped, typeUsed: used };
};
type AccountPanelMode = "auto" | "add" | { accountId: string };
const accountTypes = ["asset", "liability", "equity", "revenue", "expense"] as const;
const ACCOUNT_PAGE_SIZE = 5;
type JournalFilters = {
  search: string;
  status: "" | "draft" | "posted";
  entryType: "" | "standard" | "opening_balance";
  from: string;
  to: string;
};
type SourceFilters = {
  search: string;
  type: string;
  from: string;
  to: string;
  amountMin: string;
  amountMax: string;
};
const accountingDestinations = destinationsFor('accounting');
const tabs: readonly Tab[] = accountingDestinations.map(destination => destination.query!.accountingTab as Tab);
const journalFilterParameters = [
  "journalSearch",
  "journalStatus",
  "journalEntryType",
  "journalFrom",
  "journalTo",
] as const;
const sourceFilterParameters = [
  "sourceSearch",
  "sourceType",
  "sourceFrom",
  "sourceTo",
  "sourceAmountMin",
  "sourceAmountMax",
] as const;
const validDate = (value: string | null) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) &&
    parsed.toISOString().slice(0, 10) === value
    ? value
    : "";
};
const validNumber = (value: string | null) =>
  value !== null && value.trim() !== "" && Number.isFinite(Number(value))
    ? value
    : "";
const readTab = () =>
  readQueryParameter("accountingTab", { allowedValues: tabs }) as Tab | null;
const readJournalFilters = (): JournalFilters => ({
  search: readQueryParameter("journalSearch") ?? "",
  status: (readQueryParameter("journalStatus", {
    allowedValues: ["draft", "posted"],
  }) ?? "") as JournalFilters["status"],
  entryType: (readQueryParameter("journalEntryType", {
    allowedValues: ["standard", "opening_balance"],
  }) ?? "") as JournalFilters["entryType"],
  from: validDate(readQueryParameter("journalFrom")),
  to: validDate(readQueryParameter("journalTo")),
});
const readSourceFilters = (): SourceFilters => ({
  search: readQueryParameter("sourceSearch") ?? "",
  type: readQueryParameter("sourceType") ?? "",
  from: validDate(readQueryParameter("sourceFrom")),
  to: validDate(readQueryParameter("sourceTo")),
  amountMin: validNumber(readQueryParameter("sourceAmountMin")),
  amountMax: validNumber(readQueryParameter("sourceAmountMax")),
});
interface Props {
  canView: boolean;
  canCreateChart: boolean;
  canEditChart: boolean;
  canCreateJournal: boolean;
  canEditJournal: boolean;
  canPost: boolean;
  canDeleteJournal?: boolean;
  /** May approve the first cash flow activity of an account that a closed year uses (owner policy 6). */
  canCloseYear?: boolean;
  canReverseJournal?: boolean;
  onUnauthorized: () => void;
  accountsFooter?: ReactNode;
}
const VAT_RECOGNITION_ERROR =
  "لا يمكن ترحيل القيد. ضريبة القيمة المضافة المعتمدة للمستند لم يتم إثباتها بشكل صحيح في القيد. / The journal cannot be posted. The reviewed VAT is not correctly recognized in the journal.";
async function api(
  url: string,
  options: RequestInit,
  onUnauthorized: () => void,
) {
  let response: Response;
  try {
    response = await fetch(url, { credentials: "same-origin", ...options });
  } catch (reason) {
    throw toApiError(reason);
  }
  if (response.status === 401) onUnauthorized();
  if (!response.ok) throw await parseApiError(response);
  return response;
}
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
/** Sends the revision the user last loaded so the server can reject an edit made over someone else's newer change. */
const withRevision = (init: RequestInit, version: number | undefined): RequestInit =>
  version === undefined
    ? init
    : { ...init, headers: { ...(init.headers as Record<string, string>), "if-match": String(version) } };
const emptyLine = (): Line => ({
  account_id: "",
  debit: "0.00",
  credit: "0.00",
  memo: "",
});

export function Accounting({
  canView,
  canCreateChart,
  canEditChart,
  canCreateJournal,
  canEditJournal,
  canPost,
  canDeleteJournal = false,
  canCloseYear = false,
  canReverseJournal = false,
  onUnauthorized,
  accountsFooter,
}: Props) {
  const { t, i18n } = useTranslation();
  const accountName = (a: Parameters<typeof localizedAccountName>[0]) => localizedAccountName(a, i18n.language);
  const [tab, setTabState] = useState<Tab>(() => readTab() ?? "accounts");
  const [journalFilters, setJournalFilters] = useState(readJournalFilters);
  const [sourceFilters, setSourceFilters] = useState(readSourceFilters);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [years, setYears] = useState<Year[]>([]);
  const [journals, setJournals] = useState<Journal[]>([]);
  const [selected, setSelected] = useState<Journal | null>(null);
  const journalFocusRef = useRef<string | null>(readQueryParameter("journalId", { pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i }));
  const [lines, setLines] = useState<Line[]>([emptyLine(), emptyLine()]);
  const journalBank = useJournalBankRows(selected, canEditJournal);
  const [amountErrors, setAmountErrors] = useState<Record<string, boolean>>({});
  const [trial, setTrial] = useState<TrialRow[]>([]);
  const [ledger, setLedger] = useState<LedgerRow[]>([]);
  const [reportScope, setReportScope] = useState<Record<string, string>>({});
  const [statement, setStatement] = useState<StatementReport | null>(null);
  const [statementBlocked, setStatementBlocked] = useState(false);
  const [externalNotice, setExternalNotice] = useState<ExternalPeriodNotice | null>(null);
  const [cashFlowBlockers, setCashFlowBlockers] = useState<CashFlowBlockerView[]>([]);
  const companyName = useActiveCompanyName() ?? "";
  // What each loaded report was run for; export files and print headers read from this, never re-query.
  const [exportMeta, setExportMeta] = useState<{ trial?: { yearName: string }; ledger?: { yearName: string; accountLabel: string; accountCode: string }; statement?: { kind: StatementKind; yearName: string; start?: string; end?: string; asOf?: string } }>({});
  const [changesInEquityYearId, setChangesInEquityYearId] = useState("");
  // B3: DateContext (via financialScope) is the default authority for every report; a custom range is an explicit, resettable override.
  const financialScope = useFinancialScope();
  const [reportOverride, setReportOverride] = useState(false);
  const [profitBasis, setProfitBasis] = useState<ProfitBasis>("period");
  const reportSeq = useRef(0);
  const scopeIdentity = financialScope?.key ?? "";
  useEffect(() => {
    // Never keep (or accept) results of a previous company / fiscal year / period: drop them and invalidate in-flight requests.
    reportSeq.current++;
    setTrial([]);
    setLedger([]);
    setStatement(null);
    setStatementBlocked(false);
    setExternalNotice(null);
    setCashFlowBlockers([]);
    setReportScope({});
    setExportMeta({});
  }, [scopeIdentity, reportOverride, profitBasis]);
  const [sources, setSources] = useState<OperationalSource[]>([]);
  const [loading, setLoading] = useState(canView);
  const [error, setError] = useState(false);
  const [firstClassification, setFirstClassification] = useState<ClassifiableAccount | null>(null), [classified, setClassified] = useState<string | null>(null);
  const [reportFieldErrors, setReportFieldErrors] = useState<FieldErrors>({});
  const [vatRecognitionError, setVatRecognitionError] = useState(false);
  const [codedError, setCodedError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<
    "workspace" | "journal" | null
  >(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  // Recognition draft for a manual/government obligation: the accountant picks both accounts; nothing is defaulted.
  // Ambiguous legacy recognition: the accountant reviews and picks the control account among those the posted journal itself used (audited server-side).
  const [review, setReview] = useState<{ id: string; candidates: Array<{ account_id: string; remaining: string }>; amounts: Record<string, string>; reason: string } | null>(null);
  const [recognition, setRecognition] = useState<{ id: string; debit: string; credit: string } | null>(null);
  const [showAccountImport,setShowAccountImport]=useState(false);
  const [accountSearch, setAccountSearch] = useState("");
  const [accountTypeFilter, setAccountTypeFilter] = useState<AccountTypeFilter>("");
  const [accountStatusFilter, setAccountStatusFilter] = useState<AccountStatusFilter>("");
  const [accountPage, setAccountPage] = useState(1);
  const [panelMode, setPanelMode] = useState<AccountPanelMode>("auto");
  const [draft, setDraft] = useState<AccountDraft | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [editError, setEditError] = useState<"locked" | "duplicate" | "invalid" | "failed" | "nameRequired" | null>(null);
  const [createNameError, setCreateNameError] = useState(false);
  const [createServerError, setCreateServerError] = useState<"createDuplicate" | "createInvalid" | null>(null);
  useEffect(() => {
    if (!saved) return;
    const timeout = window.setTimeout(() => setSaved(false), 5000);
    return () => window.clearTimeout(timeout);
  }, [saved]);
  const setTab = (value: Tab) => {
    // B3: a response requested from another tab must never land in this one.
    reportSeq.current++;
    setTabState(value);
    if (value === "financialPosition" || value === "profitOrLoss" || value === "changesInEquity" || value === "cashFlow") {
      setStatement(null);
      setStatementBlocked(false);
    }
    writeQueryParameters({ accountingTab: value });
  };
  const updateJournalFilter = (key: keyof JournalFilters, value: string) => {
    setJournalFilters((current) => ({ ...current, [key]: value }));
    const names: Record<keyof JournalFilters, string> = {
      search: "journalSearch",
      status: "journalStatus",
      entryType: "journalEntryType",
      from: "journalFrom",
      to: "journalTo",
    };
    writeQueryParameters({ [names[key]]: value }, "replace");
  };
  const updateSourceFilter = (key: keyof SourceFilters, value: string) => {
    setSourceFilters((current) => ({ ...current, [key]: value }));
    const names: Record<keyof SourceFilters, string> = {
      search: "sourceSearch",
      type: "sourceType",
      from: "sourceFrom",
      to: "sourceTo",
      amountMin: "sourceAmountMin",
      amountMax: "sourceAmountMax",
    };
    writeQueryParameters({ [names[key]]: value }, "replace");
  };
  const clearJournalFilters = () => {
    setJournalFilters({
      search: "",
      status: "",
      entryType: "",
      from: "",
      to: "",
    });
    clearQueryParameters(journalFilterParameters);
  };
  const clearSourceFilters = () => {
    setSourceFilters({
      search: "",
      type: "",
      from: "",
      to: "",
      amountMin: "",
      amountMax: "",
    });
    clearQueryParameters(sourceFilterParameters);
  };
  useEffect(() => {
    const restore = () => {
      setTabState(readTab() ?? "accounts");
      setJournalFilters(readJournalFilters());
      setSourceFilters(readSourceFilters());
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  const load = async (afterMutation = false) => {
    setLoading(true);
    if (!afterMutation) setError(false);
    try {
      const [a, y, j, o] = await Promise.all([
        api("/api/accounts", {}, onUnauthorized),
        api("/api/fiscal-years", {}, onUnauthorized),
        api("/api/journals", {}, onUnauthorized),
        api("/api/accounting/operational-sources", {}, onUnauthorized),
      ]);
      setAccounts(((await a.json()) as { accounts: Account[] }).accounts);
      setYears(((await y.json()) as { fiscalYears: Year[] }).fiscalYears);
      const loadedJournals = ((await j.json()) as { journals: Journal[] }).journals;
      setJournals(loadedJournals);
      // Contextual link from an invoice: open exactly this journal once (matched against the loaded list only).
      const focusId = journalFocusRef.current;
      journalFocusRef.current = null;
      const focused = focusId ? loadedJournals.find((x) => x.id === focusId) : undefined;
      if (focused) void openJournal(focused);
      setSources(
        ((await o.json()) as { sources: OperationalSource[] }).sources,
      );
      setRefreshError(null);
    } catch {
      if (afterMutation) setRefreshError("workspace");
      else setError(true);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (canView) void load(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canView]);
  const totals = useMemo(() => {
    const normalized = lines.map((line) => ({
      debit: normalizeFinancialAmount(line.debit),
      credit: normalizeFinancialAmount(line.credit),
    }));
    const valid = normalized.every((line) => line.debit !== null && line.credit !== null);
    return {
      valid,
      debit: valid ? sumMoney(normalized.map((line) => line.debit!)) : null,
      credit: valid ? sumMoney(normalized.map((line) => line.credit!)) : null,
    };
  }, [lines]);
  const balanced = totals.valid && totals.debit === totals.credit && totals.debit !== "0.00";
  // B3: journals default to the selected financial period (dates of the entries themselves are never changed); explicit From/To win.
  const journalScope = financialScope ? resolveReportScope(financialScope, years) : null;
  const journalScopeRange = journalScope?.status === "ready" ? { from: journalScope.periodStart, to: journalScope.periodEnd } : null;
  const journalScopeBlocked = !!financialScope && journalScope?.status !== "ready" && !journalFilters.from && !journalFilters.to;
  const journalFrom = journalFilters.from || journalScopeRange?.from || "";
  const journalTo = journalFilters.to || journalScopeRange?.to || "";
  // Acceptance fix #4: a reversed effective range (manual, header period, or one of each) is invalid, never an empty result.
  const journalRangeInvalid = !journalScopeBlocked && !!journalFrom && !!journalTo && journalFrom > journalTo;
  const visibleJournals = useMemo(() => {
    if (journalScopeBlocked || journalRangeInvalid) return [];
    const search = journalFilters.search.trim().toLocaleLowerCase();
    return journals.filter(
      (j) =>
        (!search ||
          [j.description, j.reference, j.id, j.entry_type].some((value) =>
            String(value ?? "")
              .toLocaleLowerCase()
              .includes(search),
          )) &&
        (!journalFilters.status || j.status === journalFilters.status) &&
        (!journalFilters.entryType ||
          j.entry_type === journalFilters.entryType) &&
        (!journalFrom || j.accounting_date >= journalFrom) &&
        (!journalTo || j.accounting_date <= journalTo),
    );
  }, [journals, journalFilters, journalFrom, journalTo, journalScopeBlocked, journalRangeInvalid]);
  const visibleAccounts = useMemo(() => {
    const search = accountSearch.trim().toLocaleLowerCase();
    return accounts.filter(
      (a) =>
        (!search ||
          [a.code, a.name, a.name_ar, a.name_en].some((value) =>
            value?.toLocaleLowerCase().includes(search),
          )) &&
        (!accountTypeFilter || a.account_type === accountTypeFilter) &&
        (!accountStatusFilter ||
          a.is_active === (accountStatusFilter === "active")),
    );
  }, [accounts, accountSearch, accountTypeFilter, accountStatusFilter]);
  const accountPageCount = Math.max(1, Math.ceil(visibleAccounts.length / ACCOUNT_PAGE_SIZE));
  const currentAccountPage = Math.min(accountPage, accountPageCount);
  const pageAccounts = visibleAccounts.slice(
    (currentAccountPage - 1) * ACCOUNT_PAGE_SIZE,
    currentAccountPage * ACCOUNT_PAGE_SIZE,
  );
  const showAddForm =
    canCreateChart &&
    (panelMode === "add" || (panelMode === "auto" && accounts.length === 0));
  const activeAccount = showAddForm
    ? null
    : typeof panelMode === "object"
      ? accounts.find((a) => a.id === panelMode.accountId) ?? null
      : pageAccounts[0] ?? null;
  const activeAccountId = activeAccount?.id;
  const isEditingAccount = draft !== null && canEditChart;
  useEffect(() => {
    if (isEditingAccount) nameInputRef.current?.focus();
  }, [isEditingAccount]);
  useEffect(() => {
    // Drop only a draft that belongs to another account. A late-running passive effect (slow CPU) must never discard a draft just started on the active account.
    setDraft((current) => (current && current.accountId !== activeAccountId ? null : current));
    setEditError(null);
  }, [activeAccountId]);
  const parentLabel = (a: Account) => {
    if (!a.parent_account_id) return "—";
    const parent = accounts.find((x) => x.id === a.parent_account_id);
    return parent ? `${parent.code} — ${accountName(parent)}` : "—";
  };
  const selectAccount = (a: Account) => {
    setPanelMode({ accountId: a.id });
    setDraft(null);
    setEditError(null);
  };
  const sourceTypes = useMemo(
    () => [...new Set(sources.map((source) => source.source_type))].sort(),
    [sources],
  );
  const visibleSources = useMemo(() => {
    const search = sourceFilters.search.trim().toLocaleLowerCase();
    return sources.filter(
      (source) =>
        (!search ||
          [
            source.description,
            source.reference,
            source.source_type,
            sourceTypeLabel(source.source_type, i18n.language.startsWith("ar") ? "ar" : "en"),
            source.source_id,
            source.amount,
          ].some((value) =>
            String(value ?? "")
              .toLocaleLowerCase()
              .includes(search),
          )) &&
        (!sourceFilters.type ||
          !sourceTypes.includes(sourceFilters.type) ||
          source.source_type === sourceFilters.type) &&
        (!sourceFilters.from || source.accounting_date >= sourceFilters.from) &&
        (!sourceFilters.to || source.accounting_date <= sourceFilters.to) &&
        (!sourceFilters.amountMin ||
          Number(source.amount) >= Number(sourceFilters.amountMin)) &&
        (!sourceFilters.amountMax ||
          Number(source.amount) <= Number(sourceFilters.amountMax)),
    );
  }, [sources, sourceFilters, sourceTypes]);
  const pagedSources = usePagedRows(visibleSources, sourceFilters);
  const pagedJournals = usePagedRows(visibleJournals, journalFilters);
  const changesInEquityYear = years.find((year) => year.id === changesInEquityYearId) ?? years[0];
  const resolvedScope = financialScope ? resolveReportScope(financialScope, years) : null;
  const globalReports = !!financialScope && !reportOverride;
  const textLang = i18n.language.toLowerCase().startsWith("ar") ? "ar" : "en";
  // AUD-05: generated descriptions are localized only for display; the stored text and audit evidence are unchanged.
  const journalDescription = (journal: Journal) => journal.reversal_of_journal_id
    ? t("journalReversal.description", { description: localizeJournalDescription(journal.description.replace(/^Reversal of journal:\s*/i, ""), textLang) })
    : localizeJournalDescription(journal.description, textLang);
  if (!canView)
    return (
      <section className="panel">
        <WorkspaceState>{t("accounting.noAccess")}</WorkspaceState>
      </section>
    );
  const mutationStarted = () => {
    setSaved(false);
    setVatRecognitionError(false);
    setCodedError(null);
    setRefreshError(null);
  };
  const mutationSucceeded = () => {
    setError(false);
    setVatRecognitionError(false);
    setCodedError(null);
    setSaved(true);
  };
  // Known server codes (closed fiscal year/period, no company, ...) get their own message; anything else stays generic.
  const failMutation = (reason: unknown) => {
    const message = reason instanceof ApiError && !reason.network ? apiErrorMessage(reason, t) : null;
    if (message) setCodedError(message);
    else setError(true);
  };
  const createAccount = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setPanelMode("add");
    const form = e.currentTarget;
    const d = new FormData(form);
    const nameAr = String(d.get("name_ar") ?? "").trim();
    const nameEn = String(d.get("name_en") ?? "").trim();
    if (!nameAr && !nameEn) {
      setCreateNameError(true);
      return;
    }
    setCreateNameError(false);
    setCreateServerError(null);
    mutationStarted();
    setSaving(true);
    try {
      await api(
        "/api/accounts",
        json("POST", {
          code: d.get("code"),
          name_ar: nameAr || null,
          name_en: nameEn || null,
          account_type: d.get("account_type"),
          parent_account_id: d.get("parent_account_id") || null,
        }),
        onUnauthorized,
      );
      form.reset();
      mutationSucceeded();
      await load(true);
    } catch (err) {
      // A duplicate code or invalid field is a form problem, not a screen-level failure: keep the typed values.
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 409) setCreateServerError("createDuplicate");
      else if (status === 400) setCreateServerError("createInvalid");
      else setError(true);
    } finally {
      setSaving(false);
    }
  };
  const startEdit = (a: Account) => {
    setEditError(null);
    setDraft({ accountId: a.id, code: a.code, name_ar: a.name_ar ?? "", name_en: a.name_en ?? "", account_type: a.account_type, parent_account_id: a.parent_account_id ?? "", is_active: a.is_active });
  };
  const cancelEdit = () => {
    setDraft(null);
    setEditError(null);
  };
  const saveAccount = async (a: Account) => {
    if (!draft) return;
    const locks = accountLocks(a);
    const body: Record<string, unknown> = {};
    const nameAr = draft.name_ar.trim();
    const nameEn = draft.name_en.trim();
    const code = draft.code.trim();
    if (!code) {
      setEditError("invalid");
      return;
    }
    // Legacy accounts (no localized names yet) may stay as they are; once localized, keep at least one.
    if ((a.name_ar || a.name_en) && !nameAr && !nameEn) {
      setEditError("nameRequired");
      return;
    }
    if (nameAr !== (a.name_ar ?? "")) body.name_ar = nameAr || null;
    if (nameEn !== (a.name_en ?? "")) body.name_en = nameEn || null;
    if (!locks.code && code !== a.code) body.code = code;
    if (!locks.type && draft.account_type !== a.account_type) body.account_type = draft.account_type;
    if (!locks.parent && draft.parent_account_id !== (a.parent_account_id ?? "")) body.parent_account_id = draft.parent_account_id || null;
    if (draft.is_active !== a.is_active) body.is_active = draft.is_active;
    if (Object.keys(body).length === 0) {
      cancelEdit();
      return;
    }
    mutationStarted();
    setSaving(true);
    setEditError(null);
    try {
      await api(`/api/accounts/${a.id}`, json("PATCH", body), onUnauthorized);
      mutationSucceeded();
      setDraft(null);
      await load(true);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setEditError(status === 409 ? "locked" : status === 400 ? "invalid" : "failed");
      if (status === 409) await load(true);
    } finally {
      setSaving(false);
    }
  };
  const createJournal = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    mutationStarted();
    setSaving(true);
    try {
      const response = await api(
        "/api/journals",
        json("POST", {
          fiscal_year_id: d.get("fiscal_year_id"),
          accounting_date: d.get("accounting_date"),
          description: d.get("description"),
          reference: d.get("reference") || null,
          entry_type: d.get("entry_type"),
        }),
        onUnauthorized,
      );
      const journal = (await response.json()) as Journal;
      setSelected(journal);
      setLines([emptyLine(), emptyLine()]);
      mutationSucceeded();
      await load(true);
    } catch (reason) {
      failMutation(reason);
    } finally {
      setSaving(false);
    }
  };
  const createSourceJournal = async (source: OperationalSource, blank = false) => {
    const year = years.find(
      (y) =>
        source.accounting_date >= y.start_date &&
        source.accounting_date <= y.end_date,
    );
    if (!year) {
      setError(true);
      return;
    }
    mutationStarted();
    setSaving(true);
    try {
      // Invoice settlements are prefilled by the server (two balanced lines); a blocked prefill shows its actionable error.
      const allocations = review && review.id === source.source_id
        ? Object.entries(review.amounts).filter(([, amount]) => amount.trim() !== "").map(([control_account_id, amount]) => ({ control_account_id, amount: amount.trim() })) : [];
      const reviewBody = allocations.length && review?.reason.trim() ? { allocations, review_reason: review.reason.trim() } : {};
      const response = source.source_type === "obligation_settlement" && !blank
        ? await api(`/api/accounting/obligation-settlements/${source.source_id}/journal`, json("POST", reviewBody), onUnauthorized)
        : await api(
        "/api/journals",
        json("POST", {
          fiscal_year_id: year.id,
          accounting_date: source.accounting_date,
          description: source.description,
          reference: source.reference,
          source_type: source.source_type,
          source_id: source.source_id,
          entry_type: "standard",
        }),
        onUnauthorized,
      );
      const created = (await response.json()) as Journal & { lines?: JournalLineResponse[] };
      setSelected(created);
      setLines(created.lines?.length ? created.lines.map(journalLineToEditor) : [emptyLine(), emptyLine()]);
      setTab("journals");
      mutationSucceeded();
      await load(true);
    } catch (reason) {
      if (source.source_type === "obligation_settlement" && reason instanceof ApiError && reason.code === "SETTLEMENT_JOURNAL_RECOGNITION_AMBIGUOUS") {
        const found = (reason.details as { candidates?: Array<{ account_id: string; remaining: string }> } | null)?.candidates ?? [];
        if (found.length) setReview({ id: source.source_id, candidates: found, amounts: {}, reason: "" });
      }
      failMutation(reason);
    } finally {
      setSaving(false);
    }
  };
  const createRecognitionDraft = async (source: OperationalSource) => {
    if (!recognition || recognition.id !== source.source_id || !recognition.debit || !recognition.credit) return;
    mutationStarted();
    setSaving(true);
    try {
      const response = await api(
        `/api/accounting/obligations/${source.source_id}/recognition-journal`,
        json("POST", { debit_account_id: recognition.debit, credit_account_id: recognition.credit }),
        onUnauthorized,
      );
      const created = (await response.json()) as Journal & { lines?: JournalLineResponse[] };
      setSelected(created);
      setLines(created.lines?.length ? created.lines.map(journalLineToEditor) : [emptyLine(), emptyLine()]);
      setRecognition(null);
      setTab("journals");
      mutationSucceeded();
      await load(true);
    } catch (reason) {
      failMutation(reason);
    } finally {
      setSaving(false);
    }
  };
  const openJournal = async (j: Journal, afterMutation = false) => {
    setSelected(j);
    try {
      const response = await api(`/api/journals/${j.id}`, {}, onUnauthorized);
      const value = (await response.json()) as Journal & {
        lines: JournalLineResponse[];
      };
      setSelected(value);
      setLines(
        value.lines.length
          ? value.lines.map(journalLineToEditor)
          : [emptyLine(), emptyLine()],
      );
      setRefreshError(null);
    } catch {
      if (afterMutation) setRefreshError("journal");
      else setError(true);
    }
  };
  const saveLines = async () => {
    if (!selected) return;
    const normalized = lines.map((line) => ({
      ...line,
      debit: normalizeFinancialAmount(line.debit) ?? '',
      credit: normalizeFinancialAmount(line.credit) ?? '',
    }));
    const invalid: Record<string, boolean> = {};
    lines.forEach((line, index) => {
      if (normalizeFinancialAmount(line.debit) === null) invalid[`${index}-debit`] = true;
      if (normalizeFinancialAmount(line.credit) === null) invalid[`${index}-credit`] = true;
    });
    setAmountErrors(invalid);
    if (Object.keys(invalid).length) return;
    mutationStarted();
    setSaving(true);
    try {
      await api(
        `/api/journals/${selected.id}/lines`,
        withRevision(json("PUT", serializeJournalLines(normalized)), selected.version),
        onUnauthorized,
      );
      mutationSucceeded();
      await openJournal(selected, true);
    } catch (reason) {
      failMutation(reason);
    } finally {
      setSaving(false);
    }
  };
  const post = async () => {
    if (!selected) return;
    mutationStarted();
    setSaving(true);
    try {
      await api(
        `/api/journals/${selected.id}/post`,
        json("POST", {}),
        onUnauthorized,
      );
      setSelected(null);
      mutationSucceeded();
      await load(true);
    } catch (postError) {
      if (
        postError instanceof ApiError &&
        postError.code === "VAT_RECOGNITION_INCOMPLETE"
      ) {
        setVatRecognitionError(true);
      } else {
        failMutation(postError);
      }
    } finally {
      setSaving(false);
    }
  };
  type ReadyScope = Extract<NonNullable<typeof resolvedScope>, { status: "ready" }>;
  const scopeLabel = (scoped: ReadyScope, kind: ReportKind) => {
    const request = reportRequest(kind, scoped, profitBasis);
    const base = scoped.mode === "year"
      ? t("accounting.scope.allPeriods", { year: scoped.year.name })
      : t("accounting.scope.period", { year: scoped.year.name, start: scoped.periodStart, end: scoped.periodEnd });
    const detail = request.asOf
      ? t("accounting.scope.asOf", { date: request.asOf })
      : kind === "trial" || kind === "ledger" ? (scoped.mode === "year" ? t("accounting.scope.range", { start: request.start, end: request.end }) : t("accounting.scope.yearToDate", { start: request.start, end: request.end }))
      : kind === "profitOrLoss" && profitBasis === "ytd" ? t("accounting.scope.cumulative", { start: request.start, end: request.end })
      : t("accounting.scope.range", { start: request.start, end: request.end });
    return `${base} · ${detail}`;
  };
  const reportScopePanel = (kind: ReportKind) => {
    if (!financialScope) return null;
    const yearOnly = kind === "trial" || kind === "ledger";
    if (reportOverride) return (
      <div className="ac-tab__context ac-scope ac-scope--override" role="status" data-testid="ac-report-override">
        <strong>{t(yearOnly ? "accounting.scope.overrideYearOnly" : "accounting.scope.overrideActive")}</strong>
        <button type="button" className="ac-tab__ghost" onClick={() => setReportOverride(false)}>{t("accounting.scope.reset")}</button>
      </div>
    );
    const text = resolvedScope?.status === "ready" ? scopeLabel(resolvedScope, kind) : t(resolvedScope?.status === "unavailable" ? "accounting.scope.unavailable" : "accounting.scope.pending");
    return (
      <div className="ac-tab__context ac-scope" role="status" data-testid="ac-report-scope">
        <strong>{t("accounting.scope.label")}</strong> <bdi dir="auto">{text}</bdi>
        {resolvedScope?.status === "ready" && resolvedScope.generated && <span className="ac-tab__muted"> {t("accounting.scope.generated")}</span>}
        {kind === "profitOrLoss" && resolvedScope?.status === "ready" && resolvedScope.mode === "month" && (
          <label className="ac-tab__field"><span>{t("accounting.scope.basis")}</span>
            <select value={profitBasis} onChange={(e) => setProfitBasis(e.target.value as ProfitBasis)}>
              <option value="period">{t("accounting.scope.basisPeriod")}</option>
              <option value="ytd">{t("accounting.scope.basisYtd")}</option>
            </select>
          </label>
        )}
        <button type="button" className="ac-tab__ghost" onClick={() => setReportOverride(true)}>{t(yearOnly ? "accounting.scope.otherYear" : "accounting.scope.customRange")}</button>
      </div>
    );
  };
  const scopeNotReady = globalReports && resolvedScope?.status !== "ready";
  const report = async (
    kind: "trial" | "ledger" | "financialPosition" | "profitOrLoss" | "changesInEquity" | "cashFlow",
    e: FormEvent<HTMLFormElement>,
  ) => {
    e.preventDefault();
    const formElement = e.currentTarget;
    const d = new FormData(e.currentTarget);
    // B3: in global mode the fiscal year and dates come only from DateContext; the form supplies just the ledger account.
    const scoped = globalReports ? (resolvedScope?.status === "ready" ? resolvedScope : null) : undefined;
    if (scoped === null) return; // context pending/unavailable: never request data for an unknown scope
    const scopedRequest = scoped ? reportRequest(kind as ReportKind, scoped, profitBasis) : null;
    const year = scoped ? scoped.year.id : String(d.get("fiscal_year_id"));
    const field = (name: "start_date" | "end_date" | "as_of_date") =>
      scopedRequest ? String((name === "start_date" ? scopedRequest.start : name === "end_date" ? scopedRequest.end : scopedRequest.asOf) ?? "") : String(d.get(name));
    const yearName = years.find((y) => y.id === year)?.name ?? "";
    const yearLabel = scoped ? scopeLabel(scoped, kind) : `${t("accounting.fiscalYear")}: ${yearName}`;
    // AUD-01: a reversed or out-of-year range is explained next to the date fields before anything is sent.
    setReportFieldErrors({});
    const hasDateFields = !scopedRequest && (kind === "financialPosition" || kind === "profitOrLoss" || kind === "changesInEquity" || kind === "cashFlow");
    if (hasDateFields) {
      const bounds = years.find((y) => y.id === year);
      const rangeProblems = kind === "financialPosition"
        ? dateRangeErrors({ from: bounds?.start_date ?? "", to: field("as_of_date"), fromName: "", toName: "as_of_date" }, t, bounds ? { start: bounds.start_date, end: bounds.end_date } : undefined)
        : dateRangeErrors(
          { from: field("start_date"), to: field("end_date"), fromName: "start_date", toName: "end_date" },
          t,
          bounds ? { start: bounds.start_date, end: bounds.end_date } : undefined,
        );
      delete rangeProblems[""];
      if (Object.keys(rangeProblems).length) {
        setReportFieldErrors(rangeProblems);
        focusFirstInvalid(e.currentTarget);
        return;
      }
    }
    const seq = ++reportSeq.current;
    const current = () => seq === reportSeq.current;
    setStatementBlocked(false);
    setExternalNotice(null);
    setCashFlowBlockers([]);
    try {
      if (kind === "trial") {
        const r = await api(
          scopedRequest ? `/api/trial-balance${scopedRequest.query}` : `/api/trial-balance?fiscal_year_id=${encodeURIComponent(year)}`,
          {},
          onUnauthorized,
        );
        const rows = ((await r.json()) as { accounts: TrialRow[] }).accounts;
        if (!current()) return;
        setTrial(rows);
        setReportScope((p) => ({ ...p, trial: yearLabel }));
        setExportMeta((m) => ({ ...m, trial: { yearName } }));
      } else if (kind === "ledger") {
        const account = String(d.get("account_id"));
        const r = await api(
          scopedRequest
            ? `/api/general-ledger${scopedRequest.query}&account_id=${encodeURIComponent(account)}`
            : `/api/general-ledger?fiscal_year_id=${encodeURIComponent(year)}&account_id=${encodeURIComponent(account)}`,
          {},
          onUnauthorized,
        );
        const rows = ((await r.json()) as { activity: LedgerRow[] }).activity;
        if (!current()) return;
        setLedger(rows);
        const acc = accounts.find((a) => a.id === account);
        setReportScope((p) => ({ ...p, ledger: `${yearLabel} · ${acc ? `${acc.code} — ${accountName(acc)}` : ""}` }));
        setExportMeta((m) => ({ ...m, ledger: { yearName, accountLabel: acc ? `${acc.code} — ${accountName(acc)}` : "", accountCode: acc?.code ?? "" } }));
      } else {
        const endpoint = kind === "financialPosition" ? "financial-position" : kind === "profitOrLoss" ? "profit-or-loss" : kind === "changesInEquity" ? "changes-in-equity" : "cash-flow";
        const dates = kind === "financialPosition"
          ? `&as_of_date=${encodeURIComponent(field("as_of_date"))}`
          : `&start_date=${encodeURIComponent(field("start_date"))}&end_date=${encodeURIComponent(field("end_date"))}`;
        setStatement(null);
        const r = await api(scopedRequest ? `/api/financial-statements/${endpoint}${scopedRequest.query}` : `/api/financial-statements/${endpoint}?fiscal_year_id=${encodeURIComponent(year)}${dates}`, {}, onUnauthorized);
        const body = (await r.json()) as StatementReport;
        if (!current()) return;
        setStatement(body);
        setExportMeta((m) => ({ ...m, statement: { kind, yearName, ...(kind === "financialPosition" ? { asOf: field("as_of_date") } : { start: field("start_date"), end: field("end_date") }) } }));
        setReportScope((p) => ({ ...p, [kind]: scoped ? yearLabel : kind === "financialPosition" ? `${yearLabel} · ${t("accounting.statements.asOf")} ${field("as_of_date")}` : `${yearLabel} · ${field("start_date")} — ${field("end_date")}` }));
      }
    } catch (reportError) {
      if (!current()) return;
      // Acceptance fix #3: a cut-over range refusal is an expected, explainable answer, not a generic failure.
      if (isExternalPeriodError(reportError)) setExternalNotice(externalPeriodNotice(reportError, kind as ReportKind, scoped ?? null, profitBasis));
      else if (reportError instanceof ApiError && (reportError.code === "FINANCIAL_STATEMENT_UNMAPPED_ACCOUNTS" || reportError.code === "CASH_FLOW_CLASSIFICATION_BLOCKED")) {
        setStatementBlocked(true);
        if (reportError.code === "CASH_FLOW_CLASSIFICATION_BLOCKED" && Array.isArray(reportError.details)) setCashFlowBlockers(reportError.details as CashFlowBlockerView[]);
      }
      else {
        const problems = apiFieldErrors(reportError, t);
        if (problems && !scopedRequest && !(kind === "trial" || kind === "ledger")) {
          setReportFieldErrors({ ...problems.messages, ...Object.fromEntries(problems.invalid.filter((n) => !(n in problems.messages)).map((n) => [n, ""])) });
          focusFirstInvalid(formElement);
        } else failMutation(reportError);
      }
    }
  };
  const externalNoticeView = (kind: ReportKind) => {
    if (!externalNotice || externalNotice.kind !== kind) return null;
    const { cashFlow, cutoverDate: date, suggestion } = externalNotice;
    const main = t(`accounting.scope.external.${cashFlow ? "cashFlow" : "report"}${date ? "" : "NoDate"}`, { date });
    const hint = suggestion.type === "ytd" ? t("accounting.scope.external.suggestYtd")
      : suggestion.type === "month" ? t("accounting.scope.external.suggestMonth", { month: suggestion.month })
      : suggestion.type === "manual" ? t(`accounting.scope.external.${cashFlow ? "suggestManualCashFlow" : "suggestManual"}`, { date })
      : "";
    return <WorkspaceState tone="error"><span data-testid="ac-external-period" dir="auto">{main}{hint ? ` ${hint}` : ""}</span></WorkspaceState>;
  };
  const exportBase = { ar: i18n.language.startsWith("ar"), company: companyName, generatedAt: generatedStamp() };
  const trialExport = reportScope.trial && exportMeta.trial && trial.length > 0 ? trialBalanceExport({ ...exportBase, t, accountName, sum: sumAmounts, rows: trial, yearName: exportMeta.trial.yearName }) : null;
  const ledgerExport = reportScope.ledger && exportMeta.ledger && ledger.length > 0 ? generalLedgerExport({ ...exportBase, t, sum: sumAmounts, rows: ledger.map((row) => ({ ...row, description: localizeJournalDescription(row.description, textLang).replace(/[\u2066-\u2069]/g, "") })), ...exportMeta.ledger }) : null;
  const statementMeta = exportMeta.statement;
  // Cut-over years only: imported (to D) / native (after D) profit-or-loss columns.
  const split = tab === "profitOrLoss" && statement?.profit_or_loss_split ? statement.profit_or_loss_split : null;
  const statementExportDoc = statement && !statementBlocked && statementMeta && statementMeta.kind === tab && statement.statement === ({ financialPosition: "financial_position", profitOrLoss: "profit_or_loss", changesInEquity: "changes_in_equity", cashFlow: "cash_flow" } as Record<string, string>)[tab]
    ? statementExport({ ...exportBase, t, accountName, kind: statementMeta.kind, yearName: statementMeta.yearName, startDate: statementMeta.start, endDate: statementMeta.end, asOfDate: statementMeta.asOf, data: statement }) : null;
  const exportButtons = (doc: ReturnType<typeof trialBalanceExport> | null, landscape: boolean) => <ExportButtons language={i18n.language} document={doc} landscape={landscape} />;
  return (
    <section className="panel ac-approved" aria-labelledby="accounting-title">
      <PageHeader
        className="ac-approved__header"
        titleId="accounting-title"
        title={t("accounting.title")}
        description={t("accounting.description")}
      />
      <div className="workspace-tabs ac-approved__tabs" role="tablist">
        {accountingDestinations.map((destination) => {
          const x = destination.query!.accountingTab as Tab;
          return (
          <button
            role="tab"
            aria-selected={tab === x}
            className={tab === x ? "active" : ""}
            onClick={() => setTab(x)}
            key={x}
          >
            {t(destination.labelKey)}
          </button>
          );
        })}
      </div>
      {vatRecognitionError && (
        <WorkspaceState tone="error">{VAT_RECOGNITION_ERROR}</WorkspaceState>
      )}
      {codedError && <WorkspaceState tone="error">{codedError}</WorkspaceState>}
      {error && (
        <WorkspaceState
          tone="error"
          action={
            <button onClick={() => void load()}>{t("common.retry")}</button>
          }
        >
          {t("accounting.error")}
        </WorkspaceState>
      )}
      {refreshError && (
        <WorkspaceState
          tone="error"
          action={
            <button
              onClick={() =>
                void (refreshError === "journal" && selected
                  ? openJournal(selected, true)
                  : load(true))
              }
            >
              {t("common.retry")}
            </button>
          }
        >
          {t("accounting.refreshError")}
        </WorkspaceState>
      )}
      {saved && !error && !vatRecognitionError && !codedError && (
        <WorkspaceState>{t("accounting.saved")}</WorkspaceState>
      )}
      {loading && <WorkspaceState>{t("accounting.loading")}</WorkspaceState>}
      {!loading && tab === "accounts" && (
        <div className="ac-approved__accounts">
          <section className="ac-approved__card ac-approved__chart" aria-labelledby="accounting-chart-title">
            <div className="ac-approved__card-header">
              <h2 id="accounting-chart-title">{t("accounting.accounts")}</h2>
              <span className="ac-approved__muted">{t("accounting.chart.count", { count: visibleAccounts.length })}</span>
            </div>
            <div className="ac-approved__toolbar">
              <label className="ac-approved__search">
                <span className="ac-approved__sr">{t("accounting.chart.search")}</span>
                <svg viewBox="0 0 24 24" fill="none" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
                <input type="search" value={accountSearch} placeholder={t("accounting.chart.searchPlaceholder")} onChange={(e) => { setAccountSearch(e.target.value); setAccountPage(1); }} />
              </label>
              <label className="ac-approved__prefixed">
                <span className="ac-approved__prefix">{t("accounting.type")}</span>
                <select aria-label={t("accounting.chart.typeFilter")} value={accountTypeFilter} onChange={(e) => { setAccountTypeFilter(e.target.value as AccountTypeFilter); setAccountPage(1); }}>
                  <option value="">{t("accounting.chart.all")}</option>
                  {accountTypes.map((x) => (
                    <option value={x} key={x}>{t(`accounting.types.${x}`)}</option>
                  ))}
                </select>
              </label>
              <label className="ac-approved__prefixed">
                <span className="ac-approved__prefix">{t("accounting.status")}</span>
                <select aria-label={t("accounting.chart.statusFilter")} value={accountStatusFilter} onChange={(e) => { setAccountStatusFilter(e.target.value as AccountStatusFilter); setAccountPage(1); }}>
                  <option value="">{t("accounting.chart.all")}</option>
                  <option value="active">{t("accounting.active")}</option>
                  <option value="inactive">{t("accounting.inactive")}</option>
                </select>
              </label>
              {canCreateChart && (
                <><button type="button" className="ac-approved__create" onClick={() => { setPanelMode("add"); setDraft(null); }}>
                  <span aria-hidden="true">+</span> {t("accounting.chart.newAccount")}
                </button><button type="button" onClick={()=>setShowAccountImport(true)}>{t("accountImport.open")}</button></>
              )}
            </div>
            <div className="ac-approved__table">
              <table>
                <thead>
                  <tr>
                    <th>{t("accounting.code")}</th>
                    <th>{t("accounting.chart.accountName")}</th>
                    <th>{t("accounting.type")}</th>
                    <th>{t("accounting.parent")}</th>
                    <th>{t("accounting.status")}</th>
                    <th>{t("accounting.action")}</th>
                  </tr>
                </thead>
                <tbody>
                  {pageAccounts.map((a) => (
                    <tr key={a.id} className={activeAccount?.id === a.id ? "is-selected" : undefined} aria-selected={activeAccount?.id === a.id}>
                      <td className="ac-approved__code">{a.code}</td>
                      <td className="ac-approved__name">{accountName(a)}</td>
                      <td>{t(`accounting.types.${a.account_type}`)}</td>
                      <td>{parentLabel(a)}</td>
                      <td>
                        <span className={`ac-approved__badge ${a.is_active ? "is-active" : "is-inactive"}`}>
                          {t(a.is_active ? "accounting.active" : "accounting.inactive")}
                        </span>
                      </td>
                      <td>
                        <button type="button" className="ac-approved__link" onClick={() => selectAccount(a)}>
                          {t(canEditChart ? "accounting.chart.edit" : "accounting.chart.view")}
                          <span className="ac-approved__sr"> {a.code}</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {accounts.length === 0 && <WorkspaceState kind="empty">{t("accounting.chart.empty")}</WorkspaceState>}
              {accounts.length > 0 && visibleAccounts.length === 0 && <WorkspaceState kind="no-results">{t("accounting.chart.noResults")}</WorkspaceState>}
            </div>
            {visibleAccounts.length > 0 && (
              <div className="ac-approved__footer">
                <span className="ac-approved__muted">
                  {t("accounting.chart.pageSummary", { from: (currentAccountPage - 1) * ACCOUNT_PAGE_SIZE + 1, to: Math.min(currentAccountPage * ACCOUNT_PAGE_SIZE, visibleAccounts.length), total: visibleAccounts.length })}
                </span>
                {accountPageCount > 1 && (
                  <nav className="ac-approved__pager" aria-label={t("accounting.chart.pagination")}>
                    <button type="button" aria-label={t("accounting.chart.previousPage")} disabled={currentAccountPage <= 1} onClick={() => setAccountPage(currentAccountPage - 1)}>{i18n.language === "ar" ? "›" : "‹"}</button>
                    <PageNumbers current={currentAccountPage} count={accountPageCount} activeClass="is-current" onPage={setAccountPage} />
                    <button type="button" aria-label={t("accounting.chart.nextPage")} disabled={currentAccountPage >= accountPageCount} onClick={() => setAccountPage(currentAccountPage + 1)}>{i18n.language === "ar" ? "‹" : "›"}</button>
                  </nav>
                )}
              </div>
            )}
          </section>
          <aside className="ac-approved__card ac-approved__details" aria-labelledby="accounting-details-title">
            {showAddForm ? (
              <>
                <div className="ac-approved__card-header">
                  <h2 id="accounting-details-title">{t("accounting.chart.newAccountTitle")}</h2>
                </div>
                {/* Keyed so React never reuses the selected account's controlled inputs (and their values) for the new-account form. */}
                <form key="new-account" className="ac-approved__fields" onSubmit={createAccount}>
                  <label>
                    <span>{t("accounting.code")}</span>
                    <input name="code" dir="ltr" required maxLength={50} />
                  </label>
                  <label>
                    <span>{t("accounting.nameAr")}</span>
                    <input name="name_ar" maxLength={200} dir="rtl" lang="ar" />
                  </label>
                  <label>
                    <span>{t("accounting.nameEn")}</span>
                    <input name="name_en" maxLength={200} dir="ltr" lang="en" />
                  </label>
                  {createNameError && <p className="ac-approved__hint" role="alert">{t("accounting.chart.editError.nameRequired")}</p>}
                  {createServerError && <p className="ac-approved__hint" role="alert">{t(`accounting.chart.editError.${createServerError}`)}</p>}
                  <label>
                    <span>{t("accounting.type")}</span>
                    <select name="account_type">
                      {accountTypes.map((x) => (
                        <option value={x} key={x}>
                          {t(`accounting.types.${x}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <span>{t("accounting.parent")}</span>
                    <select name="parent_account_id">
                      <option value="">—</option>
                      {accounts.map((a) => (
                        <option value={a.id} key={a.id}>
                          {a.code} — {accountName(a)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="ac-approved__hint">{t("accounting.chart.parentHint")}</p>
                  <div className="ac-approved__actions">
                    <button className="primary ac-approved__submit" disabled={saving}>
                      {t("accounting.addAccount")}
                    </button>
                    {accounts.length > 0 && (
                      <button type="button" className="ac-approved__ghost" onClick={() => setPanelMode("auto")}>
                        {t("accounting.chart.cancel")}
                      </button>
                    )}
                  </div>
                </form>
              </>
            ) : activeAccount ? (
              <>
                <div className="ac-approved__card-header">
                  <h2 id="accounting-details-title">{t("accounting.chart.detailsTitle")}</h2>
                  <span className="ac-approved__muted">{activeAccount.code}</span>
                </div>
                <form className={`ac-approved__fields${isEditingAccount ? " is-editing" : ""}`} data-mode={isEditingAccount ? "edit" : "view"} onSubmit={(e) => { e.preventDefault(); void saveAccount(activeAccount); }}>
                  {(() => {
                    const locks = accountLocks(activeAccount);
                    const editing = draft !== null && canEditChart;
                    const d = draft ?? { accountId: activeAccount.id, code: activeAccount.code, name_ar: activeAccount.name_ar ?? "", name_en: activeAccount.name_en ?? "", account_type: activeAccount.account_type, parent_account_id: activeAccount.parent_account_id ?? "", is_active: activeAccount.is_active };
                    const set = (patch: Partial<AccountDraft>) => setDraft({ ...d, ...patch });
                    const lockNote = (reasonKey: string) => <small className="ac-approved__hint" role="note">{t(reasonKey)}</small>;
                    // A parent cannot be the account itself or one of its descendants (the server enforces this too).
                    const descendants = new Set<string>([activeAccount.id]);
                    for (let grew = true; grew;) { grew = false; for (const x of accounts) if (x.parent_account_id && descendants.has(x.parent_account_id) && !descendants.has(x.id)) { descendants.add(x.id); grew = true; } }
                    return (
                      <>
                        <label>
                          <span>{t("accounting.code")}</span>
                          <input value={d.code} dir="ltr" maxLength={50} disabled={!editing || locks.code || saving} readOnly={!editing} onChange={(e) => set({ code: e.target.value })} />
                          {editing && locks.code && lockNote("accounting.chart.lock.code")}
                        </label>
                        <label>
                          <span>{t("accounting.nameAr")}</span>
                          <input ref={nameInputRef} value={d.name_ar} placeholder={activeAccount.name_ar || activeAccount.name_en ? undefined : activeAccount.name} maxLength={200} dir="rtl" lang="ar" disabled={!editing || saving} readOnly={!editing} onChange={(e) => set({ name_ar: e.target.value })} />
                        </label>
                        <label>
                          <span>{t("accounting.nameEn")}</span>
                          <input value={d.name_en} placeholder={activeAccount.name_ar || activeAccount.name_en ? undefined : activeAccount.name} maxLength={200} dir="ltr" lang="en" disabled={!editing || saving} readOnly={!editing} onChange={(e) => set({ name_en: e.target.value })} />
                        </label>
                        <label>
                          <span>{t("accounting.type")}</span>
                          <select value={d.account_type} disabled={!editing || locks.type || saving} onChange={(e) => set({ account_type: e.target.value as Account["account_type"] })}>
                            {(editing && !locks.type ? accountTypes : [d.account_type]).map((x) => (
                              <option value={x} key={x}>{t(`accounting.types.${x}`)}</option>
                            ))}
                          </select>
                          {editing && locks.type && lockNote(locks.typeUsed ? "accounting.chart.lock.typeUsed" : "accounting.chart.lock.type")}
                        </label>
                        <label>
                          <span>{t("accounting.parent")}</span>
                          <select value={d.parent_account_id} disabled={!editing || locks.parent || saving} onChange={(e) => set({ parent_account_id: e.target.value })}>
                            {editing && !locks.parent ? (
                              <>
                                <option value="">—</option>
                                {accounts.filter((x) => !descendants.has(x.id) && (x.is_active || x.id === activeAccount.parent_account_id)).map((x) => (
                                  <option value={x.id} key={x.id}>{x.code} — {accountName(x)}</option>
                                ))}
                              </>
                            ) : (
                              <option value={activeAccount.parent_account_id ?? ""}>{parentLabel(activeAccount)}</option>
                            )}
                          </select>
                          {editing && locks.parent && lockNote("accounting.chart.lock.parent")}
                        </label>
                        <label>
                          <span>{t("accounting.status")}</span>
                          <select value={d.is_active ? "active" : "inactive"} disabled={!editing || saving} onChange={(e) => set({ is_active: e.target.value === "active" })}>
                            <option value="active">{t("accounting.active")}</option>
                            <option value="inactive">{t("accounting.inactive")}</option>
                          </select>
                        </label>
                        <p className="ac-approved__hint">{t(editing ? "accounting.chart.editHint" : "accounting.chart.viewHint")}</p>
                        {editError && <p className="ac-approved__hint" role="alert">{t(`accounting.chart.editError.${editError}`)}</p>}
                        {canEditChart && (
                          <div className="ac-approved__actions">
                            {editing ? (
                              <>
                                <button key="save" type="submit" className="primary ac-approved__submit" disabled={saving}>{t("accounting.chart.save")}</button>
                                <button key="cancel" type="button" className="ac-approved__ghost" disabled={saving} onClick={cancelEdit}>{t("accounting.chart.cancel")}</button>
                              </>
                            ) : (
                              <button key="edit" type="button" className="primary ac-approved__submit" onClick={() => startEdit(activeAccount)}>{t("accounting.chart.edit")}</button>
                            )}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </form>
              </>
            ) : (
              <WorkspaceState kind="empty">{t("accounting.chart.selectAccount")}</WorkspaceState>
            )}
          </aside>
        </div>
      )}
      {tab === "accounts" && accountsFooter}
      {showAccountImport&&<AccountImportDialog onClose={()=>setShowAccountImport(false)} onUnauthorized={onUnauthorized} onComplete={()=>{mutationSucceeded();void load(true);}}/>}
      {!loading && tab === "sources" && (
        <div className="ac-tabview">
          <BankJournalUncertainties canClear={canPost} onUnauthorized={onUnauthorized} />
          <div className="ac-tab__card ac-tab__filters">
            <WorkspaceToolbar
              className="ac-tab__toolbar ac-tab__toolbar--sources"
              ariaLabel={t("accounting.discovery.sourceToolbar")}
              search={
                <label className="ac-tab__field">
                  <span>{t("accounting.discovery.sourceSearch")}</span>
                  <input
                    type="search"
                    value={sourceFilters.search}
                    onChange={(e) => updateSourceFilter("search", e.target.value)}
                  />
                </label>
              }
              filters={
                <>
                  <label className="ac-tab__field">
                    <span>{t("accounting.sourceType")}</span>
                    <select
                      value={
                        sourceTypes.includes(sourceFilters.type)
                          ? sourceFilters.type
                          : ""
                      }
                      onChange={(e) => updateSourceFilter("type", e.target.value)}
                    >
                      <option value="">
                        {t("accounting.discovery.allTypes")}
                      </option>
                      {sourceTypes.map((type) => (
                        <option key={type} value={type}>
                          {sourceTypeLabel(type, i18n.language.startsWith("ar") ? "ar" : "en")}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="ac-tab__field">
                    <span>{t("accounting.discovery.from")}</span>
                    <DateInput
                      value={sourceFilters.from}
                      onChange={(iso)=>updateSourceFilter("from", iso)}
                    />
                  </label>
                  <label className="ac-tab__field">
                    <span>{t("accounting.discovery.to")}</span>
                    <DateInput
                      value={sourceFilters.to}
                      onChange={(iso)=>updateSourceFilter("to", iso)}
                    />
                  </label>
                  <label className="ac-tab__field">
                    <span>{t("accounting.discovery.amountMin")}</span>
                    <input
                      type="number"
                      step="any"
                      value={sourceFilters.amountMin}
                      onChange={(e) =>
                        updateSourceFilter("amountMin", e.target.value)
                      }
                    />
                  </label>
                  <label className="ac-tab__field">
                    <span>{t("accounting.discovery.amountMax")}</span>
                    <input
                      type="number"
                      step="any"
                      value={sourceFilters.amountMax}
                      onChange={(e) =>
                        updateSourceFilter("amountMax", e.target.value)
                      }
                    />
                  </label>
                </>
              }
              clearAction={
                Object.values(sourceFilters).some(Boolean) ? (
                  <button type="button" className="ac-tab__ghost" onClick={clearSourceFilters}>
                    {t("accounting.discovery.clear")}
                  </button>
                ) : undefined
              }
            />
          </div>
          <section className="ac-tab__card" aria-labelledby="accounting-sources-title">
            <div className="ac-tab__head">
              <h2 id="accounting-sources-title">{t("accounting.operationalSources")}</h2>
              <span className="ac-tab__muted" role="status" aria-live="polite">
                {t("accounting.discovery.sourceCount", { count: visibleSources.length })}
              </span>
            </div>
            {sources.length === 0 ? (
              <WorkspaceState kind="empty">
                {t("accounting.discovery.noSources")}
              </WorkspaceState>
            ) : visibleSources.length === 0 ? (
              <WorkspaceState
                kind="no-results"
                action={
                  <button type="button" onClick={clearSourceFilters}>
                    {t("accounting.discovery.clear")}
                  </button>
                }
              >
                {t("accounting.discovery.noSourceResults")}
              </WorkspaceState>
            ) : (
              <>
              <div className="table-wrap ac-tab__table ac-tab__table--sources">
                <table>
                  <thead>
                    <tr>
                      <th>{t("accounting.date")}</th>
                      <th>{t("accounting.sourceType")}</th>
                      <th>{t("accounting.descriptionLabel")}</th>
                      <th>{t("accounting.amount")}</th>
                      <th>{t("accounting.reference")}</th>
                      <th>{t("accounting.action")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedSources.pageRows.map((source) => (
                      <tr key={`${source.source_type}-${source.source_id}`}>
                        <td className="ac-tab__num">{source.accounting_date}</td>
                        <td>{sourceTypeLabel(source.source_type, i18n.language.startsWith("ar") ? "ar" : "en")}</td>
                        <td className="ac-tab__wide">{localizeJournalDescription(source.description, textLang)}</td>
                        <td className="ac-tab__num">{formatMoney(source.amount)}</td>
                        <td className="ac-tab__num">{source.reference ?? "—"}</td>
                        <td>
                          {canCreateJournal && (
                            <button
                              className="primary ac-tab__primary"
                              disabled={saving}
                              onClick={() => void createSourceJournal(source)}
                            >
                              {t("accounting.createDraft")}
                            </button>
                          )}
                          {canCreateJournal && source.source_type === "obligation" && source.context?.obligation_source_type === "manual" && (
                            <>
                              <button disabled={saving} onClick={() => setRecognition(recognition?.id === source.source_id ? null : { id: source.source_id, debit: "", credit: "" })}>
                                {t("accounting.recognition.prepare")}
                              </button>
                              {recognition?.id === source.source_id && (
                                <div className="ac-tab__recognition">
                                  <p>{t(source.context?.direction === "payable" ? "accounting.recognition.hintPayable" : "accounting.recognition.hintReceivable")}</p>
                                  {(["debit", "credit"] as const).map((side) => (
                                    <label key={side}>
                                      {t(side === "debit" ? "accounting.recognition.debitAccount" : "accounting.recognition.creditAccount")}
                                      <select value={recognition[side]} onChange={(e) => setRecognition({ ...recognition, [side]: e.target.value })}>
                                        <option value="">{t("accounting.recognition.chooseAccount")}</option>
                                        {accounts.filter((a) => a.is_active).map((a) => (
                                          <option key={a.id} value={a.id}>{a.code} — {accountName(a)}</option>
                                        ))}
                                      </select>
                                    </label>
                                  ))}
                                  <button className="primary" disabled={saving || !recognition.debit || !recognition.credit} onClick={() => void createRecognitionDraft(source)}>
                                    {t("accounting.recognition.createDraft")}
                                  </button>
                                </div>
                              )}
                            </>
                          )}
                          {canCreateJournal && review?.id === source.source_id && (
                            <div className="ac-tab__recognition">
                              <p>{t("accounting.recognition.reviewHint")}</p>
                              {review.candidates.map((c) => {
                                const a = accounts.find((x) => x.id === c.account_id);
                                return (
                                  <label key={c.account_id}>
                                    {a ? `${a.code} — ${accountName(a)}` : c.account_id} ({t("accounting.recognition.remaining")}: {formatMoney(c.remaining)})
                                    <input inputMode="decimal" value={review.amounts[c.account_id] ?? ""} onChange={(e) => setReview({ ...review, amounts: { ...review.amounts, [c.account_id]: e.target.value } })} />
                                  </label>
                                );
                              })}
                              <label>
                                {t("accounting.recognition.reviewReason")}
                                <input value={review.reason} maxLength={500} onChange={(e) => setReview({ ...review, reason: e.target.value })} />
                              </label>
                              <button className="primary" disabled={saving || !review.reason.trim() || !Object.values(review.amounts).some((v) => v.trim() !== "")} onClick={() => void createSourceJournal(source)}>
                                {t("accounting.recognition.reviewSubmit")}
                              </button>
                            </div>
                          )}
                          {canCreateJournal && source.source_type === "obligation_settlement" && (
                            <button
                              disabled={saving}
                              onClick={() => void createSourceJournal(source, true)}
                            >
                              {t("accounting.createBlankDraft")}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ListPager className="ac-approved__pager" current={pagedSources.current} count={pagedSources.count} onPage={pagedSources.setPage} />
              </>
            )}
          </section>
        </div>
      )}
      {!loading && tab === "journals" && (
        <div className="ac-tabview">
          {canCreateJournal && (
            <section className="ac-tab__card" aria-labelledby="accounting-journals-title">
              <div className="ac-tab__head">
                <h2 id="accounting-journals-title">{t("accounting.journals")}</h2>
              </div>
              <form className="ac-tab__row ac-tab__row--create" onSubmit={createJournal}>
                <label className="ac-tab__field">
                  <span>{t("accounting.fiscalYear")}</span>
                  <select key={journalScope?.status === "ready" ? journalScope.year.id : "none"} name="fiscal_year_id" required defaultValue={journalScope?.status === "ready" ? journalScope.year.id : undefined}>
                    {years.map((y) => (
                      <option key={y.id} value={y.id}>
                        {y.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="ac-tab__field">
                  <span>{t("accounting.date")}</span>
                  <DateInput name="accounting_date" required />
                </label>
                <label className="ac-tab__field ac-tab__field--grow">
                  <span>{t("accounting.descriptionLabel")}</span>
                  <input name="description" required maxLength={500} />
                </label>
                <label className="ac-tab__field">
                  <span>{t("accounting.reference")}</span>
                  <input name="reference" maxLength={200} />
                </label>
                <label className="ac-tab__field">
                  <span>{t("accounting.entryType")}</span>
                  <select name="entry_type">
                    <option value="standard">{t("accounting.standard")}</option>
                    <option value="opening_balance">
                      {t("accounting.opening")}
                    </option>
                  </select>
                </label>
                <button className="primary ac-tab__primary" disabled={saving}>
                  {t("accounting.createJournal")}
                </button>
              </form>
            </section>
          )}
          <div className="ac-tab__card ac-tab__filters">
            <WorkspaceToolbar
              className="ac-tab__toolbar ac-tab__toolbar--journals"
              ariaLabel={t("accounting.discovery.journalToolbar")}
              search={
                <label className="ac-tab__field">
                  <span>{t("accounting.discovery.journalSearch")}</span>
                  <input
                    type="search"
                    value={journalFilters.search}
                    onChange={(e) =>
                      updateJournalFilter("search", e.target.value)
                    }
                  />
                </label>
              }
              filters={
                <>
                  <label className="ac-tab__field">
                    <span>{t("accounting.status")}</span>
                    <select
                      value={journalFilters.status}
                      onChange={(e) =>
                        updateJournalFilter("status", e.target.value)
                      }
                    >
                      <option value="">
                        {t("accounting.discovery.allStatuses")}
                      </option>
                      <option value="draft">{t("accounting.draft")}</option>
                      <option value="posted">{t("accounting.posted")}</option>
                    </select>
                  </label>
                  <label className="ac-tab__field">
                    <span>{t("accounting.entryType")}</span>
                    <select
                      value={journalFilters.entryType}
                      onChange={(e) =>
                        updateJournalFilter("entryType", e.target.value)
                      }
                    >
                      <option value="">
                        {t("accounting.discovery.allEntryTypes")}
                      </option>
                      <option value="standard">{t("accounting.standard")}</option>
                      <option value="opening_balance">
                        {t("accounting.opening")}
                      </option>
                    </select>
                  </label>
                  <label className="ac-tab__field">
                    <span>{t("accounting.discovery.from")}</span>
                    <DateInput
                      value={journalFilters.from}
                      aria-invalid={journalRangeInvalid && !!journalFilters.from ? true : undefined}
                      onChange={(iso)=>updateJournalFilter("from", iso)
                      }
                    />
                  </label>
                  <label className="ac-tab__field">
                    <span>{t("accounting.discovery.to")}</span>
                    <DateInput
                      value={journalFilters.to}
                      aria-invalid={journalRangeInvalid && !!journalFilters.to ? true : undefined}
                      onChange={(iso)=>updateJournalFilter("to", iso)}
                    />
                  </label>
                </>
              }
              clearAction={
                Object.values(journalFilters).some(Boolean) ? (
                  <button type="button" className="ac-tab__ghost" onClick={clearJournalFilters}>
                    {t("accounting.discovery.clear")}
                  </button>
                ) : undefined
              }
            />
          </div>
          <div className={`ac-tab__journals${selected ? " has-selected" : ""}`}>
            <section className="ac-tab__card" aria-labelledby="accounting-register-title">
              <div className="ac-tab__head">
                <h2 id="accounting-register-title">{t("accounting.journalRegister")}</h2>
                {financialScope && (
                  <p className="ac-tab__context" role="status" data-testid="ac-journal-scope" dir="auto">
                    {journalScopeBlocked
                      ? t(journalScope?.status === "unavailable" ? "accounting.scope.unavailable" : "accounting.scope.pending")
                      : t("accounting.scope.journalsEffective", {
                          from: journalFrom || t("accounting.scope.noLimit"),
                          fromSource: t(journalFilters.from ? "accounting.scope.sourceManual" : journalFrom ? "accounting.scope.sourcePeriod" : "accounting.scope.sourceNone"),
                          to: journalTo || t("accounting.scope.noLimit"),
                          toSource: t(journalFilters.to ? "accounting.scope.sourceManual" : journalTo ? "accounting.scope.sourcePeriod" : "accounting.scope.sourceNone"),
                        })}
                  </p>
                )}
                <span className="ac-tab__muted" role="status" aria-live="polite">
                  {t("accounting.discovery.journalCount", { count: visibleJournals.length })}
                </span>
              </div>
              {journalRangeInvalid ? (
                <WorkspaceState
                  tone="error"
                  action={
                    <button type="button" onClick={clearJournalFilters}>
                      {t("accounting.discovery.clear")}
                    </button>
                  }
                >
                  <span data-testid="ac-journal-range-invalid" dir="auto">
                    {t("accounting.discovery.rangeInvalid", {
                      from: journalFrom,
                      fromSource: t(journalFilters.from ? "accounting.scope.sourceManual" : "accounting.scope.sourcePeriod"),
                      to: journalTo,
                      toSource: t(journalFilters.to ? "accounting.scope.sourceManual" : "accounting.scope.sourcePeriod"),
                    })}
                  </span>
                </WorkspaceState>
              ) : journals.length === 0 ? (
                <WorkspaceState kind="empty">
                  {t("accounting.discovery.noJournals")}
                </WorkspaceState>
              ) : visibleJournals.length === 0 ? (
                <WorkspaceState
                  kind="no-results"
                  action={
                    <button type="button" onClick={clearJournalFilters}>
                      {t("accounting.discovery.clear")}
                    </button>
                  }
                >
                  {t("accounting.discovery.noJournalResults")}
                </WorkspaceState>
              ) : (
                <>
                <div className="table-wrap ac-tab__table ac-tab__table--register">
                  <table>
                    <thead>
                      <tr>
                        <th>{t("accounting.date")}</th>
                        <th>{t("accounting.descriptionLabel")}</th>
                        <th>{t("accounting.status")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedJournals.pageRows.map((j) => (
                        <tr key={j.id} className={selected?.id === j.id ? "is-selected" : undefined}>
                          <td className="ac-tab__num">{j.accounting_date}</td>
                          <td className="ac-tab__wide">
                            <button type="button" className="ac-tab__rowlink" onClick={() => void openJournal(j)}>
                              <span className="ac-tab__sr">{j.accounting_date} · </span>
                              {journalDescription(j)}
                            </button>
                          </td>
                          <td>
                            <StatusBadge status={j.status}>
                              {t(`accounting.${j.status}`)}
                            </StatusBadge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <ListPager className="ac-approved__pager" current={pagedJournals.current} count={pagedJournals.count} onPage={pagedJournals.setPage} />
                </>
              )}
            </section>
            {selected && (
              <section className="ac-tab__card accounting-editor ac-tab__editor" aria-labelledby="accounting-selected-title">
                <div className="ac-tab__head">
                  <h2 id="accounting-selected-title">{t("accounting.selectedJournal")}</h2>
                  <span className={`ac-tab__pill is-${selected.status}`}>{t(`accounting.${selected.status}`)}</span>
                </div>
                <h3>{journalDescription(selected)}</h3>
                {lines.map((l, i) => (
                  <div className="journal-line ac-tab__line" key={i}>
                    <div className="ac-tab__field ac-tab__field--full">
                      <span aria-hidden="true">{t("accounting.account")}</span>
                      <select
                        value={l.account_id}
                        disabled={selected.status === "posted" || !canEditJournal}
                        onChange={(e) =>
                          setLines((v) =>
                            v.map((x, n) =>
                              // A bank link belongs to the bank ledger account it was chosen for.
                              n === i ? { ...x, account_id: e.target.value, bank_transaction_id: null } : x,
                            ),
                          )
                        }
                      >
                        <option value="">{t("accounting.account")}</option>
                        {accounts.map((a) => (
                          <option disabled={!a.is_active} key={a.id} value={a.id}>
                            {a.code} — {accountName(a)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="ac-tab__field">
                      <span aria-hidden="true">{t("accounting.debit")}</span>
                      <input
                        aria-label={t("accounting.debit")}
                        type="text"
                        inputMode="decimal"
                        aria-invalid={!!amountErrors[`${i}-debit`]}
                        aria-describedby={amountErrors[`${i}-debit`] ? `journal-amount-error-${i}-debit` : undefined}
                        value={l.debit}
                        disabled={selected.status === "posted" || !canEditJournal}
                        onChange={(e) => {
                          setAmountErrors((v) => ({ ...v, [`${i}-debit`]: false }));
                          setLines((v) =>
                            v.map((x, n) =>
                              n === i ? { ...x, debit: e.target.value } : x,
                            ),
                          );
                        }}
                      />
                      {amountErrors[`${i}-debit`] && <span id={`journal-amount-error-${i}-debit`} role="alert">{t("accounting.invalidAmount")}</span>}
                    </div>
                    <div className="ac-tab__field">
                      <span aria-hidden="true">{t("accounting.credit")}</span>
                      <input
                        aria-label={t("accounting.credit")}
                        type="text"
                        inputMode="decimal"
                        aria-invalid={!!amountErrors[`${i}-credit`]}
                        aria-describedby={amountErrors[`${i}-credit`] ? `journal-amount-error-${i}-credit` : undefined}
                        value={l.credit}
                        disabled={selected.status === "posted" || !canEditJournal}
                        onChange={(e) => {
                          setAmountErrors((v) => ({ ...v, [`${i}-credit`]: false }));
                          setLines((v) =>
                            v.map((x, n) =>
                              n === i ? { ...x, credit: e.target.value } : x,
                            ),
                          );
                        }}
                      />
                      {amountErrors[`${i}-credit`] && <span id={`journal-amount-error-${i}-credit`} role="alert">{t("accounting.invalidAmount")}</span>}
                    </div>
                    <JournalLineBankLink
                      line={l}
                      bank={journalBank}
                      disabled={saving || !canEditJournal}
                      onChange={(id) => setLines((v) => v.map((x, n) => (n === i ? { ...x, bank_transaction_id: id } : x)))}
                    />
                  </div>
                ))}
                <div
                  className={`ac-tab__totals ${balanced ? "balanced" : "unbalanced"}`}
                >
                  <div><span>{t("accounting.totalDebit")}</span><strong>{totals.valid ? formatMoney(totals.debit) : "—"}</strong></div>
                  <div><span>{t("accounting.totalCredit")}</span><strong>{totals.valid ? formatMoney(totals.credit) : "—"}</strong></div>
                  <span className={`ac-tab__pill ${balanced ? "is-balanced" : "is-unbalanced"}`}>
                    {t(
                      balanced ? "accounting.balanced" : "accounting.unbalanced",
                    )}
                  </span>
                </div>
                {selected.status === "draft" && canDeleteJournal && selected.entry_type === "standard" && (
                  <div className="ac-tab__actions">
                    <DeleteRecordAction
                      kind="journal"
                      url={`/api/journals/${selected.id}`}
                      name={selected.description}
                      onUnauthorized={onUnauthorized}
                      onDeleted={async () => { setSelected(null); mutationSucceeded(); await load(true); }}
                    />
                  </div>
                )}
                {selected.status === "posted" && (selected.reversal_of_journal_id || selected.reversed_by_journal_id || (selected.source_type && !(canReverseJournal && CORRECTABLE_SOURCES.includes(selected.source_type)))) && (
                  <p className="ac-tab__hint" role="note">
                    {t(selected.reversal_of_journal_id ? "journalReversal.reversalOf" : selected.reversed_by_journal_id ? "journalReversal.reversedBy" : "journalReversal.systemGenerated")}
                  </p>
                )}
                {selected.status === "posted" && canReverseJournal && selected.entry_type === "standard" && !selected.source_type && !selected.reversal_of_journal_id && !selected.reversed_by_journal_id && (
                  <div className="ac-tab__actions">
                    <ReverseJournalAction
                      journalId={selected.id}
                      journalDate={selected.accounting_date}
                      onUnauthorized={onUnauthorized}
                      onReversed={async () => { setSelected(null); mutationSucceeded(); await load(true); }}
                    />
                  </div>
                )}
                {selected.status === "posted" && canReverseJournal && selected.entry_type === "standard" && CORRECTABLE_SOURCES.includes(selected.source_type ?? "") && !selected.reversal_of_journal_id && !selected.reversed_by_journal_id && (
                  <div className="ac-tab__actions">
                    <CorrectPostedSource
                      key={selected.id}
                      journalId={selected.id}
                      sourceType={selected.source_type!}
                      onUnauthorized={onUnauthorized}
                      onCorrected={async () => { setSelected(null); mutationSucceeded(); await load(true); }}
                    />
                  </div>
                )}
                {selected.status === "draft" && (canEditJournal || canPost) && (
                  <div className="ac-tab__actions">
                    {canEditJournal && (
                      <>
                        <button className="ac-tab__ghost" onClick={() => setLines((v) => [...v, emptyLine()])}>
                          {t("accounting.addLine")}
                        </button>
                        <button
                          className="primary ac-tab__primary"
                          disabled={saving}
                          onClick={() => void saveLines()}
                        >
                          {t("common.save")}
                        </button>
                      </>
                    )}
                    {canPost && (
                      <button
                        className="primary ac-tab__primary"
                        disabled={
                          saving ||
                          !totals.valid ||
                          totals.debit !== totals.credit ||
                          totals.debit === "0.00" ||
                          lines.length < 2
                        }
                        onClick={() => void post()}
                      >
                        {t("accounting.post")}
                      </button>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>
      )}
      {!loading && tab === "trial" && (
        <div className="ac-tabview">
          <form
            className="ac-tab__card ac-tab__report-form"
            onSubmit={(e) => void report("trial", e)}
          >
            {reportScopePanel("trial")}
            {!globalReports && (
            <label className="ac-tab__field ac-tab__field--year">
              <span>{t("accounting.fiscalYear")}</span>
              <select name="fiscal_year_id" required>
                {years.map((y) => (
                  <option key={y.id} value={y.id}>
                    {y.name}
                  </option>
                ))}
              </select>
            </label>
            )}
            <button className="primary ac-tab__primary" disabled={scopeNotReady}>{t("accounting.run")}</button>
          </form>
          {externalNoticeView("trial")}
          <section className="ac-tab__card" aria-labelledby="accounting-trial-title">
            <div className="ac-tab__head">
              <h2 id="accounting-trial-title">{t("accounting.tabs.trial")}</h2>
              {reportScope.trial && <p className="ac-tab__context" dir="auto">{reportScope.trial}</p>}
            </div>
            {exportButtons(trialExport, true)}
            <div className="table-wrap ac-tab__table ac-tab__table--trial">
              <table>
                <thead>
                  <tr>
                    <th>{t("accounting.account")}</th>
                    <th>{t("accounting.debitMovement")}</th>
                    <th>{t("accounting.creditMovement")}</th>
                    <th>{t("accounting.balance")}</th>
                  </tr>
                </thead>
                <tbody>
                  {trial.map((r) => (
                    <tr key={r.account_id ?? r.id} className={Number(r.debit_balance) === 0 && Number(r.credit_balance) === 0 ? "is-zero-balance" : undefined}>
                      <td className="ac-tab__wide">
                        {r.code} — {accountName(r)}
                      </td>
                      <td className="ac-tab__num">
                        <span className="ac-tab__mobile-label">{t("accounting.debitMovement")}</span>
                        <bdi dir="ltr">{formatMoney(r.debit_movement)}</bdi>
                      </td>
                      <td className="ac-tab__num">
                        <span className="ac-tab__mobile-label">{t("accounting.creditMovement")}</span>
                        <bdi dir="ltr">{formatMoney(r.credit_movement)}</bdi>
                      </td>
                      <td className="ac-tab__balance-cell">
                        <span className="ac-tab__mobile-label">{t("accounting.balance")}</span>
                        <span className="ac-tab__balance">
                          {Number(r.debit_balance) > 0
                            ? <><bdi dir="ltr">{formatMoney(r.debit_balance)}</bdi> <span className="ac-tab__side">{t("accounting.debit")}</span></>
                            : <><bdi dir="ltr">{formatMoney(r.credit_balance)}</bdi> <span className="ac-tab__side">{t("accounting.credit")}</span></>}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {reportScope.trial && trial.length === 0 && (
                    <tr><td colSpan={4}>{t("accounting.trialEmpty")}</td></tr>
                  )}
                </tbody>
                {trial.length > 0 && (() => {
                  const debitBalance = sumAmounts(trial.map((r) => r.debit_balance));
                  const creditBalance = sumAmounts(trial.map((r) => r.credit_balance));
                  const balanced = debitBalance === creditBalance;
                  return (
                    <tfoot>
                      <tr className="is-strong">
                        <th scope="row">{t("accounting.statements.total")}</th>
                        <th className="ac-tab__num">
                          <span className="ac-tab__mobile-label">{t("accounting.debitMovement")}</span>
                          <bdi dir="ltr">{formatMoney(sumAmounts(trial.map((r) => r.debit_movement)))}</bdi>
                        </th>
                        <th className="ac-tab__num">
                          <span className="ac-tab__mobile-label">{t("accounting.creditMovement")}</span>
                          <bdi dir="ltr">{formatMoney(sumAmounts(trial.map((r) => r.credit_movement)))}</bdi>
                        </th>
                        <th className="ac-tab__balance-cell">
                          <span className="ac-tab__mobile-label">{t("accounting.balance")}</span>
                          <span className="ac-tab__balance">
                            <span>{t("accounting.debit")} <bdi dir="ltr">{formatMoney(debitBalance)}</bdi></span>{" "}
                            <span>{t("accounting.credit")} <bdi dir="ltr">{formatMoney(creditBalance)}</bdi></span>{" "}
                            <span className={`ac-tab__pill ${balanced ? "is-balanced" : "is-unbalanced"}`}>
                              {t(balanced ? "accounting.balanced" : "accounting.unbalanced")}
                            </span>
                          </span>
                        </th>
                      </tr>
                    </tfoot>
                  );
                })()}
              </table>
            </div>
          </section>
        </div>
      )}
      {!loading && tab === "ledger" && (
        <div className="ac-tabview">
          <form
            className="ac-tab__card ac-tab__report-form"
            onSubmit={(e) => void report("ledger", e)}
          >
            {reportScopePanel("ledger")}
            {!globalReports && (
            <label className="ac-tab__field ac-tab__field--year">
              <span>{t("accounting.fiscalYear")}</span>
              <select name="fiscal_year_id" required>
                {years.map((y) => (
                  <option key={y.id} value={y.id}>
                    {y.name}
                  </option>
                ))}
              </select>
            </label>
            )}
            <label className="ac-tab__field ac-tab__field--account">
              <span>{t("accounting.account")}</span>
              <select name="account_id" required>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} — {accountName(a)}
                  </option>
                ))}
              </select>
            </label>
            <button className="primary ac-tab__primary" disabled={scopeNotReady}>{t("accounting.run")}</button>
          </form>
          {externalNoticeView("ledger")}
          <section className="ac-tab__card" aria-labelledby="accounting-ledger-title">
            <div className="ac-tab__head">
              <h2 id="accounting-ledger-title">{t("accounting.tabs.ledger")}</h2>
              {reportScope.ledger && <p className="ac-tab__context" dir="auto">{reportScope.ledger}</p>}
            </div>
            {exportButtons(ledgerExport, true)}
            <div className="table-wrap ac-tab__table ac-tab__table--ledger">
              <table>
                <thead>
                  <tr>
                    <th>{t("accounting.date")}</th>
                    <th>{t("accounting.reference")}</th>
                    <th>{t("accounting.descriptionLabel")}</th>
                    <th>{t("accounting.debit")}</th>
                    <th>{t("accounting.credit")}</th>
                    <th>{t("accounting.balance")}</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((r) => (
                    <tr
                      key={r.line_id ?? `${r.journal_id}-${r.accounting_date}-${r.running_balance}`}
                    >
                      <td className="ac-tab__num">{r.accounting_date}</td>
                      <td className="ac-tab__num">{r.reference ?? r.journal_id.slice(0, 8)}</td>
                      <td className="ac-tab__wide">{localizeJournalDescription(r.description, textLang)}</td>
                      <td className="ac-tab__num">{formatMoney(r.debit)}</td>
                      <td className="ac-tab__num">{formatMoney(r.credit)}</td>
                      <td className="ac-tab__num">{formatMoney(r.running_balance)}</td>
                    </tr>
                  ))}
                  {reportScope.ledger && ledger.length === 0 && (
                    <tr><td colSpan={6}>{t("accounting.ledgerEmpty")}</td></tr>
                  )}
                </tbody>
                {ledger.length > 0 && (
                  <tfoot>
                    <tr className="is-strong">
                      <th scope="row" colSpan={3}>{t("accounting.ledgerTotals")}</th>
                      <th className="ac-tab__num">{sumAmounts(ledger.map((r) => r.debit))}</th>
                      <th className="ac-tab__num">{sumAmounts(ledger.map((r) => r.credit))}</th>
                      <th className="ac-tab__num">{ledger[ledger.length - 1]!.running_balance}</th>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </section>
        </div>
      )}
      {!loading && (tab === "financialPosition" || tab === "profitOrLoss" || tab === "changesInEquity" || tab === "cashFlow") && (
        <div className="ac-tabview">
          <form className="ac-tab__card ac-tab__report-form" onSubmit={(e) => void report(tab, e)}>
            {reportScopePanel(tab)}
            {!globalReports && <>
            <label className="ac-tab__field ac-tab__field--year"><span>{t("accounting.fiscalYear")}</span><select name="fiscal_year_id" required {...fieldA11y("report-fiscal_year_id", "fiscal_year_id" in reportFieldErrors)} {...(tab === "changesInEquity" || tab === "cashFlow" ? { value: changesInEquityYear?.id ?? "", onChange: (event) => setChangesInEquityYearId(event.target.value) } : {})}>{years.map((y) => <option key={y.id} value={y.id}>{y.name}</option>)}</select></label>
            {tab === "financialPosition" ? <label className="ac-tab__field ac-tab__field--date"><span>{t("accounting.statements.asOf")}</span><DateInput name="as_of_date" {...fieldA11y("report-as_of_date", "as_of_date" in reportFieldErrors)} defaultValue={years[0]?.end_date} required /></label> : <>
              <label className="ac-tab__field ac-tab__field--date"><span>{t("accounting.discovery.from")}</span><DateInput key={`${tab}-${changesInEquityYear?.id}-start`} name="start_date" {...fieldA11y("report-start_date", "start_date" in reportFieldErrors)} defaultValue={tab === "changesInEquity" ? changesInEquityYear?.start_date : years[0]?.start_date} required /></label>
              <label className="ac-tab__field ac-tab__field--date"><span>{t("accounting.discovery.to")}</span><DateInput key={`${tab}-${changesInEquityYear?.id}-end`} name="end_date" {...fieldA11y("report-end_date", "end_date" in reportFieldErrors)} defaultValue={tab === "changesInEquity" ? changesInEquityYear?.end_date : years[0]?.end_date} required /></label>
            </>}
              {Object.values(reportFieldErrors).some(Boolean) && <div className="ac-tab__field-errors">{Object.entries(reportFieldErrors).filter(([, m]) => m).map(([n, m]) => <FieldError key={n} id={`report-${n}-error`}>{m}</FieldError>)}</div>}
            </>}
            <button className="primary ac-tab__primary" disabled={scopeNotReady}>{t("accounting.run")}</button>
          </form>
          {externalNoticeView(tab as ReportKind)}
          {statementBlocked && <WorkspaceState tone="error">{t(tab === "cashFlow" ? "accounting.statements.cashFlowBlocked" : "accounting.statements.unmapped")}</WorkspaceState>}
          {tab === "cashFlow" && cashFlowBlockers.length > 0 && <ul className="ac-cash-flow-blockers" role="list">
            {cashFlowBlockers.map((blocker, index) => <li key={`${blocker.journal_id}-${index}`}>
              <span><bdi dir="ltr">{blocker.reference ? `${t("accounting.reference")}: ${blocker.reference} · ` : ""}{blocker.accounting_date}</bdi></span>
              <span>{t(`accounting.statements.cashFlowReasons.${blocker.reason}`)}</span>
              {blocker.accounts.map(account => <span key={account.account_id}><bdi dir="auto">{account.code} — {accountName(account)}</bdi></span>)}
              <span>{t(`accounting.statements.cashFlowActions.${blocker.reason}`)}</span>
              {blocker.reason === "unmapped" && canEditChart && canCloseYear && years.some(year => year.status === "closed") && blocker.accounts.map(account => <span key={`classify-${account.account_id}`}><button type="button" onClick={() => { setClassified(null); setFirstClassification({ ...account, id: account.account_id }); }}>{t("assetAccounting.firstAction", { code: account.code })}</button></span>)}
            </li>)}
          </ul>}
          {tab === "cashFlow" && classified && <p role="status">{t("assetAccounting.firstDone", { code: classified })}</p>}
          {firstClassification && <FirstCashFlowClassification account={firstClassification} onUnauthorized={onUnauthorized} onClose={() => setFirstClassification(null)} onDone={() => { setClassified(firstClassification.code); setFirstClassification(null); }} />}
          {statement && !statementBlocked && statement.statement === (tab === "financialPosition" ? "financial_position" : tab === "profitOrLoss" ? "profit_or_loss" : tab === "changesInEquity" ? "changes_in_equity" : "cash_flow") && <section className="ac-tab__card" aria-labelledby="accounting-statement-title">
            <div className="ac-tab__head"><h2 id="accounting-statement-title">{t(`accounting.tabs.${tab}`)}</h2>{reportScope[tab] && <p className="ac-tab__context" dir="auto">{reportScope[tab]}</p>}</div>
            {exportButtons(statementExportDoc, false)}
            {statement.pre_cutover && (() => {
              // Same lines (and text) as the export; only grouped: heading + intro, labelled facts, then limitation bullets.
              const [[title, intro], ...rest] = preCutoverLines(t, statement.pre_cutover);
              const facts = rest.filter(([label]) => label), notes = rest.filter(([label]) => !label);
              return <div role="note" aria-label={t("accounting.statements.preCutover.title")} className="ac-cutover-note" dir="auto">
                <p className="ac-cutover-note__title"><strong>{title}: </strong>{intro}</p>
                <dl className="ac-cutover-note__facts">{facts.map(([label, value], index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
                {notes.length > 0 && <ul className="ac-cutover-note__limits">{notes.map(([, value], index) => <li key={index}>{value}</li>)}</ul>}
              </div>;
            })()}
            <div className={`table-wrap ac-tab__table ac-tab__statement${tab === "changesInEquity" || tab === "cashFlow" ? " is-roomy" : ""}`}><table><tbody>
            {split && <tr className="is-section"><th>{t("accounting.account")}</th><th>{t("accounting.statements.preCutover.imported")}</th><th>{t("accounting.statements.preCutover.native")}</th><th>{t("accounting.statements.preCutover.amount")}</th></tr>}
            {statement.sections?.map((section) => <Fragment key={section.category}>
              <tr className="is-section"><th colSpan={split ? 4 : 2}>{t(`accounting.statements.categories.${section.category}`)}</th></tr>
              {section.accounts.map((account) => <tr key={`${account.account_id}:${account.kind ?? ""}`}><td>{statementRowLabel(t, account, accountName)}</td>{split && <><td>{formatMoney(account.imported_amount)}</td><td>{formatMoney(account.native_amount)}</td></>}<td>{formatMoney(account.amount)}</td></tr>)}
              {section.pre_cutover_lines?.map((line, index) => <tr key={`pre-${index}`} className="is-detail"><td dir="auto">{t("accounting.statements.preCutover.supplementLine")}: {line.label}</td><td>{formatMoney(line.amount)}</td></tr>)}
              <tr className="is-total"><th>{t("accounting.statements.total")}</th>{split && <><th>{formatMoney(section.imported_total)}</th><th>{formatMoney(section.native_total)}</th></>}<th>{formatMoney(section.total)}</th></tr>
            </Fragment>)}
            {tab === "profitOrLoss" && <tr className="is-strong"><th>{t("accounting.statements.profitOrLoss")}</th>{split && <><th>{formatMoney(split.imported)}</th><th>{formatMoney(split.native)}</th></>}<th>{formatMoney(statement.profit_or_loss)}</th></tr>}
            {tab === "financialPosition" && <>
              <tr className="is-strong"><th>{t("accounting.statements.currentPeriodEarnings")}</th><th>{formatMoney(statement.current_period_earnings)}</th></tr>
              <tr className="is-strong"><th>{t("accounting.statements.equation")}</th><td><span className={`ac-tab__pill ${statement.accounting_equation?.balanced ? "is-balanced" : "is-unbalanced"}`}>{statement.accounting_equation?.balanced ? t("accounting.balanced") : t("accounting.unbalanced")}</span></td></tr>
            </>}
            {tab === "changesInEquity" && <>
              <tr><td>{t("accounting.statements.openingEquity")}</td><td>{formatMoney(statement.opening_equity)}</td></tr>
              {statement.restated_opening_equity !== undefined && <>
                <tr><td>{t("assetAccounting.priorPeriodAdjustments")}</td><td>{formatMoney(statement.prior_period_adjustments)}</td></tr>
                <tr><td>{t("assetAccounting.restatedOpeningEquity")}</td><td>{formatMoney(statement.restated_opening_equity)}</td></tr>
              </>}
              <tr><td>{t("accounting.statements.directEquityMovements")}</td><td>{formatMoney(statement.direct_equity_movements)}</td></tr>
              {statement.pre_cutover_equity && Object.entries(statement.pre_cutover_equity.movements_by_type).filter(([, amount]) => amount !== "0.00").map(([type, amount]) => <tr key={`pre-${type}`} className="is-detail"><td>{t("accounting.statements.preCutover.supplementLine")}: {t(`accounting.statements.preCutover.movement.${type}`)}</td><td>{formatMoney(amount)}</td></tr>)}
              {statement.equity_accounts?.map((account) => <tr key={account.account_id} className="is-detail"><td>{account.code} — {accountName(account)}</td><td>{formatMoney(account.amount)}</td></tr>)}
              <tr><td>{t("accounting.statements.currentPeriodEarnings")}</td><td>{formatMoney(statement.current_period_earnings)}</td></tr>
              <tr className="is-strong"><th>{t("accounting.statements.closingEquity")}</th><th>{formatMoney(statement.closing_equity)}</th></tr>
              <tr className="is-strong is-recon"><th>{t("accounting.statements.reconciliation")}</th><td><span className="ac-tab__recon"><span><bdi dir="ltr">{formatMoney(statement.reconciliation?.expected)} / {formatMoney(statement.reconciliation?.actual)} ({formatMoney(statement.reconciliation?.difference)})</bdi></span><span className="ac-tab__sr"> — </span><span className={`ac-tab__pill ${statement.reconciliation?.balanced ? "is-balanced" : "is-unbalanced"}`}>{statement.reconciliation?.balanced ? t("accounting.balanced") : t("accounting.unbalanced")}</span></span></td></tr>
            </>}
            {tab === "cashFlow" && <>
              {statement.fx_effect !== undefined && <tr><td>{t("accounting.statements.preCutover.fxEffect")}</td><td>{formatMoney(statement.fx_effect)}</td></tr>}
              <tr><td>{t("accounting.statements.openingCash")}</td><td>{formatMoney(statement.opening_cash_and_cash_equivalents)}</td></tr>
              <tr><td>{t("accounting.statements.netCashChange")}</td><td>{formatMoney(statement.net_change_in_cash_and_cash_equivalents)}</td></tr>
              <tr className="is-strong"><th>{t("accounting.statements.closingCash")}</th><th>{formatMoney(statement.closing_cash_and_cash_equivalents)}</th></tr>
              <tr className="is-strong is-recon"><th>{t("accounting.statements.cashReconciliation")}</th><td><span className="ac-tab__recon"><span><bdi dir="ltr">{formatMoney(statement.reconciliation?.expected)} / {formatMoney(statement.reconciliation?.actual)} ({formatMoney(statement.reconciliation?.difference)})</bdi></span><span className="ac-tab__sr"> — </span><span className={`ac-tab__pill ${statement.reconciliation?.balanced ? "is-balanced" : "is-unbalanced"}`}>{statement.reconciliation?.balanced ? t("accounting.balanced") : t("accounting.unbalanced")}</span></span></td></tr>
            </>}
          </tbody></table></div>{tab === "cashFlow" && showsVatNote(statement) && <p className="ac-mapping__note">{t("assetAccounting.cashFlowVatNote")}</p>}</section>}
        </div>
      )}
    </section>
  );
}
