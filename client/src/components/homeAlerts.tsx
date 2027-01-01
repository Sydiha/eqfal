import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

export type HomeAlert = {
  key: string;
  class: 'needs_action_now' | 'upcoming_due' | 'needs_review_completion';
  ownership: 'current_user' | 'waiting_for_accountant' | 'waiting_for_team' | 'upcoming';
  count: number;
  destination: 'obligations' | 'documents' | 'banks' | 'monthlyPayroll' | 'corrections' | 'monthlyClose' | 'sales' | 'purchases' | 'vat' | 'annualClosing';
  parameters: Record<string, string>;
};

export type HomeAlertsState = {
  /** Company the alerts belong to; alerts of another company are never shown under this one. */
  companyId: string;
  status: 'idle' | 'loading' | 'ready' | 'error' | 'denied';
  alerts: HomeAlert[];
  reload: () => void;
};

// The server only returns alert groups the caller can view; mirror that so no request is made without access.
export const canViewHomeAlerts = (capabilities: readonly string[]) =>
  ['obligation.view', 'document.view', 'bank.view', 'payroll.view', 'correction.view', 'monthly_close.view', 'invoice.view', 'vat.view', 'tax_workpaper.view', 'custody.view'].some(capability => capabilities.includes(capability));

/** Alerts that need someone to act now; upcoming-due items are informational and never counted. */
export const isActionable = (alert: HomeAlert) => alert.count > 0 && alert.class !== 'upcoming_due';

export const visibleHomeAlerts = (alerts: readonly HomeAlert[]) => {
  const seen = new Set<string>();
  return alerts.filter(alert => {
    if (alert.count <= 0 || seen.has(alert.key)) return false;
    seen.add(alert.key);
    return true;
  });
};

/** Bell count: only the current user's own actionable items. */
export const actionableCount = (alerts: readonly HomeAlert[]) =>
  visibleHomeAlerts(alerts).filter(alert => isActionable(alert) && alert.ownership === 'current_user').reduce((sum, alert) => sum + alert.count, 0);

const HomeAlertsContext = createContext<HomeAlertsState | null>(null);
export const useHomeAlerts = () => useContext(HomeAlertsContext);

export function HomeAlertsProvider({ capabilities, companyId, onUnauthorized, children }: { capabilities: readonly string[]; companyId: string; onUnauthorized: () => void; children: ReactNode }) {
  const allowed = canViewHomeAlerts(capabilities);
  const [state, setState] = useState<Pick<HomeAlertsState, 'status' | 'alerts'>>({ status: allowed ? 'loading' : 'denied', alerts: [] });
  const [tick, setTick] = useState(0);
  const loadedFor = useRef<string | null>(null);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const reload = useCallback(() => setTick(value => value + 1), []);

  useEffect(() => {
    if (!allowed || !companyId) {
      setState({ status: allowed ? 'idle' : 'denied', alerts: [] });
      return;
    }
    let cancelled = false;
    // Keep the previous list while refreshing the SAME company; a company switch starts empty so another company's counts never show.
    setState(current => ({ status: 'loading', alerts: loadedFor.current === companyId ? current.alerts : [] }));
    loadedFor.current = companyId;
    void (async () => {
      try {
        const response = await fetch('/api/home-alerts', { credentials: 'same-origin' });
        if (cancelled) return;
        if (response.status === 401) { unauthorized.current(); return; }
        if (response.status === 403) { setState({ status: 'denied', alerts: [] }); return; }
        if (!response.ok) throw new Error(String(response.status));
        const payload = (await response.json()) as { alerts?: HomeAlert[] };
        if (!cancelled) setState({ status: 'ready', alerts: Array.isArray(payload.alerts) ? payload.alerts : [] });
      } catch {
        if (!cancelled) setState({ status: 'error', alerts: [] });
      }
    })();
    return () => { cancelled = true; };
  }, [allowed, companyId, tick]);

  const value = useMemo(() => ({ ...state, companyId, reload }), [state, companyId, reload]);
  return <HomeAlertsContext.Provider value={value}>{children}</HomeAlertsContext.Provider>;
}

export type HomeAlertItem = {
  id: string; label: string; date: string | null; amount: string | null; reason: string; action: string; days: number | null;
  destination: HomeAlert['destination']; parameters: Record<string, string>; blockers?: Record<string, number>;
};

