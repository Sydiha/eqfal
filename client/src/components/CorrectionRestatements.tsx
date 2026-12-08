import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { StatusBadge, WorkspaceState } from './SharedUI';

type Year = { id: string; name: string; status: string };
type CaseRow = { id: string; title: string; status: string; treatment: string | null; affected_fiscal_year_id: string };
type Account = { id: string; code: string; name: string; is_active?: boolean };
type Restatement = { id: string; correction_case_id: string; fiscal_year_id: string; title: string; status: string; version: number };
type Detail = Restatement & { treatment_description: string; basis_reference: string; evidence_reference: string; materiality_note: string; lines: Array<{ code: string; name: string; debit: string; credit: string }> };
type Row = Record<string, string>;
type Comparative = { status: string; has_restatement: boolean; totals: Record<string, Row>; lines: Array<Row & { code: string; name: string; name_ar: string | null }>; prior: { name: string }; current: { name: string } };

class ApiError extends Error { constructor(public status: number, public code: string | null) { super(code ?? String(status)); } }
async function api<T>(url: string, options: RequestInit | undefined, onUnauthorized: () => void): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401) onUnauthorized();
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, json && typeof json.code === 'string' ? json.code : null);
  return json as T;
}
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const num = (v: string) => <span className="ptx-num" dir="ltr">{v}</span>;
const MONEY = /^\d{1,13}(\.\d{1,2})?$/;
const toCents = (x: string): bigint => { const [w, f = ''] = x.split('.'); return BigInt(w) * 100n + BigInt(f.padEnd(2, '0')); };

function useErr() {
  const { t, i18n } = useTranslation();
  return useCallback((e: unknown): string => {
    const code = e instanceof ApiError ? e.code : null;
    if (code && i18n.exists(`corrections.restate.errors.${code}`)) return t(`corrections.restate.errors.${code}`);
    return e instanceof ApiError && e.status === 403 ? t('corrections.errors.FORBIDDEN') : t('corrections.errors.UNKNOWN');
  }, [t, i18n]);
}

