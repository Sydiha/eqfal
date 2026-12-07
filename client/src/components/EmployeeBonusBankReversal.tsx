import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney } from '../money-format';

type Payment = { id: string; kind: 'bank' | 'payroll'; amount: string; paid_on: string; reversed_amount: string; reversible_amount: string };
type Bank = { id: string; transaction_date: string; amount: string; bank_reference: string | null; description: string | null };
type Props = { bonusId: string; onSaved: () => void; onUnauthorized: () => void };
const toCents = (v: string) => /^\d{1,13}(\.\d{1,2})?$/.test(v) ? Math.round(Number(v) * 100) : null;

/** Reverses a paid bonus through an incoming, accountant-reviewed bank row (existing POST /bank-reversals workflow). */
export function EmployeeBonusBankReversal({ bonusId, onSaved, onUnauthorized }: Props) {
  const { t } = useTranslation(); const l = (k: string) => t(`employeeBonusReversal.${k}`);
  const [options, setOptions] = useState<{ payments: Payment[]; bank_transactions: Bank[] } | null>(null);
  const [payment, setPayment] = useState(''), [bank, setBank] = useState(''), [amount, setAmount] = useState(''), [reason, setReason] = useState('');
  const [error, setError] = useState(''), [success, setSuccess] = useState(false), [busy, setBusy] = useState(false), [key, setKey] = useState(() => crypto.randomUUID());
  const money = (v: string) => <bdi dir="ltr">{formatMoney(v, '0.00')} SAR</bdi>;
  const edit = (fn: () => void) => { setKey(crypto.randomUUID()); setError(''); setSuccess(false); fn(); };

  async function load() {
    setBusy(true); setError(''); setSuccess(false);
    try {
      const r = await fetch(`/api/employee-bonuses/${bonusId}/reversal-options`, { credentials: 'same-origin' });
      if (r.status === 401) { onUnauthorized(); return; }
      if (!r.ok) throw new Error();
      setOptions(await r.json());
    } catch { setError('loadError'); } finally { setBusy(false); }
  }
  const chosenPayment = options?.payments.find(p => p.id === payment), chosenBank = options?.bank_transactions.find(b => b.id === bank);
  const fieldError = (): string | null => {
    if (!chosenPayment) return 'choosePayment';
    if (!chosenBank) return 'chooseBank';
    const value = toCents(amount.trim());
    if (value === null || value <= 0) return 'invalidAmount';
    if (value > (toCents(chosenPayment.reversible_amount) ?? 0)) return 'amountExceeds';
    if (value !== toCents(chosenBank.amount)) return 'amountMustMatchBank';
    if (!reason.trim()) return 'reasonRequired';
    return null;
  };
  async function submit(e: FormEvent) {
    e.preventDefault(); if (busy) return;
    const invalid = fieldError(); if (invalid) { setError(invalid); return; }
    setBusy(true); setError('');
    try {
      const r = await fetch(`/api/employee-bonuses/${bonusId}/bank-reversals`, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payment_id: payment, bank_transaction_id: bank, amount: amount.trim(), reason: reason.trim(), idempotency_key: key }),
      });
      if (r.status === 401) { onUnauthorized(); return; }
      if (!r.ok) { const b = await r.json().catch(() => ({})) as { code?: string }; setError(b.code && i18nHas(b.code) ? b.code : 'generic'); return; }
      setSuccess(true); setOptions(null); setPayment(''); setBank(''); setAmount(''); setReason(''); setKey(crypto.randomUUID()); onSaved();
    } catch { setError('generic'); } finally { setBusy(false); }
  }
  const i18nHas = (code: string) => code.startsWith('BONUS_') && ['BONUS_REVERSAL_SEPARATION_REQUIRED', 'BONUS_REFUND_INELIGIBLE', 'BONUS_REFUND_EXCEEDS_PAYROLL_NET', 'BONUS_PERIOD_INELIGIBLE', 'BONUS_REVERSAL_BLOCKED', 'BONUS_PAYMENT_NOT_FOUND', 'BONUS_REVERSAL_CONFLICT'].includes(code);
  const open = (p: Payment) => Number(p.reversible_amount) > 0;

  return <details className="ecc-bonus-reversal">
    <summary>{l('summary')}</summary>
    <p className="ecc-muted">{l('intro')}</p>
    <button type="button" disabled={busy} onClick={() => void load()}>{l('load')}</button>
    {success && <p role="status">{l('done')}</p>}
    {error && <p role="alert" className="form-validation-error">{l(error)}</p>}
    {options && !options.payments.some(open) && <p role="status">{l('noPayments')}</p>}
    {options && options.payments.some(open) && !options.bank_transactions.length && <p role="status">{l('noBanks')}</p>}
    {options && options.payments.some(open) && options.bank_transactions.length > 0 && <form onSubmit={e => void submit(e)} noValidate>
      <fieldset disabled={busy}>
        <label>{l('payment')}<select value={payment} aria-invalid={error === 'choosePayment' || undefined} onChange={e => edit(() => setPayment(e.target.value))}>
          <option value="">{l('select')}</option>
          {options.payments.filter(open).map(p => <option key={p.id} value={p.id}>{l(p.kind === 'bank' ? 'bankKind' : 'payrollKind')} · {p.paid_on} · {p.reversible_amount} {l('reversible')}</option>)}
        </select></label>
        <label>{l('bank')}<select value={bank} aria-invalid={error === 'chooseBank' || undefined} onChange={e => edit(() => { setBank(e.target.value); const b = options.bank_transactions.find(x => x.id === e.target.value); if (b) setAmount(b.amount); })}>
          <option value="">{l('select')}</option>
          {options.bank_transactions.map(b => <option key={b.id} value={b.id}>{b.transaction_date} · {b.bank_reference ?? b.description ?? b.id} · {b.amount}</option>)}
        </select></label>
        <label>{l('amount')}<input dir="ltr" inputMode="decimal" value={amount} aria-invalid={['invalidAmount', 'amountExceeds', 'amountMustMatchBank'].includes(error) || undefined} onChange={e => edit(() => setAmount(e.target.value))} /></label>
        {chosenPayment && <p className="ecc-muted">{l('reversible')}: {money(chosenPayment.reversible_amount)}</p>}
        <label>{l('reason')}<textarea maxLength={1000} value={reason} aria-invalid={error === 'reasonRequired' || undefined} onChange={e => edit(() => setReason(e.target.value))} /></label>
        <button className="primary">{busy ? l('saving') : l('submit')}</button>
      </fieldset>
    </form>}
  </details>;
}
