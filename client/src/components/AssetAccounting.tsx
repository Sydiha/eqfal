import { FormEvent, ReactNode, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney, normalizeMoneyInput } from '../money-format';
import { operationalToday } from '../operational-date';
import { localizedAccountName } from './accounting-contracts';
import { DateInput } from './DateInput';
import { SectionCard, StatusBadge, WorkspaceState } from './SharedUI';

/** Accounting side of the asset screen: disposal and its journal, cost correction, and the register against the ledger. Every amount comes from the server. */
export type AssetAccount = { id: string; code: string; name: string; name_ar?: string | null; name_en?: string | null; account_type: string; is_active: boolean; statement_category?: string; cash_role?: string };
export type AccountRef = { id: string; code: string; name: string; name_ar: string | null; name_en: string | null } | null;
export type JournalRow = { role?: string; account: AccountRef; debit: string; credit: string };
export type RequiredRestatement = { fiscal_year_id: string; name: string; balances: JournalRow[] };
type Blocker = { code: string; message: string; details: Record<string, string> | null };
type Disposal = { accounting_date: string; journal_entry_id: string | null; journal_status: string | null; blocker?: Blocker | null; gain_loss?: string; result_category?: string | null; excess_depreciation?: { total: string; entries: unknown[] }; lines?: JournalRow[]; required_restatements?: RequiredRestatement[] };
type Correction = { id: string; cost_before: string; cost_after: string; accounting_date: string; reason: string } & Partial<Record<'life_before' | 'life_after', number | null>> & Partial<Record<'residual_before' | 'residual_after' | 'start_before' | 'start_after' | 'estimate_error_evidence', string | null>>;
type Estimates = { life_before: number; life_after: number; residual_before: string; residual_after: string; start_before: string; start_after: string };
type CorrectionPreview = {
  estimates?: Estimates | null;
  cost_before: string; cost_after: string; accumulated_before: string; accumulated_after: string; prior_period_amount: string; required_restatements: RequiredRestatement[];
  depreciation: Array<{ fiscal_year_id: string; name: string; closed: boolean; charged: string; correct: string; correction: string }>;
};
type Reconciliation = { reconciled: boolean; accounts: Array<{ account_id: string; code: string; name: string; name_ar: string | null; name_en: string | null; side: 'cost' | 'accumulated_depreciation'; register: string; ledger: string; difference: string; reconciled: boolean }> };
export type DocumentCost = { total: string; vat: string; recoverable_vat: string; cost: string };
type Sale = { id: string; reference_number: string | null; original_filename: string; document_date: string | null; total_amount: string | null };
type Receivable = { id: string; direction: string; document_id: string | null; verification_status: string; is_cancelled: boolean; source_type: string; counterparty_name: string; original_amount: string; recognized_on: string };
type Failure = Error & { code?: string; details?: Record<string, unknown> | null };
export type AssetRequest = (url: string, init?: RequestInit) => Promise<Response>;

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const nothing = (value: string) => Number(value) === 0;

/** Message for a server refusal: the reason in the user's language, never the raw code. */
export function useAssetError() {
  const { t, i18n } = useTranslation();
  return useCallback((error: unknown): string => {
    const { code, message, details } = error as Failure;
    if (code && i18n.exists(`assetAccounting.errors.${code}`)) return t(`assetAccounting.errors.${code}`, { ...(details ?? {}) });
    if (code && i18n.exists(`errors.${code}`)) return t(`errors.${code}`);
    return message || t('assetAccounting.errors.UNKNOWN');
  }, [t, i18n]);
}
const useLabels = () => {
  const { t, i18n } = useTranslation();
  const a = (key: string, values?: Record<string, unknown>) => t(`assetAccounting.${key}`, values ?? {});
  const account = (x: AccountRef | AssetAccount) => (x ? `${x.code} — ${localizedAccountName(x as AssetAccount, i18n.language)}` : '—');
  return { t, a, account };
};
const Money = ({ children }: { children: string }) => <span className="fa-amount" dir="ltr">{formatMoney(children)}</span>;

