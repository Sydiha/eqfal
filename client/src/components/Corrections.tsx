import { IndependentScopeNote } from './IndependentScopeNote';
import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { StatusBadge, WorkspaceState } from './SharedUI';
import './PartnerTransactions.css';
import './RelatedParties.css';
import './Corrections.css';
import { ComparativeTab, RestatementsTab } from './CorrectionRestatements';
import { operationalToday } from '../operational-date';
import { DateInput } from './DateInput';

type Case = { id: string; title: string; description: string; affected_fiscal_year_id: string; origin_kind: 'journal' | 'omitted'; origin_journal_id: string | null; omitted_reference: string | null; tax_scope: string;
  classification: string | null; materiality: string | null; assessment_basis: string | null; treatment: string | null; planned_posting_date: string | null; status: string; version: number; created_at: string };
type Line = { id: string; sequence: number; account_id: string; account_code: string; account_name: string; debit: string; credit: string; memo: string | null; approved_amount: string; remaining_amount: string };
type Detail = { case: Case; lines: Line[]; evidence: { id: string; reference: string | null; note: string | null; document_id: string | null }[]; postings: { id: string; journal_entry_id: string; posting_date: string }[]; events: { id: string; event: string; from_status: string | null; to_status: string | null; created_at: string }[] };
type Year = { id: string; name: string; status: string };
type Account = { id: string; code: string; name: string; is_active?: boolean };
type Journal = { id: string; accounting_date: string; description: string; reference: string | null; status: string; fiscal_year_id: string; source_type: string | null };
type LineDraft = { account_id: string; debit: string; credit: string; memo: string };
type Impact = { posting_blockers?: { code: string }[]; affected_year: Year & { start_date: string; end_date: string }; subsequent_years: Year[]; hypothetical: { profit_effect_on_affected_year: string; balance_sheet_net_debit_effect: string };
  next_year_opening: { fiscal_year_name: string; opening_journal_status: string | null; preserved: boolean } | null; actual_drift: { evaluated: boolean; opening_balance_matches_closed_year?: boolean; package: { exists: boolean; source_drift: boolean } };
  auditor_package: { exists: boolean; finalized: boolean; addenda: { id: string; addendum_no: number }[] } };
type Addendum = { id: string; addendum_no: number; content_hash: string; issued_at: string };

