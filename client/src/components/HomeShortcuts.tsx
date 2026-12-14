import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { canShowNavigationPage, type NavigationPage } from "./navigationVisibility";
import { NAV_GROUPS } from "./AppShell";
import { IconSales, IconPurchases, IconDocuments, IconBanks, IconObligations, IconAccounting, IconOpeningBalances, IconPeriodicAdjustments, IconFixedAssets, IconVAT, IconMonthlyClose, IconAnnualClose, IconFiscalYears, IconPartners, IconCompanyProfile } from "./EqfalIcons";

/** A quick-access shortcut opens an existing page (optionally one of its existing sections). */
type Shortcut = { id: string; page: NavigationPage; query?: Record<string, string>; labelAr?: string; labelEn?: string };

export const MAX_HOME_SHORTCUTS = 8;

// Owner-approved defaults, in display order.
const DEFAULT_SHORTCUTS: Shortcut[] = [
  { id: "sales", page: "sales" },
  { id: "purchases", page: "purchases" },
  { id: "documents", page: "documents" },
  { id: "banks", page: "banks", query: { section: "reconciliation" }, labelAr: "البنوك والتسويات", labelEn: "Banking and Reconciliation" },
  { id: "obligations", page: "obligations", labelAr: "الذمم المدينة والدائنة", labelEn: "Receivables and Payables" },
  { id: "monthlyPayroll", page: "monthlyPayroll" },
  { id: "accounting", page: "accounting", query: { accountingTab: "journals" }, labelAr: "القيود المحاسبية", labelEn: "Accounting Entries" },
  { id: "monthlyClose", page: "monthlyClose" },
];
export const DEFAULT_HOME_SHORTCUT_IDS = DEFAULT_SHORTCUTS.map((s) => s.id);

// Every other sidebar page can be chosen; system-wide administration pages are left out.
const EXCLUDED: readonly NavigationPage[] = ["companies", "access", "home", "account"];
const CATALOG: Shortcut[] = [
  ...DEFAULT_SHORTCUTS,
  ...NAV_GROUPS.flatMap((g) => g.pages)
    .filter((page) => !EXCLUDED.includes(page) && !DEFAULT_SHORTCUTS.some((s) => s.id === page))
    .map((page) => ({ id: page, page })),
];

// Reuses the sidebar's EQFAL icons so each shortcut matches its page; presentation only.
type ShortcutIconComponent = React.FC<{ size?: number; stroke?: number; className?: string }>;
const SHORTCUT_ICONS: Partial<Record<string, ShortcutIconComponent>> = {
  sales: IconSales, purchases: IconPurchases, documents: IconDocuments, banks: IconBanks, obligations: IconObligations,
  accounting: IconAccounting, invoiceMappings: IconAccounting, openingBalances: IconOpeningBalances, periodicAdjustments: IconPeriodicAdjustments,
  assets: IconFixedAssets, vat: IconVAT, monthlyClose: IconMonthlyClose, annualClosing: IconAnnualClose, corrections: IconAnnualClose,
  fiscalYears: IconFiscalYears, partners: IconPartners, relatedParties: IconPartners, groupAccounting: IconPartners,
  employeeCosts: IconPartners, monthlyPayroll: IconPartners, companyProfile: IconCompanyProfile,
};

const storageKey = (userId: string) => `eqfal.home.shortcuts.${userId}`;

export function readHomeShortcuts(userId: string | undefined): string[] {
  if (!userId) return DEFAULT_HOME_SHORTCUT_IDS;
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey(userId)) ?? "null");
    if (!Array.isArray(parsed)) return DEFAULT_HOME_SHORTCUT_IDS;
    return parsed.filter((id): id is string => typeof id === "string" && CATALOG.some((s) => s.id === id)).slice(0, MAX_HOME_SHORTCUTS);
  } catch {
    return DEFAULT_HOME_SHORTCUT_IDS;
  }
}

function writeHomeShortcuts(userId: string | undefined, ids: string[]) {
  if (!userId) return;
  try { window.localStorage.setItem(storageKey(userId), JSON.stringify(ids)); } catch { /* preference only */ }
}

const ShortcutIcon = () => (
  <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13 3 4 14h7l-1 7 9-11h-7z" /></svg>
);

