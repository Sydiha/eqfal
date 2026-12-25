import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { StatusBadge, WorkspaceState } from './SharedUI';
import { Detail, GroupApiError, GroupAccount, groupApi, jsonInit } from './groupApi';
import { ReasonDialog, useGroupError } from './GroupAccounting';
import { GroupRunExtras } from './GroupRunExtras';
import { useOptionalDateContext } from '../context/DateContext';
import { Field, FieldErrors, focusFirstInvalid, hasErrors, isRangeError } from './GroupFields';
import { operationalToday } from '../operational-date';

type Blocker = { code: string; company_name?: string; account_code?: string; detail?: string; ownership_percentage?: string; missing?: string[] };
type RunRow = { id: string; period_start: string; period_end: string; run_no: number; status: string; version: number; source_fingerprint: string; draft_adjustments: number };
type Col = { by_company: Record<string, string>; aggregated: string; adjustments: string; adjusted: string };
type Line = Col & { group_account_id: string; code: string; name_en: string; name_ar: string; statement_category: string };
type Section = { category: string; accounts: Line[]; total: Col };
type Report = {
  run: { id: string; period_start: string; period_end: string; run_no: number; status: string; source_fingerprint: string };
  pending_adjustments: number; perimeter: { included: Array<{ company_id: string; role: string; ownership_percentage: string | null; control_assessment: { basis: string; evidence_reference: string } | null }>; not_aggregated: Array<{ company_name: string; classification: string; ownership_percentage: string }> };
  intercompany: { pairs: Array<{ company_id: string; counterpart_company_id: string; status: string; result?: { status: string; discrepancies: Array<{ mine_class: string; mine: string; theirs: string; difference: string }> } }> };
  companies: Array<{ company_id: string; company_name: string; company_name_ar: string | null; role: string }>;
  balance_sheet: { sections: Section[]; total_assets: Col; total_liabilities: Col; period_earnings: Col; total_equity_including_period_earnings: Col; accounting_equation: { difference: Col; balanced: boolean } };
  income_statement: { sections: Section[]; gross_profit: Col; net_profit: Col };
};
type Journal = { id: string; journal_no: number; category: string; description: string; reason: string; evidence_reference: string; status: string; version: number; lines: Array<{ group_account_id: string; debit: string; credit: string }> };
const ADJ_CATS = ['intercompany_balance', 'intercompany_revenue_expense', 'intercompany_dividend', 'intercompany_loan', 'unrealized_profit', 'reclassification', 'investment_elimination', 'acquisition_adjustment', 'goodwill', 'non_controlling_interest', 'other'];
const num = (v: string) => <span className="ga-num" dir="ltr">{v}</span>;

