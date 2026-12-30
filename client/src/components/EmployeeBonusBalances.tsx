import { EmployeeBonusAdjustment } from './EmployeeBonusAdjustment';
import { EmployeeBonusBankPayment } from './EmployeeBonusBankPayment';
import { EmployeeBonusBankReversal } from './EmployeeBonusBankReversal';
import { sumMoney } from './bonus-money';
import { EmployeeBonusDraft } from './EmployeeBonusDraft';
import { Select } from '@mantine/core';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useOptionalCompany } from '../context/CompanyContext';
import { useTranslation } from 'react-i18next';
import { IndependentScopeNote } from './IndependentScopeNote';
import { DateInput } from './DateInput';

type Bonus = {
  id: string;
  display_name: string;
  award_code?: string;
  period_start: string;
  period_end: string;
  amount: string;
  approved_at: string | null;
  accounting_date: string | null;
  outstanding: string | null;
  settled: string;
  pending_payroll?: string;
  liability_line_id?: string | null;
  schedule?: { id: string; due_on: string; amount: string; channel: string }[];
};
type Account = { id: string; code: string; name: string; name_ar?: string | null; account_type: string; is_active: boolean; has_children?: boolean };

type Props = { onUnauthorized: () => void; capabilities?: string[]; employees?: { id: string; display_name: string }[]; createOpen?: boolean; onCreateClose?: () => void };