export function JournalTable({ label, rows }: { label: string; rows: JournalRow[] }) {
  const { a, account } = useLabels();
  return <div className="fa-table fa-table--fit" role="region" aria-label={label} tabIndex={0}><table>
    <thead><tr><th>{a('account')}</th><th>{a('debit')}</th><th>{a('credit')}</th></tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i}><td>{row.account ? account(row.account) : a(row.role === 'gain' ? 'resultGain' : 'resultLoss')}</td>
      <td>{nothing(row.debit) ? '' : <Money>{row.debit}</Money>}</td><td>{nothing(row.credit) ? '' : <Money>{row.credit}</Money>}</td></tr>)}</tbody></table></div>;
}

/** IAS 8 assessment of an effect that belongs to closed years. */
export function PriorPeriodFields({ accounts, needsRetained = true, onChange }: { accounts: AssetAccount[]; needsRetained?: boolean; onChange?: (materiality: string) => void }) {
  const { a, account } = useLabels(), [materiality, setMateriality] = useState('');
  return <>
    <p className="fa-note fa-span">{a('materialityHint')}</p>
    <label>{a('materiality')}<select name="materiality" required value={materiality} onChange={(e) => { setMateriality(e.target.value); onChange?.(e.target.value); }}>
      <option value="">{a('materialityChoose')}</option><option value="not_material">{a('notMaterial')}</option><option value="material">{a('material')}</option></select></label>
    {materiality === 'material' && needsRetained && <label>{a('retained')}<select name="retained" required defaultValue=""><option value="">{a('choose')}</option>
      {accounts.filter((x) => x.is_active && x.account_type === 'equity').map((x) => <option key={x.id} value={x.id}>{account(x)}</option>)}</select></label>}
    <label className="fa-span">{a('materialityBasis')}<textarea name="basis" required maxLength={2000} /></label>
  </>;
}
const priorPeriod = (form: FormData) => (text(form, 'materiality') ? { prior_period_materiality: text(form, 'materiality'), prior_period_basis: text(form, 'basis'), ...(text(form, 'retained') ? { retained_earnings_account_id: text(form, 'retained') } : {}) } : {});

/** One approved restatement per closed year; the server compares its amounts. */
export function RestatementFields({ required, request, canView }: { required: RequiredRestatement[]; request: AssetRequest; canView: boolean }) {
  const { a } = useLabels(), [rows, setRows] = useState<Array<{ id: string; title: string; status: string; fiscal_year_id: string }>>([]);
  useEffect(() => {
    if (!canView || !required.length) return;
    void request('/api/restatements').then((r) => r.json()).then((body) => setRows(Array.isArray(body) ? body : body.restatements ?? [])).catch(() => setRows([]));
  }, [canView, required.length]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!required.length) return null;
  return <div className="fa-span fa-stack"><p className="fa-note">{a('restatementsHint')}</p>
    {required.map((year) => <div key={year.fiscal_year_id} className="fa-stack"><JournalTable label={a('restatementsNeeded', { year: year.name })} rows={year.balances} />
      <label>{a('restatementsNeeded', { year: year.name })}<select name="restatement" required defaultValue=""><option value="">{a('choose')}</option>
        {rows.filter((x) => x.status === 'approved' && x.fiscal_year_id === year.fiscal_year_id).map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}</select></label></div>)}</div>;
}
const restatements = (form: FormData) => form.getAll('restatement').map(String).filter(Boolean);