export function GroupRuns({ detail, has, onUnauthorized }: { detail: Detail; has: (c: string) => boolean; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useGroupError();
  const g = detail.group.id;
  // Default period = the selected fiscal year of the active company (group runs need a fiscal year with these exact dates). Falls back to last calendar year only when no fiscal year is known.
  const dc = useOptionalDateContext();
  const fy = dc?.availableFiscalYears.find((y) => y.id === dc.selectedFiscalYearId);
  const fallback = Number(operationalToday().slice(0, 4)) - 1;
  const [start, setStart] = useState(fy?.start_date ?? `${fallback}-01-01`); const [end, setEnd] = useState(fy?.end_date ?? `${fallback}-12-31`);
  const [edited, setEdited] = useState(false);
  useEffect(() => { setEdited(false); }, [g]);
  // Follow a changed selection (company or year) only while the person has not typed their own dates; deliberate edits are never overwritten.
  useEffect(() => { if (!edited && fy) { setStart(fy.start_date); setEnd(fy.end_date); setFe({}); } }, [fy?.id, fy?.start_date, fy?.end_date, edited]); // eslint-disable-line react-hooks/exhaustive-deps
  const [runs, setRuns] = useState<RunRow[]>([]); const [blockers, setBlockers] = useState<Blocker[] | null>(null); const [ready, setReady] = useState<boolean | null>(null);
  const [m, setM] = useState<string | null>(null); const [open, setOpen] = useState(''); const [fe, setFe] = useState<FieldErrors>({});
  const load = useCallback(async () => { try { setRuns(await groupApi<RunRow[]>(`/api/groups/${g}/runs`, undefined, onUnauthorized)); setM(null); } catch (e) { setM(err(e)); } }, [g, onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  /** Same rule as the server (end strictly after start), checked before anything is sent. */
  const validatePeriod = (): FieldErrors => {
    const e: FieldErrors = {};
    if (!start) e['start'] = t('groupAccounting.val.required', { field: t('groupAccounting.periodStart') });
    if (!end) e['end'] = t('groupAccounting.val.required', { field: t('groupAccounting.periodEnd') });
    if (start && end && end <= start) e['end'] = t('groupAccounting.val.rangeOrder');
    return e;
  };
  const guardPeriod = (root: HTMLElement | null) => { const errs = validatePeriod(); setFe(errs); if (hasErrors(errs)) { setM(t('groupAccounting.val.fixBelow')); setReady(null); setBlockers(null); focusFirstInvalid(root); return false; } return true; };
  const check = async (root: HTMLElement | null) => { if (!guardPeriod(root)) return; try { const r = await groupApi<{ ready: boolean; blockers: Blocker[] }>(`/api/groups/${g}/readiness?period_start=${start}&period_end=${end}`, undefined, onUnauthorized); setReady(r.ready); setBlockers(r.blockers); setM(null); } catch (e) { if (isRangeError(e)) setFe({ end: t('groupAccounting.val.rangeOrder') }); setM(err(e)); } };
  const capture = async (root: HTMLElement | null) => {
    if (!guardPeriod(root)) return;
    try { await groupApi(`/api/groups/${g}/runs`, jsonInit('POST', { period_start: start, period_end: end }), onUnauthorized); setBlockers(null); setReady(null); await load(); }
    catch (e) { if (e instanceof GroupApiError && e.code === 'GROUP_RUN_BLOCKED') { setBlockers((e.details as { blockers: Blocker[] }).blockers); setReady(false); } if (isRangeError(e)) setFe({ end: t('groupAccounting.val.rangeOrder') }); setM(err(e)); }
  };
  if (open) return <RunView groupId={g} runId={open} has={has} onBack={() => { setOpen(''); void load(); }} onUnauthorized={onUnauthorized} />;
  return <div><h3>{t('groupAccounting.runs')}</h3><p className="ga-small">{t('groupAccounting.runHelp')}</p>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <div className="ga-section ga-card-form"><div className="ga-row">
      <Field label={t('groupAccounting.periodStart')} error={fe['start']}>{(c) => <input {...c} type="date" value={start} max={end || undefined} onChange={(e) => { setStart(e.target.value); setEdited(true); setFe({}); }} />}</Field>
      <Field label={t('groupAccounting.periodEnd')} error={fe['end']}>{(c) => <input {...c} type="date" value={end} min={start || undefined} onChange={(e) => { setEnd(e.target.value); setEdited(true); setFe({}); }} />}</Field>
      {fy && edited && (start !== fy.start_date || end !== fy.end_date) && <button type="button" onClick={() => { setEdited(false); setStart(fy.start_date); setEnd(fy.end_date); setFe({}); setReady(null); setBlockers(null); }}>{t('groupAccounting.val.useFiscalYear', { name: fy.name })}</button>}
      <button type="button" onClick={(e) => void check(e.currentTarget.closest('.ga-row'))}>{t('groupAccounting.checkReadiness')}</button>
      {has('group.run.create') && <button type="button" className="pt-primary" onClick={(e) => void capture(e.currentTarget.closest('.ga-row'))}>{t('groupAccounting.capture')}</button>}</div></div>
    {ready === true && <WorkspaceState>{t('groupAccounting.ready')}</WorkspaceState>}
    {blockers && blockers.length > 0 && <div role="alert" className="ga-section ga-blocked"><p><strong>{t('groupAccounting.blocked')}</strong></p><ul className="ga-blockers">{blockers.map((b, i) => <li key={i}>{b.company_name ? `${b.company_name}: ` : ''}{b.account_code ? <bdi dir="ltr">{b.account_code} </bdi> : null}{t(`groupAccounting.blockers.${b.code}`, { defaultValue: b.code })}{b.ownership_percentage ? <> (<bdi dir="ltr">{b.ownership_percentage}%</bdi>)</> : null}{b.missing && b.missing.length > 0 ? ` — ${b.missing.map((x) => t(`groupConsolidation.missing.${x}`, { defaultValue: x })).join(' · ')}` : ''}</li>)}</ul></div>}
    {runs.length === 0 ? <WorkspaceState>{t('groupAccounting.noRuns')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.period')}</th><th>{t('groupAccounting.runNo')}</th><th>{t('groupAccounting.status')}</th><th>{t('groupAccounting.fingerprint')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
      {runs.map((r) => <tr key={r.id}><td data-label={t('groupAccounting.period')}><bdi dir="ltr">{r.period_start} → {r.period_end}</bdi></td><td data-label={t('groupAccounting.runNo')}>{r.run_no}</td>
        <td data-label={t('groupAccounting.status')}><StatusBadge status={r.status === 'approved' ? 'open' : r.status === 'draft' ? 'draft' : 'closed'}>{t(`groupAccounting.runStatus.${r.status}`)}</StatusBadge></td>
        <td data-label={t('groupAccounting.fingerprint')}><bdi dir="ltr">{r.source_fingerprint.slice(0, 12)}</bdi></td>
        <td data-label={t('groupAccounting.actions')}><button type="button" onClick={() => setOpen(r.id)}>{t('groupAccounting.openRun')}</button></td></tr>)}
    </tbody></table></div>}</div>;
}

function RunView({ groupId, runId, has, onBack, onUnauthorized }: { groupId: string; runId: string; has: (c: string) => boolean; onBack: () => void; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const err = useGroupError();
  const ar = i18n.language.startsWith('ar');
  const [rep, setRep] = useState<Report | null>(null); const [journals, setJournals] = useState<Journal[]>([]); const [accounts, setAccounts] = useState<Line['group_account_id'][]>([]);
  const [runMeta, setRunMeta] = useState<{ version: number; status: string } | null>(null); const [m, setM] = useState<string | null>(null);
  const [dlg, setDlg] = useState<'adjust' | 'approve' | 'discard' | null>(null); const [cancelOf, setCancelOf] = useState<Journal | null>(null);
  const [gAccounts, setGAccounts] = useState<GroupAccount[]>([]);
  const base = `/api/groups/${groupId}/runs/${runId}`;
  const load = useCallback(async () => {
    try {
      const [r, d, a] = await Promise.all([groupApi<Report>(`${base}/report`, undefined, onUnauthorized), groupApi<{ run: { version: number; status: string }; journals: Journal[]; accounts: Array<{ group_account_id: string }> }>(base, undefined, onUnauthorized), groupApi<GroupAccount[]>(`/api/groups/${groupId}/accounts`, undefined, onUnauthorized)]);
      setRep(r); setJournals(d.journals); setRunMeta(d.run); setAccounts(d.accounts.map((x) => x.group_account_id)); setGAccounts(a); setM(null);
    } catch (e) { setRep(null); setM(err(e)); }
  }, [base, groupId, onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await load(); } catch (e) { setM(err(e)); } };
  if (!rep) return <div><button type="button" onClick={onBack}>{t('groupAccounting.back')}</button>{m ? <WorkspaceState tone="error">{m}</WorkspaceState> : <WorkspaceState>{t('groupAccounting.loading')}</WorkspaceState>}</div>;
  const draft = runMeta?.status === 'draft';
  const nm = (c: { company_name: string; company_name_ar: string | null }) => (ar && c.company_name_ar ? c.company_name_ar : c.company_name);
  const colHead = <><th className="ga-num">{t('groupAccounting.aggregated')}</th><th className="ga-num">{t('groupAccounting.adjustments')}</th><th className="ga-num">{t('groupAccounting.adjusted')}</th></>;
  const cols = (c: Col) => <><td className="ga-num">{num(c.aggregated)}</td><td className="ga-num">{num(c.adjustments)}</td><td className="ga-num">{num(c.adjusted)}</td></>;
  const byCo = (c: Col) => rep.companies.map((x) => <td key={x.company_id} className="ga-num">{num(c.by_company[x.company_id] ?? '0.00')}</td>);
  const table = (title: string, sections: Section[], extra: Array<[string, Col]>) => <div className="ga-section"><h3>{title}</h3><div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('groupAccounting.code')}</th><th>{t('groupAccounting.groupAccount')}</th>{rep.companies.map((c) => <th key={c.company_id} className="ga-num">{nm(c)}</th>)}{colHead}</tr></thead><tbody>
    {sections.map((s) => <FragmentRows key={s.category} s={s} head={t(`groupAccounting.categories.${s.category}`)} ar={ar} byCo={byCo} cols={cols} span={2 + rep.companies.length + 3} totalLabel={t('groupAccounting.categories.' + s.category)} />)}
    {extra.map(([label, c]) => <tr key={label} className="ga-total"><td colSpan={2}>{label}</td>{byCo(c)}{cols(c)}</tr>)}
  </tbody></table></div></div>;
  const bs = rep.balance_sheet; const is = rep.income_statement;
  return <div>
    <button type="button" onClick={onBack}>{t('groupAccounting.back')}</button>
    <h3>{t('groupAccounting.runNo')} {rep.run.run_no} — <bdi dir="ltr">{rep.run.period_start} → {rep.run.period_end}</bdi> <StatusBadge status={rep.run.status === 'approved' ? 'open' : rep.run.status === 'draft' ? 'draft' : 'closed'}>{t(`groupAccounting.runStatus.${rep.run.status}`)}</StatusBadge></h3>
    <div className="ga-banner" role="note">{t('groupAccounting.banner')}</div>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <p className="ga-small">{t('groupAccounting.fingerprint')}: <bdi dir="ltr">{rep.run.source_fingerprint}</bdi></p>
    <div className="ga-row">
      {has('group.report.export') && <a className="pt-primary" href={`${base}/export.csv`}>{t('groupAccounting.exportCsv')}</a>}
      {draft && has('group.run.approve') && <button type="button" className="pt-primary" onClick={() => setDlg('approve')}>{t('groupAccounting.approveRun')}</button>}
      {draft && has('group.run.create') && <button type="button" onClick={() => setDlg('discard')}>{t('groupAccounting.discardRun')}</button>}</div>
    {rep.pending_adjustments > 0 && <WorkspaceState>{t('groupAccounting.pendingAdj')}</WorkspaceState>}

    <div className="ga-section"><h3>{t('groupAccounting.perimeter')}</h3>
      <p><strong>{t('groupAccounting.included')}:</strong> {rep.companies.map((c) => `${nm(c)} (${t(`groupAccounting.roles.${c.role}`)})`).join('، ')}</p>
      {rep.perimeter.not_aggregated.length > 0 && <p><strong>{t('groupAccounting.notAggregated')}:</strong> {rep.perimeter.not_aggregated.map((c) => `${c.company_name} (${t(`groupAccounting.classifications.${c.classification}`)}, ${c.ownership_percentage}%)`).join('، ')}</p>}</div>

    {table(t('groupAccounting.reportBS'), bs.sections, [[t('groupAccounting.totalAssets'), bs.total_assets], [t('groupAccounting.totalLiabilities'), bs.total_liabilities], [t('groupAccounting.periodEarnings'), bs.period_earnings], [t('groupAccounting.totalEquity'), bs.total_equity_including_period_earnings], [`${t('groupAccounting.equation')} — ${bs.accounting_equation.balanced ? t('groupAccounting.balanced') : t('groupAccounting.unbalanced')}`, bs.accounting_equation.difference]])}
    {table(t('groupAccounting.reportIS'), is.sections, [[t('groupAccounting.grossProfit'), is.gross_profit], [t('groupAccounting.netProfit'), is.net_profit]])}

    <div className="ga-section"><h3>{t('groupAccounting.intercompany')}</h3><p className="ga-small">{t('groupAccounting.intercompanyNote')}</p>
      {rep.intercompany.pairs.length === 0 ? <WorkspaceState>{t('groupAccounting.intercompanyNone')}</WorkspaceState> : <ul className="rp-list">{rep.intercompany.pairs.map((p, i) => { const a = rep.companies.find((c) => c.company_id === p.company_id); const b = rep.companies.find((c) => c.company_id === p.counterpart_company_id);
        return <li key={i}>{a ? nm(a) : '—'} ↔ {b ? nm(b) : '—'}: {p.status === 'captured' ? `${t('groupAccounting.icCaptured')}${p.result && p.result.discrepancies.some((d) => d.difference !== '0.00') ? ` — ${t('groupAccounting.icDifference')}: ${p.result.discrepancies.filter((d) => d.difference !== '0.00').map((d) => d.difference).join(', ')}` : ''}` : t('groupAccounting.icUnavailable')}</li>; })}</ul>}</div>

    <div className="ga-section"><h3>{t('groupAccounting.adjustmentsTitle')}</h3><p className="ga-small">{t('groupAccounting.adjustmentHelp')}</p>
      {draft && has('group.adjustment.create') && <button type="button" className="pt-primary" onClick={() => setDlg('adjust')}>{t('groupAccounting.newAdjustment')}</button>}
      {journals.length === 0 ? <WorkspaceState>{t('groupAccounting.none')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>#</th><th>{t('groupAccounting.category')}</th><th>{t('groupAccounting.description2')}</th><th>{t('groupAccounting.reason')}</th><th>{t('groupAccounting.evidenceRef')}</th><th>{t('groupAccounting.status')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
        {journals.map((j) => <tr key={j.id}><td data-label="#">{j.journal_no}</td><td data-label={t('groupAccounting.category')}>{t(`groupAccounting.adjCategories.${j.category}`)}</td><td data-label={t('groupAccounting.description2')}>{j.description}</td><td data-label={t('groupAccounting.reason')}>{j.reason}</td><td data-label={t('groupAccounting.evidenceRef')}><bdi>{j.evidence_reference}</bdi></td>
          <td data-label={t('groupAccounting.status')}>{t(`groupAccounting.adjStatus.${j.status}`)}</td>
          <td data-label={t('groupAccounting.actions')}>{draft && j.status === 'draft' && <>{has('group.adjustment.approve') && <button type="button" onClick={() => void act(() => groupApi(`${base}/adjustments/${j.id}/approve`, jsonInit('POST', { version: j.version }), onUnauthorized))}>{t('groupAccounting.approve')}</button>}
            {has('group.adjustment.create') && <button type="button" onClick={() => setCancelOf(j)}>{t('groupAccounting.cancel')}</button>}</>}</td></tr>)}
      </tbody></table></div>}</div>

    <GroupRunExtras groupId={groupId} runId={runId} runStatus={runMeta?.status ?? rep.run.status} has={has} accounts={gAccounts.filter((a) => accounts.includes(a.id))} onChanged={() => void load()} onUnauthorized={onUnauthorized} />

    {dlg === 'adjust' && <AdjustmentDialog accounts={gAccounts.filter((a) => accounts.includes(a.id))} ar={ar} onClose={() => setDlg(null)} onSave={async (b) => { await groupApi(`${base}/adjustments`, jsonInit('POST', b), onUnauthorized); setDlg(null); await load(); }} />}
    {dlg === 'approve' && <ReasonDialog title={t('groupAccounting.approveRun')} onClose={() => setDlg(null)} onSave={async (note) => { await groupApi(`${base}/approve`, jsonInit('POST', { version: runMeta!.version, note }), onUnauthorized); setDlg(null); await load(); }} />}
    {dlg === 'discard' && <ReasonDialog title={t('groupAccounting.discardRun')} onClose={() => setDlg(null)} onSave={async (reason) => { await groupApi(`${base}/discard`, jsonInit('POST', { version: runMeta!.version, reason }), onUnauthorized); setDlg(null); onBack(); }} />}
    {cancelOf && <ReasonDialog title={t('groupAccounting.cancel')} onClose={() => setCancelOf(null)} onSave={async (reason) => { await groupApi(`${base}/adjustments/${cancelOf.id}/cancel`, jsonInit('POST', { version: cancelOf.version, reason }), onUnauthorized); setCancelOf(null); await load(); }} />}
  </div>;
}

function FragmentRows({ s, head, ar, byCo, cols, span, totalLabel }: { s: Section; head: string; ar: boolean; byCo: (c: Col) => JSX.Element[]; cols: (c: Col) => JSX.Element; span: number; totalLabel: string }) {
  if (s.accounts.length === 0) return null;
  return <>
    <tr><th colSpan={span} scope="colgroup">{head}</th></tr>
    {s.accounts.map((a) => <tr key={a.group_account_id}><td><bdi dir="ltr">{a.code}</bdi></td><td>{ar ? a.name_ar : a.name_en}</td>{byCo(a)}{cols(a)}</tr>)}
    <tr className="ga-total"><td colSpan={2}>{totalLabel}</td>{byCo(s.total)}{cols(s.total)}</tr>
  </>;
}

function AdjustmentDialog({ accounts, ar, onClose, onSave }: { accounts: GroupAccount[]; ar: boolean; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError();
  /** Exact decimal-string to integer cents; no floating point. */
  const toCents = (x: string): bigint => { const [w, f = ''] = x.split('.'); return BigInt(w) * 100n + BigInt(f.padEnd(2, '0')); };
  const fmt = (c: bigint) => `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;
  const [v, setV] = useState({ category: 'intercompany_balance', description: '', reason: '', evidence_reference: '' });
  const [lines, setLines] = useState([{ account: '', debit: '', credit: '' }, { account: '', debit: '', credit: '' }]); const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<FieldErrors>({});
  const setLine = (i: number, k: string, x: string) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: x } : l)));
  const req = (k: string) => t('groupAccounting.val.required', { field: t(`groupAccounting.${k}`) });
  const AMT = /^\d{1,13}(\.\d{1,2})?$/;
  const validate = (): FieldErrors => {
    const e: FieldErrors = {};
    if (!v.description.trim()) e['description'] = req('description2');
    if (!v.reason.trim()) e['reason'] = req('reason');
    if (!v.evidence_reference.trim()) e['evidence'] = req('evidenceRef');
    lines.forEach((l, i) => {
      if (!l.account) e[`acc${i}`] = t('groupAccounting.val.lineAccount', { n: i + 1 });
      const both = !!l.debit && !!l.credit, none = !l.debit && !l.credit;
      if (both || none) e[`amt${i}`] = t('groupAccounting.val.debitOrCredit', { n: i + 1 });
      else { const x = l.debit || l.credit; if (!AMT.test(x) || toCents(x) <= 0n) e[`amt${i}`] = t('groupAccounting.val.amount', { n: i + 1 }); }
    });
    if (!Object.keys(e).some((k) => k.startsWith('amt'))) {
      const d = lines.reduce((x, l) => x + toCents(l.debit || '0'), 0n), c = lines.reduce((x, l) => x + toCents(l.credit || '0'), 0n);
      if (d !== c) e['balance'] = t('groupAccounting.val.unbalanced', { d: fmt(d), c: fmt(c), diff: fmt(d > c ? d - c : c - d) });
    }
    return e;
  };
  const submit = (e: FormEvent) => {
    e.preventDefault(); const form = e.currentTarget as HTMLElement; const errs = validate(); setFe(errs);
    if (hasErrors(errs)) { setM(t('groupAccounting.val.fixBelow')); focusFirstInvalid(form); return; }
    setM(null);
    onSave({ ...v, lines: lines.map((l) => ({ group_account_id: l.account, ...(l.debit ? { debit: l.debit } : { credit: l.credit }) })) }).catch((x) => setM(err(x)));
  };
  return <Dialog title={t('groupAccounting.newAdjustment')} onClose={onClose} size="wide" className="ga-dialog"><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <Field label={t('groupAccounting.category')}>{(c) => <select {...c} value={v.category} onChange={(e) => setV({ ...v, category: e.target.value })}>{ADJ_CATS.map((k) => <option key={k} value={k}>{t(`groupAccounting.adjCategories.${k}`)}</option>)}</select>}</Field>
    <Field label={t('groupAccounting.description2')} error={fe['description']}>{(c) => <input {...c} value={v.description} maxLength={500} onChange={(e) => setV({ ...v, description: e.target.value })} />}</Field>
    <Field label={t('groupAccounting.reason')} error={fe['reason']}>{(c) => <textarea {...c} value={v.reason} maxLength={1000} onChange={(e) => setV({ ...v, reason: e.target.value })} />}</Field>
    <Field label={t('groupAccounting.evidenceRef')} error={fe['evidence']}>{(c) => <input {...c} value={v.evidence_reference} maxLength={500} onChange={(e) => setV({ ...v, evidence_reference: e.target.value })} />}</Field>
    {lines.map((l, i) => <div className="ga-line" key={i}>
      <Field label={`${t('groupAccounting.line')} ${i + 1}`} error={fe[`acc${i}`]}>{(c) => <select {...c} value={l.account} onChange={(e) => setLine(i, 'account', e.target.value)}><option value="">—</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {ar ? a.name_ar : a.name_en}</option>)}</select>}</Field>
      <Field label={t('groupAccounting.debit')} error={fe[`amt${i}`]}>{(c) => <input {...c} inputMode="decimal" dir="ltr" value={l.debit} onChange={(e) => setLine(i, 'debit', e.target.value)} />}</Field>
      <Field label={t('groupAccounting.credit')}>{(c) => <input {...c} inputMode="decimal" dir="ltr" value={l.credit} onChange={(e) => setLine(i, 'credit', e.target.value)} />}</Field></div>)}
    {fe['balance'] && <p className="ga-field-error" role="alert">{fe['balance']}</p>}
    <div><button type="button" onClick={() => setLines([...lines, { account: '', debit: '', credit: '' }])}>{t('groupAccounting.addLine')}</button></div>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAccounting.cancel')}</button><button type="submit" className="pt-primary">{t('groupAccounting.save')}</button></div></form></Dialog>;
}
