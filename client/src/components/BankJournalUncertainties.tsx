import { FormEvent, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney } from '../money-format';
import { formatDisplayDate } from '../date-format';
import { apiErrorMessage, parseApiError, toApiError } from '../api/apiError';
import { localizeJournalDescription } from '../labels/generatedText';
import { Dialog } from './Dialog';
import { WorkspaceState } from './SharedUI';

type Uncertainty = {
  bank_account_id: string; bank_account_name: string; journal_line_id: string; journal_entry_id: string; accounting_date: string;
  reference: string | null; description: string; debit: string; credit: string;
};
interface Props { canClear: boolean; onUnauthorized: () => void; onOpenJournal?: (id: string) => void }

/**
 * Posted manual journals that moved a linked bank ledger account without naming the bank transaction. Until an authorised person other than the
 * preparer/poster records what they checked, payroll and similar bank settlements on that account stay on hold. The journal itself never changes.
 * Rendered only when there is something to resolve.
 */
export function BankJournalUncertainties({ canClear, onUnauthorized, onOpenJournal }: Props) {
  const { t, i18n } = useTranslation();
  const [rows, setRows] = useState<Uncertainty[]>([]);
  const [failed, setFailed] = useState(false);
  const [target, setTarget] = useState<Uncertainty | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const load = async () => {
    try {
      const response = await fetch('/api/accounting/bank-journal-uncertainties', { credentials: 'same-origin' });
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) throw await parseApiError(response);
      const body = await response.json() as { uncertainties?: Uncertainty[] };
      if (live.current) { setRows(Array.isArray(body.uncertainties) ? body.uncertainties : []); setFailed(false); }
    } catch { if (live.current) setFailed(true); }
  };
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!target) return;
    const data = new FormData(event.currentTarget);
    setBusy(true); setError(null);
    try {
      const response = await fetch(`/api/accounting/bank-journal-uncertainties/${target.journal_line_id}/clear`, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bank_account_id: target.bank_account_id, evidence_reference: String(data.get('evidence_reference') ?? '').trim(), rationale: String(data.get('rationale') ?? '').trim() }),
      });
      if (response.status === 401) { onUnauthorized(); return; }
      if (!response.ok) throw await parseApiError(response);
      setTarget(null); await load();
    } catch (reason) { setError(apiErrorMessage(toApiError(reason), t) ?? t('accounting.uncertain.failed')); } finally { setBusy(false); }
  };

  if (failed) return <WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{t('common.retry')}</button>}>{t('accounting.uncertain.loadError')}</WorkspaceState>;
  if (!rows.length) return null;
  return <section className="ac-tab__uncertain" aria-label={t('accounting.uncertain.title')}>
    <h3>{t('accounting.uncertain.title')} ({rows.length})</h3>
    <p>{t('accounting.uncertain.help')}</p>
    <div className="responsive-table"><table><thead><tr><th>{t('accounting.uncertain.date')}</th><th>{t('accounting.uncertain.bank')}</th><th>{t('accounting.uncertain.journal')}</th><th>{t('accounting.uncertain.debit')}</th><th>{t('accounting.uncertain.credit')}</th><th>{t('accounting.uncertain.action')}</th></tr></thead>
      <tbody>{rows.map((row) => <tr key={`${row.bank_account_id}:${row.journal_line_id}`}>
        <td>{formatDisplayDate(row.accounting_date, i18n.language)}</td><td><bdi dir="auto">{row.bank_account_name}</bdi></td>
        <td>{onOpenJournal ? <button type="button" className="link-button" onClick={() => onOpenJournal(row.journal_entry_id)}><bdi dir="auto">{localizeJournalDescription(row.description, i18n.language.startsWith('ar') ? 'ar' : 'en')}</bdi></button> : <bdi dir="auto">{row.description}</bdi>}{row.reference && <small> <bdi dir="auto">{row.reference}</bdi></small>}</td>
        <td><bdi dir="ltr">{formatMoney(row.debit)}</bdi></td><td><bdi dir="ltr">{formatMoney(row.credit)}</bdi></td>
        <td>{canClear ? <button type="button" onClick={() => { setError(null); setTarget(row); }}>{t('accounting.uncertain.resolve')}</button> : '—'}</td>
      </tr>)}</tbody></table></div>
    {target && <Dialog title={t('accounting.uncertain.resolve')} busy={busy} onClose={() => setTarget(null)}><form className="form-grid" onSubmit={(e) => void submit(e)}>
      <p>{t('accounting.uncertain.confirmHelp')}</p>
      <p><strong><bdi dir="auto">{target.bank_account_name}</bdi> · {formatDisplayDate(target.accounting_date, i18n.language)} · <bdi dir="ltr">{formatMoney(Number(target.debit) ? target.debit : target.credit)}</bdi></strong></p>
      <label>{t('accounting.uncertain.evidence')}<input name="evidence_reference" required minLength={3} maxLength={500} dir="auto" /></label>
      <label>{t('accounting.uncertain.rationale')}<textarea name="rationale" required minLength={10} maxLength={2000} /></label>
      {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
      <div className="modal-actions"><button type="button" onClick={() => setTarget(null)}>{t('common.cancel')}</button><button className="primary" disabled={busy}>{t('accounting.uncertain.resolve')}</button></div>
    </form></Dialog>}
  </section>;
}
