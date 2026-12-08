import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { StatusBadge, WorkspaceState } from './SharedUI';
import { GroupAccount, groupApi, jsonInit } from './groupApi';
import { useGroupError } from './GroupAccounting';

type Proposal = { id: string; elimination_type: string; company_a_name: string; company_b_name: string; amount_a: string; amount_b: string; difference: string; blockers: string[]; status: string; decision_reason: string | null; evidence_reference: string | null; version: number };
type Eliminations = { coverage: { not_covered: string[] }; proposals: Proposal[]; summary: { open: number; unresolved_difference_total: string } };
type Row = Record<string, string>;
type Statement = { status: 'supported' | 'blocked'; blockers?: string[]; [k: string]: unknown };
type RunRow = { id: string; period_start: string; period_end: string; run_no: number; status: string };
type Restatement = { id: string; title: string; treatment_description: string; basis_reference: string; evidence_reference: string; materiality_note: string; status: string; version: number;
  lines: Array<{ group_account_id: string; code: string; name_en: string; name_ar: string; debit: string; credit: string }> };
const num = (v: string) => <span className="ga-num" dir="ltr">{v}</span>;
const MONEY = /^\d{1,13}(\.\d{1,2})?$/;

export function GroupRunExtras({ groupId, runId, runStatus, has, accounts, onChanged, onUnauthorized }: {
  groupId: string; runId: string; runStatus: string; has: (c: string) => boolean; accounts: GroupAccount[]; onChanged: () => void; onUnauthorized: () => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'elim' | 'equity' | 'cash' | 'comparative' | 'restate'>('elim');
  return <div className="ga-section" data-testid="group-run-extras">
    <div className="ga-tabs" role="tablist">{(['elim', 'equity', 'cash', 'comparative', 'restate'] as const).map((k) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'is-active' : ''} onClick={() => setTab(k)}>{t(`groupAccounting.ext.tabs.${k}`)}</button>)}</div>
    {tab === 'elim' && <Eliminations {...{ groupId, runId, runStatus, has, onChanged, onUnauthorized }} />}
    {tab === 'equity' && <StatementView kind="equity" {...{ groupId, runId, onUnauthorized }} />}
    {tab === 'cash' && <StatementView kind="cash-flow" {...{ groupId, runId, onUnauthorized }} />}
    {tab === 'comparative' && <Comparative {...{ groupId, runId, onUnauthorized }} />}
    {tab === 'restate' && <Restatements {...{ groupId, runId, runStatus, has, accounts, onUnauthorized }} />}
  </div>;
}

function Blocked({ codes }: { codes: string[] }) {
  const { t } = useTranslation();
  return <div role="alert" className="ga-banner"><strong>{t('groupAccounting.ext.blockedStatement')}</strong><ul className="ga-blockers">{codes.map((c) => <li key={c}>{t(`groupAccounting.ext.blockers.${c}`, { defaultValue: c })}</li>)}</ul></div>;
}

function useLoad<T>(url: string | null, onUnauthorized: () => void) {
  const err = useGroupError(); const [data, setData] = useState<T | null>(null); const [m, setM] = useState<string | null>(null); const [n, setN] = useState(0);
  useEffect(() => { if (!url) { setData(null); return undefined; } let live = true; setData(null); groupApi<T>(url, undefined, onUnauthorized).then((d) => { if (live) { setData(d); setM(null); } }).catch((e) => { if (live) setM(err(e)); }); return () => { live = false; }; }, [url, onUnauthorized, err, n]);
  return { data, m, reload: useCallback(() => setN((x) => x + 1), []) };
}

function DecisionDialog({ title, onClose, onSave, fields }: { title: string; onClose: () => void; onSave: (reason: string, evidence: string) => Promise<void>; fields: 'both' | 'reason' }) {
  const { t } = useTranslation(); const err = useGroupError(); const [reason, setReason] = useState(''); const [ev, setEv] = useState(''); const [m, setM] = useState<string | null>(null);
  const submit = (e: FormEvent) => { e.preventDefault(); if (!reason.trim() || (fields === 'both' && !ev.trim())) { setM(t('groupAccounting.errors.GROUP_INVALID')); return; } onSave(reason.trim(), ev.trim()).catch((x) => setM(err(x))); };
  return <Dialog title={title} onClose={onClose}><form className="pt-form" noValidate onSubmit={submit}>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <label>{t('groupAccounting.reason')}<textarea value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></label>
    {fields === 'both' && <label>{t('groupAccounting.evidenceRef')}<input value={ev} maxLength={500} onChange={(e) => setEv(e.target.value)} /></label>}
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAccounting.cancel')}</button><button type="submit" className="pt-primary">{t('groupAccounting.save')}</button></div></form></Dialog>;
}