/** Affected records behind one alert (fetched on demand, scoped by the server to the active company and caller capabilities). */
export async function fetchAlertItems(key: string, signal?: AbortSignal): Promise<{ status: 'ok'; items: HomeAlertItem[] } | { status: 'denied' | 'error' | 'unauthorized' }> {
  try {
    const response = await fetch(`/api/home-alerts/${encodeURIComponent(key)}/items`, { credentials: 'same-origin', signal });
    if (response.status === 401) return { status: 'unauthorized' };
    if (response.status === 403 || response.status === 404) return { status: 'denied' };
    if (!response.ok) return { status: 'error' };
    const payload = (await response.json()) as { items?: HomeAlertItem[] };
    return { status: 'ok', items: Array.isArray(payload.items) ? payload.items : [] };
  } catch {
    return { status: 'error' };
  }
}

const ITEM_TEXT: Record<string, { ar: string; en: string }> = {
  obligation_overdue: { ar: 'متأخر {days} يوماً عن تاريخ الاستحقاق', en: '{days} days past its due date' },
  obligation_due_soon: { ar: 'يستحق خلال {days} يوماً', en: 'Due in {days} days' },
  obligation_unconfirmed: { ar: 'الالتزام غير مؤكد', en: 'Obligation is not confirmed' },
  document_uploaded: { ar: 'مرفوع ولم يُراجع بعد', en: 'Uploaded and not yet reviewed' },
  document_needs_review: { ar: 'يحتاج مراجعة', en: 'Needs review' },
  document_incomplete: { ar: 'بيانات المستند ناقصة', en: 'Document details are missing' },
  bank_unmatched: { ar: 'لم تُربط الحركة بمستند أو التزام', en: 'Not linked to a document or obligation' },
  bank_matched: { ar: 'مطابَقة وتنتظر التسوية', en: 'Matched, awaiting reconciliation' },
  payroll_draft_pending: { ar: 'مسودة الرواتب لم تُعتمد', en: 'Payroll draft is not approved' },
  invoice_submitted: { ar: 'الفاتورة مُرسلة وتنتظر الاعتماد', en: 'The invoice is submitted and awaits approval' },
  payroll_not_posted: { ar: 'الرواتب معتمدة ولم يُرحَّل قيدها', en: 'Payroll is approved, but its journal is not posted' },
  vat_period_missing: { ar: 'انتهت الفترة الضريبية ولم تُنشأ في النظام', en: 'The VAT period ended and was never created' },
  vat_period_open: { ar: 'انتهت الفترة الضريبية وما زالت مفتوحة', en: 'The VAT period ended and is still open' },
  vat_return_not_filed: { ar: 'الفترة مقفلة ولم يُسجَّل تقديم الإقرار', en: 'The period is closed, but no filed return is recorded' },
  tax_workpaper_not_approved: { ar: 'انتهت السنة ولم تُعتمد ورقة عمل الزكاة أو الضريبة', en: 'The year ended, but its Zakat or tax working paper is not approved' },
  custody_balance: { ar: 'عهدة مفتوحة وعليها رصيد لم يُسوَّ', en: 'Open custody with an unsettled balance' },
  correction_assessment: { ar: 'حالة تصحيح بانتظار التقييم', en: 'Correction case awaiting assessment' },
  correction_approval: { ar: 'حالة تصحيح بانتظار الاعتماد', en: 'Correction case awaiting approval' },
  correction_posting: { ar: 'حالة تصحيح معتمدة لم تُرحَّل', en: 'Approved correction not yet posted' },
  monthly_close_blocked: { ar: 'انتهت الفترة وفيها بنود تمنع الإقفال', en: 'The period ended and has items blocking its close' },
  policy_not_activated: { ar: 'الشركة جاهزة، ولم تُفعّل السياسات المعتمدة بعد', en: 'The company is ready, but the approved policies are not active yet' },
  policy_bank_account_unlinked: { ar: 'الحساب البنكي غير مربوط بحساب في الدفاتر', en: 'The bank account is not linked to a ledger account' },
  policy_accounting_currency_missing: { ar: 'لا يوجد ملف محاسبي معتمد يحدد العملة', en: 'No approved accounting profile with a currency' },
  policy_bank_currency_unsupported: { ar: 'عملة الحساب تختلف عن العملة المحاسبية، ولا تُطابق آلياً', en: 'The account currency differs from the accounting currency and cannot be reconciled' },
  monthly_close_ready: { ar: 'انتهت الفترة وهي جاهزة للإقفال', en: 'The period ended and is ready to close' },
};
const ACTION_TEXT: Record<string, { ar: string; en: string }> = {
  settle_obligation: { ar: 'سجّل تسوية أو راجع تاريخ الاستحقاق', en: 'Record a settlement or review the due date' },
  confirm_obligation: { ar: 'أكّد الالتزام أو ألغه', en: 'Confirm or cancel the obligation' },
  review_document: { ar: 'راجع المستند واعتمده أو ارفضه', en: 'Review, then approve or reject the document' },
  complete_document: { ar: 'أكمل البيانات الناقصة', en: 'Complete the missing details' },
  match_transaction: { ar: 'اربط الحركة بمستند أو التزام', en: 'Link the transaction to a document or obligation' },
  reconcile_transaction: { ar: 'أكمل تسوية الحركة', en: 'Complete the reconciliation' },
  approve_payroll: { ar: 'راجع المسودة ثم اعتمدها', en: 'Review the draft, then approve it' },
  approve_invoice: { ar: 'راجع الفاتورة ثم اعتمدها أو أعدها', en: 'Review the invoice, then approve or return it' },
  post_payroll: { ar: 'رحّل قيد الرواتب', en: 'Post the payroll journal' },
  vat_period_missing: { ar: 'أنشئ الفترة الضريبية', en: 'Create the VAT period' },
  vat_period_open: { ar: 'راجع الفترة ثم أقفلها', en: 'Review the period, then close it' },
  vat_return_not_filed: { ar: 'جهّز الإقرار وسجّل تقديمه', en: 'Prepare the return and record its filing' },
  complete_tax_workpaper: { ar: 'أكمل ورقة العمل واعتمدها', en: 'Complete and approve the working paper' },
  settle_custody: { ar: 'سجّل المصروفات أو المبلغ المعاد', en: 'Record the expenses or the returned amount' },
  correction_assessment: { ar: 'قيّم أثر التصحيح', en: 'Assess the correction' },
  correction_approval: { ar: 'اعتمد التصحيح أو ارفضه', en: 'Approve or reject the correction' },
  correction_posting: { ar: 'رحّل قيد التصحيح', en: 'Post the correction entry' },
  policy_activate: { ar: 'يفعّلها مدير النظام من «السياسات المعتمدة»، أو اختر «إلزامي» في إعداد فحص الإقفال', en: 'A System Admin activates them under Approved policies, or choose Enforced in the closing check setting' },
  policy_bank_account_unlinked: { ar: 'اربط الحساب البنكي بحساب نقدي في الدفاتر', en: 'Link the bank account to a cash account in the ledger' },
  policy_accounting_currency_missing: { ar: 'أكمل الملف المحاسبي للشركة واعتمده', en: 'Complete and approve the company accounting profile' },
  policy_bank_currency_unsupported: { ar: 'أبقِ الفحص على «تحذير فقط» لهذه الشركة', en: 'Keep the check on warning only for this company' },
  clear_blockers: { ar: 'عالج البنود المانعة ثم أقفل الفترة', en: 'Clear the blocking items, then close the period' },
  close_period: { ar: 'أقفل الفترة', en: 'Close the period' },
};
const BLOCKER_TEXT: Record<string, { ar: string; en: string }> = {
  documents: { ar: 'مستندات', en: 'documents' }, obligations: { ar: 'التزامات', en: 'obligations' }, bank_transactions: { ar: 'حركات بنكية', en: 'bank transactions' },
  vat: { ar: 'ضريبة القيمة المضافة', en: 'VAT' }, ledger: { ar: 'قيود', en: 'journals' }, assets: { ar: 'أصول', en: 'assets' },
  opening_balances: { ar: 'أرصدة افتتاحية', en: 'opening balances' }, periodic_adjustments: { ar: 'تسويات دورية', en: 'periodic adjustments' },
  hidden: { ar: 'بنود أخرى لا تملك صلاحية عرضها', en: 'other items you cannot view' },
};

export function describeAlertItem(item: HomeAlertItem, isArabic: boolean) {
  const lang = isArabic ? 'ar' : 'en';
  const reason = (ITEM_TEXT[item.reason]?.[lang] ?? item.reason).replace('{days}', String(item.days ?? 0));
  const action = ACTION_TEXT[item.action]?.[lang] ?? item.action;
  const blockers = item.blockers
    ? Object.entries(item.blockers).filter(([, count]) => count > 0).map(([name, count]) => name === 'hidden' ? BLOCKER_TEXT.hidden[lang] : `${count} ${BLOCKER_TEXT[name]?.[lang] ?? name}`)
    : [];
  return { reason, action, blockers };
}