export function AssetDisposalForm({ assetId, sales, accounts, canViewObligations, request, moneyError, onDone, onCancel }: {
  assetId: string; sales: Sale[]; accounts: AssetAccount[]; canViewObligations: boolean; request: AssetRequest; moneyError: string; onDone: () => Promise<void>; onCancel: () => void;
}) {
  const { t, a, account } = useLabels(), message = useAssetError();
  const [type, setType] = useState('scrap_write_off'), [source, setSource] = useState({ sale: '', receivable: '', cash: '' }), [receivables, setReceivables] = useState<Receivable[]>([]);
  // What the server asked for on the last attempt; nothing extra is shown before it is needed.
  const [needs, setNeeds] = useState<{ entryDate: boolean; excess: string | null; prior: boolean }>({ entryDate: false, excess: null, prior: false });
  const [error, setError] = useState(''), [moneyInvalid, setMoneyInvalid] = useState(false), [busy, setBusy] = useState(false);
  const needsSource = type !== 'scrap_write_off';
  useEffect(() => {
    if (needsSource && canViewObligations && !receivables.length) void request('/api/obligations').then((r) => r.json()).then((body: { obligations?: Receivable[] }) => setReceivables((body.obligations ?? []).filter((x) => x.direction === 'receivable' && !x.document_id && x.verification_status === 'confirmed' && !x.is_cancelled && x.source_type !== 'opening_balance'))).catch(() => undefined);
  }, [needsSource, canViewObligations]); // eslint-disable-line react-hooks/exhaustive-deps
  const cash = accounts.filter((x) => x.is_active && x.cash_role && x.cash_role !== 'non_cash');
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget), proceeds = normalizeMoneyInput(text(form, 'disposalProceeds') || '0', { maxWholeDigits: 16 });
    setMoneyInvalid(proceeds === null); if (proceeds === null) return;
    setError(''); setBusy(true);
    try {
      await request(`/api/assets/${assetId}/dispose`, json({
        disposal_type: type, disposal_date: text(form, 'disposalDate'), disposal_proceeds: proceeds, source_sale_document_id: source.sale || null, reason: text(form, 'disposalReason'),
        ...(source.receivable ? { source_obligation_id: source.receivable } : {}), ...(source.cash ? { proceeds_cash_account_id: source.cash } : {}),
        ...(text(form, 'accountingDate') ? { accounting_date: text(form, 'accountingDate') } : {}), ...(form.get('excessConfirmed') ? { excess_depreciation_acknowledged: true } : {}), ...priorPeriod(form),
      }));
      await onDone();
    } catch (x) {
      const { code, details } = x as Failure;
      if (code === 'ACCOUNTING_PERIOD_CLOSED' || code === 'FISCAL_YEAR_CLOSED') setNeeds((n) => ({ ...n, entryDate: true }));
      if (code === 'ASSET_DISPOSAL_EXCESS_DEPRECIATION') setNeeds((n) => ({ ...n, excess: String((details as { total?: string } | null)?.total ?? '0').replace('-', '') }));
      if (code === 'ASSET_PRIOR_PERIOD_ASSESSMENT_REQUIRED') setNeeds((n) => ({ ...n, prior: true }));
      setError(message(x)); setBusy(false);
    }
  };
  const reset = () => setNeeds({ entryDate: false, excess: null, prior: false });
  return <SectionCard><form className="form-grid fa-form" onSubmit={(e) => void submit(e)}>
    {error && <div className="fa-span"><WorkspaceState tone="error">{error}</WorkspaceState></div>}
    <label>{t('assets.disposalType')}<select name="disposalType" value={type} onChange={(e) => { setType(e.target.value); setSource({ sale: '', receivable: '', cash: '' }); }}>
      <option value="sale">{t('assets.disposalTypes.sale')}</option><option value="scrap_write_off">{t('assets.disposalTypes.scrap_write_off')}</option><option value="other">{t('assets.disposalTypes.other')}</option></select></label>
    <label>{t('assets.disposalDate')}<DateInput name="disposalDate" required defaultValue={operationalToday()} onChange={reset} /></label>
    {needs.entryDate && <><p className="fa-note fa-span">{a('accountingDateHint')}</p><label>{a('accountingDate')}<DateInput name="accountingDate" required defaultValue={operationalToday()} /></label></>}
    <label>{t('assets.disposalProceeds')}<input key={type} name="disposalProceeds" required inputMode="decimal" defaultValue={type === 'scrap_write_off' ? '0' : ''} aria-invalid={moneyInvalid || undefined} onChange={() => setMoneyInvalid(false)} /></label>
    {moneyInvalid && <span role="alert">{moneyError}</span>}
    <label>{t('assets.reason')}<input name="disposalReason" required maxLength={500} /></label>
    {needsSource && <p className="fa-note fa-span">{a('proceedsHint')}</p>}
    <label>{t('assets.sourceSale')}<select name="saleDocument" value={source.sale} disabled={!!source.receivable || !!source.cash} required={type === 'sale' && !source.receivable} onChange={(e) => setSource({ sale: e.target.value, receivable: '', cash: '' })}><option value="">—</option>
      {sales.map((s) => <option key={s.id} value={s.id}>{s.reference_number ?? s.original_filename} — {s.document_date ?? '—'} — {s.total_amount ?? '—'}</option>)}</select></label>
    {needsSource && receivables.length > 0 && <label>{a('receivable')}<select value={source.receivable} disabled={!!source.sale || !!source.cash} onChange={(e) => setSource({ sale: '', receivable: e.target.value, cash: '' })}><option value="">—</option>
      {receivables.map((x) => <option key={x.id} value={x.id}>{x.counterparty_name} — {x.recognized_on} — {x.original_amount}</option>)}</select></label>}
    {type === 'other' && cash.length > 0 && <label>{a('cashAccount')}<select value={source.cash} disabled={!!source.sale || !!source.receivable} onChange={(e) => setSource({ sale: '', receivable: '', cash: e.target.value })}><option value="">—</option>
      {cash.map((x) => <option key={x.id} value={x.id}>{account(x)}</option>)}</select></label>}
    {needs.excess !== null && <div className="fa-span fa-stack"><p className="fa-note">{a('excess', { total: formatMoney(needs.excess) })}</p><label className="fa-check"><input type="checkbox" name="excessConfirmed" required /> <span>{a('excessConfirm')}</span></label></div>}
    {needs.prior && <PriorPeriodFields accounts={accounts} />}
    <div className="modal-actions"><button className="fa-primary" disabled={busy}>{t('assets.dispose')}</button><button type="button" className="fa-ghost" onClick={onCancel}>{t('common.cancel')}</button></div>
  </form></SectionCard>;
}

