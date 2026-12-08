import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { useCompany } from '../context/CompanyContext';
import { StatusBadge, WorkspaceState } from './SharedUI';
import { GroupSetup } from './GroupSetup';
import { GroupRuns } from './GroupRuns';
import { Assessment, Detail, GroupApiError, groupApi, jsonInit } from './groupApi';
import './PartnerTransactions.css';
import './RelatedParties.css';
import './GroupAccounting.css';

type Mine = { id: string; name: string; name_ar: string | null; status: string; capabilities: string[] };
const CAPS = ['group.view', 'group.manage', 'group.ownership.manage', 'group.assessment.approve', 'group.chart.manage', 'group.mapping.manage', 'group.run.create', 'group.run.approve', 'group.adjustment.create', 'group.adjustment.approve', 'group.report.export', 'group.elimination.decide', 'group.restatement.create', 'group.restatement.approve'];
const CLASSES = ['subsidiary', 'associate', 'joint_arrangement', 'excluded'];
const CONCLUSIONS = ['control', 'significant_influence', 'joint_control', 'none'];
type Tab = 'structure' | 'chart' | 'mapping' | 'runs' | 'members';

export function useGroupError(onUnauthorized?: () => void) {
  const { t, i18n } = useTranslation();
  return useCallback((e: unknown): string => {
    const code = e instanceof GroupApiError ? e.code : null;
    if (code && i18n.exists(`groupAccounting.errors.${code}`)) return t(`groupAccounting.errors.${code}`);
    return e instanceof GroupApiError && e.status === 403 ? t('groupAccounting.errors.FORBIDDEN') : t('groupAccounting.errors.generic');
  }, [t, i18n, onUnauthorized]);
}

export function GroupAccounting({ onUnauthorized }: { onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation();
  const err = useGroupError();
  const ar = i18n.language.startsWith('ar');
  const [groups, setGroups] = useState<Mine[] | null>(null);
  const [gid, setGid] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [tab, setTab] = useState<Tab>('structure');
  const [problem, setProblem] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const loadGroups = useCallback(async () => {
    try { const g = await groupApi<Mine[]>('/api/groups', undefined, onUnauthorized); setGroups(g); setGid((cur) => (cur && g.some((x) => x.id === cur) ? cur : g[0]?.id ?? '')); setProblem(null); }
    catch (e) { setProblem(err(e)); setGroups([]); }
  }, [onUnauthorized, err]);
  const loadDetail = useCallback(async () => {
    if (!gid) { setDetail(null); return; }
    try { setDetail(await groupApi<Detail>(`/api/groups/${gid}`, undefined, onUnauthorized)); setProblem(null); } catch (e) { setDetail(null); setProblem(err(e)); }
  }, [gid, onUnauthorized, err]);
  useEffect(() => { void loadGroups(); }, [loadGroups]);
  useEffect(() => { void loadDetail(); }, [loadDetail]);

  const has = (c: string) => !!detail?.my_capabilities.includes(c);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); setProblem(null); await loadDetail(); } catch (e) { setProblem(err(e)); } };
  const tabs: Tab[] = ['structure', ...(has('group.view') ? (['chart'] as Tab[]) : []), ...(has('group.mapping.manage') ? (['mapping'] as Tab[]) : []), 'runs', ...(has('group.manage') ? (['members'] as Tab[]) : [])];
  const name = (g: { name: string; name_ar: string | null }) => (ar && g.name_ar ? g.name_ar : g.name);

  if (groups === null) return <WorkspaceState>{t('groupAccounting.loading')}</WorkspaceState>;
  return <section className="panel ga-view" aria-labelledby="ga-title">
    <h2 id="ga-title">{t('groupAccounting.title')}</h2>
    <p className="pt-muted">{t('groupAccounting.description')}</p>
    <div className="ga-banner" role="note">{t('groupAccounting.banner')}</div>
    {problem && <WorkspaceState tone="error">{problem}</WorkspaceState>}
    <div className="ga-row">
      {groups.length > 0 && <label>{t('groupAccounting.chooseGroup')}<select value={gid} onChange={(e) => { setGid(e.target.value); setTab('structure'); }}>{groups.map((g) => <option key={g.id} value={g.id}>{name(g)}{g.status === 'archived' ? ` (${t('groupAccounting.archived')})` : ''}</option>)}</select></label>}
      <button type="button" className="pt-primary" onClick={() => setCreating(true)}>{t('groupAccounting.newGroup')}</button>
      {detail && has('group.manage') && <button type="button" onClick={() => void act(() => groupApi(`/api/groups/${gid}`, jsonInit('PATCH', { version: detail.group.version, status: detail.group.status === 'active' ? 'archived' : 'active' }), onUnauthorized))}>{detail.group.status === 'active' ? t('groupAccounting.archive') : t('groupAccounting.restore')}</button>}
    </div>
    {groups.length === 0 && !problem && <WorkspaceState>{t('groupAccounting.noGroups')}</WorkspaceState>}
    {detail && <>
      <p className="ga-small">{t('groupAccounting.accessNote')}</p>
      <div className="ga-tabs" role="tablist">{tabs.map((k) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'is-active' : ''} onClick={() => setTab(k)}>{t(`groupAccounting.tabs.${k}`)}</button>)}</div>
      {tab === 'structure' && <Structure detail={detail} has={has} act={act} onUnauthorized={onUnauthorized} />}
      {(tab === 'chart' || tab === 'mapping') && <GroupSetup mode={tab} detail={detail} has={has} onUnauthorized={onUnauthorized} />}
      {tab === 'runs' && <GroupRuns detail={detail} has={has} onUnauthorized={onUnauthorized} />}
      {tab === 'members' && <Members detail={detail} act={act} onUnauthorized={onUnauthorized} />}
    </>}
    {creating && <CreateGroup onClose={() => setCreating(false)} onUnauthorized={onUnauthorized} onCreated={async (id) => { setCreating(false); await loadGroups(); setGid(id); }} />}
  </section>;
}

