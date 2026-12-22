import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatMoney } from "../money-format";
import { normalizeFinancialAmount, type JournalLineEditor, type JournalResponse } from "./accounting-contracts";

type LedgerLink = { bank_account_id: string; account_id: string; valid_from: string; valid_to: string | null };
type BankRow = { id: string; bank_account_id: string; transaction_date: string; amount: string; description: string | null; unresolved: boolean };
export type JournalBankRows = { bankByLedgerAccount: Record<string, string>; rows: BankRow[] };
const NONE: JournalBankRows = { bankByLedgerAccount: {}, rows: [] };

/**
 * Bank rows a draft manual journal may name on its bank line (the server and database re-check date, account,
 * direction, amount and prior use at posting). Unavailable data only hides the selector; it never blocks the editor.
 */
export function useJournalBankRows(journal: JournalResponse | null, enabled: boolean): JournalBankRows {
  const id = journal?.id;
  const date = journal?.accounting_date?.slice(0, 10);
  const eligible = enabled && journal?.status === "draft" && journal.entry_type === "standard" && !journal.source_type;
  const [found, setFound] = useState<JournalBankRows>(NONE);
  useEffect(() => {
    setFound(NONE);
    if (!eligible || !id || !date) return;
    let current = true;
    const get = async (url: string): Promise<unknown> => {
      const response = await fetch(url, { credentials: "same-origin" });
      return response.ok ? response.json() : null;
    };
    void (async () => {
      const [links, listed] = await Promise.all([
        get("/api/bank-ledger-links"),
        get(`/api/bank-classifications?from=${date}&to=${date}`),
      ]);
      const rows = (listed as { transactions?: BankRow[] } | null)?.transactions;
      if (!current || !Array.isArray(links) || !Array.isArray(rows)) return;
      const active = (links as LedgerLink[]).filter((l) => l.valid_from <= date && (!l.valid_to || l.valid_to >= date));
      setFound({ bankByLedgerAccount: Object.fromEntries(active.map((l) => [l.account_id, l.bank_account_id])), rows });
    })().catch(() => undefined);
    return () => { current = false; };
  }, [id, date, eligible]);
  return found;
}

export function JournalLineBankLink({ line, bank, disabled, onChange }: {
  line: JournalLineEditor; bank: JournalBankRows; disabled: boolean; onChange: (bankTransactionId: string | null) => void;
}) {
  const { t } = useTranslation();
  const bankAccountId = bank.bankByLedgerAccount[line.account_id];
  const linked = line.bank_transaction_id ?? "";
  if (!bankAccountId) return null;
  const debit = Number(normalizeFinancialAmount(line.debit) ?? 0);
  const credit = Number(normalizeFinancialAmount(line.credit) ?? 0);
  const choices = bank.rows.filter((r) => r.id === linked || (r.bank_account_id === bankAccountId && r.unresolved
    && (debit === credit || (debit > credit) === (Number(r.amount) > 0))));
  return (
    <div className="ac-tab__field ac-tab__field--full">
      <span aria-hidden="true">{t("accounting.bankLink.label")}</span>
      <select aria-label={t("accounting.bankLink.label")} value={linked} disabled={disabled} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">{t("accounting.bankLink.none")}</option>
        {linked && !choices.some((r) => r.id === linked) && <option value={linked}>{t("accounting.bankLink.current")}</option>}
        {choices.map((r) => (
          <option key={r.id} value={r.id}>{r.transaction_date.slice(0, 10)} · {formatMoney(r.amount)}{r.description ? ` · ${r.description}` : ""}</option>
        ))}
      </select>
      <span className="ac-tab__hint">{t(choices.length ? "accounting.bankLink.help" : "accounting.bankLink.empty")}</span>
    </div>
  );
}