export function RestatementsTab({ has, years, cases, onUnauthorized }: { has: (c: string) => boolean; years: Year[]; cases: CaseRow[]; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useErr();
  const [rows, setRows] = useState<Restatement[]>([]); const [open, setOpen] = useState<Detail | null>(null); const [creating, setCreating] = useState(false);
  const [m, setM] = useState<string | null>(null); const [loading, setLoading] = useState(true);
  const load = useCallback(async () => { try { setRows(await api<Restatement[]>('/api/restatements', undefined, onUnauthorized)); setM(null); } catch (e) { setM(err(e)); } finally { setLoading(false); } }, [onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  const yearName = (id: string) => years.find((y) => y.id === id)?.name ?? '—';
  const eligible = cases.filter((c) => c.status === 'approved' && c.treatment === 'restatement_deferred' && !rows.some((r) => r.correction_case_id === c.id && ['draft', 'approved'].includes(r.status)));
  const show = async (id: string) => { try { setOpen(await api<Detail>(`/api/restatements/${id}`, undefined, onUnauthorized)); } catch (e) { setM(err(e)); } };
  return <div>
    <p className="pt-muted">{t('corrections.restate.help')}</p>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    {has('restatement.create') && <div className="pt-actions"><button type="button" className="pt-primary" disabled={eligible.length === 0} onClick={() => setCreating(true)}>{t('corrections.restate.new')}</button></div>}
    {has('restatement.create') && eligible.length === 0 && <p className="pt-muted">{t('corrections.restate.noEligible')}</p>}
    {loading ? <WorkspaceState>{t('corrections.loading')}</WorkspaceState> : rows.length === 0 ? <WorkspaceState>{t('corrections.restate.empty')}</WorkspaceState> :
      <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('corrections.caseTitle')}</th><th>{t('corrections.year')}</th><th>{t('corrections.status')}</th><th>{t('corrections.actions')}</th></tr></thead><tbody>
        {rows.map((r) => <tr key={r.id}><td data-label={t('corrections.caseTitle')}><bdi>{r.title}</bdi></td><td data-label={t('corrections.year')}>{yearName(r.fiscal_year_id)}</td>
          <td data-label={t('corrections.status')}><StatusBadge status={r.status === 'approved' ? 'open' : r.status === 'draft' ? 'draft' : 'closed'}>{t(`corrections.restate.statuses.${r.status}`)}</StatusBadge></td>
          <td data-label={t('corrections.actions')}><button type="button" onClick={() => void show(r.id)}>{t('corrections.open')}</button></td></tr>)}
      </tbody></table></div>}
    {creating && <CreateRestatement cases={eligible} onClose={() => setCreating(false)} onUnauthorized={onUnauthorized} onDone={async () => { setCreating(false); await load(); }} />}
    {open && <DetailDialog d={open} has={has} onClose={() => setOpen(null)} onUnauthorized={onUnauthorized} onDone={async () => { setOpen(null); await load(); }} />}
  </div>;
}

function CreateRestatement({ cases, onClose, onDone, onUnauthorized }: { cases: CaseRow[]; onClose: () => void; onDone: () => Promise<void>; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useErr();
  const [accounts, setAccounts] = useState<Account[]>([]);
  useEffect(() => { api<{ accounts: Account[] }>('/api/accounts', undefined, onUnauthorized).then((r) => setAccounts((r.accounts ?? []).filter((a) => a.is_active !== false))).catch(() => undefined); }, [onUnauthorized]);
  const [v, setV] = useState({ correction_case_id: cases[0]?.id ?? '', title: '', treatment_description: '', basis_reference: '', evidence_reference: '', materiality_note: '' });
  const [lines, setLines] = useState([{ account: '', debit: '', credit: '' }, { account: '', debit: '', credit: '' }]); const [m, setM] = useState<string | null>(null);
  const setLine = (i: number, k: string, x: string) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: x } : l)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ok = lines.every((l) => l.account && !!l.debit !== !!l.credit && MONEY.test(l.debit || l.credit) && toCents(l.debit || l.credit) > 0n);
    const d = ok ? lines.reduce((s, l) => s + toCents(l.debit || '0'), 0n) : 0n, c = ok ? lines.reduce((s, l) => s + toCents(l.credit || '0'), 0n) : 0n;
    if (!ok || d !== c || !v.correction_case_id || !v.title.trim() || v.treatment_description.trim().length < 10 || !v.basis_reference.trim() || !v.evidence_reference.trim() || !v.materiality_note.trim()) { setM(ok && d !== c ? t('corrections.restate.errors.RESTATEMENT_UNBALANCED') : t('corrections.restate.errors.RESTATEMENT_INVALID')); return; }
    api('/api/restatements', post({ ...v, lines: lines.map((l) => ({ account_id: l.account, ...(l.debit ? { debit: l.debit } : { credit: l.credit }) })) }), onUnauthorized).then(onDone).catch((x) => setM(err(x)));
  };
  const f = (k: keyof typeof v, label: string, area = false) => <label>{label}{area ? <textarea value={v[k]} maxLength={4000} onChange={(e) => setV({ ...v, [k]: e.target.value })} /> : <input value={v[k]} maxLength={500} onChange={(e) => setV({ ...v, [k]: e.target.value })} />}</label>;
  return <Dialog title={t('corrections.restate.new')} onClose={onClose} size="wide"><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <p className="pt-muted">{t('corrections.restate.accountantNote')}</p>
    <label>{t('corrections.restate.case')}<select value={v.correction_case_id} onChange={(e) => setV({ ...v, correction_case_id: e.target.value })}>{cases.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}</select></label>
    {f('title', t('corrections.restate.titleField'))}{f('treatment_description', t('corrections.restate.treatment'), true)}{f('basis_reference', t('corrections.restate.basis'))}{f('evidence_reference', t('corrections.restate.evidence'))}{f('materiality_note', t('corrections.restate.materiality'), true)}
    {lines.map((l, i) => <div key={i} className="pt-form rp-inline">
      <label>{t('corrections.account')}<select value={l.account} onChange={(e) => setLine(i, 'account', e.target.value)}><option value="">{t('corrections.chooseAccount')}</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}</select></label>
      <label>{t('corrections.debit')}<input inputMode="decimal" dir="ltr" value={l.debit} onChange={(e) => setLine(i, 'debit', e.target.value)} /></label>
      <label>{t('corrections.credit')}<input inputMode="decimal" dir="ltr" value={l.credit} onChange={(e) => setLine(i, 'credit', e.target.value)} /></label></div>)}
    <div className="pt-actions"><button type="button" onClick={() => setLines([...lines, { account: '', debit: '', credit: '' }])}>{t('corrections.addLine')}</button></div>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('corrections.cancel')}</button><button type="submit" className="pt-primary">{t('corrections.save')}</button></div></form></Dialog>;
}