export function EmployeeBonusBalances({ onUnauthorized, capabilities = [], employees = [], createOpen = false, onCreateClose = () => undefined }: Props) {
  const { t, i18n } = useTranslation();
  const company = useOptionalCompany();
  const companyKey = company?.activeCompanyId ?? 'active-session';
  const [bonuses, setBonuses] = useState<Bonus[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [recognitionSelections, setRecognitionSelections] = useState<Record<string, string>>({});
  const [recognitionError, setRecognitionError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [notice, setNotice] = useState('');
  const [scheduleFeedback, setScheduleFeedback] = useState<{ bonusId: string; type: 'success' | 'error'; message: string } | null>(null);
  const submitting = useRef(false);
  const scheduleRequests = useRef<Record<string, { signature: string; key: string }>>({});
  useEffect(() => {
    if (company && !company.activeCompanyId) {
      setAccounts(null);
      return;
    }
    const controller = new AbortController();
    setAccounts(null);
    setAccountsFailed(false);
    setRecognitionSelections({});
    setRecognitionError('');
    fetch('/api/accounts', { credentials: 'same-origin', signal: controller.signal })
      .then(async response => {
        if (response.status === 401) onUnauthorized();
        if (!response.ok) throw new Error('Could not load accounts');
        const data = await response.json() as { accounts?: Account[] };
        if (!Array.isArray(data.accounts)) throw new Error('Invalid account response');
        if (!controller.signal.aborted) setAccounts(data.accounts);
      })
      .catch(() => { if (!controller.signal.aborted) setAccountsFailed(true); });
    return () => controller.abort();
  }, [companyKey, company?.activeCompanyId, onUnauthorized]);
  const expenseAccounts = (accounts ?? []).filter(account => account.account_type === 'expense' && account.is_active && account.has_children === false);
  const liabilityAccounts = (accounts ?? []).filter(account => account.account_type === 'liability' && account.is_active && account.has_children === false);
  const accountOptions = (list: Account[]) => list.map(account => ({ value: account.id, label: `${account.code} — ${account.name_ar || account.name}` }));
  const selectRecognitionAccount = (key: string, value: string | null) => setRecognitionSelections(current => ({ ...current, [key]: value ?? '' }));
  async function load(): Promise<boolean> {
    setLoading(true);
    setFailed(false);
    try {
      const response = await fetch('/api/employee-bonuses', { credentials: 'same-origin' });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) throw new Error('Could not load bonuses');
      const data = await response.json() as { bonuses: Bonus[] };
      setBonuses(data.bonuses);
      return true;
    } catch {
      setFailed(true);
      return false;
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void load(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyKey]);
  const can = (capability: string) => capabilities.includes(capability);
  async function submit(id: string, action: 'approval' | 'schedule' | 'recognition', payload: object) {
    if (submitting.current) return;
    submitting.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const response = await fetch(`/api/employee-bonuses/${id}/${action}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) {
        let code = '';
        let detail = '';
        try {
          const body = await response.clone().json() as { code?: string; message?: string; detail?: string };
          code = String(body.code ?? '');
          detail = String(body.detail ?? body.message ?? '');
        } catch { /* use the HTTP status when the server has no JSON error body */ }
        if (action === 'schedule') {
          const codeLabel = code ? ` (${code})` : ` (HTTP ${response.status})`;
          const message = code === 'BONUS_SCHEDULE_INVALID'
            ? t('employeeBonusBalances.checkTheDueDateEnter')
            : code === 'BONUS_SCHEDULE_INELIGIBLE'
              ? t('employeeBonusBalances.thisEntitlementCannotBeScheduled')
              : code === 'BONUS_SCHEDULE_EXCEEDS_APPROVED'
                ? t('employeeBonusBalances.theAmountExceedsTheApproved')
                : code === 'BONUS_SCHEDULE_CONFLICT'
                  ? t('employeeBonusBalances.thisRequestKeyConflictsWith')
                  : response.status === 403
                    ? t('employeeBonusBalances.youDoNotHavePermission')
                    : code === 'DB_UNAVAILABLE'
                      ? t('employeeBonusBalances.savingIsTemporarilyUnavailableRefresh')
                      : t('employeeBonusBalances.couldNotSaveThePayment');
          setScheduleFeedback({ bonusId: id, type: 'error', message: `${message}${codeLabel}${detail ? ` — ${detail}` : ''}` });
          return;
        }
        if (action === 'recognition') setRecognitionError(code === 'BONUS_ACCOUNTS_INELIGIBLE'
          ? t('employeeBonusBalances.theSelectedAccountIsNo')
          : t('employeeBonusBalances.couldNotPostRecognitionCheck'));
        throw new Error('Could not save bonus');
      }
      if (action === 'schedule') {
        const key = (payload as { request_key?: string }).request_key;
        if (scheduleRequests.current[id]?.key === key) delete scheduleRequests.current[id];
      }
      const refreshed = await load();
      if (action === 'schedule') setScheduleFeedback({
        bonusId: id, type: 'success',
        message: refreshed
          ? t('employeeBonusBalances.paymentScheduleSavedAndBonus')
          : t('employeeBonusBalances.theScheduleWasSavedBut'),
      });
    } catch {
      if (action === 'schedule') setScheduleFeedback({
        bonusId: id, type: 'error',
        message: t('employeeBonusBalances.couldNotReachTheServer'),
      });
      else if (action !== 'recognition') setFailed(true);
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  }
  function submitForm(event: FormEvent<HTMLFormElement>, id: string, action: 'schedule' | 'recognition') {
    event.preventDefault();
    if (action === 'recognition' && (!recognitionSelections[`${id}:expense`] || !recognitionSelections[`${id}:liability`])) {
      setRecognitionError(t('employeeBonusBalances.selectBothTheExpenseAnd'));
      return;
    }
    setRecognitionError('');
    const values = Object.fromEntries(new FormData(event.currentTarget));
    if (action === 'schedule') {
      const signature = JSON.stringify(values);
      const prior = scheduleRequests.current[id];
      const key = prior?.signature === signature ? prior.key : crypto.randomUUID();
      scheduleRequests.current[id] = { signature, key };
      setScheduleFeedback(null);
      void submit(id, action, { ...values, request_key: key });
    } else void submit(id, action, values);
  }
  const selected = bonuses?.find(bonus => bonus.id === selectedId) ?? bonuses?.[0];
  const statusChip = (bonus: Bonus) => <span className={`ecc-chip ${bonus.approved_at ? 'ecc-chip-approved' : 'ecc-chip-draft'}`}>{bonus.approved_at ? t('employeeBonusBalances.approved') : t('employeeBonusBalances.draft')}</span>;
  return <section className="ecc-card" dir={i18n.language.startsWith('ar') ? 'rtl' : 'ltr'} aria-labelledby="employee-bonus-title">
    <div className="ecc-card-head">
      <h3 id="employee-bonus-title">{t('employeeBonusBalances.bonusBalances')}</h3>
      <button type="button" disabled={loading} onClick={() => void load()}>{t('employeeBonusBalances.refreshBalances')}</button>
    </div>
    <IndependentScopeNote page="bonuses" />
    {createOpen && can('employee_cost.create') && <EmployeeBonusDraft employees={employees}
      onSaved={() => { setNotice(t('employeeBonusBalances.draftsSavedReviewTheAmounts')); void load(); }} onClose={onCreateClose} onUnauthorized={onUnauthorized} />}
    {notice && <p role="status">{notice}</p>}
    {loading && <p role="status">{t('employeeBonusBalances.loading')}</p>}
    {failed && <p role="alert">{t('employeeBonusBalances.couldNotLoadBonusBalances')}</p>}
    {bonuses?.length === 0 && <p>{t('employeeBonusBalances.noBonuses')}</p>}
    {!!bonuses?.length && <><p className="ecc-muted">{t('employeeBonusBalances.totalsOfTheBonusesListed')}</p><div className="ecc-summary ecc-summary-4">{([[t('employeeBonusBalances.approvedAmount'),bonuses.filter(b=>b.approved_at).map(b=>b.amount)],[t('employeeBonusBalances.settled'),bonuses.map(b=>b.settled)],[t('employeeBonusBalances.pendingPayrollPayment'),bonuses.map(b=>b.pending_payroll??'0')],[t('employeeBonusBalances.outstanding'),bonuses.map(b=>b.outstanding??'0')]] as [string,string[]][]).map(([name,values])=><div className="ecc-summary-card" key={name}><span>{name}</span><strong><bdi dir="ltr">{sumMoney(values) ?? '—'}</bdi> {sumMoney(values) !== null && <small>SAR</small>}</strong></div>)}</div></>}
    {!!bonuses?.length && <div className="ecc-table-wrap"><table>
      <thead><tr>
        <th scope="col">{t('employeeBonusBalances.employee')}</th>
        <th scope="col">{t('employeeBonusBalances.entitlementPeriod')}</th>
        <th scope="col">{t('employeeBonusBalances.bonusSar')}</th>
        <th scope="col">{t('employeeBonusBalances.status')}</th>
        <th scope="col">{t('employeeBonusBalances.accounting')}</th>
        <th scope="col">{t('employeeBonusBalances.action')}</th>
      </tr></thead>
      <tbody>{bonuses.map(bonus => <tr key={bonus.id} className={bonus.id === selected?.id ? 'ecc-row-selected' : undefined} aria-selected={bonus.id === selected?.id}>
        <td>{bonus.display_name}{bonus.award_code && <> · <bdi dir="ltr">{bonus.award_code}</bdi></>}</td>
        <td data-testid="bonus-entitlement-period">{bonus.period_start && bonus.period_end ? <bdi dir="ltr">{bonus.period_start} – {bonus.period_end}</bdi> : '—'}</td>
        <td><bdi dir="ltr">{bonus.approved_at ? bonus.amount : '—'}</bdi></td>
        <td>{statusChip(bonus)}</td>
        <td>{bonus.accounting_date ? <>{t('employeeBonusBalances.posted')} · <bdi dir="ltr">{bonus.accounting_date}</bdi></> : t('employeeBonusBalances.notPosted')}</td>
        <td><button type="button" onClick={() => setSelectedId(bonus.id)}>{t('employeeBonusBalances.viewDetails')}</button></td>
      </tr>)}</tbody>
    </table></div>}
    {selected && <section className="ecc-detail ecc-bonus-detail" aria-label={t('employeeBonusBalances.selectedBonus')}>
      <h4>{selected.display_name}{selected.award_code && <> · <bdi dir="ltr">{selected.award_code}</bdi></>} {statusChip(selected)}</h4>
      <dl className="ecc-detail-grid">
        <div><dt>{t('employeeBonusBalances.period')}</dt><dd><bdi dir="ltr">{selected.period_start} – {selected.period_end}</bdi></dd></div>
        <div><dt>{t('employeeBonusBalances.settledSar')}</dt><dd><bdi dir="ltr">{selected.settled}</bdi></dd></div>
        <div><dt>{t('employeeBonusBalances.pendingPayrollPaymentSar')}</dt><dd><bdi dir="ltr">{selected.pending_payroll ?? '0.00'}</bdi></dd></div>
        <div><dt>{t('employeeBonusBalances.outstandingSar')}</dt><dd><bdi dir="ltr">{selected.outstanding ?? '—'}</bdi></dd></div>
      </dl>
      {!!selected.schedule?.length && <div className="ecc-table-wrap"><table><thead><tr><th scope="col">{t('employeeBonusBalances.dueDate')}</th><th scope="col">{t('employeeBonusBalances.amount')}</th><th scope="col">{t('employeeBonusBalances.channel')}</th></tr></thead>
        <tbody>{selected.schedule.map(item => <tr key={item.id}><td><bdi dir="ltr">{item.due_on}</bdi></td><td><bdi dir="ltr">{item.amount}</bdi></td><td>{item.channel === 'payroll' ? t('employeeBonusBalances.payroll') : t('employeeBonusBalances.bank')}</td></tr>)}</tbody></table></div>}
      <div className="ecc-bonus-actions">
          {selected.liability_line_id && Number(selected.outstanding)>Number(selected.pending_payroll ?? 0) &&
            ['payroll.view','payroll.settlement.view','payroll.settlement.create','bank.view','bank.reconcile'].every(can) &&
            <EmployeeBonusBankPayment key={selected.id} liabilityLine={selected.liability_line_id}
              onSaved={() => void load()} onUnauthorized={onUnauthorized} />}
          {selected.accounting_date && Number(selected.settled) > 0 &&
            ['employee.view','employee_cost.salary.view','employee_cost.payment.reverse','bank.view','bank.reconcile','accounting.journal.post'].every(can) &&
            <EmployeeBonusBankReversal key={`rev-${selected.id}`} bonusId={selected.id} onSaved={() => void load()} onUnauthorized={onUnauthorized} />}
          {!selected.approved_at && can('employee_cost.approve') && <p>
            {t('employeeBonusBalances.calculatedAmountForReview')}: <bdi>{selected.amount}</bdi>
          </p>}
          {!selected.approved_at && can('employee_cost.approve') && <button type="button" disabled={loading}
            onClick={() => void submit(selected.id, 'approval', {})}>{t('employeeBonusBalances.approve')}</button>}
          {selected.approved_at && !selected.accounting_date && Number(selected.amount) > 0 &&
            can('employee_cost.approve') && can('accounting.journal.post') && <details>
            <summary>{t('employeeBonusBalances.evidenceAndRecognition')}</summary>
            <form onSubmit={event => submitForm(event, selected.id, 'recognition')}>
              <label>{t('employeeBonusBalances.fulfillmentDate')} <DateInput name="fulfilled_on" required /></label>
              <label>{t('employeeBonusBalances.accountingDate')} <DateInput name="accounting_date" required /></label>
              <label>{t('employeeBonusBalances.supportingEvidence')} <textarea name="evidence" required maxLength={4000} /></label>
              <label>{t('employeeBonusBalances.reasonForDateDifference')} <input name="date_reason" maxLength={1000} /></label>
              <label>{t('employeeBonusBalances.expenseAccount')}
                <Select name="expense_account_id" aria-label={t('employeeBonusBalances.expenseAccount')} data={accountOptions(expenseAccounts)} value={recognitionSelections[`${selected.id}:expense`] || null}
                  onChange={value => selectRecognitionAccount(`${selected.id}:expense`, value)} searchable required disabled={accounts === null || accountsFailed}
                  placeholder={accounts === null ? t('employeeBonusBalances.loadingAccounts') : expenseAccounts.length ? t('employeeBonusBalances.selectAnExpenseAccount') : t('employeeBonusBalances.noEligibleExpenseAccounts')}
                  nothingFoundMessage={t('employeeBonusBalances.noMatchingAccounts')} />
              </label>
              <label>{t('employeeBonusBalances.liabilityAccount')}
                <Select name="liability_account_id" aria-label={t('employeeBonusBalances.liabilityAccount')} data={accountOptions(liabilityAccounts)} value={recognitionSelections[`${selected.id}:liability`] || null}
                  onChange={value => selectRecognitionAccount(`${selected.id}:liability`, value)} searchable required disabled={accounts === null || accountsFailed}
                  placeholder={accounts === null ? t('employeeBonusBalances.loadingAccounts') : liabilityAccounts.length ? t('employeeBonusBalances.selectALiabilityAccount') : t('employeeBonusBalances.noEligibleLiabilityAccounts')}
                  nothingFoundMessage={t('employeeBonusBalances.noMatchingAccounts')} />
              </label>
              {accounts === null && !accountsFailed && <p role="status">{t('employeeBonusBalances.loadingCompanyAccounts')}</p>}
              {accountsFailed && <p role="alert">{t('employeeBonusBalances.couldNotLoadAccountsRefresh')}</p>}
              {accounts !== null && !accountsFailed && !expenseAccounts.length && <p role="status">{t('employeeBonusBalances.noActivePostableExpenseAccounts')}</p>}
              {accounts !== null && !accountsFailed && !liabilityAccounts.length && <p role="status">{t('employeeBonusBalances.noActivePostableLiabilityAccounts')}</p>}
              {recognitionError && <p role="alert">{recognitionError}</p>}
              <button disabled={loading || accounts === null || accountsFailed || !expenseAccounts.length || !liabilityAccounts.length}>{t('employeeBonusBalances.postRecognition')}</button>
            </form>
          </details>}
          {selected.approved_at && selected.accounting_date && selected.outstanding !== null && Number(selected.amount) > 0 &&
            ['employee.view','employee_cost.salary.view','employee_cost.correct','employee_cost.approve','accounting.journal.post'].every(can) &&
            <EmployeeBonusAdjustment key={selected.id} bonusId={selected.id} recognizedAmount={selected.amount} settled={selected.settled}
              outstanding={selected.outstanding} recognitionDate={selected.accounting_date}
              onSaved={() => load()} onUnauthorized={onUnauthorized} />}
          {selected.approved_at && Number(selected.amount) > 0 && can('employee_cost.payment.allocate') && <details>
            <summary>{t('employeeBonusBalances.schedulePayment')}</summary>
            <form onSubmit={event => submitForm(event, selected.id, 'schedule')}>
              <label>{t('employeeBonusBalances.dueDate2')} <DateInput name="due_on" required /></label>
              <label>{t('employeeBonusBalances.amount')} <input name="amount" inputMode="decimal" required /></label>
              <label>{t('employeeBonusBalances.paymentChannel')} <select name="channel">
                <option value="bank">{t('employeeBonusBalances.bank')}</option>
                <option value="payroll">{t('employeeBonusBalances.payroll')}</option>
              </select></label>
              {scheduleFeedback?.bonusId === selected.id && <p role={scheduleFeedback.type === 'error' ? 'alert' : 'status'}>{scheduleFeedback.message}</p>}
              <button disabled={loading}>{t('employeeBonusBalances.saveSchedule')}</button>
            </form>
          </details>}
      </div>
    </section>}
  </section>;
}
