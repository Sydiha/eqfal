import { FormEvent, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WorkspaceState } from './SharedUI';
import { ExportButtons } from './ExportButtons';
import { useActiveCompanyName } from '../context/CompanyContext';
import { agingExport, generatedStamp } from '../export/reportExport';
import './ObligationsAging.css';
import { formatMoney } from '../money-format';
import { formatDisplayDateLtr } from '../date-format';
import { DateInput } from './DateInput';
import { parseApiError } from '../api/apiError';
import { apiFieldErrors } from '../forms/apiFieldErrors';
import { FieldError, fieldA11y } from './FieldError';
import { readQueryParameter, writeQueryParameters } from '../navigation/queryState';

type Bucket = 'current' | 'days_1_30' | 'days_31_60' | 'days_61_90' | 'days_over_90';
type AgingItem = { obligation_id: string; counterparty_name: string; counterparty_labor_relationship?: string | null; source_type: string; recognized_on: string; due_on: string | null; original_amount: string; settled_amount: string; outstanding_amount: string; days_overdue: number; bucket: Bucket };
type AgingSide = { buckets: Array<{ bucket: Bucket; amount: string; count: number }>; total_outstanding: string; item_count: number; labor_related_outstanding?: string; labor_related_count?: number; items: AgingItem[] };
export type AgingReport = { as_of_date: string; receivables: AgingSide; payables: AgingSide };

const labels = {
  ar: {
    title: 'تقرير أعمار الذمم', asOf: 'كما في تاريخ', run: 'تحديث التقرير', receivables: 'الذمم المدينة', payables: 'الذمم الدائنة',
    labor: { labor_supply: 'شركة توريد عمالة', contractor: 'مقاول', individual: 'فرد', unresolved: 'علاقة غير محسومة' } as Record<string, string>, laborIncluded: 'منها: أطراف ذات علاقة عمالة (للتصنيف فقط، وليست رواتب)',
    sides: 'جهة التقرير', total: 'إجمالي المستحق', count: (n: number) => `${n} التزام`, loading: 'جارٍ تحميل التقرير…',
    error: 'تعذّر تحميل تقرير الأعمار.', retry: 'إعادة المحاولة', empty: 'لا توجد التزامات مؤكدة مستحقة في هذا التاريخ.',
    note: 'يشمل الالتزامات المؤكدة غير الملغاة بالرصيد المتبقي كما في التاريخ المحدد.',
    counterparty: 'الطرف', dueOn: 'تاريخ الاستحقاق', daysOverdue: 'أيام التأخير', outstanding: 'المبلغ المستحق', bucket: 'الفئة', noDue: 'بدون تاريخ',
    buckets: { current: 'جاري / غير مستحق', days_1_30: '1–30 يوماً', days_31_60: '31–60 يوماً', days_61_90: '61–90 يوماً', days_over_90: 'أكثر من 90 يوماً' } as Record<Bucket, string>,
  },
  en: {
    title: 'AR/AP aging report', asOf: 'As of', run: 'Run report', receivables: 'Receivables (AR)', payables: 'Payables (AP)',
    labor: { labor_supply: 'Labor supply company', contractor: 'Contractor', individual: 'Individual', unresolved: 'Unresolved relationship' } as Record<string, string>, laborIncluded: 'Of which labor-related counterparties (classification only, not payroll)',
    sides: 'Report side', total: 'Total outstanding', count: (n: number) => `${n} ${n === 1 ? 'obligation' : 'obligations'}`, loading: 'Loading report…',
    error: 'Unable to load the aging report.', retry: 'Retry', empty: 'No confirmed obligations are outstanding on this date.',
    note: 'Includes confirmed, non-cancelled obligations at their remaining balance as of the selected date.',
    counterparty: 'Counterparty', dueOn: 'Due date', daysOverdue: 'Days overdue', outstanding: 'Outstanding', bucket: 'Bucket', noDue: 'No due date',
    buckets: { current: 'Current / not due', days_1_30: '1–30 days', days_31_60: '31–60 days', days_61_90: '61–90 days', days_over_90: '90+ days' } as Record<Bucket, string>,
  },
};
const fmt = (value: string) => formatMoney(value);