/** The entry that takes a disposed asset out of the ledger: shown before it is posted, posted once, or withdrawn while nothing is posted. */
export function AssetDisposalJournal({ assetId, accounts, canPost, canWithdraw, canViewRestatements, request, onChanged }: {
  assetId: string; accounts: AssetAccount[]; canPost: boolean; canWithdraw: boolean; canViewRestatements: boolean; request: AssetRequest; onChanged: () => Promise<void>;
}) {
  const { t, a, account } = useLabels(), message = useAssetError();
  const [data, setData] = useState<Disposal | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [withdrawing, setWithdrawing] = useState(false);
  const load = useCallback(async () => { try { setData(await (await request(`/api/assets/${assetId}/disposal`)).json() as Disposal); } catch (x) { setError(message(x)); } }, [assetId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setData(null); setError(''); setWithdrawing(false); void load(); }, [load]);
  const act = async (url: string, body: unknown) => {
    setBusy(true); setError('');
    try { await request(url, json(body)); await onChanged(); await load(); } catch (x) { setError(message(x)); } finally { setBusy(false); }
  };
  if (!data) return error ? <WorkspaceState tone="error">{error}</WorkspaceState> : null;
  const posted = data.journal_status === 'posted', draft = !!data.journal_entry_id && !posted;
  const result = data.result_category === 'other_income' || data.result_category === 'other_expense' ? data.result_category : null;
  const withdraw = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); void act(`/api/assets/${assetId}/disposal/cancel`, { reason: text(new FormData(e.currentTarget), 'reason') }); };
  const post = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const form = new FormData(e.currentTarget); void act(`/api/assets/${assetId}/disposal/post`, { result_account_id: text(form, 'resultAccount') || null, restatement_ids: restatements(form) }); };
  return <section className="fa-card" aria-label={a('journalTitle')}>
    <div className="fa-card__head"><h3>{a('journalTitle')}</h3><StatusBadge status={posted ? 'posted' : 'pending'}>{t(`assets.depreciationStatuses.${posted ? 'posted' : 'pending'}`)}</StatusBadge></div>
    {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
    {posted ? <p className="fa-note">{a('journalPosted', { date: data.accounting_date })}</p> : <>
      <p className="fa-note">{draft ? a('journalDraft') : a('journalPending', { date: data.accounting_date })}</p>
      {data.blocker && <WorkspaceState tone="error">{message({ code: data.blocker.code, message: '', details: data.blocker.details })}</WorkspaceState>}
      {!!data.lines?.length && <JournalTable label={a('journalLines')} rows={data.lines} />}
      {!!data.excess_depreciation?.entries.length && <p className="fa-note">{a('excessLine', { total: formatMoney(data.excess_depreciation.total.replace('-', '')) })}</p>}
      {canPost && !draft && !data.blocker && <form className="form-grid fa-form" onSubmit={post}>
        {result && <label>{a(result === 'other_income' ? 'resultGain' : 'resultLoss')}<select name="resultAccount" required defaultValue=""><option value="">{a('choose')}</option>
          {accounts.filter((x) => x.is_active && x.statement_category === result).map((x) => <option key={x.id} value={x.id}>{account(x)}</option>)}</select></label>}
        <RestatementFields required={data.required_restatements ?? []} request={request} canView={canViewRestatements} />
        <div className="modal-actions"><button className="fa-primary" disabled={busy}>{a('post')}</button></div>
      </form>}
      {canWithdraw && !data.journal_entry_id && (withdrawing
        ? <form className="form-grid fa-form" onSubmit={withdraw}><label>{a('withdrawReason')}<input name="reason" required maxLength={500} autoFocus /></label><div className="modal-actions"><button className="fa-ghost" disabled={busy}>{a('withdraw')}</button><button type="button" className="fa-ghost" onClick={() => setWithdrawing(false)}>{t('common.cancel')}</button></div></form>
        : <div className="shared-detail-pane__actions fa-gap"><button type="button" className="fa-ghost" onClick={() => setWithdrawing(true)}>{a('withdraw')}</button></div>)}
    </>}
  </section>;
}

