import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney } from '../money-format';
import { formatDisplayDate } from '../date-format';
import { operationalToday } from '../operational-date';
import { ApiError, apiErrorMessage, parseApiError, toApiError } from '../api/apiError';
import { localizedAccountName } from './accounting-contracts';
import { AccountRef, AssetAccount, JournalRow, JournalTable, PriorPeriodFields, RequiredRestatement, RestatementFields } from './AssetAccounting';
import { DateInput } from './DateInput';
import { Dialog } from './Dialog';
import { WorkspaceState } from './SharedUI';

/** VAT of the returns against the ledger, its correction entry, and the tax periods a fiscal year still needs. Every amount comes from the server. */
type Status = 'reconciled' | 'timing_difference' | 'difference' | 'not_recognised' | 'review_required' | 'outside_registration' | 'untraced';
type Item = {
  subject_type: 'document' | 'invoice' | 'invoice_adjustment' | 'journal'; subject_id: string; label: string | null; tax_date: string | null; first_posted_on: string | null; status: Status;
  expected_output: string; expected_input: string; posted_output: string; posted_input: string; correction_output: string; correction_input: string; late_document_date: string | null; correctable: boolean;
};
type Integrity = { missing_accounts: string[]; unresolved: Item[]; timing: Item[]; totals: Record<string, string>; checked_items: number };
type Correction = { id: string; accounting_date: string; output_vat_amount: string; input_vat_amount: string; reason: string; prior_period_materiality: 'material' | 'not_material' | null; created_by_name: string | null; subject_label: string | null;
  offset_code: string | null; offset_name: string | null; offset_name_ar: string | null; offset_name_en: string | null;
  reversal_date?: string | null; reversal_reason?: string | null };
type Overview = { applicable: boolean; integrity: Integrity | null; corrections: Correction[] };
type Amount = { debit: string; credit: string };
type Preview = { item: Item; vat_lines: Array<Amount & { account: AccountRef }>; offset: Amount | null; offset_accounts?: Array<{ id: string }>;
  prior_period: null | { fiscal_year_id: string; name: string; material_needs_retained_earnings: boolean | null; required_restatements: RequiredRestatement[] } };
type Coverage = { applicable: boolean; missing: Array<{ start: string; end: string }>; incomplete: Array<{ id: string; start: string; end: string; status: 'open' | 'closed'; return_status: string | null }> };
type FiscalYear = { id: string; name: string; start_date: string; end_date: string };

const zero = (value: string) => Number(value) === 0;
const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim();

function useVatRequest(onUnauthorized: () => void) {
  const { t, i18n } = useTranslation();
  const request = useCallback(async (url: string, init?: RequestInit) => {
    const response = await fetch(url, { credentials: 'same-origin', ...init });
    if (response.status === 401) onUnauthorized();
    if (!response.ok) throw await parseApiError(response);
    return response;
  }, [onUnauthorized]);
  const message = useCallback((reason: unknown) => { const error = toApiError(reason); return apiErrorMessage(error, t) ?? (error.status === 403 ? t('errors.FORBIDDEN') : t('vat.actionError')); }, [t]);
  const range = (start: string, end: string) => <span dir="ltr" className="vat-range"><bdi>{formatDisplayDate(start, i18n.language)}</bdi> — <bdi>{formatDisplayDate(end, i18n.language)}</bdi></span>;
  return { t, v: (key: string, values?: Record<string, unknown>) => t(`vatLedger.${key}`, values ?? {}), language: i18n.language, request, message, range };
}

const Cell = ({ label, children }: { label: string; children: ReactNode }) => <td data-label={label}><div>{children}</div></td>;

/** Output and input side of an item; only the sides that carry VAT are shown. */
function Sides({ item, kind, v }: { item: Item; kind: 'expected' | 'posted' | 'correction'; v: (key: string) => string }) {
  const sides = (['output', 'input'] as const).filter((s) => !zero(item[`expected_${s}`]) || !zero(item[`posted_${s}`]));
  return <>{sides.map((s) => <span key={s} className="vat-check__amount">{sides.length > 1 && <small>{v(s)} </small>}<bdi dir="ltr">{formatMoney(item[`${kind}_${s}`])}</bdi></span>)}</>;
}