function Eliminations({ groupId, runId, runStatus, has, onChanged, onUnauthorized }: { groupId: string; runId: string; runStatus: string; has: (c: string) => boolean; onChanged: () => void; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useGroupError();
  const base = `/api/groups/${groupId}/runs/${runId}/eliminations`;
  const { data, m, reload } = useLoad<Eliminations>(base, onUnauthorized);
  const [dlg, setDlg] = useState<{ p: Proposal; action: 'apply' | 'dismiss' } | null>(null); const [problem, setProblem] = useState<string | null>(null);
  const canDecide = runStatus === 'draft' && has('group.elimination.decide');
  if (!data) return m ? <WorkspaceState tone="error">{m}</WorkspaceState> : <WorkspaceState>{t('groupAccounting.loading')}</WorkspaceState>;
  return <div>
    <p className="ga-small">{t('groupAccounting.ext.elimHelp')}</p>
    <p className="ga-small"><strong>{t('groupAccounting.ext.notCovered')}:</strong> {data.coverage.not_covered.map((k) => t(`groupAccounting.ext.uncovered.${k}`, { defaultValue: k })).join('، ')}</p>
    {data.summary.open > 0 && <WorkspaceState tone="error">{t('groupAccounting.ext.openElim', { count: data.summary.open, total: data.summary.unresolved_difference_total })}</WorkspaceState>}
    {problem && <WorkspaceState tone="error">{problem}</WorkspaceState>}
    {data.proposals.length === 0 ? <WorkspaceState>{t('groupAccounting.ext.noElim')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr>
      <th>{t('groupAccounting.category')}</th><th>{t('groupAccounting.company')}</th><th>{t('groupAccounting.ext.amountA')}</th><th>{t('groupAccounting.ext.amountB')}</th><th>{t('groupAccounting.ext.difference')}</th><th>{t('groupAccounting.status')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
      {data.proposals.map((p) => <tr key={p.id}><td data-label={t('groupAccounting.category')}>{t(`groupAccounting.ext.elimTypes.${p.elimination_type}`)}</td>
        <td data-label={t('groupAccounting.company')}><bdi>{p.company_a_name} ↔ {p.company_b_name}</bdi></td>
        <td data-label={t('groupAccounting.ext.amountA')}>{num(p.amount_a)}</td><td data-label={t('groupAccounting.ext.amountB')}>{num(p.amount_b)}</td><td data-label={t('groupAccounting.ext.difference')}>{num(p.difference)}</td>
        <td data-label={t('groupAccounting.status')}><StatusBadge status={p.status === 'applied' ? 'open' : p.status === 'proposed' ? 'draft' : 'closed'}>{t(`groupAccounting.ext.elimStatus.${p.status}`)}</StatusBadge>
          {p.blockers.length > 0 && <div className="ga-small">{p.blockers.map((b) => t(`groupAccounting.ext.blockers.${b}`, { defaultValue: b })).join('، ')}</div>}
          {p.decision_reason && <div className="ga-small"><bdi>{p.decision_reason}</bdi> — <bdi>{p.evidence_reference}</bdi></div>}</td>
        <td data-label={t('groupAccounting.actions')}>{canDecide && (p.status === 'proposed' || p.status === 'unresolved') && <>
          {p.status === 'proposed' && has('group.adjustment.approve') && <button type="button" onClick={() => setDlg({ p, action: 'apply' })}>{t('groupAccounting.ext.apply')}</button>}
          <button type="button" onClick={() => setDlg({ p, action: 'dismiss' })}>{t('groupAccounting.ext.dismiss')}</button></>}</td></tr>)}
    </tbody></table></div>}
    {dlg && <DecisionDialog fields="both" title={t(`groupAccounting.ext.${dlg.action}Title`)} onClose={() => setDlg(null)} onSave={async (reason, evidence) => {
      try { await groupApi(`${base}/${dlg.p.id}/${dlg.action}`, jsonInit('POST', { version: dlg.p.version, reason, evidence_reference: evidence }), onUnauthorized); setDlg(null); setProblem(null); reload(); onChanged(); }
      catch (e) { setProblem(err(e)); throw e; } }} />}
  </div>;
}

function StatementView({ kind, groupId, runId, onUnauthorized }: { kind: 'equity' | 'cash-flow'; groupId: string; runId: string; onUnauthorized: () => void }) {
  const { t } = useTranslation();
  const { data, m } = useLoad<Statement>(`/api/groups/${groupId}/runs/${runId}/statements/${kind}`, onUnauthorized);
  if (!data) return m ? <WorkspaceState tone="error">{m}</WorkspaceState> : <WorkspaceState>{t('groupAccounting.loading')}</WorkspaceState>;
  if (data.status === 'blocked') return <Blocked codes={data.blockers ?? []} />;
  const keys = kind === 'equity' ? ['opening_equity', 'direct_equity_movements', 'aggregated_period_earnings', 'group_adjustments_to_equity', 'group_adjustments_to_earnings', 'closing_equity']
    : ['operating_cash_flow', 'investing_cash_flow', 'financing_cash_flow', 'net_change_in_cash', 'opening_cash', 'closing_cash'];
  return <div><div className="ga-banner" role="note">{t('groupAccounting.ext.statementBanner')}</div>
    <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('groupAccounting.ext.item')}</th><th>{t('groupAccounting.ext.amountSar')}</th></tr></thead><tbody>
      {keys.map((k) => <tr key={k} className={k.startsWith('closing') ? 'ga-total' : ''}><td>{t(`groupAccounting.ext.lines.${k}`)}</td><td className="ga-num">{num(String(data[k]))}</td></tr>)}
    </tbody></table></div>
    <p className="ga-small">{t('groupAccounting.ext.reconciled')}: {(data['reconciliation'] as { balanced: boolean }).balanced ? t('groupAccounting.balanced') : t('groupAccounting.unbalanced')}</p></div>;
}

function Comparative({ groupId, runId, onUnauthorized }: { groupId: string; runId: string; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const ar = i18n.language.startsWith('ar');
  const runs = useLoad<RunRow[]>(`/api/groups/${groupId}/runs`, onUnauthorized);
  const [prior, setPrior] = useState('');
  const cur = runs.data?.find((r) => r.id === runId);
  const candidates = (runs.data ?? []).filter((r) => r.status === 'approved' && cur && r.period_end < cur.period_start);
  const cmp = useLoad<Statement>(prior ? `/api/groups/${groupId}/runs/${runId}/statements/comparative?prior_run_id=${prior}` : null, onUnauthorized);
  return <div>
    <label>{t('groupAccounting.ext.priorRun')}<select value={prior} onChange={(e) => setPrior(e.target.value)}><option value="">—</option>{candidates.map((r) => <option key={r.id} value={r.id}>{r.period_start} → {r.period_end} #{r.run_no}</option>)}</select></label>
    {candidates.length === 0 && <WorkspaceState>{t('groupAccounting.ext.noPriorRun')}</WorkspaceState>}
    {prior && cmp.data && (cmp.data.status === 'blocked' ? <Blocked codes={cmp.data.blockers ?? []} /> : <ComparativeTable data={cmp.data as unknown as { totals: Record<string, Row>; lines: Row[]; has_restatement: boolean }} ar={ar} />)}
    {prior && cmp.m && <WorkspaceState tone="error">{cmp.m}</WorkspaceState>}</div>;
}
const COLS = ['current', 'prior_original', 'prior_restatement', 'prior_restated', 'variance_vs_restated'];
function ComparativeTable({ data, ar }: { data: { totals: Record<string, Row>; lines: Row[]; has_restatement: boolean }; ar: boolean }) {
  const { t } = useTranslation();
  return <div><div className="ga-banner" role="note">{t('groupAccounting.ext.statementBanner')}</div>
    {data.has_restatement && <WorkspaceState>{t('groupAccounting.ext.restatedNote')}</WorkspaceState>}
    <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('groupAccounting.ext.item')}</th>{COLS.map((c) => <th key={c}>{t(`groupAccounting.ext.cols.${c}`)}</th>)}</tr></thead><tbody>
      {Object.entries(data.totals).map(([k, v]) => <tr key={k} className="ga-total"><td>{t(`groupAccounting.ext.totals.${k}`)}</td>{COLS.map((c) => <td key={c} className="ga-num">{num(v[c] ?? '')}</td>)}</tr>)}
      {data.lines.map((l) => <tr key={l.group_account_id}><td><bdi dir="ltr">{l.code}</bdi> {ar ? l.name_ar : l.name_en}</td>{COLS.map((c) => <td key={c} className="ga-num">{num(l[c] ?? '')}</td>)}</tr>)}
    </tbody></table></div></div>;
}

function Restatements({ groupId, runId, runStatus, has, accounts, onUnauthorized }: { groupId: string; runId: string; runStatus: string; has: (c: string) => boolean; accounts: GroupAccount[]; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const err = useGroupError(); const ar = i18n.language.startsWith('ar');
  const base = `/api/groups/${groupId}/runs/${runId}/restatements`;
  const { data, m, reload } = useLoad<Restatement[]>(base, onUnauthorized);
  const [dlg, setDlg] = useState<'new' | { r: Restatement; action: 'approve' | 'reject' | 'cancel' } | null>(null); const [problem, setProblem] = useState<string | null>(null);
  if (!data) return m ? <WorkspaceState tone="error">{m}</WorkspaceState> : <WorkspaceState>{t('groupAccounting.loading')}</WorkspaceState>;
  const decide = async (r: Restatement, action: string, reason: string) => { await groupApi(`${base}/${r.id}/${action}`, jsonInit('POST', { version: r.version, reason }), onUnauthorized); setDlg(null); reload(); };
  return <div><p className="ga-small">{t('groupAccounting.ext.restateHelp')}</p>
    {problem && <WorkspaceState tone="error">{problem}</WorkspaceState>}
    {runStatus === 'approved' && has('group.restatement.create') && <button type="button" className="pt-primary" onClick={() => setDlg('new')}>{t('groupAccounting.ext.newRestatement')}</button>}
    {runStatus !== 'approved' && <WorkspaceState>{t('groupAccounting.ext.restateNeedsApproved')}</WorkspaceState>}
    {data.length === 0 ? <WorkspaceState>{t('groupAccounting.none')}</WorkspaceState> : data.map((r) => <div key={r.id} className="ga-section"><h4><bdi>{r.title}</bdi> <StatusBadge status={r.status === 'approved' ? 'open' : r.status === 'draft' ? 'draft' : 'closed'}>{t(`groupAccounting.ext.restateStatus.${r.status}`)}</StatusBadge></h4>
      <p className="ga-small"><bdi>{r.treatment_description}</bdi></p><p className="ga-small">{t('groupAccounting.ext.basis')}: <bdi>{r.basis_reference}</bdi> · {t('groupAccounting.evidenceRef')}: <bdi>{r.evidence_reference}</bdi></p>
      <p className="ga-small">{t('groupAccounting.ext.materialityNote')}: <bdi>{r.materiality_note}</bdi></p>
      <div className="ptx-table-wrap"><table className="ptx-table"><tbody>{r.lines.map((l, i) => <tr key={i}><td><bdi dir="ltr">{l.code}</bdi> {ar ? l.name_ar : l.name_en}</td><td className="ga-num">{num(l.debit)}</td><td className="ga-num">{num(l.credit)}</td></tr>)}</tbody></table></div>
      {r.status === 'draft' && <div className="ga-row">
        {has('group.restatement.approve') && <button type="button" onClick={() => setDlg({ r, action: 'approve' })}>{t('groupAccounting.approve')}</button>}
        {has('group.restatement.approve') && <button type="button" onClick={() => setDlg({ r, action: 'reject' })}>{t('groupAccounting.ext.reject')}</button>}
        {has('group.restatement.create') && <button type="button" onClick={() => setDlg({ r, action: 'cancel' })}>{t('groupAccounting.cancel')}</button>}</div>}</div>)}
    {dlg === 'new' && <RestatementDialog accounts={accounts} ar={ar} onClose={() => setDlg(null)} onSave={async (b) => { await groupApi(base, jsonInit('POST', b), onUnauthorized); setDlg(null); reload(); }} />}
    {dlg && dlg !== 'new' && <DecisionDialog fields="reason" title={t(`groupAccounting.ext.restate_${dlg.action}`)} onClose={() => setDlg(null)} onSave={async (reason) => { try { await decide(dlg.r, dlg.action, reason); setProblem(null); } catch (e) { setProblem(err(e)); throw e; } }} />}
  </div>;
}

function RestatementDialog({ accounts, ar, onClose, onSave }: { accounts: GroupAccount[]; ar: boolean; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError();
  const toCents = (x: string): bigint => { const [w, f = ''] = x.split('.'); return BigInt(w) * 100n + BigInt(f.padEnd(2, '0')); };
  const [v, setV] = useState({ title: '', treatment_description: '', basis_reference: '', evidence_reference: '', materiality_note: '' });
  const [lines, setLines] = useState([{ account: '', debit: '', credit: '' }, { account: '', debit: '', credit: '' }]); const [m, setM] = useState<string | null>(null);
  const setLine = (i: number, k: string, x: string) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: x } : l)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ok = lines.every((l) => l.account && !!l.debit !== !!l.credit && MONEY.test(l.debit || l.credit) && toCents(l.debit || l.credit) > 0n);
    const d = ok ? lines.reduce((s, l) => s + toCents(l.debit || '0'), 0n) : 0n, c = ok ? lines.reduce((s, l) => s + toCents(l.credit || '0'), 0n) : 0n;
    if (!ok || d !== c || v.treatment_description.trim().length < 10 || !v.title.trim() || !v.basis_reference.trim() || !v.evidence_reference.trim() || !v.materiality_note.trim()) { setM(ok && d !== c ? t('groupAccounting.errors.RESTATEMENT_UNBALANCED') : t('groupAccounting.errors.GROUP_INVALID')); return; }
    onSave({ ...v, lines: lines.map((l) => ({ group_account_id: l.account, ...(l.debit ? { debit: l.debit } : { credit: l.credit }) })) }).catch((x) => setM(err(x)));
  };
  const f = (k: keyof typeof v, label: string, area = false) => <label>{label}{area ? <textarea value={v[k]} maxLength={4000} onChange={(e) => setV({ ...v, [k]: e.target.value })} /> : <input value={v[k]} maxLength={500} onChange={(e) => setV({ ...v, [k]: e.target.value })} />}</label>;
  return <Dialog title={t('groupAccounting.ext.newRestatement')} onClose={onClose} size="wide"><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <p className="ga-small">{t('groupAccounting.ext.restateAccountantNote')}</p>
    {f('title', t('groupAccounting.ext.restateTitle'))}{f('treatment_description', t('groupAccounting.ext.treatment'), true)}{f('basis_reference', t('groupAccounting.ext.basis'))}{f('evidence_reference', t('groupAccounting.evidenceRef'))}{f('materiality_note', t('groupAccounting.ext.materialityNote'), true)}
    {lines.map((l, i) => <div className="ga-line" key={i}>
      <select aria-label={`${t('groupAccounting.line')} ${i + 1}`} value={l.account} onChange={(e) => setLine(i, 'account', e.target.value)}><option value="">—</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {ar ? a.name_ar : a.name_en}</option>)}</select>
      <input aria-label={t('groupAccounting.debit')} placeholder={t('groupAccounting.debit')} inputMode="decimal" dir="ltr" value={l.debit} onChange={(e) => setLine(i, 'debit', e.target.value)} />
      <input aria-label={t('groupAccounting.credit')} placeholder={t('groupAccounting.credit')} inputMode="decimal" dir="ltr" value={l.credit} onChange={(e) => setLine(i, 'credit', e.target.value)} /></div>)}
    <button type="button" onClick={() => setLines([...lines, { account: '', debit: '', credit: '' }])}>{t('groupAccounting.addLine')}</button>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAccounting.cancel')}</button><button type="submit" className="pt-primary">{t('groupAccounting.save')}</button></div></form></Dialog>;
}