/** The figures of a correction that changed, in words. */
function estimateChanges(x: Estimates, a: (key: string, values?: Record<string, unknown>) => string): Array<{ label: string; before: string; after: string }> {
  return [
    { label: a('figureLife'), before: String(x.life_before), after: String(x.life_after) },
    { label: a('figureResidual'), before: formatMoney(x.residual_before), after: formatMoney(x.residual_after) },
    { label: a('figureStart'), before: x.start_before, after: x.start_after },
  ].filter((y) => y.before !== y.after);
}

export function AssetCostCorrection({ assetId, accounts, canPost, canViewRestatements, request, moneyError, suggestedCost, onDone, onClose }: {
  assetId: string; accounts: AssetAccount[]; canPost: boolean; canViewRestatements: boolean; request: AssetRequest; moneyError: string; suggestedCost: string | null; onDone: () => Promise<void>; onClose: () => void;
}) {
  const { t, a } = useLabels(), message = useAssetError();
  const [preview, setPreview] = useState<CorrectionPreview | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [cost, setCost] = useState(suggestedCost ?? ''), [life, setLife] = useState(''), [residual, setResidual] = useState(''), [start, setStart] = useState(''), [checked, setChecked] = useState<Record<string, unknown>>({}), [material, setMaterial] = useState(false);
  const run = async (work: () => Promise<void>) => { setBusy(true); setError(''); try { await work(); } catch (x) { setError(message(x)); } finally { setBusy(false); } };
  const check = (e: FormEvent) => {
    e.preventDefault(); setPreview(null);
    // Only what was entered is sent; the server keeps every other figure of the asset.
    const value = cost.trim() ? normalizeMoneyInput(cost, { maxWholeDigits: 16, allowZero: false }) : undefined, rest = residual.trim() ? normalizeMoneyInput(residual, { maxWholeDigits: 16, allowZero: true }) : undefined;
    if (value === null || rest === null) { setError(moneyError); return; }
    const months = life.trim() ? Number(life) : undefined;
    if (months !== undefined && (!Number.isInteger(months) || months < 1 || months > 1200)) { setError(a('lifeInvalid')); return; }
    const body = { ...(value ? { new_cost: value } : {}), ...(months ? { new_useful_life_months: months } : {}), ...(rest !== undefined ? { new_residual_value: rest } : {}), ...(start ? { new_depreciation_start_date: start } : {}) };
    if (!Object.keys(body).length) { setError(a('enterOne')); return; }
    void run(async () => { setPreview(await (await request(`/api/assets/${assetId}/cost-corrections/preview`, json(body))).json() as CorrectionPreview); setChecked(body); });
  };
  const post = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const form = new FormData(e.currentTarget);
    void run(async () => {
      await request(`/api/assets/${assetId}/cost-corrections`, json({ ...checked, ...(preview!.estimates ? { estimate_error_evidence: text(form, 'evidence') } : {}), reason: text(form, 'reason'), accounting_date: text(form, 'date'), restatement_ids: restatements(form), ...priorPeriod(form) }));
      await onDone();
    });
  };
  const line = (label: string, value: ReactNode) => <div className="fa-field"><dt>{label}</dt><dd>{value}</dd></div>, prior = !!preview && !nothing(preview.prior_period_amount);
  return <section className="fa-card" aria-label={a('correctTitle')}>
    <div className="fa-card__head"><h3>{a('correctTitle')}</h3><button type="button" className="fa-ghost" onClick={onClose}>{a('close')}</button></div>
    <p className="fa-note">{a('correctHint')}</p>
    {error && <WorkspaceState tone="error">{error}</WorkspaceState>}
    <form className="form-grid fa-form" onSubmit={check}><label>{a('newCost')}<input inputMode="decimal" value={cost} onChange={(e) => { setCost(e.target.value); setPreview(null); }} /></label>
      <label>{a('newLife')}<input inputMode="numeric" value={life} onChange={(e) => { setLife(e.target.value); setPreview(null); }} /></label>
      <label>{a('newResidual')}<input inputMode="decimal" value={residual} onChange={(e) => { setResidual(e.target.value); setPreview(null); }} /></label>
      <label>{a('newStart')}<DateInput value={start} onChange={(iso) => { setStart(iso); setPreview(null); }} /></label>
      <p className="fa-note fa-span">{a('estimateHint')}</p>
      <div className="modal-actions"><button className="fa-ghost" disabled={busy}>{a('check')}</button></div></form>
    {preview && <>
      <dl className="fa-grid2">{line(a('costBefore'), <Money>{preview.cost_before}</Money>)}{line(a('costAfter'), <Money>{preview.cost_after}</Money>)}{line(a('accumulatedBefore'), <Money>{preview.accumulated_before}</Money>)}{line(a('accumulatedAfter'), <Money>{preview.accumulated_after}</Money>)}
        {preview.estimates && estimateChanges(preview.estimates, a).map((x) => <div className="fa-field" key={x.label}><dt>{x.label}</dt><dd>{a('fromTo', x)}</dd></div>)}</dl>
      {preview.depreciation.length > 0 && <div className="fa-table fa-table--fit" role="region" aria-label={a('correction')} tabIndex={0}><table><thead><tr><th>{a('year')}</th><th>{a('charged')}</th><th>{a('correct')}</th><th>{a('correction')}</th></tr></thead>
        <tbody>{preview.depreciation.map((x) => <tr key={x.fiscal_year_id}><td>{x.name}{x.closed ? ` (${a('closedYear')})` : ''}</td><td><Money>{x.charged}</Money></td><td><Money>{x.correct}</Money></td><td><Money>{x.correction}</Money></td></tr>)}</tbody></table></div>}
      {canPost && <form className="form-grid fa-form" onSubmit={post} onChange={(e) => setMaterial(new FormData(e.currentTarget).get('materiality') === 'material')}>
        <label>{a('accountingDate')}<DateInput name="date" required defaultValue={operationalToday()} /></label><label>{t('assets.reason')}<input name="reason" required maxLength={1000} /></label>
        {preview.estimates && <label className="fa-span">{a('evidence')}<textarea name="evidence" required minLength={10} maxLength={2000} rows={3} /></label>}
        {prior && <PriorPeriodFields accounts={accounts} />}
        {prior && material && <RestatementFields required={preview.required_restatements} request={request} canView={canViewRestatements} />}
        <div className="modal-actions"><button className="fa-primary" disabled={busy}>{a('postCorrection')}</button></div></form>}
    </>}
  </section>;
}