export function HomeShortcuts({ capabilities, userId, navigate, navigateToDestination }: {
  capabilities: readonly string[];
  userId?: string;
  navigate: (page: NavigationPage) => void;
  navigateToDestination: (page: NavigationPage, query: Record<string, string>) => void;
}) {
  const { t, i18n } = useTranslation();
  const isArabic = i18n.language.startsWith("ar");
  const [selected, setSelected] = useState<string[]>(() => readHomeShortcuts(userId));
  const [editing, setEditing] = useState(false);
  useEffect(() => { setSelected(readHomeShortcuts(userId)); }, [userId]);

  // Only pages the user may open are shown or offered; a stored unauthorized choice stays hidden.
  const allowed = CATALOG.filter((s) => canShowNavigationPage(s.page, capabilities));
  const visible = selected.map((id) => allowed.find((s) => s.id === id)).filter((s): s is Shortcut => Boolean(s)).slice(0, MAX_HOME_SHORTCUTS);
  const label = (s: Shortcut) =>
    (isArabic ? s.labelAr : s.labelEn) ?? (s.page === "sales" ? t("nav.salesInvoices") : s.page === "purchases" ? t("nav.purchaseInvoices") : t(`nav.${s.page}`));
  const update = (ids: string[]) => { setSelected(ids); writeHomeShortcuts(userId, ids); };
  const visibleIds = visible.map((s) => s.id);
  const toggle = (id: string) => {
    if (visibleIds.includes(id)) update(visibleIds.filter((x) => x !== id));
    else if (visibleIds.length < MAX_HOME_SHORTCUTS) update([...visibleIds, id]);
  };
  const open = (s: Shortcut) => (s.query ? navigateToDestination(s.page, s.query) : navigate(s.page));

  return (
    <section className="home__card home__shortcuts" aria-labelledby="home-shortcuts-title">
      <div className="home__card-head">
        <h2 id="home-shortcuts-title" className="home__card-title"><span className="home__card-title-icon home__card-title-icon--gold"><ShortcutIcon /></span>{isArabic ? "الوصول السريع" : "Quick Access"}</h2>
        <button type="button" className="home__link-button" aria-expanded={editing} aria-controls="home-shortcuts-editor" onClick={() => setEditing(!editing)}>
          {editing ? (isArabic ? "تم" : "Done") : (isArabic ? "تخصيص" : "Customize")}
        </button>
      </div>
      {editing ? (
        <div id="home-shortcuts-editor" className="home__shortcuts-editor">
          <p className="home__muted">{isArabic ? `اختر حتى ${MAX_HOME_SHORTCUTS} اختصارات (${visibleIds.length}/${MAX_HOME_SHORTCUTS}).` : `Choose up to ${MAX_HOME_SHORTCUTS} shortcuts (${visibleIds.length}/${MAX_HOME_SHORTCUTS}).`}</p>
          <ul className="home__shortcuts-options">
            {allowed.map((s) => {
              const checked = visibleIds.includes(s.id);
              return (
                <li key={s.id}>
                  <label className="home__shortcuts-option">
                    <input type="checkbox" checked={checked} disabled={!checked && visibleIds.length >= MAX_HOME_SHORTCUTS} onChange={() => toggle(s.id)} />
                    <span>{label(s)}</span>
                  </label>
                </li>
              );
            })}
          </ul>
          <button type="button" className="home__link-button" onClick={() => update(DEFAULT_HOME_SHORTCUT_IDS)}>{isArabic ? "استعادة الافتراضي" : "Restore defaults"}</button>
        </div>
      ) : visible.length === 0 ? (
        <p className="home__muted" role="status">{isArabic ? "لا توجد اختصارات. اختر \"تخصيص\" لإضافتها." : "No shortcuts. Choose Customize to add some."}</p>
      ) : (
        <div className="home__shortcuts-grid">
          {visible.map((s) => (
            <button key={s.id} type="button" className="home__shortcut" data-shortcut={s.id} onClick={() => open(s)}>
              <span className="home__shortcut-icon" aria-hidden="true">{(() => { const Icon = SHORTCUT_ICONS[s.page] ?? IconDocuments; return <Icon size={22} stroke={1.9} />; })()}</span>
              <span className="home__shortcut-label">{label(s)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