function DetailDialog({ d, has, onClose, onDone, onUnauthorized }: { d: Detail; has: (c: string) => boolean; onClose: () => void; onDone: () => Promise<void>; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useErr(); const [reason, setReason] = useState(''); const [m, setM] = useState<string | null>(null);
  const act = async (action: 'approve' | 'reject' | 'cancel') => {
    if (action !== 'approve' && !reason.trim()) { setM(t('corrections.restate.errors.RESTATEMENT_REASON_REQUIRED')); return; }
    try { await api(`/api/restatements/${d.id}/${action}`, post({ version: d.version, ...(action === 'approve' ? { note: reason.trim() || undefined } : { reason: reason.trim() }) }), onUnauthorized); await onDone(); } catch (e) { setM(err(e)); }
  };
  return <Dialog title={d.title} onClose={onClose} size="wide"><div className="pt-form">
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <p><bdi>{d.treatment_description}</bdi></p>
    <p className="pt-muted">{t('corrections.restate.basis')}: <bdi>{d.basis_reference}</bdi> · {t('corrections.restate.evidence')}: <bdi>{d.evidence_reference}</bdi></p>
    <p className="pt-muted">{t('corrections.restate.materiality')}: <bdi>{d.materiality_note}</bdi></p>
    <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('corrections.account')}</th><th>{t('corrections.debit')}</th><th>{t('corrections.credit')}</th></tr></thead><tbody>
      {d.lines.map((l, i) => <tr key={i}><td><bdi dir="ltr">{l.code}</bdi> {l.name}</td><td>{num(l.debit)}</td><td>{num(l.credit)}</td></tr>)}</tbody></table></div>
    {d.status === 'draft' && (has('restatement.approve') || has('restatement.create')) && <>
      <label>{t('corrections.restate.reason')}<textarea value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></label>
      <div className="pt-actions">{has('restatement.approve') && <button type="button" className="pt-primary" onClick={() => void act('approve')}>{t('corrections.restate.approve')}</button>}
        {has('restatement.approve') && <button type="button" onClick={() => void act('reject')}>{t('corrections.restate.reject')}</button>}
        {has('restatement.create') && <button type="button" onClick={() => void act('cancel')}>{t('corrections.cancel')}</button>}</div></>}</div></Dialog>;
}

const COLS = ['current', 'prior_original', 'prior_restatement', 'prior_restated', 'variance_vs_restated'];
export function ComparativeTab({ years, onUnauthorized }: { years: Year[]; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const err = useErr(); const ar = i18n.language.startsWith('ar');
  const [statement, setStatement] = useState('profit_or_loss'); const [cur, setCur] = useState(''); const [prior, setPrior] = useState('');
  const [data, setData] = useState<Comparative | null>(null); const [m, setM] = useState<string | null>(null);
  useEffect(() => {
    setData(null); setM(null);
    if (!cur || !prior) return undefined;
    let live = true;
    api<Comparative>(`/api/financial-statements/comparative?statement=${statement}&fiscal_year_id=${cur}&comparative_fiscal_year_id=${prior}`, undefined, onUnauthorized).then((d) => { if (live) setData(d); }).catch((e) => { if (live) setM(err(e)); });
    return () => { live = false; };
  }, [statement, cur, prior, onUnauthorized, err]);
  const opts = <>{[<option key="" value="">—</option>, ...years.map((y) => <option key={y.id} value={y.id}>{y.name}</option>)]}</>;
  return <div>
    <p className="pt-muted">{t('corrections.restate.comparativeHelp')}</p>
    <div className="pt-form rp-inline">
      <label>{t('corrections.restate.statement')}<select value={statement} onChange={(e) => setStatement(e.target.value)}><option value="profit_or_loss">{t('corrections.restate.pl')}</option><option value="financial_position">{t('corrections.restate.fp')}</option></select></label>
      <label>{t('corrections.restate.currentYear')}<select value={cur} onChange={(e) => setCur(e.target.value)}>{opts}</select></label>
      <label>{t('corrections.restate.priorYear')}<select value={prior} onChange={(e) => setPrior(e.target.value)}>{opts}</select></label></div>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    {data && <div>
      {data.has_restatement && <WorkspaceState>{t('corrections.restate.restatedNote')}</WorkspaceState>}
      <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('corrections.restate.item')}</th>{COLS.map((c) => <th key={c}>{t(`corrections.restate.cols.${c}`)}</th>)}</tr></thead><tbody>
        {Object.entries(data.totals).map(([k, v]) => <tr key={k}><th scope="row">{t(`corrections.restate.totals.${k}`)}</th>{COLS.map((c) => <td key={c}>{num(v[c] ?? '')}</td>)}</tr>)}
        {data.lines.map((l) => <tr key={l.account_id}><td><bdi dir="ltr">{l.code}</bdi> {ar && l.name_ar ? l.name_ar : l.name}</td>{COLS.map((c) => <td key={c}>{num(l[c] ?? '')}</td>)}</tr>)}
      </tbody></table></div></div>}
  </div>;
}
