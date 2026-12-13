import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { StatusBadge, WorkspaceState } from './SharedUI';
import { Field, FieldErrors, focusFirstInvalid, hasErrors } from './GroupFields';
import { Detail, GroupAccount, GroupApiError, groupApi, jsonInit } from './groupApi';
import { ReasonDialog, useGroupError } from './GroupAccounting';
import { GroupAcquisition } from './GroupAcquisition';

type Interest = { id: string; owner_group_company_id: string; investee_group_company_id: string; economic_percentage: string; voting_percentage: string; effective_from: string; effective_to: string | null; formation_type: string; classification: string; evidence_reference: string; version: number };
type Policy = { id: string; framework: string; version_no: number; effective_from: string; effective_to: string | null; policy: Record<string, string>; content_hash: string; status: string; accountant_reference: string | null; version: number };
type Acquisition = { id: string; investee_group_company_id: string; acquisition_date: string; consideration_transferred: string; acquired_equity_book_value: string; evidence_reference: string; status: string; version: number };
type Overview = { ownership_source: 'legacy' | 'interests'; interests: Interest[]; policies: Policy[]; acquisitions: Acquisition[]; equity_components: Array<{ group_account_id: string; component: string }> };
type Holding = { group_company_id: string; paths: number; economic_percentage: string; direct_economic_percentage: string; indirect_economic_percentage: string; direct_voting_percentage: string };

const FORMATIONS = ['business_acquisition', 'internally_formed', 'common_control', 'investment_entity_exception'];
const CLASSIFICATIONS = ['subsidiary', 'associate', 'joint_arrangement', 'excluded'];
const CONCLUSION_OF: Record<string, string> = { subsidiary: 'control', associate: 'significant_influence', joint_arrangement: 'joint_control', excluded: 'none' };
const UNSUPPORTED_FORMATIONS = ['common_control', 'investment_entity_exception'];
const COMPONENTS = ['share_capital', 'share_premium', 'statutory_reserve', 'other_reserves', 'retained_earnings', 'other_equity'];
const PCT = /^(?:100(?:\.0{1,6})?|\d{1,2}(?:\.\d{1,6})?)$/;
const MONEY = /^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
// Allowed values per framework mirror the server matrix (group-policy-rules.ts), which stays the authority and re-validates everything.
const POLICY_OPTIONS: Record<string, Record<string, string[]>> = {
  IFRS: { goodwill_subsequent: ['impairment_only'], unrealized_profit_method: ['manual_evidenced'], deferred_tax_applicability: ['applies_evidenced', 'not_applicable_evidenced'], common_control_treatment: ['unsupported'], investment_entity_treatment: ['unsupported'] },
  // An empty option list means a typed value (a date or not_applied) instead of a list.
  'IFRS for SMEs': { goodwill_subsequent: ['amortise_over_useful_life'], unrealized_profit_method: ['manual_evidenced'], deferred_tax_applicability: ['applies_evidenced', 'not_applicable_evidenced'], common_control_treatment: ['unsupported'], investment_entity_treatment: ['unsupported'], smes_third_edition_application_date: [] },
};

export function GroupConsolidation({ detail, has, onUnauthorized, onChanged }: { detail: Detail; has: (c: string) => boolean; onUnauthorized: () => void; onChanged: () => Promise<void> }) {
  const { t, i18n } = useTranslation(); const err = useGroupError();
  const ar = i18n.language.startsWith('ar');
  const g = detail.group.id;
  const [ov, setOv] = useState<Overview | null>(null); const [msg, setMsg] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<GroupAccount[]>([]);
  const load = useCallback(async () => {
    try {
      setOv(await groupApi<Overview>(`/api/groups/${g}/consolidation`, undefined, onUnauthorized));
      setAccounts(has('group.view') ? await groupApi<GroupAccount[]>(`/api/groups/${g}/accounts`, undefined, onUnauthorized) : []);
      setMsg(null);
    } catch (e) { setMsg(err(e)); }
  }, [g, onUnauthorized, err, has]);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); setMsg(null); await load(); await onChanged(); } catch (e) { setMsg(err(e)); } };
  const live = detail.companies.filter((c) => c.is_active && c.accessible);
  const label = (id: string) => { const c = detail.companies.find((x) => x.id === id); return !c ? '—' : c.accessible ? ((ar && c.name_ar ? c.name_ar : c.name) ?? '') : t('groupAccounting.inaccessible'); };
  if (!ov) return msg ? <WorkspaceState tone="error">{msg}</WorkspaceState> : <WorkspaceState>{t('groupConsolidation.loading')}</WorkspaceState>;
  return <div className="ga-consolidation">
    <h3>{t('groupConsolidation.title')}</h3>
    <div className="ga-banner" role="note">{t('groupConsolidation.notice')}</div>
    {msg && <WorkspaceState tone="error">{msg}</WorkspaceState>}
    <SourceSection ov={ov} can={has('group.ownership.manage')} act={act} g={g} onUnauthorized={onUnauthorized} />
    {ov.ownership_source === 'interests' && <InterestsSection ov={ov} detail={detail} live={live} label={label} has={has} act={act} g={g} onUnauthorized={onUnauthorized} />}
    <PoliciesSection ov={ov} has={has} act={act} g={g} onUnauthorized={onUnauthorized} />
    <AcquisitionsSection ov={ov} live={live} label={label} has={has} act={act} g={g} onUnauthorized={onUnauthorized} />
    <GroupAcquisition detail={detail} acquisitions={ov.acquisitions} has={has} onUnauthorized={onUnauthorized} />
    <EquitySection ov={ov} accounts={accounts.filter((a) => a.account_type === 'equity' && a.is_active)} can={has('group.chart.manage')} act={act} g={g} onUnauthorized={onUnauthorized} ar={ar} />
  </div>;
}

