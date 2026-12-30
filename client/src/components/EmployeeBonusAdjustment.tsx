import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { operationalToday } from '../operational-date';
import { DateInput } from './DateInput';

type Props = {
  bonusId: string;
  recognizedAmount: string;
  settled: string;
  outstanding: string;
  recognitionDate: string;
  onSaved: () => Promise<unknown> | void;
  onUnauthorized: () => void;
};
type Draft = { kind: 'increase' | 'decrease'; amount: string; accounting_date: string; reason: string };

const money = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const cents = (value: string) => {
  const [whole = '0', fraction = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2));
};
const format = (value: bigint) => {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  return `${negative ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
};

export function EmployeeBonusAdjustment({ bonusId, recognizedAmount, settled, outstanding, recognitionDate, onSaved, onUnauthorized }: Props) {
  const { t } = useTranslation();
  const today = operationalToday();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [message, setMessage] = useState<{ type: 'error' | 'status'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const submitting = useRef(false);
  const adjustments = cents(outstanding) - cents(recognizedAmount) + cents(settled);

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    const next: Draft = {
      kind: values.kind === 'decrease' ? 'decrease' : 'increase',
      amount: (values.amount ?? '').trim(), accounting_date: values.accounting_date ?? '', reason: (values.reason ?? '').trim(),
    };
    setMessage(null);
    if (!money.test(next.amount) || cents(next.amount) <= 0n) {
      setMessage({ type: 'error', text: t('employeeBonusAdjustment.enterAPositiveAmountWith') });
      return;
    }
    if (!next.accounting_date || next.accounting_date < recognitionDate || next.accounting_date > today) {
      setMessage({ type: 'error', text: t('employeeBonusAdjustment.theAccountingDateMustBe') });
      return;
    }
    if (!next.reason || next.reason.length > 1000) {
      setMessage({ type: 'error', text: t('employeeBonusAdjustment.enterTheReasonAndSupporting') });
      return;
    }
    if (next.kind === 'decrease' && cents(next.amount) > cents(outstanding)) {
      setMessage({ type: 'error', text: t('employeeBonusAdjustment.aDecreaseCannotExceedThe') });
      return;
    }
    setDraft(next);
  }

  function explain(status: number, code: string) {
    if (status === 403) return code === 'BONUS_ADJUSTMENT_SEPARATION_REQUIRED'
      ? t('employeeBonusAdjustment.youCannotAdjustABonus')
      : t('employeeBonusAdjustment.youDoNotHavePermission');
    if (status === 404) return t('employeeBonusAdjustment.noPostedRecognitionWasFound');
    if (code === 'BONUS_PERIOD_INELIGIBLE') return t('employeeBonusAdjustment.theDateIsOutsideA');
    if (code === 'BONUS_ADJUSTMENT_CONFLICT') return t('employeeBonusAdjustment.thisRequestKeyWasAlready');
    if (code === 'BONUS_ADJUSTMENT_BLOCKED') return t('employeeBonusAdjustment.adjustmentRejectedThePeriodOr');
    if (code === 'BONUS_ADJUSTMENT_INVALID') return t('employeeBonusAdjustment.invalidDataCheckTheType');
    return t('employeeBonusAdjustment.couldNotRecordTheAdjustment');
  }

  async function confirm() {
    if (!draft || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setMessage(null);
    const signature = JSON.stringify(draft);
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: crypto.randomUUID() };
    try {
      const response = await fetch(`/api/employee-bonuses/${bonusId}/adjustments`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...draft, idempotency_key: attempt.current.key }),
      });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) {
        let code = '';
        try { code = String((await response.json() as { code?: string }).code ?? ''); } catch { /* status only */ }
        setMessage({ type: 'error', text: explain(response.status, code) });
        if (code === 'BONUS_ADJUSTMENT_CONFLICT') attempt.current = null;
        setDraft(null);
        return;
      }
      attempt.current = null;
      setDraft(null);
      setMessage({ type: 'status', text: t('employeeBonusAdjustment.adjustmentRecordedAndBalancesRefreshed') });
      await onSaved();
    } catch {
      setMessage({ type: 'error', text: t('employeeBonusAdjustment.connectionFailedConfirmAgainWith') });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const kindLabel = (kind: Draft['kind']) => kind === 'increase' ? t('employeeBonusAdjustment.increase') : t('employeeBonusAdjustment.decrease');
  return <details>
    <summary>{t('employeeBonusAdjustment.adjustApprovedBonus')}</summary>
    <dl className="ecc-detail-grid">
      <div><dt>{t('employeeBonusAdjustment.recognizedAmountSar')}</dt><dd><bdi dir="ltr">{recognizedAmount}</bdi></dd></div>
      <div><dt>{t('employeeBonusAdjustment.netAdjustmentsSar')}</dt><dd><bdi dir="ltr">{format(adjustments)}</bdi></dd></div>
      <div><dt>{t('employeeBonusAdjustment.settledSar')}</dt><dd><bdi dir="ltr">{settled}</bdi></dd></div>
      <div><dt>{t('employeeBonusAdjustment.outstandingSar')}</dt><dd><bdi dir="ltr">{outstanding}</bdi></dd></div>
    </dl>
    <p className="ecc-muted">{t('employeeBonusAdjustment.anAdjustmentIsASeparate')}</p>
    {!draft && <form onSubmit={review}>
      <fieldset disabled={busy}>
        <label>{t('employeeBonusAdjustment.adjustmentType')} <select name="kind" defaultValue="increase">
          <option value="increase">{t('employeeBonusAdjustment.increase')}</option>
          <option value="decrease">{t('employeeBonusAdjustment.decrease')}</option>
        </select></label>
        <label>{t('employeeBonusAdjustment.amountSar')} <input name="amount" inputMode="decimal" required /></label>
        <label>{t('employeeBonusAdjustment.accountingDate')} <DateInput name="accounting_date" min={recognitionDate} max={today} required /></label>
        <label>{t('employeeBonusAdjustment.reasonAndSupportingEvidence')} <textarea name="reason" required maxLength={1000} /></label>
        <button>{t('employeeBonusAdjustment.reviewAdjustment')}</button>
      </fieldset>
    </form>}
    {draft && <div role="group" aria-label={t('employeeBonusAdjustment.confirmAdjustment')}>
      <p>{t('employeeBonusAdjustment.confirm')}{kindLabel(draft.kind)} <bdi dir="ltr">{draft.amount}</bdi> SAR · <bdi dir="ltr">{draft.accounting_date}</bdi></p>
      <p>{draft.reason}</p>
      <p>{t('employeeBonusAdjustment.aJournalEntryWillBe')}</p>
      <button type="button" disabled={busy} onClick={() => void confirm()}>{t('employeeBonusAdjustment.confirmAndPost')}</button>
      <button type="button" disabled={busy} onClick={() => setDraft(null)}>{t('employeeBonusAdjustment.back')}</button>
    </div>}
    {message && <p role={message.type === 'error' ? 'alert' : 'status'}>{message.text}</p>}
  </details>;
}