export function VatLedgerCheck({ start, end, reloadKey, canCorrect, canViewAccounting, onNavigate, onUnauthorized, onChanged, onApplicable }: {
  start: string; end: string; reloadKey: unknown; canCorrect: boolean; canViewAccounting: boolean; onNavigate: (page: 'accounting' | 'invoiceMappings', parameters: Record<string, string>) => void; onUnauthorized: () => void; onChanged: () => void;
  /** False for a company without a VAT registration here: its differences are still listed in the operational sources. */
  onApplicable: (applicable: boolean) => void;
}) {
  const { t, v, language, request, message, range } = useVatRequest(onUnauthorized);
  const [data, setData] = useState<Overview | null>(null), [failed, setFailed] = useState(false), [target, setTarget] = useState<Item | null>(null), [posted, setPosted] = useState(false);
  const ticket = useRef(0);
  const load = useCallback(async () => {
    const mine = ++ticket.current;
    try {
      const next = await (await request(`/api/vat-ledger-differences?start_date=${start}&end_date=${end}`)).json() as Overview;
      if (mine === ticket.current) { setData(next); setFailed(false); onApplicable(next.applicable === true); }
    } catch { if (mine === ticket.current) setFailed(true); }
  }, [start, end, request, onApplicable]);
  useEffect(() => { void load(); return () => { ticket.current++; }; }, [load, reloadKey]);
  useEffect(() => { setData(null); setPosted(false); setTarget(null); }, [start, end]);

  if (!failed && !data) return <section id="vat-ledger-check" className="vat-card vat-return"><p className="vat-return__help" role="status">{v('loading')}</p></section>;
  if (failed) return <section id="vat-ledger-check" tabIndex={-1} className="vat-card vat-return" aria-label={v('title')}><WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{t('common.retry')}</button>}>{v('loadError')}</WorkspaceState></section>;
  const integrity = data?.applicable ? data.integrity : null;
  if (!integrity) return null;
  const { unresolved, timing, totals } = integrity, corrections = data!.corrections, missing = integrity.missing_accounts;
  const clean = unresolved.length === 0 && missing.length === 0;
  const date = (value: string | null) => (value ? <bdi>{formatDisplayDate(value, language)}</bdi> : '—');
  const label = (item: Item) => item.label ?? v(`type_${item.subject_type}`);
  const reason = (item: Item) => v(item.status === 'not_recognised' && item.late_document_date ? 'status_not_recognised_late' : `status_${item.status}`);
  const name = (item: Item) => <><bdi dir="auto">{label(item)}</bdi><small className="vat-adjustments__reason">{v(`type_${item.subject_type}`)}</small></>;
  const totalRow = (side: 'output' | 'input') => <tr><Cell label={v('side')}>{v(side)}</Cell>{(['reported', 'posted', 'timing', 'unresolved'] as const).map((k) => <Cell key={k} label={v(k)}><bdi dir="ltr">{formatMoney(totals[`${k}_${side}`] ?? '0.00')}</bdi></Cell>)}</tr>;
  return <section id="vat-ledger-check" tabIndex={-1} className="vat-card vat-return vat-check" aria-label={v('title')}>
    <div className="vat-return__head"><h3>{v('title')}</h3><span className={`vat-badge vat-badge--${clean ? 'ok' : 'warn'}`}>{clean ? t('vat.noBlockers') : v('blocked', { count: unresolved.length + missing.length })}</span></div>
    <p className="vat-return__help">{v('help')}</p>
    {posted && <p className="vat-check__done" role="status">{v('done')}</p>}
    {missing.length > 0 && <div className="vat-check__missing" role="alert"><span>{v('missingAccounts', { accounts: missing.map((key) => v(`account_${key}`)).join(language.startsWith('ar') ? '، ' : ', ') })}</span>
      <button type="button" className="vat-ghost" onClick={() => onNavigate('invoiceMappings', {})}>{v('openMappings')}</button></div>}
    {integrity.checked_items === 0 ? <p className="vat-return__help">{v('noItems')}</p> : <>
      <div className="vat-table-wrap table-stack"><table className="vat-check__totals"><thead><tr><th>{v('side')}</th><th>{v('reported')}</th><th>{v('posted')}</th><th>{v('timing')}</th><th>{v('unresolved')}</th></tr></thead><tbody>{totalRow('output')}{totalRow('input')}</tbody></table></div>
      {unresolved.length === 0 && <p className="vat-return__help">{v('matched', { count: integrity.checked_items })}</p>}</>}
    {unresolved.length > 0 && <><h4>{v('unresolvedTitle')}</h4><div className="vat-table-wrap table-stack"><table><thead><tr><th>{v('item')}</th><th>{v('taxDate')}</th><th>{v('expected')}</th><th>{v('ledger')}</th><th>{v('difference')}</th><th>{v('reason')}</th><th>{v('action')}</th></tr></thead>
      <tbody>{unresolved.map((item) => <tr key={`${item.subject_type}:${item.subject_id}`}><Cell label={v('item')}>{name(item)}</Cell><Cell label={v('taxDate')}>{date(item.tax_date ?? item.first_posted_on)}</Cell>
        {(['expected', 'posted', 'correction'] as const).map((kind) => <Cell key={kind} label={v(kind === 'expected' ? 'expected' : kind === 'posted' ? 'ledger' : 'difference')}><Sides item={item} kind={kind} v={v} /></Cell>)}
        <Cell label={v('reason')}>{reason(item)}</Cell>
        <Cell label={v('action')}>{item.correctable ? (canCorrect ? <button type="button" className="vat-ghost" aria-label={v('correctItem', { label: label(item) })} disabled={missing.length > 0} onClick={() => { setPosted(false); setTarget(item); }}>{v('correct')}</button> : <small>{v('noPermission')}</small>)
          : item.status === 'not_recognised' && canViewAccounting ? <button type="button" className="vat-ghost" onClick={() => onNavigate('accounting', { accountingTab: 'sources', sourceFrom: item.tax_date ?? start, sourceTo: item.tax_date ?? end })}>{v('postEntry')}</button> : '—'}</Cell></tr>)}</tbody></table></div></>}
    {timing.length > 0 && <><h4>{v('timingTitle')}</h4><p className="vat-return__help">{v('timingHelp')}</p><div className="vat-table-wrap table-stack"><table><thead><tr><th>{v('item')}</th><th>{v('taxDate')}</th><th>{v('postedOn')}</th><th>{v('ledger')}</th></tr></thead>
      <tbody>{timing.map((item) => <tr key={`${item.subject_type}:${item.subject_id}`}><Cell label={v('item')}>{name(item)}</Cell><Cell label={v('taxDate')}>{date(item.tax_date)}</Cell><Cell label={v('postedOn')}>{date(item.first_posted_on)}</Cell><Cell label={v('ledger')}><Sides item={item} kind="posted" v={v} /></Cell></tr>)}</tbody></table></div></>}
    {corrections.length > 0 && <><h4>{v('correctionsTitle')}</h4><ul className="vat-check__list">{corrections.map((c) => <li key={c.id}>
      <strong><bdi dir="auto">{c.subject_label ?? '—'}</bdi></strong> <span>{date(c.accounting_date)}</span>
      {(['output', 'input'] as const).filter((s) => !zero(c[`${s}_vat_amount`])).map((s) => <span key={s}>{v(`account_vat_${s}`)} <bdi dir="ltr">{formatMoney(c[`${s}_vat_amount`])}</bdi></span>)}
      {c.offset_code && <span><bdi>{c.offset_code} — {localizedAccountName({ name: c.offset_name ?? '', name_ar: c.offset_name_ar, name_en: c.offset_name_en }, language)}</bdi></span>}
      {c.prior_period_materiality && <span className="vat-badge vat-badge--neutral">{v(c.prior_period_materiality === 'material' ? 'material' : 'notMaterial')}</span>}
      {c.reversal_date && <span className="vat-badge vat-badge--neutral">{v('correctionReversed', { date: date(c.reversal_date) })}</span>}
      <small className="vat-adjustments__reason"><bdi dir="auto">{c.reason}</bdi>{c.created_by_name && <> · {v('correctedBy', { name: c.created_by_name })}</>}</small></li>)}</ul></>}
    {target && <CorrectionDialog item={target} label={label(target)} vat={{ t, v, language, request, message, range }} onClose={() => setTarget(null)} onPosted={() => { setTarget(null); setPosted(true); onChanged(); }} />}
  </section>;
}