type Act = (fn: () => Promise<unknown>) => Promise<void>;

function SourceSection({ ov, can, act, g, onUnauthorized }: { ov: Overview; can: boolean; act: Act; g: string; onUnauthorized: () => void }) {
  const { t } = useTranslation();
  const target = ov.ownership_source === 'legacy' ? 'interests' : 'legacy';
  return <div className="ga-section"><h3>{t('groupConsolidation.source.heading')}</h3><p className="ga-small">{t('groupConsolidation.source.help')}</p>
    <p><strong>{t('groupConsolidation.source.current')}:</strong> {t(`groupConsolidation.source.${ov.ownership_source}`)}</p>
    {ov.ownership_source === 'legacy' && <p className="ga-small">{t('groupConsolidation.source.legacyNote')}</p>}
    {can && <><button type="button" onClick={() => void act(() => groupApi(`/api/groups/${g}/ownership-source`, jsonInit('PUT', { ownership_source: target }), onUnauthorized))}>{t(target === 'interests' ? 'groupConsolidation.source.toInterests' : 'groupConsolidation.source.toLegacy')}</button>
      <p className="ga-small">{t('groupConsolidation.source.switchHint')}</p></>}
  </div>;
}

function InterestsSection({ ov, detail, live, label, has, act, g, onUnauthorized }: { ov: Overview; detail: Detail; live: Detail['companies']; label: (id: string) => string; has: (c: string) => boolean; act: Act; g: string; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [dlg, setDlg] = useState(false); const [asOf, setAsOf] = useState(''); const [rows, setRows] = useState<Holding[] | null>(null); const [m, setM] = useState<string | null>(null);
  const can = has('group.ownership.manage');
  const calc = async () => {
    if (!asOf) { setM(t('groupConsolidation.required', { field: t('groupConsolidation.effective.asOf') })); return; }
    try { setRows((await groupApi<{ holdings: Holding[] }>(`/api/groups/${g}/ownership-interests/effective?as_of=${asOf}`, undefined, onUnauthorized)).holdings); setM(null); } catch (e) { setRows(null); setM(err(e)); }
  };
  return <div className="ga-section"><h3>{t('groupConsolidation.interests.heading')}</h3><p className="ga-small">{t('groupConsolidation.interests.help')}</p>
    {can && <button type="button" className="pt-primary" onClick={() => setDlg(true)}>{t('groupConsolidation.interests.new')}</button>}
    {ov.interests.length === 0 ? <WorkspaceState>{t('groupConsolidation.interests.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr>
      <th>{t('groupConsolidation.interests.owner')}</th><th>{t('groupConsolidation.interests.investee')}</th><th>{t('groupConsolidation.interests.economic')}</th><th>{t('groupConsolidation.interests.voting')}</th><th>{t('groupConsolidation.from')}</th><th>{t('groupConsolidation.to')}</th><th>{t('groupConsolidation.interests.formation')}</th><th>{t('groupConsolidation.interests.classification')}</th><th>{t('groupConsolidation.actions')}</th></tr></thead><tbody>
      {ov.interests.map((i) => <tr key={i.id}><td data-label={t('groupConsolidation.interests.owner')}>{label(i.owner_group_company_id)}</td><td data-label={t('groupConsolidation.interests.investee')}>{label(i.investee_group_company_id)}</td>
        <td data-label={t('groupConsolidation.interests.economic')}><bdi dir="ltr">{i.economic_percentage}</bdi></td><td data-label={t('groupConsolidation.interests.voting')}><bdi dir="ltr">{i.voting_percentage}</bdi></td>
        <td data-label={t('groupConsolidation.from')}><bdi dir="ltr">{i.effective_from}</bdi></td><td data-label={t('groupConsolidation.to')}>{i.effective_to ? <bdi dir="ltr">{i.effective_to}</bdi> : t('groupConsolidation.open')}</td>
        <td data-label={t('groupConsolidation.interests.formation')}>{t(`groupConsolidation.interests.formationTypes.${i.formation_type}`)}</td>
        <td data-label={t('groupConsolidation.interests.classification')}>{t(`groupAccounting.classifications.${i.classification}`)}</td>
        <td data-label={t('groupConsolidation.actions')}>{can && !i.effective_to && <EndDate from={i.effective_from} label={t('groupConsolidation.interests.end')} onEnd={(d) => void act(() => groupApi(`/api/groups/${g}/ownership-interests/${i.id}`, jsonInit('PATCH', { version: i.version, effective_to: d }), onUnauthorized))} />}</td></tr>)}
    </tbody></table></div>}
    <h4>{t('groupConsolidation.effective.heading')}</h4><p className="ga-small">{t('groupConsolidation.effective.note')}</p>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <div className="ga-row"><Field label={t('groupConsolidation.effective.asOf')}>{(c) => <input {...c} type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />}</Field><button type="button" onClick={() => void calc()}>{t('groupConsolidation.effective.load')}</button></div>
    {rows && (rows.length === 0 ? <WorkspaceState>{t('groupConsolidation.effective.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr>
      <th>{t('groupConsolidation.company')}</th><th>{t('groupConsolidation.effective.economic')}</th><th>{t('groupConsolidation.effective.direct')}</th><th>{t('groupConsolidation.effective.indirect')}</th><th>{t('groupConsolidation.effective.voting')}</th><th>{t('groupConsolidation.effective.paths')}</th></tr></thead><tbody>
      {rows.map((r) => <tr key={r.group_company_id}><td data-label={t('groupConsolidation.company')}>{label(r.group_company_id)}</td>
        <td data-label={t('groupConsolidation.effective.economic')}><bdi dir="ltr">{r.economic_percentage}</bdi></td><td data-label={t('groupConsolidation.effective.direct')}><bdi dir="ltr">{r.direct_economic_percentage}</bdi></td>
        <td data-label={t('groupConsolidation.effective.indirect')}><bdi dir="ltr">{r.indirect_economic_percentage}</bdi></td><td data-label={t('groupConsolidation.effective.voting')}><bdi dir="ltr">{r.direct_voting_percentage}</bdi></td><td data-label={t('groupConsolidation.effective.paths')}>{r.paths}</td></tr>)}
    </tbody></table></div>)}
    {dlg && <InterestDialog detail={detail} live={live} label={label} onClose={() => setDlg(false)} onSave={async (b) => { await groupApi(`/api/groups/${g}/ownership-interests`, jsonInit('POST', b), onUnauthorized); setDlg(false); await act(async () => undefined); }} />}
  </div>;
}

function EndDate({ from, label, onEnd }: { from: string; label: string; onEnd: (d: string) => void }) {
  const { t } = useTranslation(); const [d, setD] = useState(''); const bad = d && d < from ? t('groupConsolidation.rangeOrder') : null;
  return <span className="rp-inline"><span className="ga-field"><input type="date" aria-label={label} min={from} value={d} aria-invalid={bad ? true : undefined} onChange={(e) => setD(e.target.value)} />{bad && <span className="ga-field-error" role="alert">{bad}</span>}</span>
    <button type="button" disabled={!d || !!bad} onClick={() => onEnd(d)}>{label}</button></span>;
}

function InterestDialog({ detail, live, label, onClose, onSave }: { detail: Detail; live: Detail['companies']; label: (id: string) => string; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [v, setV] = useState({ owner_group_company_id: '', investee_group_company_id: '', economic_percentage: '', voting_percentage: '', effective_from: '', effective_to: '', formation_type: 'internally_formed', classification: 'subsidiary', control_assessment_id: '', evidence_reference: '' });
  const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<FieldErrors>({});
  const set = (k: string, x: string) => setV((p) => ({ ...p, [k]: x }));
  const req = (k: string) => t('groupConsolidation.required', { field: k });
  const approved = detail.assessments.filter((a) => a.status === 'approved' && a.group_company_id === v.investee_group_company_id && a.conclusion === CONCLUSION_OF[v.classification]);
  const validate = (): FieldErrors => {
    const e: FieldErrors = {};
    if (!v.owner_group_company_id) e['owner'] = req(t('groupConsolidation.interests.owner'));
    if (!v.investee_group_company_id) e['investee'] = req(t('groupConsolidation.interests.investee'));
    if (v.owner_group_company_id && v.owner_group_company_id === v.investee_group_company_id) e['investee'] = t('groupAccounting.errors.GROUP_INVALID');
    if (!PCT.test(v.economic_percentage)) e['economic'] = t('groupConsolidation.pctInvalid'); else if (Number(v.economic_percentage) <= 0) e['economic'] = t('groupConsolidation.ecoPositive');
    if (!PCT.test(v.voting_percentage)) e['voting'] = t('groupConsolidation.pctInvalid');
    if (!v.effective_from) e['from'] = req(t('groupConsolidation.from'));
    if (v.effective_from && v.effective_to && v.effective_to < v.effective_from) e['to'] = t('groupConsolidation.rangeOrder');
    if (v.classification !== 'excluded' && !v.control_assessment_id) e['assessment'] = t('groupConsolidation.interests.assessmentRequired');
    if (!v.evidence_reference.trim()) e['evidence'] = req(t('groupConsolidation.evidence'));
    return e;
  };
  const submit = (ev: FormEvent) => {
    ev.preventDefault(); const form = ev.currentTarget as HTMLElement; const errs = validate(); setFe(errs);
    if (hasErrors(errs)) { setM(t('groupConsolidation.fixBelow')); focusFirstInvalid(form); return; }
    setM(null);
    onSave({ ...v, effective_to: v.effective_to || undefined, control_assessment_id: v.control_assessment_id || undefined }).catch((x) => setM(err(x)));
  };
  return <Dialog title={t('groupConsolidation.interests.new')} onClose={onClose} className="ga-dialog"><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <Field label={t('groupConsolidation.interests.owner')} error={fe['owner']}>{(c) => <select {...c} value={v.owner_group_company_id} onChange={(e) => set('owner_group_company_id', e.target.value)}><option value="">—</option>{live.map((x) => <option key={x.id} value={x.id}>{label(x.id)}</option>)}</select>}</Field>
    <Field label={t('groupConsolidation.interests.investee')} error={fe['investee']}>{(c) => <select {...c} value={v.investee_group_company_id} onChange={(e) => set('investee_group_company_id', e.target.value)}><option value="">—</option>{live.filter((x) => !x.is_parent).map((x) => <option key={x.id} value={x.id}>{label(x.id)}</option>)}</select>}</Field>
    <Field label={t('groupConsolidation.interests.economic')} error={fe['economic']}>{(c) => <input {...c} inputMode="decimal" dir="ltr" value={v.economic_percentage} onChange={(e) => set('economic_percentage', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.interests.voting')} error={fe['voting']}>{(c) => <input {...c} inputMode="decimal" dir="ltr" value={v.voting_percentage} onChange={(e) => set('voting_percentage', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.from')} error={fe['from']}>{(c) => <input {...c} type="date" value={v.effective_from} onChange={(e) => set('effective_from', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.to')} error={fe['to']}>{(c) => <input {...c} type="date" min={v.effective_from || undefined} value={v.effective_to} onChange={(e) => set('effective_to', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.interests.formation')} hint={UNSUPPORTED_FORMATIONS.includes(v.formation_type) ? t('groupConsolidation.interests.unsupportedHint') : undefined}>{(c) => <select {...c} value={v.formation_type} onChange={(e) => set('formation_type', e.target.value)}>{FORMATIONS.map((k) => <option key={k} value={k}>{t(`groupConsolidation.interests.formationTypes.${k}`)}</option>)}</select>}</Field>
    <Field label={t('groupConsolidation.interests.classification')} hint={t('groupConsolidation.interests.classificationHint')}>{(c) => <select {...c} value={v.classification} onChange={(e) => setV((p) => ({ ...p, classification: e.target.value, control_assessment_id: '' }))}>{CLASSIFICATIONS.map((k) => <option key={k} value={k}>{t(`groupAccounting.classifications.${k}`)}</option>)}</select>}</Field>
    <Field label={t('groupConsolidation.interests.assessment')} error={fe['assessment']} hint={t('groupConsolidation.interests.assessmentHint')}>{(c) => <select {...c} value={v.control_assessment_id} onChange={(e) => set('control_assessment_id', e.target.value)}><option value="">—</option>{approved.map((a) => <option key={a.id} value={a.id}>{`${t(`groupAccounting.conclusions.${a.conclusion}`)} · ${a.effective_from}`}</option>)}</select>}</Field>
    <Field label={t('groupConsolidation.evidence')} error={fe['evidence']}>{(c) => <input {...c} value={v.evidence_reference} maxLength={500} onChange={(e) => set('evidence_reference', e.target.value)} />}</Field>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupConsolidation.cancel')}</button><button type="submit" className="pt-primary">{t('groupConsolidation.save')}</button></div></form></Dialog>;
}

function PoliciesSection({ ov, has, act, g, onUnauthorized }: { ov: Overview; has: (c: string) => boolean; act: Act; g: string; onUnauthorized: () => void }) {
  const { t } = useTranslation();
  const [dlg, setDlg] = useState(false); const [approveOf, setApproveOf] = useState<Policy | null>(null); const [withdrawOf, setWithdrawOf] = useState<Policy | null>(null);
  const canDraft = has('group.manage'), canApprove = has('group.assessment.approve');
  return <div className="ga-section"><h3>{t('groupConsolidation.policies.heading')}</h3><p className="ga-small">{t('groupConsolidation.policies.help')}</p>
    {canDraft && <button type="button" className="pt-primary" onClick={() => setDlg(true)}>{t('groupConsolidation.policies.new')}</button>}
    {ov.policies.length === 0 ? <WorkspaceState>{t('groupConsolidation.policies.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr>
      <th>{t('groupConsolidation.policies.framework')}</th><th>{t('groupConsolidation.policies.versionNo')}</th><th>{t('groupConsolidation.from')}</th><th>{t('groupConsolidation.to')}</th><th>{t('groupConsolidation.status')}</th><th>{t('groupConsolidation.policies.hash')}</th><th>{t('groupConsolidation.actions')}</th></tr></thead><tbody>
      {ov.policies.map((p) => <tr key={p.id}><td data-label={t('groupConsolidation.policies.framework')}>{t(`groupConsolidation.policies.frameworks.${p.framework}`, { defaultValue: p.framework })}</td><td data-label={t('groupConsolidation.policies.versionNo')}>{p.version_no}</td>
        <td data-label={t('groupConsolidation.from')}><bdi dir="ltr">{p.effective_from}</bdi></td><td data-label={t('groupConsolidation.to')}>{p.effective_to ? <bdi dir="ltr">{p.effective_to}</bdi> : t('groupConsolidation.open')}</td>
        <td data-label={t('groupConsolidation.status')}><StatusBadge status={p.status === 'approved' ? 'open' : p.status === 'draft' ? 'draft' : 'closed'}>{t(`groupConsolidation.policies.status.${p.status}`)}</StatusBadge></td>
        <td data-label={t('groupConsolidation.policies.hash')}><bdi dir="ltr">{p.content_hash.slice(0, 12)}</bdi></td>
        <td data-label={t('groupConsolidation.actions')}>
          {p.status === 'draft' && canApprove && <button type="button" onClick={() => setApproveOf(p)}>{t('groupConsolidation.policies.approve')}</button>}
          {p.status === 'approved' && canApprove && !p.effective_to && <EndDate from={p.effective_from} label={t('groupConsolidation.policies.endDate')} onEnd={(d) => void act(() => groupApi(`/api/groups/${g}/policies/${p.id}/end`, jsonInit('POST', { version: p.version, effective_to: d }), onUnauthorized))} />}
          {((p.status === 'draft' && canDraft) || (p.status === 'approved' && canApprove)) && <button type="button" onClick={() => setWithdrawOf(p)}>{t('groupConsolidation.policies.withdraw')}</button>}</td></tr>)}
    </tbody></table></div>}
    {dlg && <PolicyDialog onClose={() => setDlg(false)} onSave={async (b) => { await groupApi(`/api/groups/${g}/policies`, jsonInit('POST', b), onUnauthorized); setDlg(false); await act(async () => undefined); }} />}
    {approveOf && <RefDialog title={t('groupConsolidation.policies.approveTitle')} label={t('groupConsolidation.policies.accountantRef')} hint={t('groupConsolidation.policies.accountantRefHint')} onClose={() => setApproveOf(null)}
      onSave={async (r) => { await groupApi(`/api/groups/${g}/policies/${approveOf.id}/approve`, jsonInit('POST', { version: approveOf.version, accountant_reference: r }), onUnauthorized); setApproveOf(null); await act(async () => undefined); }} />}
    {withdrawOf && <ReasonDialog title={t('groupConsolidation.policies.withdraw')} onClose={() => setWithdrawOf(null)} onSave={async (r) => { await groupApi(`/api/groups/${g}/policies/${withdrawOf.id}/withdraw`, jsonInit('POST', { version: withdrawOf.version, reason: r }), onUnauthorized); setWithdrawOf(null); await act(async () => undefined); }} />}
  </div>;
}

function RefDialog({ title, label, hint, onClose, onSave }: { title: string; label: string; hint: string; onClose: () => void; onSave: (v: string) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError(); const [r, setR] = useState(''); const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<FieldErrors>({});
  return <Dialog title={title} onClose={onClose} className="ga-dialog"><form className="pt-form" noValidate onSubmit={(e) => { e.preventDefault(); const form = e.currentTarget as HTMLElement; if (!r.trim()) { setFe({ ref: t('groupConsolidation.required', { field: label }) }); focusFirstInvalid(form); return; } setFe({}); onSave(r.trim()).catch((x) => setM(err(x))); }}>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <Field label={label} hint={hint} error={fe['ref']}>{(c) => <input {...c} value={r} maxLength={500} onChange={(e) => setR(e.target.value)} />}</Field>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupConsolidation.cancel')}</button><button type="submit" className="pt-primary">{t('groupConsolidation.save')}</button></div></form></Dialog>;
}

function PolicyDialog({ onClose, onSave }: { onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [framework, setFramework] = useState('IFRS'); const [from, setFrom] = useState(''); const [to, setTo] = useState(''); const [vals, setVals] = useState<Record<string, string>>({});
  const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<FieldErrors>({});
  const fields = POLICY_OPTIONS[framework]!;
  const submit = (ev: FormEvent) => {
    ev.preventDefault(); const form = ev.currentTarget as HTMLElement; const e: FieldErrors = {};
    if (!from) e['from'] = t('groupConsolidation.required', { field: t('groupConsolidation.from') });
    if (from && to && to < from) e['to'] = t('groupConsolidation.rangeOrder');
    for (const k of Object.keys(fields)) if (!vals[k]) e[k] = t('groupConsolidation.required', { field: t(`groupConsolidation.policies.fields.${k}`) });
    setFe(e);
    if (hasErrors(e)) { setM(t('groupConsolidation.fixBelow')); focusFirstInvalid(form); return; }
    setM(null);
    onSave({ framework, effective_from: from, effective_to: to || undefined, policy: { policy_schema: '2', ...Object.fromEntries(Object.keys(fields).map((k) => [k, vals[k]])) } }).catch((x) => {
      if (x instanceof GroupApiError && x.code === 'GROUP_POLICY_INVALID') {
        const issues = ((x.details as { issues?: Array<{ field: string; code: string }> } | undefined)?.issues ?? []);
        setFe(Object.fromEntries(issues.map((i) => [i.field, t(`groupConsolidation.policies.issue.${i.code}`)])));
      }
      setM(err(x));
    });
  };
  return <Dialog title={t('groupConsolidation.policies.new')} onClose={onClose} className="ga-dialog"><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <Field label={t('groupConsolidation.policies.framework')}>{(c) => <select {...c} value={framework} onChange={(e) => { setFramework(e.target.value); setVals({}); setFe({}); }}>{Object.keys(POLICY_OPTIONS).map((k) => <option key={k} value={k}>{t(`groupConsolidation.policies.frameworks.${k}`)}</option>)}</select>}</Field>
    <Field label={t('groupConsolidation.from')} error={fe['from']}>{(c) => <input {...c} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.to')} error={fe['to']}>{(c) => <input {...c} type="date" min={from || undefined} value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
    {Object.entries(fields).map(([k, options]) => <Field key={k} label={t(`groupConsolidation.policies.fields.${k}`)} error={fe[k]}>{(c) => options.length === 0 ? <input {...c} dir="ltr" placeholder="2027-01-01 / not_applied" value={vals[k] ?? ''} maxLength={10} onChange={(e) => setVals((p) => ({ ...p, [k]: e.target.value.trim() }))} /> : <select {...c} value={vals[k] ?? ''} onChange={(e) => setVals((p) => ({ ...p, [k]: e.target.value }))}><option value="">{t('groupConsolidation.policies.choose')}</option>{options.map((o) => <option key={o} value={o}>{t(`groupConsolidation.policies.values.${o}`)}</option>)}</select>}</Field>)}
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupConsolidation.cancel')}</button><button type="submit" className="pt-primary">{t('groupConsolidation.save')}</button></div></form></Dialog>;
}

function AcquisitionsSection({ ov, live, label, has, act, g, onUnauthorized }: { ov: Overview; live: Detail['companies']; label: (id: string) => string; has: (c: string) => boolean; act: Act; g: string; onUnauthorized: () => void }) {
  const { t } = useTranslation();
  const [dlg, setDlg] = useState(false); const [withdrawOf, setWithdrawOf] = useState<Acquisition | null>(null);
  const canCreate = has('group.ownership.manage'), canApprove = has('group.assessment.approve');
  return <div className="ga-section"><h3>{t('groupConsolidation.acquisitions.heading')}</h3><p className="ga-small">{t('groupConsolidation.acquisitions.help')}</p>
    {canCreate && <button type="button" className="pt-primary" onClick={() => setDlg(true)}>{t('groupConsolidation.acquisitions.new')}</button>}
    {ov.acquisitions.length === 0 ? <WorkspaceState>{t('groupConsolidation.acquisitions.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr>
      <th>{t('groupConsolidation.interests.investee')}</th><th>{t('groupConsolidation.acquisitions.date')}</th><th>{t('groupConsolidation.acquisitions.consideration')}</th><th>{t('groupConsolidation.acquisitions.equity')}</th><th>{t('groupConsolidation.evidence')}</th><th>{t('groupConsolidation.status')}</th><th>{t('groupConsolidation.actions')}</th></tr></thead><tbody>
      {ov.acquisitions.map((a) => <tr key={a.id}><td data-label={t('groupConsolidation.interests.investee')}>{label(a.investee_group_company_id)}</td><td data-label={t('groupConsolidation.acquisitions.date')}><bdi dir="ltr">{a.acquisition_date}</bdi></td>
        <td data-label={t('groupConsolidation.acquisitions.consideration')}><bdi dir="ltr">{a.consideration_transferred}</bdi></td><td data-label={t('groupConsolidation.acquisitions.equity')}><bdi dir="ltr">{a.acquired_equity_book_value}</bdi></td>
        <td data-label={t('groupConsolidation.evidence')}>{a.evidence_reference}</td><td data-label={t('groupConsolidation.status')}><StatusBadge status={a.status === 'approved' ? 'open' : a.status === 'draft' ? 'draft' : 'closed'}>{t(`groupConsolidation.policies.status.${a.status}`)}</StatusBadge></td>
        <td data-label={t('groupConsolidation.actions')}>
          {a.status === 'draft' && canApprove && <button type="button" onClick={() => void act(() => groupApi(`/api/groups/${g}/acquisitions/${a.id}/approve`, jsonInit('POST', { version: a.version }), onUnauthorized))}>{t('groupConsolidation.acquisitions.approve')}</button>}
          {((a.status === 'draft' && canCreate) || (a.status === 'approved' && canApprove)) && <button type="button" onClick={() => setWithdrawOf(a)}>{t('groupConsolidation.acquisitions.withdraw')}</button>}</td></tr>)}
    </tbody></table></div>}
    {dlg && <AcquisitionDialog live={live} label={label} onClose={() => setDlg(false)} onSave={async (b) => { await groupApi(`/api/groups/${g}/acquisitions`, jsonInit('POST', b), onUnauthorized); setDlg(false); await act(async () => undefined); }} />}
    {withdrawOf && <ReasonDialog title={t('groupConsolidation.acquisitions.withdraw')} onClose={() => setWithdrawOf(null)} onSave={async (r) => { await groupApi(`/api/groups/${g}/acquisitions/${withdrawOf.id}/withdraw`, jsonInit('POST', { version: withdrawOf.version, reason: r }), onUnauthorized); setWithdrawOf(null); await act(async () => undefined); }} />}
  </div>;
}

function AcquisitionDialog({ live, label, onClose, onSave }: { live: Detail['companies']; label: (id: string) => string; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [v, setV] = useState({ investee_group_company_id: '', acquisition_date: '', consideration_transferred: '', acquired_equity_book_value: '', evidence_reference: '', notes: '' });
  const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<FieldErrors>({});
  const set = (k: string, x: string) => setV((p) => ({ ...p, [k]: x }));
  const submit = (ev: FormEvent) => {
    ev.preventDefault(); const form = ev.currentTarget as HTMLElement; const e: FieldErrors = {};
    const req = (k: string) => t('groupConsolidation.required', { field: k });
    if (!v.investee_group_company_id) e['investee'] = req(t('groupConsolidation.interests.investee'));
    if (!v.acquisition_date) e['date'] = req(t('groupConsolidation.acquisitions.date'));
    if (!MONEY.test(v.consideration_transferred) || v.consideration_transferred.startsWith('-')) e['consideration'] = t('groupConsolidation.amountInvalid');
    if (!MONEY.test(v.acquired_equity_book_value)) e['equity'] = t('groupConsolidation.amountInvalid');
    if (!v.evidence_reference.trim()) e['evidence'] = req(t('groupConsolidation.evidence'));
    setFe(e);
    if (hasErrors(e)) { setM(t('groupConsolidation.fixBelow')); focusFirstInvalid(form); return; }
    setM(null);
    onSave({ ...v, notes: v.notes.trim() || undefined }).catch((x) => setM(err(x)));
  };
  return <Dialog title={t('groupConsolidation.acquisitions.new')} onClose={onClose} className="ga-dialog"><form className="pt-form" onSubmit={submit} noValidate>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <Field label={t('groupConsolidation.interests.investee')} error={fe['investee']}>{(c) => <select {...c} value={v.investee_group_company_id} onChange={(e) => set('investee_group_company_id', e.target.value)}><option value="">—</option>{live.filter((x) => !x.is_parent).map((x) => <option key={x.id} value={x.id}>{label(x.id)}</option>)}</select>}</Field>
    <Field label={t('groupConsolidation.acquisitions.date')} error={fe['date']}>{(c) => <input {...c} type="date" value={v.acquisition_date} onChange={(e) => set('acquisition_date', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.acquisitions.consideration')} error={fe['consideration']}>{(c) => <input {...c} inputMode="decimal" dir="ltr" value={v.consideration_transferred} onChange={(e) => set('consideration_transferred', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.acquisitions.equity')} error={fe['equity']}>{(c) => <input {...c} inputMode="decimal" dir="ltr" value={v.acquired_equity_book_value} onChange={(e) => set('acquired_equity_book_value', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.evidence')} error={fe['evidence']}>{(c) => <input {...c} value={v.evidence_reference} maxLength={500} onChange={(e) => set('evidence_reference', e.target.value)} />}</Field>
    <Field label={t('groupConsolidation.acquisitions.notes')}>{(c) => <textarea {...c} value={v.notes} maxLength={2000} onChange={(e) => set('notes', e.target.value)} />}</Field>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupConsolidation.cancel')}</button><button type="submit" className="pt-primary">{t('groupConsolidation.save')}</button></div></form></Dialog>;
}

function EquitySection({ ov, accounts, can, act, g, onUnauthorized, ar }: { ov: Overview; accounts: GroupAccount[]; can: boolean; act: Act; g: string; onUnauthorized: () => void; ar: boolean }) {
  const { t } = useTranslation();
  const current = new Map(ov.equity_components.map((e) => [e.group_account_id, e.component]));
  return <div className="ga-section"><h3>{t('groupConsolidation.equity.heading')}</h3><p className="ga-small">{t('groupConsolidation.equity.help')}</p>
    {accounts.length === 0 ? <WorkspaceState>{t('groupConsolidation.equity.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupConsolidation.equity.account')}</th><th>{t('groupConsolidation.equity.component')}</th></tr></thead><tbody>
      {accounts.map((a) => <tr key={a.id}><td data-label={t('groupConsolidation.equity.account')}><bdi dir="ltr">{a.code}</bdi> {ar ? a.name_ar : a.name_en}</td>
        <td data-label={t('groupConsolidation.equity.component')}>{can ? <select aria-label={`${a.code} ${t('groupConsolidation.equity.component')}`} value={current.get(a.id) ?? ''}
          onChange={(e) => void act(() => groupApi(`/api/groups/${g}/accounts/${a.id}/equity-component`, jsonInit('PUT', { component: e.target.value || null }), onUnauthorized))}>
          <option value="">{t('groupConsolidation.equity.unclassified')}</option>{COMPONENTS.map((k) => <option key={k} value={k}>{t(`groupConsolidation.equity.components.${k}`)}</option>)}</select>
          : current.get(a.id) ? t(`groupConsolidation.equity.components.${current.get(a.id)}`) : t('groupConsolidation.equity.unclassified')}</td></tr>)}
    </tbody></table></div>}
  </div>;
}