export function AssetCostHistory({ assetId, request, version }: { assetId: string; request: AssetRequest; version: string }) {
  const { a } = useLabels(), [rows, setRows] = useState<Correction[]>([]);
  useEffect(() => { let live = true; void request(`/api/assets/${assetId}/cost-corrections`).then((r) => r.json()).then((body: { corrections?: Correction[] }) => { if (live) setRows(body.corrections ?? []); }).catch(() => { if (live) setRows([]); }); return () => { live = false; }; }, [assetId, version]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!rows.length) return null;
  return <section className="fa-card" aria-label={a('history')}><div className="fa-card__head"><h3>{a('history')}</h3></div>
    <ul className="fa-list">{rows.map((x) => <li key={x.id}>{a('historyLine', { date: x.accounting_date, before: formatMoney(x.cost_before), after: formatMoney(x.cost_after), reason: x.reason })}{x.life_before != null && x.estimate_error_evidence && <><br /><span className="fa-muted">{estimateChanges(x as unknown as Estimates, a).map((y) => a('figureChange', y)).join('. ')}. {x.estimate_error_evidence}</span></>}</li>)}</ul></section>;
}

/** What part of a purchase document becomes the asset cost, before the asset is created from it. */
export function DocumentCostSummary({ cost }: { cost: DocumentCost }) {
  const { a } = useLabels(), kept = (Math.round(Number(cost.vat) * 100) - Math.round(Number(cost.recoverable_vat) * 100)) / 100;
  const line = (label: string, value: string) => <div className="fa-field"><dt>{label}</dt><dd><Money>{value}</Money></dd></div>;
  return <dl className="fa-span fa-document-cost" aria-label={a('documentCost')}>{line(a('documentTotal'), cost.total)}{!nothing(cost.recoverable_vat) && line(a('recoverableVat'), cost.recoverable_vat)}{kept !== 0 && line(a('nonRecoverableVat'), kept.toFixed(2))}{line(a('netCost'), cost.cost)}</dl>;
}