function CorrectionDialog({ item, label, vat, onClose, onPosted }: { item: Item; label: string; vat: ReturnType<typeof useVatRequest>; onClose: () => void; onPosted: () => void }) {
  const { t, v, language, request, message } = vat;
  const [accounts, setAccounts] = useState<AssetAccount[]>([]), [offset, setOffset] = useState(''), [preview, setPreview] = useState<Preview | null>(null);
  const [materiality, setMateriality] = useState(''), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const ticket = useRef(0);
  const load = useCallback(async (account: string) => {
    const mine = ++ticket.current;
    const query = new URLSearchParams({ subject_type: item.subject_type, subject_id: item.subject_id, ...(account ? { offset_account_id: account } : {}) });
    try {
      const next = await (await request(`/api/vat-corrections/preview?${query}`)).json() as Preview;
      if (mine === ticket.current) setPreview(next);
      return null;
    } catch (reason) { return mine === ticket.current ? message(reason) : null; }
  }, [item.subject_type, item.subject_id, request, message]);
  useEffect(() => {
    void load('').then(setError);
    void request('/api/accounts').then((r) => r.json()).then((body: { accounts?: AssetAccount[] }) => setAccounts(body.accounts ?? [])).catch((reason) => setError(message(reason)));
    return () => { ticket.current++; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const choose = async (id: string) => { setOffset(id); setError(null); const refused = await load(id); if (refused) { setOffset(''); setError(refused); void load(''); } };
  const vatAccounts = new Set((preview?.vat_lines ?? []).map((line) => line.account?.id));
  // The accounts of the original entry, when it was posted; otherwise any account that can carry the VAT.
  const original = new Set((preview?.offset_accounts ?? []).map((x) => x.id));
  const choices = accounts.filter((x) => (original.size === 0 || original.has(x.id)) && x.is_active && (!x.cash_role || x.cash_role === 'non_cash') && !vatAccounts.has(x.id));
  const prior = preview?.prior_period ?? null, needsOffset = preview?.offset != null, chosen = accounts.find((x) => x.id === offset);
  const rows: JournalRow[] = preview ? [...preview.vat_lines, ...(preview.offset && chosen ? [{ ...preview.offset, account: chosen as unknown as AccountRef }] : [])] : [];
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!preview || busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true); setError(null);
    try {
      await request('/api/vat-corrections', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        subject_type: item.subject_type, subject_id: item.subject_id, offset_account_id: needsOffset ? offset : null, reason: field(form, 'reason'), accounting_date: field(form, 'accounting_date'),
        expected_output: preview.item.correction_output, expected_input: preview.item.correction_input,
        ...(prior ? { materiality: field(form, 'materiality'), materiality_basis: field(form, 'basis'), retained_earnings_account_id: field(form, 'retained') || null, restatement_ids: form.getAll('restatement').map(String).filter(Boolean) } : {}),
      }) });
      onPosted();
    } catch (reason) {
      setError(message(reason)); setBusy(false);
      if (reason instanceof ApiError && reason.code === 'VAT_CORRECTION_CHANGED') void load(offset);
    }
  };
  return <Dialog title={v('dialogTitle')} size="wide" className="vat-correction" busy={busy} onClose={onClose}><form className="form-grid" onSubmit={(e) => void submit(e)}>
    <p className="fa-span"><strong><bdi dir="auto">{label}</bdi></strong></p>
    <p className="fa-note fa-span">{v('dialogHelp')}</p>
    {preview && <>
      {needsOffset && <label>{v('offset')}<select name="offset" required value={offset} onChange={(e) => void choose(e.target.value)} disabled={busy}><option value="">{v('choose')}</option>
        {choices.map((x) => <option key={x.id} value={x.id}>{x.code} — {localizedAccountName(x, language)}</option>)}</select>{(original.size > 0 || item.subject_type !== 'journal') && <small>{v(original.size > 0 ? 'offsetOriginal' : 'offsetHint')}</small>}</label>}
      <label>{v('date')}<DateInput name="accounting_date" required defaultValue={operationalToday()} max={operationalToday()} /></label>
      <div className="fa-span"><JournalTable label={v('entry')} rows={rows} /></div>
      {prior && <><p className="fa-note fa-span">{v('priorPeriod', { year: prior.name })}</p>
        <PriorPeriodFields accounts={accounts} needsRetained={prior.material_needs_retained_earnings === true} onChange={setMateriality} />
        {materiality === 'material' && <RestatementFields key={offset} required={prior.required_restatements} request={request} canView />}</>}
      <label className="fa-span">{v('correctionReason')}<textarea name="reason" required maxLength={1000} /></label></>}
    {!preview && !error && <p role="status" className="fa-span">{v('loading')}</p>}
    {error && <div className="fa-span"><WorkspaceState tone="error">{error}</WorkspaceState></div>}
    <div className="modal-actions"><button type="button" onClick={onClose} disabled={busy}>{t('common.cancel')}</button><button className="primary" disabled={busy || !preview || (needsOffset && !offset)}>{busy ? v('posting') : v('post')}</button></div>
  </form></Dialog>;
}

