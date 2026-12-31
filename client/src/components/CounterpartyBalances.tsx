import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, parseApiError, screenErrorMessage, toApiError } from '../api/apiError';
import { formatDisplayDate } from '../date-format';
import { formatMoney, normalizeMoneyInput } from '../money-format';
import { operationalToday } from '../operational-date';
import { localizedAccountName } from './accounting-contracts';
import { DateInput } from './DateInput';
import { Dialog } from './Dialog';
import { fromCents, toCents, type SettlementBankTransaction } from './obligationSettlementLogic';
import { WorkspaceState } from './SharedUI';
import './ObligationsAging.css';
import './PaymentCorrections.css';

/** G-13: money received or paid before (or above) an invoice, its application to an open balance of the same party, and the history of corrected entries (G-08). The server decides every rule. */
type Balance = { id: string; direction: 'receivable' | 'payable'; counterparty_id: string; counterparty_name: string; source_type: string; source_note: string | null; original_filename?: string | null; recognized_on: string; remaining_amount: string; is_cancelled: boolean; verification_status: string; advance_of_obligation_id?: string | null };
type Party = { id: string; name: string; type: string; is_active: boolean };
type Account = { id: string; code: string; name: string; name_ar: string | null; name_en: string | null; account_type: string; cash_role?: string; is_active: boolean };
type Offset = { id: string; counterparty_name: string; amount: string; offset_date: string; note: string | null; reversal_date: string | null };
type Correction = { id: string; source_type: string; amount: string; original_date: string; reversal_date: string; reason: string; created_by_name: string | null };
interface Props { obligations: Balance[]; counterparties: Party[]; capabilities: string[]; onChanged: () => Promise<void>; onUnauthorized: () => void }
const REGISTER = ['obligation.create', 'obligation.confirm', 'obligation.settlement.create', 'accounting.journal.post'], APPLY = ['obligation.settlement.create', 'accounting.journal.post'], REVERSE = ['obligation.settlement.remove', 'accounting.journal.reverse'];