const CLASSES = ['estimate_change', 'prior_period_error', 'current_period_error', 'reclassification'];
const TREATMENTS = ['current_period_adjustment', 'restatement_deferred'];
const TAX = ['none', 'vat', 'income_tax', 'zakat', 'withholding'];
const today = () => operationalToday();
const newKey = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(16).slice(2)}`);

class ApiError extends Error { constructor(public status: number, public code: string | null) { super(code ?? String(status)); } }
async function api<T>(url: string, options: RequestInit, onUnauthorized: () => void): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401) onUnauthorized();
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, json && typeof json.code === 'string' ? json.code : null);
  return json as T;
}
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const num = (v: string) => <span className="ptx-num" dir="ltr">{v}</span>;

export function Corrections(props: { capabilities: string[]; onUnauthorized: () => void }) {
  return props.capabilities.includes('correction.view') ? <CorrectionsView {...props} /> : null;
}

function CorrectionsView({ capabilities, onUnauthorized }: { capabilities: string[]; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation();
  const has = (c: string) => capabilities.includes(c);
  const [tab, setTab] = useState<'cases' | 'addenda' | 'restatements' | 'comparative'>('cases');
  const [cases, setCases] = useState<Case[]>([]); const [years, setYears] = useState<Year[]>([]);
  const [loading, setLoading] = useState(true); const [problem, setProblem] = useState<string | null>(null);
  const [creating, setCreating] = useState(false); const [openId, setOpenId] = useState<string | null>(null);
  const err = useCallback((e: unknown): string => {
    const code = e instanceof ApiError ? e.code : null;
    if (code && i18n.exists(`corrections.errors.${code}`)) return t(`corrections.errors.${code}`);
    return e instanceof ApiError && e.status === 403 ? t('corrections.errors.FORBIDDEN') : t('corrections.errors.UNKNOWN');
  }, [t, i18n]);
  const load = useCallback(async () => {
    try {
      const [c, y] = await Promise.all([api<{ cases: Case[] }>('/api/accounting-corrections', {}, onUnauthorized), api<{ fiscalYears: Year[] }>('/api/fiscal-years', {}, onUnauthorized)]);
      setCases(c.cases); setYears(y.fiscalYears ?? []); setProblem(null);
    } catch (e) { setProblem(err(e)); } finally { setLoading(false); }
  }, [onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  const yearName = (id: string) => years.find((y) => y.id === id)?.name ?? '—';
  return <section className="pt-view rp-view" aria-labelledby="cor-title">
    <h2 id="cor-title">{t('corrections.title')}</h2>
    <p className="pt-muted">{t('corrections.description')}</p>
    <IndependentScopeNote page="corrections"/>
    {problem && <WorkspaceState tone="error">{problem}</WorkspaceState>}
    <div className="rp-tabs" role="tablist">{(['cases', 'addenda', ...(has('restatement.view') ? ['restatements', 'comparative'] : [])] as Array<'cases' | 'addenda' | 'restatements' | 'comparative'>).map((k) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'is-active' : ''} onClick={() => setTab(k)}>{t(`corrections.tabs.${k}`)}</button>)}</div>
    {loading ? <WorkspaceState>{t('corrections.loading')}</WorkspaceState> : tab === 'cases' ? <div>
      {has('correction.create') && <div className="pt-actions"><button type="button" className="pt-primary" onClick={() => setCreating(true)}>{t('corrections.newCase')}</button></div>}
      {cases.length === 0 ? <WorkspaceState>{t('corrections.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr>
        <th>{t('corrections.caseTitle')}</th><th>{t('corrections.year')}</th><th>{t('corrections.classification')}</th><th>{t('corrections.status')}</th><th>{t('corrections.actions')}</th></tr></thead><tbody>
        {cases.map((c) => <tr key={c.id}><td data-label={t('corrections.caseTitle')}><bdi>{c.title}</bdi></td><td data-label={t('corrections.year')}>{yearName(c.affected_fiscal_year_id)}</td>
          <td data-label={t('corrections.classification')}>{c.classification ? t(`corrections.classifications.${c.classification}`) : '—'}</td>
          <td data-label={t('corrections.status')}><StatusBadge status={c.status === 'fully_posted' || c.status === 'approved' ? 'open' : c.status === 'draft' || c.status === 'assessed' ? 'draft' : 'closed'}>{t(`corrections.statuses.${c.status}`)}</StatusBadge></td>
          <td data-label={t('corrections.actions')} className="ptx-actions-cell"><button type="button" onClick={() => setOpenId(c.id)}>{t('corrections.open')}</button></td></tr>)}
      </tbody></table></div>}
    </div> : tab === 'restatements' ? <RestatementsTab has={has} years={years} cases={cases} onUnauthorized={onUnauthorized} />
    : tab === 'comparative' ? <ComparativeTab years={years} onUnauthorized={onUnauthorized} /> : <AddendaTab years={years.filter((y) => y.status === 'closed')} canIssue={has('correction.addendum')} onUnauthorized={onUnauthorized} err={err} />}
    {creating && <CreateDialog years={years} onClose={() => setCreating(false)} onUnauthorized={onUnauthorized} err={err} onDone={async (id) => { setCreating(false); await load(); setOpenId(id); }} />}
    {openId && <CaseDialog id={openId} has={has} onClose={() => { setOpenId(null); void load(); }} onUnauthorized={onUnauthorized} err={err} />}
  </section>;
}

function LinesEditor({ lines, setLines, accounts }: { lines: LineDraft[]; setLines: (l: LineDraft[]) => void; accounts: Account[] }) {
  const { t } = useTranslation();
  const set = (i: number, k: keyof LineDraft, v: string) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const sum = (k: 'debit' | 'credit') => lines.reduce((s, l) => s + (Number(l[k]) || 0), 0).toFixed(2);
  return <div>
    <h4>{t('corrections.lines')}</h4>
    {lines.map((l, i) => <div key={i} className="pt-form rp-inline">
      <label>{t('corrections.account')}<select value={l.account_id} onChange={(e) => set(i, 'account_id', e.target.value)}><option value="">{t('corrections.chooseAccount')}</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}</select></label>
      <label>{t('corrections.debit')}<input inputMode="decimal" dir="ltr" value={l.debit} onChange={(e) => set(i, 'debit', e.target.value)} /></label>
      <label>{t('corrections.credit')}<input inputMode="decimal" dir="ltr" value={l.credit} onChange={(e) => set(i, 'credit', e.target.value)} /></label>
      <label>{t('corrections.memo')}<input value={l.memo} maxLength={500} onChange={(e) => set(i, 'memo', e.target.value)} /></label>
      <button type="button" onClick={() => setLines(lines.filter((_, j) => j !== i))}>{t('corrections.removeLine')}</button>
    </div>)}
    <div className="pt-actions"><button type="button" onClick={() => setLines([...lines, { account_id: '', debit: '', credit: '', memo: '' }])}>{t('corrections.addLine')}</button></div>
    <p className="pt-muted">{t('corrections.totalDebit')}: {num(sum('debit'))} · {t('corrections.totalCredit')}: {num(sum('credit'))}</p>
  </div>;
}
const toPayload = (lines: LineDraft[]) => lines.map((l) => ({ account_id: l.account_id, ...(Number(l.debit) > 0 ? { debit: l.debit } : {}), ...(Number(l.credit) > 0 ? { credit: l.credit } : {}), ...(l.memo.trim() ? { memo: l.memo.trim() } : {}) }));
const lineProblem = (lines: LineDraft[]) => lines.some((l) => !l.account_id || (Number(l.debit) > 0) === (Number(l.credit) > 0));

function useAccounts(onUnauthorized: () => void) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  useEffect(() => { api<{ accounts: Account[] }>('/api/accounts', {}, onUnauthorized).then((r) => setAccounts((r.accounts ?? []).filter((a) => a.is_active !== false))).catch(() => undefined); }, [onUnauthorized]);
  return accounts;
}

function CreateDialog({ years, onClose, onDone, onUnauthorized, err }: { years: Year[]; onClose: () => void; onDone: (id: string) => Promise<void>; onUnauthorized: () => void; err: (e: unknown) => string }) {
  const { t } = useTranslation();
  const accounts = useAccounts(onUnauthorized);
  const [v, setV] = useState({ title: '', description: '', fiscal_year_id: '', kind: 'omitted' as 'omitted' | 'journal', journal: '', omitted: '', tax: 'none' });
  const [lines, setLines] = useState<LineDraft[]>([{ account_id: '', debit: '', credit: '', memo: '' }, { account_id: '', debit: '', credit: '', memo: '' }]);
  const [journals, setJournals] = useState<Journal[]>([]); const [errors, setErrors] = useState<Record<string, string>>({}); const [top, setTop] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { api<{ journals: Journal[] }>('/api/journals', {}, onUnauthorized).then((r) => setJournals(r.journals ?? [])).catch(() => undefined); }, [onUnauthorized]);
  const yearJournals = useMemo(() => journals.filter((j) => j.status === 'posted' && j.fiscal_year_id === v.fiscal_year_id), [journals, v.fiscal_year_id]);
  const set = (k: keyof typeof v, x: string) => setV((s) => ({ ...s, [k]: x }));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); const er: Record<string, string> = {};
    if (!v.title.trim()) er.title = t('corrections.fieldErrors.title');
    if (!v.description.trim()) er.description = t('corrections.fieldErrors.description');
    if (!v.fiscal_year_id) er.year = t('corrections.fieldErrors.year');
    if (v.kind === 'journal' ? !v.journal : !v.omitted.trim()) er.origin = t('corrections.fieldErrors.origin');
    if (lineProblem(lines)) er.lines = t('corrections.fieldErrors.line');
    setErrors(er); if (Object.keys(er).length) return;
    setBusy(true); setTop(null);
    try {
      const r = await api<{ case: Case }>('/api/accounting-corrections', jsonInit('POST', { title: v.title.trim(), description: v.description.trim(), fiscal_year_id: v.fiscal_year_id, tax_scope: v.tax,
        ...(v.kind === 'journal' ? { original_journal_id: v.journal } : { omitted_reference: v.omitted.trim() }), lines: toPayload(lines) }), onUnauthorized);
      await onDone(r.case.id);
    } catch (x) { setTop(err(x)); } finally { setBusy(false); }
  };
  return <Dialog title={t('corrections.newCase')} onClose={onClose}><form className="pt-form cor-dialog" onSubmit={(e) => void submit(e)} noValidate>
    {top && <p className="rp-error" role="alert">{top}</p>}
    <label>{t('corrections.caseTitle')}<input value={v.title} maxLength={200} aria-invalid={!!errors.title} onChange={(e) => set('title', e.target.value)} /></label>{errors.title && <p className="rp-error" role="alert">{errors.title}</p>}
    <label>{t('corrections.caseDescription')}<textarea value={v.description} maxLength={2000} aria-invalid={!!errors.description} onChange={(e) => set('description', e.target.value)} /></label>{errors.description && <p className="rp-error" role="alert">{errors.description}</p>}
    <label>{t('corrections.fiscalYear')}<select value={v.fiscal_year_id} onChange={(e) => { set('fiscal_year_id', e.target.value); set('journal', ''); }}><option value="">{t('corrections.chooseYear')}</option>{years.map((y) => <option key={y.id} value={y.id}>{y.name}</option>)}</select></label>{errors.year && <p className="rp-error" role="alert">{errors.year}</p>}
    <label>{t('corrections.originKind')}<select value={v.kind} onChange={(e) => set('kind', e.target.value)}><option value="omitted">{t('corrections.originOmitted')}</option><option value="journal">{t('corrections.originJournal')}</option></select></label>
    {v.kind === 'journal' ? <label>{t('corrections.originJournal')}<select value={v.journal} onChange={(e) => set('journal', e.target.value)}><option value="">{t('corrections.chooseJournal')}</option>{yearJournals.map((j) => <option key={j.id} value={j.id}>{j.accounting_date} · {j.reference ?? j.description.slice(0, 40)}</option>)}</select></label>
      : <><label>{t('corrections.omittedReference')}<input value={v.omitted} maxLength={200} onChange={(e) => set('omitted', e.target.value)} /></label><p className="pt-muted">{t('corrections.omittedHelp')}</p></>}
    {errors.origin && <p className="rp-error" role="alert">{errors.origin}</p>}
    <label>{t('corrections.taxScope')}<select value={v.tax} onChange={(e) => set('tax', e.target.value)}>{TAX.map((k) => <option key={k} value={k}>{t(`corrections.taxScopes.${k}`)}</option>)}</select></label><p className="pt-muted">{t('corrections.taxHelp')}</p>
    <LinesEditor lines={lines} setLines={setLines} accounts={accounts} />{errors.lines && <p className="rp-error" role="alert">{errors.lines}</p>}
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('corrections.cancel')}</button><button type="submit" className="pt-primary" disabled={busy}>{t('corrections.save')}</button></div>
  </form></Dialog>;
}

function CaseDialog({ id, has, onClose, onUnauthorized, err }: { id: string; has: (c: string) => boolean; onClose: () => void; onUnauthorized: () => void; err: (e: unknown) => string }) {
  const { t } = useTranslation();
  const [d, setD] = useState<Detail | null>(null); const [msg, setMsg] = useState<string | null>(null); const [info, setInfo] = useState<string | null>(null); const [impact, setImpact] = useState<Impact | null>(null);
  const reload = useCallback(async () => { try { setD(await api<Detail>(`/api/accounting-corrections/${id}`, {}, onUnauthorized)); } catch (e) { setMsg(err(e)); } }, [id, onUnauthorized, err]);
  useEffect(() => { void reload(); }, [reload]);
  const act = async (fn: () => Promise<unknown>) => { try { setMsg(null); setInfo(null); await fn(); await reload(); setImpact(null); } catch (e) { setMsg(err(e)); } };
  const showImpact = async () => { try { setMsg(null); setInfo(null); setImpact(await api<Impact>(`/api/accounting-corrections/${id}/impact`, {}, onUnauthorized)); } catch (e) { setMsg(err(e)); } };
  const [ev, setEv] = useState({ reference: '', note: '' });
  const [as, setAs] = useState({ classification: 'prior_period_error', materiality: 'not_material', treatment: 'current_period_adjustment', basis: '', planned: '' });
  const [reason, setReason] = useState(''); const [note, setNote] = useState('');
  const [postDate, setPostDate] = useState(today()); const [postKey, setPostKey] = useState(newKey); const [amounts, setAmounts] = useState<Record<string, string>>({});
  if (!d) return <Dialog title={t('corrections.title')} onClose={onClose}>{msg ? <p className="rp-error" role="alert">{msg}</p> : <WorkspaceState>{t('corrections.loading')}</WorkspaceState>}</Dialog>;
  const c = d.case; const open = ['draft', 'assessed', 'approved'].includes(c.status);
  const needReason = (): string | null => { if (!reason.trim()) { setMsg(t('corrections.fieldErrors.reason')); return null; } return reason.trim(); };
  return <Dialog title={c.title} onClose={onClose}><div className="pt-form cor-dialog">
    {msg && <p className="rp-error" role="alert">{msg}</p>}{info && <p role="status" className="pt-muted">{info}</p>}
    <p><StatusBadge status={c.status === 'fully_posted' || c.status === 'approved' ? 'open' : c.status === 'draft' || c.status === 'assessed' ? 'draft' : 'closed'}>{t(`corrections.statuses.${c.status}`)}</StatusBadge></p>
    <p>{c.description}</p>
    <p className="pt-muted">{t('corrections.classification')}: {c.classification ? t(`corrections.classifications.${c.classification}`) : '—'} · {t('corrections.materialityLabel')}: {c.materiality ? t(`corrections.materialities.${c.materiality}`) : '—'} · {t('corrections.treatment')}: {c.treatment ? t(`corrections.treatments.${c.treatment}`) : '—'} · {t('corrections.taxScope')}: {t(`corrections.taxScopes.${c.tax_scope}`)}</p>
    {c.assessment_basis && <p className="pt-muted">{t('corrections.basis')}: {c.assessment_basis}</p>}
    <h4>{t('corrections.lines')}</h4>
    <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('corrections.account')}</th><th>{t('corrections.debit')}</th><th>{t('corrections.credit')}</th><th>{t('corrections.remaining')}</th>{c.status === 'approved' && has('correction.post') && <th>{t('corrections.postAmount')}</th>}</tr></thead><tbody>
      {d.lines.map((l) => <tr key={l.id}><td data-label={t('corrections.account')}><bdi>{l.account_code} — {l.account_name}</bdi></td><td data-label={t('corrections.debit')}>{num(l.debit)}</td><td data-label={t('corrections.credit')}>{num(l.credit)}</td><td data-label={t('corrections.remaining')}>{num(l.remaining_amount)}</td>
        {c.status === 'approved' && has('correction.post') && <td data-label={t('corrections.postAmount')}><input inputMode="decimal" dir="ltr" value={amounts[l.id] ?? l.remaining_amount} onChange={(e) => setAmounts({ ...amounts, [l.id]: e.target.value })} aria-label={t('corrections.postAmount')} /></td>}</tr>)}
    </tbody></table></div>
    <h4>{t('corrections.evidence')}</h4>
    {d.evidence.length === 0 ? <p className="pt-muted">{t('corrections.evidenceNone')}</p> : <ul className="rp-list">{d.evidence.map((e) => <li key={e.id}><bdi>{e.reference ?? ''}</bdi> {e.note ?? ''}</li>)}</ul>}
    {open && has('correction.create') && <form className="rp-inline" noValidate onSubmit={(e) => { e.preventDefault(); if (!ev.reference.trim() && !ev.note.trim()) { setMsg(t('corrections.fieldErrors.evidence')); return; } void act(async () => { await api(`/api/accounting-corrections/${id}/evidence`, jsonInit('POST', { reference: ev.reference.trim() || ev.note.trim(), ...(ev.note.trim() ? { note: ev.note.trim() } : {}) }), onUnauthorized); setEv({ reference: '', note: '' }); }); }}>
      <label>{t('corrections.evidenceReference')}<input value={ev.reference} maxLength={200} onChange={(e) => setEv({ ...ev, reference: e.target.value })} /></label>
      <label>{t('corrections.evidenceNote')}<input value={ev.note} maxLength={1000} onChange={(e) => setEv({ ...ev, note: e.target.value })} /></label>
      <button type="submit" className="primary">{t('corrections.addEvidence')}</button></form>}
    {has('correction.assess') && (c.status === 'draft' || c.status === 'assessed') && <form noValidate onSubmit={(e) => { e.preventDefault(); if (!as.basis.trim()) { setMsg(t('corrections.fieldErrors.basis')); return; }
      void act(() => api(`/api/accounting-corrections/${id}/assess`, jsonInit('POST', { classification: as.classification, materiality: as.materiality, treatment: as.treatment, assessment_basis: as.basis.trim(), ...(as.planned ? { planned_posting_date: as.planned } : {}), version: c.version }), onUnauthorized)); }}>
      <h4>{t('corrections.assessTitle')}</h4><p className="pt-muted">{t('corrections.assessHelp')}</p>
      <label>{t('corrections.classification')}<select value={as.classification} onChange={(e) => setAs({ ...as, classification: e.target.value })}>{CLASSES.map((k) => <option key={k} value={k}>{t(`corrections.classifications.${k}`)}</option>)}</select></label>
      <label>{t('corrections.materialityLabel')}<select value={as.materiality} onChange={(e) => setAs({ ...as, materiality: e.target.value })}>{['not_material', 'material'].map((k) => <option key={k} value={k}>{t(`corrections.materialities.${k}`)}</option>)}</select></label>
      <label>{t('corrections.treatment')}<select value={as.treatment} onChange={(e) => setAs({ ...as, treatment: e.target.value })}>{TREATMENTS.map((k) => <option key={k} value={k}>{t(`corrections.treatments.${k}`)}</option>)}</select></label>
      <label>{t('corrections.basis')}<textarea value={as.basis} maxLength={2000} onChange={(e) => setAs({ ...as, basis: e.target.value })} /></label>
      <div className="pt-actions"><button type="submit" className="pt-primary">{t('corrections.assess')}</button></div></form>}
    {has('correction.approve') && c.status === 'assessed' && <div><label>{t('corrections.approvalNote')}<input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="pt-actions"><button type="button" className="pt-primary" onClick={() => void act(() => api(`/api/accounting-corrections/${id}/approve`, jsonInit('POST', { version: c.version, ...(note.trim() ? { note: note.trim() } : {}) }), onUnauthorized))}>{t('corrections.approve')}</button></div></div>}
    {open && (has('correction.approve') || has('correction.create')) && c.status !== 'approved' || (c.status === 'approved' && has('correction.create') && d.postings.length === 0) ? <div>
      <label>{t('corrections.reason')}<input value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></label>
      <div className="pt-actions">
        {has('correction.approve') && c.status === 'assessed' && <button type="button" onClick={() => { const r = needReason(); if (r) void act(() => api(`/api/accounting-corrections/${id}/reject`, jsonInit('POST', { reason: r, version: c.version }), onUnauthorized)); }}>{t('corrections.reject')}</button>}
        {has('correction.create') && d.postings.length === 0 && <button type="button" onClick={() => { const r = needReason(); if (r) void act(() => api(`/api/accounting-corrections/${id}/cancel`, jsonInit('POST', { reason: r, version: c.version }), onUnauthorized)); }}>{t('corrections.cancelCase')}</button>}
      </div></div> : null}
    {c.status === 'approved' && has('correction.post') && <form noValidate onSubmit={(e) => { e.preventDefault(); if (!postDate) { setMsg(t('corrections.fieldErrors.date')); return; }
      const list = d.lines.map((l) => ({ line_id: l.id, amount: (amounts[l.id] ?? l.remaining_amount).trim() })).filter((x) => Number(x.amount) > 0);
      if (list.some((x) => !/^\d{1,13}(\.\d{1,2})?$/.test(x.amount)) || !list.length) { setMsg(t('corrections.fieldErrors.amount')); return; }
      void act(async () => { const r = await api<{ replayed: boolean }>(`/api/accounting-corrections/${id}/post`, jsonInit('POST', { idempotency_key: postKey, posting_date: postDate, amounts: list }), onUnauthorized); setPostKey(newKey()); setAmounts({}); if (r.replayed) setInfo(t('corrections.replayed')); }); }}>
      <h4>{t('corrections.postTitle')}</h4><p className="pt-muted">{t('corrections.postHelp')}</p>
      <label>{t('corrections.postDate')}<DateInput value={postDate} onChange={(iso)=>setPostDate(iso)} /></label>
      <div className="pt-actions"><button type="submit" className="pt-primary">{t('corrections.post')}</button></div></form>}
    <h4>{t('corrections.postings')}</h4>
    {d.postings.length === 0 ? <p className="pt-muted">{t('corrections.noPostings')}</p> : <ul className="rp-list">{d.postings.map((p) => <li key={p.id}>{t('corrections.posted')}: <bdi dir="ltr">{p.posting_date}</bdi></li>)}</ul>}
    <h4>{t('corrections.impact')}</h4>
    {!impact ? <div className="pt-actions"><button type="button" onClick={() => void showImpact()}>{t('corrections.impactLoad')}</button></div> : <ImpactPanel impact={impact} />}
    <h4>{t('corrections.history')}</h4>
    <ul className="rp-list">{d.events.map((e) => <li key={e.id}>{t(`corrections.events.${e.event}`)} <bdi dir="ltr" className="pt-muted">{e.created_at.slice(0, 16).replace('T', ' ')}</bdi></li>)}</ul>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('corrections.close')}</button></div>
  </div></Dialog>;
}

function ImpactPanel({ impact }: { impact: Impact }) {
  const { t } = useTranslation();
  const dr = impact.actual_drift;
  return <div>
    {impact.posting_blockers && impact.posting_blockers.length > 0 && <div role="status"><h5>{t('corrections.postingBlockers')}</h5><ul className="rp-list">{[...new Set(impact.posting_blockers.map((b) => b.code))].map((code) => <li key={code}>{t(`corrections.errors.${code}`)}</li>)}</ul></div>}
    <p>{t('corrections.affectedYear')}: <bdi>{impact.affected_year.name}</bdi> · {t('corrections.subsequentYears')}: {impact.subsequent_years.length ? impact.subsequent_years.map((y) => y.name).join(', ') : t('corrections.none')}</p>
    <h5>{t('corrections.hypothetical')}</h5>
    <p>{t('corrections.profitEffect')}: {num(impact.hypothetical.profit_effect_on_affected_year)} · {t('corrections.balanceEffect')}: {num(impact.hypothetical.balance_sheet_net_debit_effect)}</p>
    <h5>{t('corrections.nextOpening')}</h5>
    <p>{impact.next_year_opening ? <>{impact.next_year_opening.fiscal_year_name}: {impact.next_year_opening.opening_journal_status ? t('corrections.preserved') : t('corrections.noOpening')}</> : t('corrections.none')}</p>
    <h5>{t('corrections.actualDrift')}</h5>
    <p role="status">{!dr.evaluated ? t('corrections.driftNotEvaluated') : dr.opening_balance_matches_closed_year ? t('corrections.driftOk') : t('corrections.driftBad')}</p>
    <h5>{t('corrections.package')}</h5>
    <p>{!dr.package.exists ? t('corrections.packageNone') : dr.package.source_drift ? t('corrections.packageSourceDrift') : t('corrections.packageOk')}</p>
  </div>;
}

function AddendaTab({ years, canIssue, onUnauthorized, err }: { years: Year[]; canIssue: boolean; onUnauthorized: () => void; err: (e: unknown) => string }) {
  const { t } = useTranslation();
  const [year, setYear] = useState(''); const [list, setList] = useState<Addendum[]>([]); const [msg, setMsg] = useState<string | null>(null); const [info, setInfo] = useState<string | null>(null);
  const load = useCallback(async () => { if (!year) { setList([]); return; } try { setList((await api<{ addenda: Addendum[] }>(`/api/accounting-corrections/addenda?fiscal_year_id=${year}`, {}, onUnauthorized)).addenda); } catch (e) { setMsg(err(e)); } }, [year, onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  return <div>
    <p className="pt-muted">{t('corrections.addendumHelp')}</p>
    {msg && <p className="rp-error" role="alert">{msg}</p>}{info && <p role="status">{info}</p>}
    <div className="pt-form rp-inline"><label>{t('corrections.fiscalYear')}<select value={year} onChange={(e) => { setYear(e.target.value); setMsg(null); setInfo(null); }}><option value="">{t('corrections.chooseYear')}</option>{years.map((y) => <option key={y.id} value={y.id}>{y.name}</option>)}</select></label>
      {canIssue && <button type="button" className="pt-primary" disabled={!year} onClick={() => { setMsg(null); setInfo(null); api<{ replayed: boolean }>('/api/accounting-corrections/addenda', jsonInit('POST', { fiscal_year_id: year }), onUnauthorized).then((r) => { setInfo(r.replayed ? t('corrections.addendumSame') : t('corrections.addendumIssued')); return load(); }).catch((e) => setMsg(err(e))); }}>{t('corrections.issueAddendum')}</button>}</div>
    {year && (list.length === 0 ? <WorkspaceState>{t('corrections.noAddenda')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('corrections.addendumNo')}</th><th>{t('corrections.issuedAt')}</th><th>{t('corrections.hash')}</th></tr></thead><tbody>
      {list.map((a) => <tr key={a.id}><td data-label={t('corrections.addendumNo')}>{a.addendum_no}</td><td data-label={t('corrections.issuedAt')}><bdi dir="ltr">{a.issued_at.slice(0, 16).replace('T', ' ')}</bdi></td><td data-label={t('corrections.hash')}><bdi dir="ltr">{a.content_hash.slice(0, 12)}</bdi></td></tr>)}</tbody></table></div>)}
  </div>;
}