function CreateGroup({ onClose, onCreated, onUnauthorized }: { onClose: () => void; onCreated: (id: string) => Promise<void>; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [en, setEn] = useState(''); const [arName, setAr] = useState(''); const [desc, setDesc] = useState(''); const [m, setM] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); if (!en.trim()) { setM(t('groupAccounting.errors.GROUP_INVALID')); return; }
    try { const g = await groupApi<{ id: string }>('/api/groups', jsonInit('POST', { name: en.trim(), name_ar: arName.trim() || undefined, description: desc.trim() || undefined }), onUnauthorized); await onCreated(g.id); } catch (x) { setM(err(x)); }
  };
  return <Dialog title={t('groupAccounting.newGroup')} onClose={onClose}><form className="pt-form" onSubmit={(e) => void submit(e)} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <label>{t('groupAccounting.groupName')}<input value={en} maxLength={200} onChange={(e) => setEn(e.target.value)} /></label>
    <label>{t('groupAccounting.groupNameAr')}<input value={arName} dir="rtl" maxLength={200} onChange={(e) => setAr(e.target.value)} /></label>
    <label>{t('groupAccounting.groupDescription')}<textarea value={desc} maxLength={1000} onChange={(e) => setDesc(e.target.value)} /></label>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAccounting.cancel')}</button><button type="submit" className="pt-primary">{t('groupAccounting.add')}</button></div>
  </form></Dialog>;
}