export function ObligationsAging({ onUnauthorized }: { onUnauthorized: () => void }) {
  const { i18n, t } = useTranslation();
  const L = i18n.language === 'ar' ? labels.ar : labels.en;
  const [report, setReport] = useState<AgingReport | null>(null);
  const [asOf, setAsOf] = useState('');
  const [side, setSide] = useState<'receivables' | 'payables'>(()=>readQueryParameter('agingSide',{allowedValues:['receivables','payables']}) as 'receivables'|'payables'|null??'receivables');
  useEffect(()=>{const restore=()=>setSide(readQueryParameter('agingSide',{allowedValues:['receivables','payables']}) as 'receivables'|'payables'|null??'receivables');window.addEventListener('popstate',restore);return()=>window.removeEventListener('popstate',restore)},[]);
  const selectSide=(next:'receivables'|'payables')=>{setSide(next);writeQueryParameters({agingSide:next==='receivables'?null:next})};
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [dateError, setDateError] = useState<string | null>(null);

  // With no date the server picks the operational (Riyadh) date and echoes it back, so the
  // browser clock never decides how an obligation is classified.
  const load = async (date?: string) => {
    setState('loading');
    setDateError(null);
    try {
      const response = await fetch(`/api/obligations/aging${date ? `?as_of_date=${encodeURIComponent(date)}` : ''}`, { credentials: 'same-origin' });
      if (response.status === 401) { onUnauthorized(); return; }
      if (response.status === 400) {
        // The server names the field it refused; show it beside the date and keep the last report on screen.
        const named = apiFieldErrors(await parseApiError(response), t);
        if (named?.messages['as_of_date']) { setDateError(named.messages['as_of_date']); setState(report ? 'ready' : 'error'); return; }
      }
      if (!response.ok) throw new Error();
      const next = (await response.json()) as AgingReport;
      setReport(next);
      setAsOf(next.as_of_date);
      setState('ready');
    } catch {
      setState('error');
    }
  };
  useEffect(() => { void load(); }, []);
  const submit = (e: FormEvent) => { e.preventDefault(); if (asOf) void load(asOf); };
  const data = report?.[side];
  const company = useActiveCompanyName() ?? '';
  const ar = i18n.language === 'ar';
  const exportDoc = state === 'ready' && report && data ? agingExport({ ar, company, generatedAt: generatedStamp(), labels: { ...L, title: L.title }, side, asOf: report.as_of_date, data }) : null;

  return <section className="ob-aging" aria-labelledby="ob-aging-title">
    <div className="ob-aging__head">
      <h2 id="ob-aging-title">{L.title}</h2>
      <p className="ob-aging__note">{L.note}</p>
    </div>
    <div className="ob-aging__toolbar">
      <form className="ob-aging__form" onSubmit={submit}>
        <label><span>{L.asOf}</span><DateInput required value={asOf} onChange={setAsOf} {...fieldA11y('aging-as-of', dateError !== null)} />{dateError && <FieldError id="aging-as-of-error">{dateError}</FieldError>}</label>
        <button className="primary" disabled={state === 'loading' || !asOf}>{L.run}</button>
      </form>
      <ExportButtons language={i18n.language} document={exportDoc} landscape />
    </div>
    <div className="workspace-tabs workspace-tabs--segmented ob-aging__sides" role="tablist" aria-label={L.sides}>
      {(['receivables', 'payables'] as const).map((key) => <button key={key} role="tab" aria-selected={side === key} className={side === key ? 'active' : ''} onClick={() => selectSide(key)}>{t(`globalNav.obligations.${key}`)}</button>)}
    </div>
    {state === 'loading' && <WorkspaceState>{L.loading}</WorkspaceState>}
    {state === 'error' && <WorkspaceState tone="error" action={<button onClick={() => void load(asOf || undefined)}>{L.retry}</button>}>{L.error}</WorkspaceState>}
    {state === 'ready' && data && <>
      <dl className="ob-aging__buckets" aria-label={L[side]}>
        {data.buckets.map((b) => <div key={b.bucket} className={`ob-aging__bucket ob-aging__bucket--${b.bucket}`}><dt>{L.buckets[b.bucket]}</dt><dd><span dir="ltr">{fmt(b.amount)}</span><small>{L.count(b.count)}</small></dd></div>)}
        <div className="ob-aging__bucket ob-aging__bucket--total"><dt>{L.total}</dt><dd><span dir="ltr">{fmt(data.total_outstanding)}</span><small>{L.count(data.item_count)}</small></dd></div>
      </dl>
      {data.items.length === 0
        ? <WorkspaceState kind="empty">{L.empty}</WorkspaceState>
        : <div className="table-wrap ob-aging__table"><table>
          <thead><tr><th>{L.counterparty}</th><th>{L.dueOn}</th><th>{L.daysOverdue}</th><th>{L.bucket}</th><th className="ob-aging__amount">{L.outstanding}</th></tr></thead>
          <tbody>{data.items.map((item) => <tr key={item.obligation_id}>
            <td data-label={L.counterparty}><bdi dir="auto">{item.counterparty_name}</bdi>{item.counterparty_labor_relationship && <small className="ob-aging__labor"> · {L.labor[item.counterparty_labor_relationship] ?? item.counterparty_labor_relationship}</small>}</td>
            <td data-label={L.dueOn}>{item.due_on ? <span dir="ltr">{formatDisplayDateLtr(item.due_on, i18n.language)}</span> : L.noDue}</td>
            <td data-label={L.daysOverdue}><span dir="ltr">{item.days_overdue}</span></td>
            <td data-label={L.bucket}>{L.buckets[item.bucket]}</td>
            <td className="ob-aging__amount" data-label={L.outstanding}><span className="fin-amount">{fmt(item.outstanding_amount)}</span></td>
          </tr>)}</tbody>
          <tfoot><tr><th scope="row" colSpan={4}>{L.total}</th><td className="ob-aging__amount"><span className="fin-amount">{fmt(data.total_outstanding)}</span></td></tr>{(data.labor_related_count ?? 0) > 0 && <tr><th scope="row" colSpan={4}>{L.laborIncluded}</th><td className="ob-aging__amount"><span className="fin-amount">{fmt(data.labor_related_outstanding ?? '0.00')}</span> <small>{L.count(data.labor_related_count ?? 0)}</small></td></tr>}</tfoot>
        </table></div>}
    </>}
  </section>;
}