export function CounterpartyBalances({ obligations, counterparties, capabilities, onChanged, onUnauthorized }: Props) {
  const { t, i18n } = useTranslation(), p = (key: string, values?: Record<string, unknown>) => t(`paymentCorrections.${key}`, values ?? {});
  const may = (needed: string[]) => needed.every((c) => capabilities.includes(c)), seesLedger = capabilities.includes('accounting.view');
  const [offsets, setOffsets] = useState<Offset[] | null>(null), [corrections, setCorrections] = useState<Correction[]>([]), [failed, setFailed] = useState<string | null>(null), [saved, setSaved] = useState(false);
  const [bank, setBank] = useState<SettlementBankTransaction[]>([]), [accounts, setAccounts] = useState<Account[]>([]);
  const [mode, setMode] = useState<'advance' | { apply: Balance } | { reverse: Offset } | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [txId, setTxId] = useState(''), [party, setParty] = useState(''), [account, setAccount] = useState(''), [shares, setShares] = useState<Record<string, string>>({}), [notSupply, setNotSupply] = useState(false), [note, setNote] = useState('');
  const [target, setTarget] = useState(''), [amount, setAmount] = useState(''), [date, setDate] = useState(''), [reason, setReason] = useState('');
  const call = useCallback(async <T,>(url: string, body?: unknown): Promise<T> => {
    const response = await fetch(url, { credentials: 'same-origin', ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }).catch((e) => { throw toApiError(e); });
    if (response.status === 401) { onUnauthorized(); throw new ApiError({ status: 401 }); }
    if (!response.ok) throw await parseApiError(response);
    return await response.json() as T;
  }, [onUnauthorized]);
  const load = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([call<{ offsets: Offset[] }>('/api/obligation-offsets'), seesLedger ? call<{ corrections: Correction[] }>('/api/posted-corrections') : { corrections: [] }]);
      setOffsets(a.offsets); setCorrections(b.corrections); setFailed(null);
    } catch (e) { setFailed(screenErrorMessage(e, t, t('paymentCorrections.loadError'))); }
  }, [call, seesLedger, t]);
  useEffect(() => { void load(); }, [load]);

  const money = (value: string) => <bdi className="fin-amount" dir="ltr">{formatMoney(value)}</bdi>, day = (value: string) => <bdi>{formatDisplayDate(value.slice(0, 10), i18n.language)}</bdi>;
  const label = (o: Balance) => o.source_note || o.original_filename || t(`obligations.${o.source_type}`);
  // The balance side of an advance carries the link to its cash side; a credit note is a balance by itself.
  const open = (o: Balance) => !o.is_cancelled && toCents(o.remaining_amount) > 0n;
  const balances = useMemo(() => obligations.filter((o) => open(o) && (o.source_type === 'credit_note' || (o.source_type === 'advance' && o.advance_of_obligation_id))), [obligations]);
  const targetsOf = (b: Balance) => obligations.filter((o) => open(o) && o.verification_status === 'confirmed' && o.counterparty_id === b.counterparty_id && o.direction !== b.direction && o.id !== b.advance_of_obligation_id);

  const tx = bank.find((x) => x.id === txId), received = tx ? toCents(tx.amount) > 0n : false;
  const payFirst = tx && party ? obligations.filter((o) => open(o) && o.counterparty_id === party && o.direction === (received ? 'receivable' : 'payable') && o.source_type !== 'document') : [];
  const shareCents = (o: Balance) => { const v = shares[o.id]?.trim(); if (!v) return 0n; const n = normalizeMoneyInput(v, { maxWholeDigits: 16, allowZero: true }); return n === null ? null : toCents(n); };
  const total = tx ? (received ? toCents(tx.amount) : -toCents(tx.amount)) : 0n, sharesOk = payFirst.every((o) => { const c = shareCents(o); return c !== null && c <= toCents(o.remaining_amount); });
  const rest = total - payFirst.reduce((sum, o) => sum + (shareCents(o) ?? 0n), 0n);
  const choices = accounts.filter((a) => a.is_active && (a.cash_role ?? 'non_cash') === 'non_cash' && a.account_type === (received ? 'liability' : 'asset'));

  const start = async () => {
    setError(null); setSaved(false); setTxId(''); setParty(''); setAccount(''); setShares({}); setNotSupply(false); setNote(''); setMode('advance');
    try {
      const [b, a] = await Promise.all([call<{ transactions: SettlementBankTransaction[] }>('/api/bank-transactions'), call<{ accounts: Account[] }>('/api/accounts')]);
      setBank(b.transactions.filter((x) => x.reconciliation_status === 'unmatched' && toCents(x.amount) !== 0n)); setAccounts(a.accounts);
    } catch (e) { setError(screenErrorMessage(e, t, p('loadError'))); }
  };
  const save = async (url: string, body: unknown) => {
    setBusy(true); setError(null);
    try { await call(url, body); setMode(null); setSaved(true); await Promise.all([load(), onChanged()]); } catch (e) { setError(screenErrorMessage(e, t, p('error'))); } finally { setBusy(false); }
  };
  const submitAdvance = (e: FormEvent) => { e.preventDefault(); if (!tx || !sharesOk || rest <= 0n) return;
    void save('/api/obligation-advances', { bank_transaction_id: tx.id, counterparty_id: party, amount: fromCents(rest), balance_account_id: account, note: note.trim() || null, ...(received ? { not_consideration: notSupply } : {}),
      allocations: payFirst.flatMap((o) => { const c = shareCents(o)!; return c > 0n ? [{ obligation_id: o.id, amount: fromCents(c) }] : []; }) }); };
  const beginApply = (b: Balance) => { const first = targetsOf(b)[0]; setError(null); setSaved(false); setTarget(first?.id ?? ''); setNote(''); setDate(operationalToday()); setAmount(first ? least(b, first) : ''); setMode({ apply: b }); };
  const least = (a: Balance, b: Balance) => { const x = toCents(a.remaining_amount), y = toCents(b.remaining_amount); return fromCents(x < y ? x : y); };
  const submitApply = (e: FormEvent, b: Balance) => { e.preventDefault(); const value = normalizeMoneyInput(amount, { maxWholeDigits: 16, allowZero: false }); if (!value || !target) { setError(p('error')); return; }
    void save('/api/obligation-offsets', { payable_obligation_id: b.direction === 'payable' ? b.id : target, receivable_obligation_id: b.direction === 'payable' ? target : b.id, amount: value, offset_date: date, note: note.trim() || null }); };
  const alert = error && <p role="alert" className="error">{error}</p>;
  const buttons = (text: string, disabled: boolean) => <div className="modal-actions"><button type="button" disabled={busy} onClick={() => setMode(null)}>{t('common.cancel')}</button><button type="submit" className="primary" disabled={busy || disabled}>{text}</button></div>;
  const table = (heads: string[], rows: Array<{ id: string; cells: React.ReactNode[] }>) => <div className="table-wrap ob-aging__table ac-stack"><table><thead><tr>{heads.map((h) => <th key={h}>{h}</th>)}</tr></thead>
    <tbody>{rows.map((r) => <tr key={r.id}>{r.cells.map((c, i) => <td key={heads[i]} data-label={heads[i]}>{c}</td>)}</tr>)}</tbody></table></div>;

  return <section className="ob-aging" aria-labelledby="ob-balances-title">
    <div className="ob-aging__toolbar"><div className="ob-aging__head"><h2 id="ob-balances-title">{p('title')}</h2><p className="ob-aging__note">{p('help')}</p></div>{may(REGISTER) && seesLedger && capabilities.includes('bank.view') && <button type="button" className="primary" onClick={() => void start()}>{p('register')}</button>}</div>
    {saved && <p role="status" className="ob-aging__note">{t('paymentCorrections.posted')}</p>}
    {failed && <WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{t('common.retry')}</button>}>{failed}</WorkspaceState>}
    {!offsets && !failed && <WorkspaceState>{p('loading')}</WorkspaceState>}
    <section className="ob-recon__side" aria-label={p('openBalances')}><h3>{p('openBalances')}</h3>{balances.length === 0 ? <p className="ob-aging__note">{p('noBalances')}</p> : table([p('party'), p('kind'), p('date'), p('open'), p('action')], balances.map((b) => ({ id: b.id, cells: [
      <bdi dir="auto">{b.counterparty_name}</bdi>, <span>{p(b.source_type)} · {p(b.direction === 'payable' ? 'owedToParty' : 'owedByParty')}</span>, day(b.recognized_on), money(b.remaining_amount), may(APPLY) ? <button type="button" onClick={() => beginApply(b)}>{p('apply')}</button> : '—'] })))}</section>
    {offsets && <section className="ob-recon__side" aria-label={p('offsets')}><h3>{p('offsets')}</h3>{offsets.length === 0 ? <p className="ob-aging__note">{p('noOffsets')}</p> : table([p('party'), p('offsetDate'), p('amount'), p('status')], offsets.map((o) => ({ id: o.id, cells: [
      <bdi dir="auto">{o.counterparty_name}</bdi>, day(o.offset_date), money(o.amount), o.reversal_date ? p('reversedOn', { date: formatDisplayDate(o.reversal_date, i18n.language) }) : may(REVERSE) ? <button type="button" onClick={() => { setError(null); setSaved(false); setReason(''); setMode({ reverse: o }); }}>{p('reverse')}</button> : p('posted')] })))}</section>}
    {offsets && seesLedger && <section className="ob-recon__side" aria-label={p('history')}><h3>{p('history')}</h3>{corrections.length === 0 ? <p className="ob-aging__note">{p('noHistory')}</p> : table([p('source'), p('amount'), p('originalDate'), p('reversalDate'), p('reason'), p('by')], corrections.map((c) => ({ id: c.id, cells: [
      p(`source_${c.source_type}`), money(c.amount), day(c.original_date), day(c.reversal_date), <bdi dir="auto">{c.reason}</bdi>, <bdi dir="auto">{c.created_by_name ?? '—'}</bdi>] })))}</section>}

    {mode === 'advance' && <Dialog title={p('register')} busy={busy} onClose={() => setMode(null)}><form className="form-grid" onSubmit={submitAdvance}>
      <label><span>{p('bankRow')}</span><select required value={txId} onChange={(e) => { setTxId(e.target.value); setAccount(''); setShares({}); setParty(''); }}><option value="">{p('chooseBankRow')}</option>{bank.map((x) => <option key={x.id} value={x.id}>{x.transaction_date.slice(0, 10)} — {x.description || x.bank_reference || t('obligations.unknown')} — {formatMoney(x.amount)}</option>)}</select></label>
      {tx && <><label><span>{p('party')}</span><select required value={party} onChange={(e) => { setParty(e.target.value); setShares({}); }}><option value="">{p('choose')}</option>{counterparties.filter((c) => c.is_active && c.type !== (received ? 'supplier' : 'customer')).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        {payFirst.length > 0 && <fieldset><legend>{p('settleFirst')}</legend>{payFirst.map((o) => <label key={o.id}><span><bdi dir="auto">{label(o)}</bdi> · {money(o.remaining_amount)}</span><input inputMode="decimal" dir="ltr" value={shares[o.id] ?? ''} aria-invalid={shareCents(o) === null || shareCents(o)! > toCents(o.remaining_amount)} onChange={(e) => setShares((s) => ({ ...s, [o.id]: e.target.value }))} /></label>)}</fieldset>}
        <p>{p('advanceAmount')}: <strong>{money(fromCents(rest))}</strong></p>
        <label><span>{p(received ? 'balanceAccountIn' : 'balanceAccountOut')}</span><select required value={account} onChange={(e) => setAccount(e.target.value)}><option value="">{p('choose')}</option>{choices.map((a) => <option key={a.id} value={a.id}>{a.code} — {localizedAccountName(a, i18n.language)}</option>)}</select></label>
        {received && <><label className="pc-check"><input type="checkbox" checked={notSupply} onChange={(e) => setNotSupply(e.target.checked)} /> <span>{p('notConsideration')}</span></label><p className="ob-aging__note">{p('notConsiderationHelp')}</p></>}
        <label><span>{p('note')}</span><input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></label></>}
      {alert}{buttons(p('save'), !tx || !party || !account || !sharesOk || rest <= 0n)}</form></Dialog>}
    {mode !== null && mode !== 'advance' && 'apply' in mode && <Dialog title={p('applyTitle', { amount: formatMoney(mode.apply.remaining_amount), party: mode.apply.counterparty_name })} busy={busy} onClose={() => setMode(null)}><form className="form-grid" onSubmit={(e) => submitApply(e, mode.apply)}>
      {targetsOf(mode.apply).length === 0 ? <><p>{p('noTarget')}</p><div className="modal-actions"><button type="button" onClick={() => setMode(null)}>{t('common.close')}</button></div></> : <>
        <label><span>{p('target')}</span><select required value={target} onChange={(e) => { setTarget(e.target.value); const next = targetsOf(mode.apply).find((o) => o.id === e.target.value); if (next) setAmount(least(mode.apply, next)); }}>{targetsOf(mode.apply).map((o) => <option key={o.id} value={o.id}>{label(o)} — {formatDisplayDate(o.recognized_on.slice(0, 10), i18n.language)} — {formatMoney(o.remaining_amount)}</option>)}</select></label>
        <label><span>{p('amount')}</span><input required inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label><span>{p('offsetDate')}</span><DateInput required value={date} onChange={setDate} /></label>
        <label><span>{p('note')}</span><input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {alert}{buttons(p('confirmApply'), !date)}</>}</form></Dialog>}
    {mode !== null && mode !== 'advance' && 'reverse' in mode && <Dialog title={p('reverseTitle')} busy={busy} onClose={() => setMode(null)}><form className="form-grid" onSubmit={(e) => { e.preventDefault(); void save(`/api/obligation-offsets/${mode.reverse.id}/reverse`, { reason: reason.trim() }); }}>
      <p>{p('reverseBody')}</p><label><span>{p('reason')}</span><textarea rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></label>{alert}{buttons(p('reverse'), !reason.trim())}</form></Dialog>}
  </section>;
}
