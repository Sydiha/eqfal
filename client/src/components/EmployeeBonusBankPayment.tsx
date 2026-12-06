import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

type Bank = { id: string; transaction_date: string; bank_reference: string | null; remaining_amount: string };
type Props = { liabilityLine: string; onSaved: () => void; onUnauthorized: () => void };

export function EmployeeBonusBankPayment({ liabilityLine, onSaved, onUnauthorized }: Props) {
  const { t } = useTranslation();
  const [banks, setBanks] = useState<Bank[] | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  async function load() {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/payroll/settlements/bank-transactions', { credentials: 'same-origin' });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) throw new Error();
      const data = await response.json() as { bank_transactions: Bank[] };
      setBanks(data.bank_transactions.filter(bank => Number(bank.remaining_amount) > 0));
    } catch { setMessage(t('employeeBonusBankPayment.checkBankAndSettlementViewing')); }
    finally { setBusy(false); }
  }
  async function settle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/payroll/settlements', {
        credentials: 'same-origin', method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bank_transaction_id: fields.get('bank_transaction_id'), liability_line_id: liabilityLine,
          amount: fields.get('amount'), idempotency_key: requestKey,
        }),
      });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) {
        setMessage(response.status === 403
          ? t('employeeBonusBankPayment.bankSettlementPermissionIsRequired')
          : t('employeeBonusBankPayment.checkTheOutstandingBalanceTransaction'));
        return;
      }
      setRequestKey(crypto.randomUUID());
      setBanks(null);
      setMessage(t('employeeBonusBankPayment.bankSettlementRecorded'));
      onSaved();
    } catch {
      setMessage(t('employeeBonusBankPayment.connectionFailedRetryWithThe'));
    } finally { setBusy(false); }
  }
  return <details>
    <summary>{t('employeeBonusBankPayment.directBankSettlement')}</summary>
    <button type="button" disabled={busy} onClick={() => void load()}>{t('employeeBonusBankPayment.loadEligibleTransactions')}</button>
    {banks?.length === 0 && <p>{t('employeeBonusBankPayment.noEligibleTransactions')}</p>}
    {!!banks?.length && <form onSubmit={event => void settle(event)}>
      <fieldset disabled={busy}>
        <label>{t('employeeBonusBankPayment.bankTransaction')} <select name="bank_transaction_id" required>
          <option value="">{t('employeeBonusBankPayment.selectTransaction')}</option>
          {banks.map(bank => <option key={bank.id} value={bank.id}>{bank.transaction_date} · {bank.bank_reference ?? bank.id} · {bank.remaining_amount}</option>)}
        </select></label>
        <label>{t('employeeBonusBankPayment.settlementAmount')} <input name="amount" inputMode="decimal" required /></label>
        <button>{t('employeeBonusBankPayment.recordSettlement')}</button>
      </fieldset>
    </form>}
    {message && <p role="status">{message}</p>}
  </details>;
}