export function AssetLedgerReconciliation({ request }: { request: AssetRequest }) {
  const { a, account } = useLabels(), message = useAssetError(), [data, setData] = useState<Reconciliation | null>(null), [error, setError] = useState(''), [open, setOpen] = useState(false);
  const toggle = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true); setError(''); setData(null);
    try { setData(await (await request('/api/asset-ledger-reconciliation')).json() as Reconciliation); } catch (x) { setError(message(x)); }
  };
  return <div className="fa-stack"><div><button type="button" className="fa-link" aria-expanded={open} onClick={() => void toggle()}>{a('reconcile')}</button></div>
    {open && error && <WorkspaceState tone="error">{error}</WorkspaceState>}
    {open && data && <section className="fa-card" aria-label={a('reconcileTitle')}><div className="fa-card__head"><h3>{a('reconcileTitle')}</h3><button type="button" className="fa-ghost" onClick={() => setOpen(false)}>{a('close')}</button></div>
      <p className="fa-note">{a(data.reconciled ? 'reconciled' : 'notReconciled')}</p>
      {data.accounts.length > 0 && <div className="fa-table" role="region" aria-label={a('reconcileTable')} tabIndex={0}><table><thead><tr><th>{a('account')}</th><th>{a('register')}</th><th>{a('ledger')}</th><th>{a('difference')}</th></tr></thead>
        <tbody>{data.accounts.map((x) => <tr key={`${x.account_id}:${x.side}`}><td>{account({ ...x, id: x.account_id })}<br /><span className="fa-muted">{a(x.side === 'cost' ? 'sideCost' : 'sideAccumulated')}</span></td><td><Money>{x.register}</Money></td><td><Money>{x.ledger}</Money></td><td>{x.reconciled ? <Money>{x.difference}</Money> : <strong><Money>{x.difference}</Money></strong>}</td></tr>)}</tbody></table></div>}
    </section>}</div>;
}
