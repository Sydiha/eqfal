import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney } from '../money-format';
import { formatDisplayDate } from '../date-format';
import { parseApiError, screenErrorMessage, toApiError } from '../api/apiError';
import { localizeJournalDescription } from '../labels/generatedText';
import { localizedAccountName } from './accounting-contracts';
import { DateInput } from './DateInput';
import { WorkspaceState } from './SharedUI';
import './ObligationsAging.css';

/** G-07: open receivables and payables of the register against their control accounts on one date, with what explains a difference. Every amount comes from the server. */
type Item = { type: 'manual_entry' | 'unposted_recognition' | 'unposted_settlement'; id: string; date: string; label: string | null; amount: string };
type Account = {
  account: { id: string; code: string; name: string; name_ar: string | null; name_en: string | null } | null; ledger_balance: string; register_balance: string; difference: string;
  explained: { manual_entries: string; unposted_recognitions: string; unposted_settlements: string; unexplained: string }; items: Item[]; items_total: number;
};
type Side = { ledger_balance: string; register_balance: string; difference: string; accounts: Account[] };
type Report = { as_of_date: string; receivable: Side; payable: Side };
const zero = (value: string) => Number(value) === 0;

/** `asOf` fixes the date (the end of the year being closed); without it the user chooses one. */
export function SubledgerReconciliation({ asOf, initialDate, onUnauthorized }: { asOf?: string; /** first date shown; the user can change it */ initialDate?: string; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(), lang = i18n.language.startsWith('ar') ? 'ar' : 'en';
  const s = (key: string, values?: Record<string, unknown>) => t(`subledger.${key}`, values ?? {});
  const [report, setReport] = useState<Report | null>(null), [date, setDate] = useState(asOf ?? initialDate ?? ''), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(true);
  const ticket = useRef(0);
  const load = useCallback(async (day?: string) => {
    const mine = ++ticket.current;
    setBusy(true); setError(null);
    try {
      const response = await fetch(`/api/subledger-reconciliation${day ? `?as_of_date=${encodeURIComponent(day)}` : ''}`, { credentials: 'same-origin' }).catch((reason) => { throw toApiError(reason); });
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) throw await parseApiError(response);
      const next = await response.json() as Report;
      if (mine === ticket.current) { setReport(next); setDate(next.as_of_date); }
    } catch (reason) { if (mine === ticket.current) setError(screenErrorMessage(reason, t, t('subledger.loadError'))); } finally { if (mine === ticket.current) setBusy(false); }
  }, [onUnauthorized, t]);
  useEffect(() => { setReport(null); void load(asOf ?? initialDate); return () => { ticket.current++; }; }, [asOf, initialDate, load]);
  const money = (value: string) => <span className="fin-amount" dir="ltr">{formatMoney(value)}</span>;
  const row = (key: 'receivable' | 'payable') => {
    const side = report![key];
    return <section key={key} className="ob-recon__side" aria-label={s(key)}>
      <div className="ob-recon__head"><h3>{s(key)}</h3>{side.accounts.length > 0 && <span className={`badge ${zero(side.difference) ? 'approved' : 'incomplete'}`}>{zero(side.difference) ? s('matched') : s('different', { amount: formatMoney(side.difference) })}</span>}</div>
      {side.accounts.length === 0 ? <p className="ob-aging__note">{s('none')}</p> : <div className="table-wrap ob-aging__table ac-stack"><table>
        <thead><tr><th>{s('account')}</th><th className="ob-aging__amount">{s('register')}</th><th className="ob-aging__amount">{s('ledger')}</th><th className="ob-aging__amount">{s('difference')}</th></tr></thead>
        <tbody>{side.accounts.map((a) => <tr key={a.account?.id ?? 'none'}><td data-label={s('account')}>{a.account ? <span><bdi>{a.account.code}</bdi> — <bdi>{localizedAccountName(a.account, i18n.language)}</bdi></span> : s('noAccount')}</td>
          <td className="ob-aging__amount" data-label={s('register')}>{money(a.register_balance)}</td><td className="ob-aging__amount" data-label={s('ledger')}>{money(a.ledger_balance)}</td><td className="ob-aging__amount" data-label={s('difference')}>{money(a.difference)}</td></tr>)}</tbody></table></div>}
      {side.accounts.filter((a) => a.items.length > 0 || !zero(a.explained.unexplained)).map((a) => <details key={a.account?.id ?? 'none'} className="ob-recon__items" open={!zero(a.difference)}>
        <summary>{s('itemsTitle')}{a.account && <> · <bdi>{a.account.code}</bdi></>}</summary>
        {a.items.length > 0 && <div className="table-wrap ob-aging__table ac-stack"><table><thead><tr><th>{s('type')}</th><th>{s('date')}</th><th>{s('description')}</th><th className="ob-aging__amount">{s('amount')}</th></tr></thead>
          <tbody>{a.items.map((x) => <tr key={`${x.type}:${x.id}`}><td data-label={s('type')}>{s(`type_${x.type}`)}</td><td data-label={s('date')}><bdi>{formatDisplayDate(x.date, i18n.language)}</bdi></td>
            <td data-label={s('description')}><bdi dir="auto">{x.label ? localizeJournalDescription(x.label, lang) : '—'}</bdi></td><td className="ob-aging__amount" data-label={s('amount')}>{money(x.amount)}</td></tr>)}</tbody></table></div>}
        {a.items_total > a.items.length && <p className="ob-aging__note">{s('more', { shown: a.items.length, total: a.items_total })}</p>}
        {!zero(a.explained.unexplained) && <p>{s('unexplained')}: {money(a.explained.unexplained)}</p>}</details>)}
    </section>;
  };
  const different = report && (!zero(report.receivable.difference) || !zero(report.payable.difference));
  return <section className="ob-aging ob-recon" aria-labelledby="ob-recon-title">
    <div className="ob-aging__head"><h2 id="ob-recon-title">{s('title')}</h2><p className="ob-aging__note">{s('help')}</p></div>
    {asOf ? report && <p className="ob-aging__note">{s('asOf')} <bdi>{formatDisplayDate(report.as_of_date, i18n.language)}</bdi></p>
      : <form className="ob-aging__form" onSubmit={(e: FormEvent) => { e.preventDefault(); if (date) void load(date); }}><label><span>{s('asOf')}</span><DateInput required value={date} onChange={setDate} /></label><button className="primary" disabled={busy || !date}>{s('run')}</button></form>}
    {different && <p className="ob-recon__warning" role="note">{s('temporary')}</p>}
    {error && <WorkspaceState tone="error" action={<button type="button" onClick={() => void load(date || undefined)}>{t('common.retry')}</button>}>{error}</WorkspaceState>}
    {busy && !report && <WorkspaceState>{s('loading')}</WorkspaceState>}
    {report && !error && <>{row('receivable')}{row('payable')}</>}
  </section>;
}