/** Tax periods a fiscal year still needs before it can be closed; a missing one is created with the exact dates the server expects. */
export function VatPeriodCoverage({ years, defaultYearId, reloadKey, canClose, onSelect, onUnauthorized, onChanged }: {
  years: FiscalYear[]; defaultYearId: string | null; reloadKey: unknown; canClose: boolean; onSelect: (periodId: string) => void; onUnauthorized: () => void; onChanged: () => void;
}) {
  const { t, v, request, message, range } = useVatRequest(onUnauthorized);
  const [chosen, setChosen] = useState<string | null>(null), [data, setData] = useState<Coverage | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const yearId = years.some((y) => y.id === chosen) ? chosen! : years.some((y) => y.id === defaultYearId) ? defaultYearId! : years[0]?.id ?? null;
  const ticket = useRef(0);
  const load = useCallback(async () => {
    if (!yearId) return;
    const mine = ++ticket.current;
    try { const next = await (await request(`/api/vat-period-coverage?fiscal_year_id=${yearId}`)).json() as Coverage; if (mine === ticket.current) { setData(next); setError(null); } } catch (reason) { if (mine === ticket.current) { setData(null); setError(message(reason)); } }
  }, [yearId, request, message]);
  useEffect(() => { setData(null); void load(); return () => { ticket.current++; }; }, [load, reloadKey]);
  if (!yearId) return null;
  const yearOf = (date: string) => years.find((y) => y.start_date.slice(0, 10) <= date && y.end_date.slice(0, 10) >= date);
  const create = async (period: { start: string; end: string }) => {
    setBusy(true); setError(null);
    try { await request('/api/vat-periods', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fiscal_year_id: yearOf(period.start)!.id, period_start: period.start, period_end: period.end }) }); await load(); onChanged(); } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };
  const rows = data?.applicable ? [...data.missing.map((p) => ({ ...p, id: null as string | null, state: 'coverageMissing' })), ...data.incomplete.map((p) => ({ start: p.start, end: p.end, id: p.id as string | null, state: p.status === 'open' ? 'coverageOpen' : 'coverageNotFiled' }))].sort((a, b) => a.start.localeCompare(b.start)) : [];
  return <section id="vat-coverage" tabIndex={-1} className="vat-card vat-return vat-check" aria-label={v('coverageTitle')}>
    <div className="vat-return__head"><h3>{v('coverageTitle')}</h3><label className="vat-filter"><span aria-hidden="true">{v('coverageYear')}:</span><select aria-label={v('coverageYear')} value={yearId} onChange={(e) => setChosen(e.target.value)}>{years.map((y) => <option key={y.id} value={y.id}>{y.name}</option>)}</select></label></div>
    <p className="vat-return__help">{v('coverageHelp')}</p>
    {error && <WorkspaceState tone="error" action={<button type="button" onClick={() => void load()}>{t('common.retry')}</button>}>{error}</WorkspaceState>}
    {data && !data.applicable && <p className="vat-return__help">{v('coverageNotApplicable')}</p>}
    {data?.applicable && rows.length === 0 && <p className="vat-check__done">{v('coverageComplete')}</p>}
    {rows.length > 0 && <div className="vat-table-wrap table-stack"><table><thead><tr><th>{v('period')}</th><th>{v('state')}</th><th>{v('action')}</th></tr></thead><tbody>{rows.map((p) => <tr key={`${p.state}:${p.start}`}><Cell label={v('period')}>{range(p.start, p.end)}</Cell>
      <Cell label={v('state')}><span className="vat-badge vat-badge--warn">{v(p.state)}</span></Cell>
      <Cell label={v('action')}>{p.id ? <button type="button" className="vat-ghost" onClick={() => onSelect(p.id!)}>{v('coverageShow')}</button> : canClose && yearOf(p.start) ? <button type="button" className="vat-ghost" disabled={busy} onClick={() => void create(p)}>{v('coverageCreate')}</button> : '—'}</Cell></tr>)}</tbody></table></div>}
  </section>;
}