type Act = (fn: () => Promise<unknown>) => Promise<void>;
function Structure({ detail, has, act, onUnauthorized }: { detail: Detail; has: (c: string) => boolean; act: Act; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const err = useGroupError();
  const ar = i18n.language.startsWith('ar');
  const { allowedCompanies } = useCompany();
  const g = detail.group.id;
  const [addCo, setAddCo] = useState(''); const [isParent, setIsParent] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const [dlg, setDlg] = useState<'assessment' | 'investment' | null>(null);
  const [revokeOf, setRevokeOf] = useState<Assessment | null>(null);
  const label = (id: string) => { const c = detail.companies.find((x) => x.id === id); return !c ? '—' : c.accessible ? ((ar && c.name_ar ? c.name_ar : c.name) ?? '') : t('groupAccounting.inaccessible'); };
  const live = detail.companies.filter((c) => c.is_active);
  const free = allowedCompanies.filter((c) => !detail.companies.some((x) => x.company_id === c.id && x.is_active));
  const guarded = (fn: () => Promise<unknown>) => async () => { try { await act(fn); } catch (e) { setMsg(err(e)); } };
  return <div>
    {msg && <WorkspaceState tone="error">{msg}</WorkspaceState>}
    <div className="ga-section"><h3>{t('groupAccounting.companies')}</h3>
      {has('group.manage') && <form className="pt-form ga-row" onSubmit={(e) => { e.preventDefault(); if (addCo) void act(() => groupApi(`/api/groups/${g}/companies`, jsonInit('POST', { company_id: addCo, is_parent: isParent }), onUnauthorized)).then(() => setAddCo('')); }}>
        <label>{t('groupAccounting.company')}<select value={addCo} onChange={(e) => setAddCo(e.target.value)}><option value="">—</option>{free.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label className="rp-check"><input type="checkbox" checked={isParent} onChange={(e) => setIsParent(e.target.checked)} />{t('groupAccounting.parentCompany')}</label>
        <button type="submit" className="pt-primary" disabled={!addCo}>{t('groupAccounting.addCompany')}</button></form>}
      {(detail.hidden_company_count ?? 0) > 0 && <p className="pt-muted" role="note">{t('groupAccounting.hiddenCompanies', { count: detail.hidden_company_count })}</p>}
      <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.company')}</th><th>{t('groupAccounting.status')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
        {detail.companies.map((c) => <tr key={c.id}><td data-label={t('groupAccounting.company')}>{c.accessible ? (ar && c.name_ar ? c.name_ar : c.name) : t('groupAccounting.inaccessible')}</td>
          <td data-label={t('groupAccounting.status')}>{c.is_parent ? t('groupAccounting.parent') : t('groupAccounting.member')}{!c.is_active && ` — ${t('groupAccounting.inactive')}`}</td>
          <td data-label={t('groupAccounting.actions')}>{has('group.manage') && c.is_active && !c.is_parent && <button type="button" onClick={() => void guarded(() => groupApi(`/api/groups/${g}/companies/${c.id}`, { method: 'DELETE' }, onUnauthorized))()}>{t('groupAccounting.remove')}</button>}</td></tr>)}
      </tbody></table></div></div>

    <div className="ga-section"><h3>{t('groupAccounting.assessments')}</h3><p className="ga-small">{t('groupAccounting.assessmentHelp')}</p>
      {has('group.ownership.manage') && <button type="button" className="pt-primary" onClick={() => setDlg('assessment')}>{t('groupAccounting.newAssessment')}</button>}
      {detail.assessments.length > 0 && <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.company')}</th><th>{t('groupAccounting.conclusion')}</th><th>{t('groupAccounting.effectiveFrom')}</th><th>{t('groupAccounting.effectiveTo')}</th><th>{t('groupAccounting.evidence')}</th><th>{t('groupAccounting.status')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
        {detail.assessments.map((a) => <tr key={a.id}><td data-label={t('groupAccounting.company')}>{label(a.group_company_id)}</td><td data-label={t('groupAccounting.conclusion')}>{t(`groupAccounting.conclusions.${a.conclusion}`)}</td>
          <td data-label={t('groupAccounting.effectiveFrom')}><bdi dir="ltr">{a.effective_from}</bdi></td><td data-label={t('groupAccounting.effectiveTo')}><bdi dir="ltr">{a.effective_to ?? t('groupAccounting.openEnded')}</bdi></td>
          <td data-label={t('groupAccounting.evidence')}><bdi>{a.evidence_reference}</bdi></td><td data-label={t('groupAccounting.status')}><StatusBadge status={a.status === 'approved' ? 'open' : a.status === 'revoked' ? 'closed' : 'draft'}>{t(`groupAccounting.assessmentStatus.${a.status}`)}</StatusBadge></td>
          <td data-label={t('groupAccounting.actions')}>{a.status === 'draft' && has('group.assessment.approve') && <button type="button" onClick={() => void guarded(() => groupApi(`/api/groups/${g}/assessments/${a.id}/approve`, jsonInit('POST', { version: a.version }), onUnauthorized))()}>{t('groupAccounting.approve')}</button>}
            {a.status !== 'revoked' && has('group.assessment.approve') && <button type="button" onClick={() => setRevokeOf(a)}>{t('groupAccounting.revoke')}</button>}</td></tr>)}
      </tbody></table></div>}</div>

    <div className="ga-section"><h3>{t('groupAccounting.ownership')}</h3><p className="ga-small">{t('groupAccounting.ownershipHelp')}</p>
      {has('group.ownership.manage') && <button type="button" className="pt-primary" onClick={() => setDlg('investment')}>{t('groupAccounting.newInvestment')}</button>}
      {detail.investments.length > 0 && <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.investor')}</th><th>{t('groupAccounting.investee')}</th><th>{t('groupAccounting.classification')}</th><th>{t('groupAccounting.percentage')}</th><th>{t('groupAccounting.effectiveFrom')}</th><th>{t('groupAccounting.effectiveTo')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
        {detail.investments.map((i) => <tr key={i.id}><td data-label={t('groupAccounting.investor')}>{label(i.investor_group_company_id)}</td><td data-label={t('groupAccounting.investee')}>{label(i.investee_group_company_id)}</td>
          <td data-label={t('groupAccounting.classification')}>{t(`groupAccounting.classifications.${i.classification}`)}</td><td data-label={t('groupAccounting.percentage')}><bdi dir="ltr">{i.ownership_percentage}</bdi></td>
          <td data-label={t('groupAccounting.effectiveFrom')}><bdi dir="ltr">{i.effective_from}</bdi></td><td data-label={t('groupAccounting.effectiveTo')}><bdi dir="ltr">{i.effective_to ?? t('groupAccounting.openEnded')}</bdi></td>
          <td data-label={t('groupAccounting.actions')}>{has('group.ownership.manage') && <>
            {!i.effective_to && <EndRecord onEnd={(d) => guarded(() => groupApi(`/api/groups/${g}/investments/${i.id}`, jsonInit('PATCH', { version: i.version, effective_to: d }), onUnauthorized))()} />}
            <button type="button" onClick={() => void guarded(() => groupApi(`/api/groups/${g}/investments/${i.id}`, { method: 'DELETE' }, onUnauthorized))()}>{t('groupAccounting.deleteRecord')}</button></>}</td></tr>)}
      </tbody></table></div>}</div>

    {dlg === 'assessment' && <AssessmentDialog companies={live.filter((c) => !c.is_parent)} label={label} onClose={() => setDlg(null)} onSave={async (b) => { await groupApi(`/api/groups/${g}/assessments`, jsonInit('POST', b), onUnauthorized); setDlg(null); await act(async () => undefined); }} />}
    {dlg === 'investment' && <InvestmentDialog detail={detail} label={label} onClose={() => setDlg(null)} onSave={async (b) => { await groupApi(`/api/groups/${g}/investments`, jsonInit('POST', b), onUnauthorized); setDlg(null); await act(async () => undefined); }} />}
    {revokeOf && <ReasonDialog title={t('groupAccounting.revoke')} onClose={() => setRevokeOf(null)} onSave={async (r) => { await groupApi(`/api/groups/${g}/assessments/${revokeOf.id}/revoke`, jsonInit('POST', { version: revokeOf.version, reason: r }), onUnauthorized); setRevokeOf(null); await act(async () => undefined); }} />}
  </div>;
}

function EndRecord({ onEnd }: { onEnd: (date: string) => void }) {
  const { t } = useTranslation(); const [d, setD] = useState('');
  return <span className="rp-inline"><input type="date" aria-label={t('groupAccounting.effectiveTo')} value={d} onChange={(e) => setD(e.target.value)} /><button type="button" disabled={!d} onClick={() => onEnd(d)}>{t('groupAccounting.endRecord')}</button></span>;
}

export function ReasonDialog({ title, onClose, onSave }: { title: string; onClose: () => void; onSave: (reason: string) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError(); const [r, setR] = useState(''); const [m, setM] = useState<string | null>(null);
  return <Dialog title={title} onClose={onClose}><form className="pt-form" noValidate onSubmit={(e) => { e.preventDefault(); if (!r.trim()) { setM(t('groupAccounting.errors.GROUP_INVALID')); return; } onSave(r.trim()).catch((x) => setM(err(x))); }}>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <label>{t('groupAccounting.reason')}<textarea value={r} maxLength={500} onChange={(e) => setR(e.target.value)} /></label>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAccounting.cancel')}</button><button type="submit" className="pt-primary">{t('groupAccounting.save')}</button></div></form></Dialog>;
}

function AssessmentDialog({ companies, label, onClose, onSave }: { companies: Detail['companies']; label: (id: string) => string; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [v, setV] = useState({ group_company_id: '', conclusion: 'control', effective_from: '', effective_to: '', basis: '', evidence_reference: '' }); const [m, setM] = useState<string | null>(null);
  const set = (k: string, x: string) => setV((p) => ({ ...p, [k]: x }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!v.group_company_id || !v.effective_from || v.basis.trim().length < 10 || !v.evidence_reference.trim()) { setM(t('groupAccounting.errors.GROUP_INVALID')); return; }
    onSave({ ...v, effective_to: v.effective_to || undefined }).catch((x) => setM(err(x)));
  };
  return <Dialog title={t('groupAccounting.newAssessment')} onClose={onClose}><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <label>{t('groupAccounting.company')}<select value={v.group_company_id} onChange={(e) => set('group_company_id', e.target.value)}><option value="">—</option>{companies.map((c) => <option key={c.id} value={c.id}>{label(c.id)}</option>)}</select></label>
    <label>{t('groupAccounting.conclusion')}<select value={v.conclusion} onChange={(e) => set('conclusion', e.target.value)}>{CONCLUSIONS.map((k) => <option key={k} value={k}>{t(`groupAccounting.conclusions.${k}`)}</option>)}</select></label>
    <label>{t('groupAccounting.effectiveFrom')}<input type="date" value={v.effective_from} onChange={(e) => set('effective_from', e.target.value)} /></label>
    <label>{t('groupAccounting.effectiveTo')}<input type="date" value={v.effective_to} onChange={(e) => set('effective_to', e.target.value)} /></label>
    <label>{t('groupAccounting.basis')}<textarea value={v.basis} maxLength={4000} onChange={(e) => set('basis', e.target.value)} /></label>
    <label>{t('groupAccounting.evidence')}<input value={v.evidence_reference} maxLength={500} onChange={(e) => set('evidence_reference', e.target.value)} /></label>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAccounting.cancel')}</button><button type="submit" className="pt-primary">{t('groupAccounting.save')}</button></div></form></Dialog>;
}

function InvestmentDialog({ detail, label, onClose, onSave }: { detail: Detail; label: (id: string) => string; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError();
  const live = detail.companies.filter((c) => c.is_active);
  const [v, setV] = useState({ investor_group_company_id: '', investee_group_company_id: '', classification: 'subsidiary', ownership_percentage: '', effective_from: '', effective_to: '', control_assessment_id: '', exclusion_reason: '' }); const [m, setM] = useState<string | null>(null);
  const set = (k: string, x: string) => setV((p) => ({ ...p, [k]: x }));
  const wanted = ({ subsidiary: 'control', associate: 'significant_influence', joint_arrangement: 'joint_control', excluded: 'none' } as Record<string, string>)[v.classification];
  const usable = detail.assessments.filter((a) => a.status === 'approved' && a.group_company_id === v.investee_group_company_id && a.conclusion === wanted);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!v.investor_group_company_id || !v.investee_group_company_id || !v.effective_from || !/^\d{1,3}(\.\d{1,4})?$/.test(v.ownership_percentage) || (v.classification === 'excluded' ? !v.exclusion_reason.trim() : !v.control_assessment_id)) { setM(t('groupAccounting.errors.GROUP_INVALID')); return; }
    onSave({ ...v, effective_to: v.effective_to || undefined, control_assessment_id: v.control_assessment_id || undefined, exclusion_reason: v.exclusion_reason.trim() || undefined }).catch((x) => setM(err(x)));
  };
  return <Dialog title={t('groupAccounting.newInvestment')} onClose={onClose}><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <label>{t('groupAccounting.investor')}<select value={v.investor_group_company_id} onChange={(e) => set('investor_group_company_id', e.target.value)}><option value="">—</option>{live.map((c) => <option key={c.id} value={c.id}>{label(c.id)}</option>)}</select></label>
    <label>{t('groupAccounting.investee')}<select value={v.investee_group_company_id} onChange={(e) => { set('investee_group_company_id', e.target.value); set('control_assessment_id', ''); }}><option value="">—</option>{live.filter((c) => !c.is_parent).map((c) => <option key={c.id} value={c.id}>{label(c.id)}</option>)}</select></label>
    <label>{t('groupAccounting.classification')}<select value={v.classification} onChange={(e) => { set('classification', e.target.value); set('control_assessment_id', ''); }}>{CLASSES.map((k) => <option key={k} value={k}>{t(`groupAccounting.classifications.${k}`)}</option>)}</select></label>
    <label>{t('groupAccounting.percentage')}<input inputMode="decimal" dir="ltr" value={v.ownership_percentage} onChange={(e) => set('ownership_percentage', e.target.value)} /></label>
    <label>{t('groupAccounting.effectiveFrom')}<input type="date" value={v.effective_from} onChange={(e) => set('effective_from', e.target.value)} /></label>
    <label>{t('groupAccounting.effectiveTo')}<input type="date" value={v.effective_to} onChange={(e) => set('effective_to', e.target.value)} /></label>
    {v.classification === 'excluded'
      ? <label>{t('groupAccounting.exclusionReason')}<textarea value={v.exclusion_reason} maxLength={1000} onChange={(e) => set('exclusion_reason', e.target.value)} /></label>
      : <label>{t('groupAccounting.assessment')}<select value={v.control_assessment_id} onChange={(e) => set('control_assessment_id', e.target.value)}><option value="">—</option>{usable.map((a) => <option key={a.id} value={a.id}>{a.evidence_reference} ({a.effective_from})</option>)}</select></label>}
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAccounting.cancel')}</button><button type="submit" className="pt-primary">{t('groupAccounting.save')}</button></div></form></Dialog>;
}

function Members({ detail, act, onUnauthorized }: { detail: Detail; act: Act; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useGroupError();
  const g = detail.group.id; const mine = detail.my_capabilities;
  const [email, setEmail] = useState(''); const [caps, setCaps] = useState<string[]>(['group.view']); const [m, setM] = useState<string | null>(null);
  const toggle = (list: string[], c: string) => (list.includes(c) ? list.filter((x) => x !== c) : [...list, c]);
  return <div>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <form className="pt-form" onSubmit={(e) => { e.preventDefault(); void act(() => groupApi(`/api/groups/${g}/members`, jsonInit('POST', { email: email.trim(), capabilities: caps }), onUnauthorized).then(() => setEmail('')).catch((x) => { setM(err(x)); })); }} noValidate>
      <h3>{t('groupAccounting.addMember')}</h3>
      <label>{t('groupAccounting.memberEmail')}<input type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      <fieldset className="ga-checks"><legend>{t('groupAccounting.permissions')}</legend>{CAPS.filter((c) => mine.includes(c)).map((c) => <label key={c}><input type="checkbox" checked={caps.includes(c)} onChange={() => setCaps(toggle(caps, c))} />{t(`groupAccounting.caps.${c}`)}</label>)}</fieldset>
      <button type="submit" className="pt-primary" disabled={!email.trim()}>{t('groupAccounting.add')}</button>
    </form>
    <h3>{t('groupAccounting.members')}</h3>
    <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.memberEmail')}</th><th>{t('groupAccounting.permissions')}</th><th>{t('groupAccounting.status')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
      {detail.members.map((x) => <tr key={x.id}><td data-label={t('groupAccounting.memberEmail')}><bdi dir="ltr">{x.email}</bdi></td><td data-label={t('groupAccounting.permissions')}>{x.capabilities.map((c) => t(`groupAccounting.caps.${c}`)).join('، ')}</td>
        <td data-label={t('groupAccounting.status')}>{x.is_active ? t('groupAccounting.active') : t('groupAccounting.inactive')}</td>
        <td data-label={t('groupAccounting.actions')}><button type="button" onClick={() => void act(() => groupApi(`/api/groups/${g}/members/${x.id}`, jsonInit('PATCH', { is_active: !x.is_active }), onUnauthorized).catch((e) => { setM(err(e)); }))}>{x.is_active ? t('groupAccounting.deactivate') : t('groupAccounting.activate')}</button></td></tr>)}
    </tbody></table></div>
  </div>;
}
