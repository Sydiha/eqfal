import { useState, type FormEvent } from 'react';
import { EccDialog } from './EccDialog';
import { useTranslation } from 'react-i18next';
import { DateInput } from './DateInput';

type Employee = { id: string; display_name: string };
type Props = { employees: Employee[]; onSaved: () => void; onUnauthorized: () => void; onClose: () => void };

export function EmployeeBonusDraft({ employees, onSaved, onUnauthorized, onClose }: Props) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string[]>([]);
  const [method, setMethod] = useState('fixed');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/employee-bonuses', {
        credentials: 'same-origin', method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request_key: requestKey, award_code: fields.get('award_code'), frequency: fields.get('frequency'),
          period_start: fields.get('period_start'), period_end: fields.get('period_end'),
          eligibility_condition: fields.get('eligibility_condition'), recognition_condition: fields.get('recognition_condition'),
          employees: selected.map(id => ({
            employee_id: id, method, basis: method === 'percentage' ? fields.get('basis') : null,
            value: fields.get(`value:${id}`), basic_salary: fields.get(`salary:${id}`) ?? '0',
            allowances: fields.get(`allowances:${id}`) ?? '0',
          })),
        }),
      });
      if (response.status === 401) onUnauthorized();
      if (!response.ok) {
        setMessage(response.status === 403
          ? t('employeeBonusDraft.bonusCreationPermissionIsRequired')
          : t('employeeBonusDraft.checkThePeriodDatesAmounts'));
        return;
      }
      form.reset();
      setSelected([]);
      setMethod('fixed');
      setRequestKey(crypto.randomUUID());
      setMessage(t('employeeBonusDraft.draftsSavedReviewTheAmounts'));
      onSaved();
      onClose();
    } catch {
      setMessage(t('employeeBonusDraft.connectionFailedRefreshBalancesTo'));
    } finally { setBusy(false); }
  }

  return <EccDialog wide busy={busy} title={t('employeeBonusDraft.createBonus')} onClose={onClose} actions={<>
    <button type="button" onClick={onClose} disabled={busy}>{t('employeeBonusDraft.cancel')}</button>
    <button className="ecc-primary" form="ecc-bonus-draft-form" disabled={busy || !selected.length}>{t('employeeBonusDraft.saveForReview')}</button>
  </>}>
    <form id="ecc-bonus-draft-form" className="ecc-bonus-form" onSubmit={event => void save(event)}>
      <fieldset disabled={busy} className="ecc-form">
        <legend>{t('employeeBonusDraft.periodAndEntitlementConditions')}</legend>
        <label>{t('employeeBonusDraft.awardCode')} <input name="award_code" defaultValue="standard" dir="ltr"
          pattern="[a-z0-9][a-z0-9_\-]{0,49}" maxLength={50} required />
          <small className="ecc-muted">{t('employeeBonusDraft.technicalCodeLowercaseLettersAnd')}</small></label>
        <label>{t('employeeBonusDraft.frequency')} <select name="frequency">
          <option value="monthly">{t('employeeBonusDraft.monthly')}</option>
          <option value="quarterly">{t('employeeBonusDraft.quarterly')}</option>
          <option value="annual">{t('employeeBonusDraft.annual')}</option>
          <option value="one_time">{t('employeeBonusDraft.oneTime')}</option>
        </select></label>
        <label>{t('employeeBonusDraft.periodStart')} <DateInput name="period_start" required /></label>
        <label>{t('employeeBonusDraft.periodEnd')} <DateInput name="period_end" required /></label>
        <label>{t('employeeBonusDraft.eligibilityCondition')} <input name="eligibility_condition" maxLength={1000} required /></label>
        <label>{t('employeeBonusDraft.recognitionCondition')} <input name="recognition_condition" maxLength={1000} required /></label>
        <label>{t('employeeBonusDraft.calculationMethod')} <select value={method} onChange={event => setMethod(event.target.value)}>
          <option value="fixed">{t('employeeBonusDraft.fixedAmount')}</option>
          <option value="basic_multiplier">{t('employeeBonusDraft.basicSalaryMultiplier')}</option>
          <option value="total_multiplier">{t('employeeBonusDraft.totalSalaryMultiplier')}</option>
          <option value="percentage">{t('employeeBonusDraft.percentage')}</option>
        </select></label>
        {method === 'percentage' && <label>{t('employeeBonusDraft.percentageBasis')} <select name="basis">
          <option value="basic">{t('employeeBonusDraft.basic')}</option>
          <option value="total">{t('employeeBonusDraft.total')}</option>
        </select></label>}
        {employees.map(employee => <fieldset key={employee.id} className="ecc-wide ecc-bonus-employee">
          <legend>{employee.display_name}</legend>
          <label className="ecc-check"><input type="checkbox" checked={selected.includes(employee.id)} onChange={event => {
            const checked = event.target.checked;
            setSelected(previous => checked ? [...previous, employee.id] : previous.filter(id => id !== employee.id));
          }} /> {t('employeeBonusDraft.allocateBonus')}</label>
          {selected.includes(employee.id) && <>
            <label>{t('employeeBonusDraft.calculationValue')} <input name={`value:${employee.id}`} inputMode="decimal" required /></label>
            {method !== 'fixed' && <>
              <label>{t('employeeBonusDraft.basicSalary')} <input name={`salary:${employee.id}`} inputMode="decimal" required /></label>
              <label>{t('employeeBonusDraft.applicableAllowances')} <input name={`allowances:${employee.id}`} defaultValue="0" inputMode="decimal" required /></label>
            </>}
          </>}
        </fieldset>)}
      </fieldset>
      {message && <p role="status">{message}</p>}
    </form>
  </EccDialog>;
}
