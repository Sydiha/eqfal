import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WorkspaceState } from './SharedUI';
import { Detail, GroupAccount, groupApi, jsonInit } from './groupApi';
import { useGroupError } from './GroupAccounting';
import { Field, FieldErrors, focusFirstInvalid, hasErrors } from './GroupFields';

const TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'];
const CATS: Record<string, string[]> = {
  asset: ['current_asset', 'non_current_asset'], liability: ['current_liability', 'non_current_liability'], equity: ['equity'],
  revenue: ['revenue', 'finance_income', 'other_income'], expense: ['cost_of_sales', 'operating_expense', 'finance_expense', 'other_expense'],
};

export function GroupSetup({ mode, detail, has, onUnauthorized }: { mode: 'chart' | 'mapping'; detail: Detail; has: (c: string) => boolean; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const err = useGroupError();
  const ar = i18n.language.startsWith('ar');
  const g = detail.group.id;
  const [accounts, setAccounts] = useState<GroupAccount[]>([]); const [loading, setLoading] = useState(true); const [m, setM] = useState<string | null>(null);
  const load = useCallback(async () => { try { setAccounts(await groupApi<GroupAccount[]>(`/api/groups/${g}/accounts`, undefined, onUnauthorized)); setM(null); } catch (e) { setM(err(e)); } finally { setLoading(false); } }, [g, onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  if (loading) return <WorkspaceState>{t('groupAccounting.loading')}</WorkspaceState>;
  return <div>{m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    {mode === 'chart' ? <Chart groupId={g} accounts={accounts} canManage={has('group.chart.manage')} reload={load} setM={setM} ar={ar} onUnauthorized={onUnauthorized} />
      : <Mapping groupId={g} accounts={accounts} detail={detail} setM={setM} ar={ar} onUnauthorized={onUnauthorized} />}</div>;
}

function Chart({ groupId, accounts, canManage, reload, setM, ar, onUnauthorized }: { groupId: string; accounts: GroupAccount[]; canManage: boolean; reload: () => Promise<void>; setM: (s: string | null) => void; ar: boolean; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [v, setV] = useState({ code: '', name_en: '', name_ar: '', account_type: 'asset', statement_category: 'current_asset' }); const [fe, setFe] = useState<FieldErrors>({});
  const submit = async (e: FormEvent) => {
    e.preventDefault(); const form = e.currentTarget as HTMLElement; const errs: FieldErrors = {};
    if (!v.code.trim()) errs['code'] = t('groupAccounting.val.required', { field: t('groupAccounting.code') });
    else if (accounts.some((a) => a.code.toLowerCase() === v.code.trim().toLowerCase())) errs['code'] = t('groupAccounting.val.codeExists');
    if (!v.name_en.trim()) errs['name_en'] = t('groupAccounting.val.required', { field: t('groupAccounting.nameEn') });
    if (!v.name_ar.trim()) errs['name_ar'] = t('groupAccounting.val.required', { field: t('groupAccounting.nameAr') });
    setFe(errs); if (hasErrors(errs)) { setM(t('groupAccounting.val.fixBelow')); focusFirstInvalid(form); return; }
    try { await groupApi(`/api/groups/${groupId}/accounts`, jsonInit('POST', { ...v, code: v.code.trim(), name_en: v.name_en.trim(), name_ar: v.name_ar.trim() }), onUnauthorized); setV({ ...v, code: '', name_en: '', name_ar: '' }); setM(null); await reload(); } catch (x) { setM(err(x)); }
  };
  const toggle = async (a: GroupAccount) => { try { await groupApi(`/api/groups/${groupId}/accounts/${a.id}`, jsonInit('PATCH', { version: a.version, is_active: !a.is_active }), onUnauthorized); await reload(); } catch (x) { setM(err(x)); } };
  return <div><h3>{t('groupAccounting.chart')}</h3><p className="ga-small">{t('groupAccounting.chartHelp')}</p>
    {canManage && <form className="pt-form ga-card-form" onSubmit={(e) => void submit(e)} noValidate><div className="ga-row">
      <Field label={t('groupAccounting.code')} error={fe['code']}>{(c) => <input {...c} dir="ltr" value={v.code} maxLength={50} onChange={(e) => setV({ ...v, code: e.target.value })} />}</Field>
      <Field label={t('groupAccounting.nameEn')} error={fe['name_en']}>{(c) => <input {...c} value={v.name_en} maxLength={200} onChange={(e) => setV({ ...v, name_en: e.target.value })} />}</Field>
      <Field label={t('groupAccounting.nameAr')} error={fe['name_ar']}>{(c) => <input {...c} dir="rtl" value={v.name_ar} maxLength={200} onChange={(e) => setV({ ...v, name_ar: e.target.value })} />}</Field>
      <Field label={t('groupAccounting.accountType')}>{(c) => <select {...c} value={v.account_type} onChange={(e) => setV({ ...v, account_type: e.target.value, statement_category: CATS[e.target.value]![0]! })}>{TYPES.map((k) => <option key={k} value={k}>{t(`groupAccounting.accountTypes.${k}`)}</option>)}</select>}</Field>
      <Field label={t('groupAccounting.statementCategory')}>{(c) => <select {...c} value={v.statement_category} onChange={(e) => setV({ ...v, statement_category: e.target.value })}>{CATS[v.account_type]!.map((k) => <option key={k} value={k}>{t(`groupAccounting.categories.${k}`)}</option>)}</select>}</Field></div>
      <div className="pt-actions"><button type="submit" className="pt-primary">{t('groupAccounting.newAccount')}</button></div></form>}
    {accounts.length === 0 ? <WorkspaceState>{t('groupAccounting.none')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.code')}</th><th>{t('groupAccounting.nameEn')}</th><th>{t('groupAccounting.nameAr')}</th><th>{t('groupAccounting.accountType')}</th><th>{t('groupAccounting.statementCategory')}</th><th>{t('groupAccounting.status')}</th><th>{t('groupAccounting.actions')}</th></tr></thead><tbody>
      {accounts.map((a) => <tr key={a.id}><td data-label={t('groupAccounting.code')}><bdi dir="ltr">{a.code}</bdi></td><td data-label={t('groupAccounting.nameEn')}>{a.name_en}</td><td data-label={t('groupAccounting.nameAr')} dir="rtl">{a.name_ar}</td>
        <td data-label={t('groupAccounting.accountType')}>{t(`groupAccounting.accountTypes.${a.account_type}`)}</td><td data-label={t('groupAccounting.statementCategory')}>{t(`groupAccounting.categories.${a.statement_category}`)}</td>
        <td data-label={t('groupAccounting.status')}>{a.is_active ? t('groupAccounting.active') : t('groupAccounting.inactive')}</td>
        <td data-label={t('groupAccounting.actions')}>{canManage && <button type="button" onClick={() => void toggle(a)}>{a.is_active ? t('groupAccounting.deactivate') : t('groupAccounting.activate')}</button>}</td></tr>)}
    </tbody></table></div>}
    <span hidden>{String(ar)}</span></div>;
}

type MapRow = { id: string; code: string; name: string; name_ar: string | null; account_type: string; statement_category: string; group_account_id: string | null; has_activity: boolean };
function Mapping({ groupId, accounts, detail, setM, ar, onUnauthorized }: { groupId: string; accounts: GroupAccount[]; detail: Detail; setM: (s: string | null) => void; ar: boolean; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const err = useGroupError();
  const [gc, setGc] = useState(''); const [rows, setRows] = useState<MapRow[]>([]); const [onlyOpen, setOnlyOpen] = useState(false);
  const companies = detail.companies.filter((c) => c.is_active && c.accessible);
  const load = useCallback(async (id: string) => { if (!id) { setRows([]); return; } try { setRows((await groupApi<{ accounts: MapRow[] }>(`/api/groups/${groupId}/companies/${id}/mappings`, undefined, onUnauthorized)).accounts); setM(null); } catch (e) { setM(err(e)); } }, [groupId, onUnauthorized, err, setM]);
  useEffect(() => { void load(gc); }, [gc, load]);
  const change = async (r: MapRow, value: string) => {
    try { await groupApi(`/api/groups/${groupId}/companies/${gc}/mappings`, { ...jsonInit('PUT', { company_account_id: r.id, group_account_id: value || null }) }, onUnauthorized); await load(gc); } catch (e) { setM(err(e)); }
  };
  // Three distinct states. Unclassified accounts (no statement category in the company chart) cannot be mapped at all; the server blocks runs on them (UNCLASSIFIED_ACCOUNT).
  const unclassified = rows.filter((r) => r.statement_category === 'unmapped');
  const classifiedUnmapped = rows.filter((r) => r.statement_category !== 'unmapped' && !r.group_account_id);
  const unresolved = [...unclassified, ...classifiedUnmapped];
  const unclassifiedActive = unclassified.filter((r) => r.has_activity).length;
  const unmappedActive = classifiedUnmapped.filter((r) => r.has_activity).length;
  const mapped = rows.filter((r) => !!r.group_account_id).length;
  const shown = onlyOpen ? unresolved : rows;
  return <div className="ga-section"><h3>{t('groupAccounting.mapping')}</h3><p className="ga-small">{t('groupAccounting.mappingHelp')}</p>
    <div className="ga-row"><Field label={t('groupAccounting.company')}>{(c) => <select {...c} value={gc} onChange={(e) => setGc(e.target.value)}><option value="">{t('groupAccounting.chooseCompany')}</option>{companies.map((x) => <option key={x.id} value={x.id}>{ar && x.name_ar ? x.name_ar : x.name}</option>)}</select>}</Field></div>
    {gc && rows.length > 0 && <>
      <div className="ga-summary" aria-label={t('groupAccounting.val.mappingProgress')}>
        <div className="ga-stat"><strong>{rows.length}</strong><span>{t('groupAccounting.val.accountsTotal')}</span></div>
        <div className="ga-stat is-ok"><strong>{mapped}</strong><span>{t('groupAccounting.val.accountsMapped')}</span></div>
        <div className={`ga-stat${unmappedActive ? ' is-warn' : classifiedUnmapped.length ? ' is-note' : ' is-ok'}`}><strong>{classifiedUnmapped.length}</strong><span>{t('groupAccounting.val.classifiedUnmapped')}</span></div>
        <div className={`ga-stat${unclassifiedActive ? ' is-warn' : unclassified.length ? ' is-note' : ' is-ok'}`}><strong>{unclassified.length}</strong><span>{t('groupAccounting.val.unclassified')}</span></div></div>
      {unclassifiedActive > 0 && <div className="ga-form-error" role="alert">{t('groupAccounting.val.unclassifiedActiveNote', { count: unclassifiedActive })}</div>}
      {unmappedActive > 0 && <div className="ga-form-error" role="alert">{t('groupAccounting.val.blockingNote', { count: unmappedActive })}</div>}
      {unclassifiedActive === 0 && unmappedActive === 0 && <WorkspaceState>{unresolved.length > 0 ? t('groupAccounting.val.noActivityPending', { count: unresolved.length }) : t('groupAccounting.val.allMapped')}</WorkspaceState>}
      <p className="ga-small">{t('groupAccounting.val.serverAuthority')}</p>
      <label className="ga-toggle"><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />{t('groupAccounting.val.onlyUnresolved')}</label></>}
    {rows.length > 0 && <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.companyAccount')}</th><th>{t('groupAccounting.accountType')}</th><th>{t('groupAccounting.statementCategory')}</th><th>{t('groupAccounting.groupAccount')}</th></tr></thead><tbody>
      {shown.map((r) => { const options = accounts.filter((a) => a.is_active && a.account_type === r.account_type && a.statement_category === r.statement_category);
        return <tr key={r.id} className={r.statement_category === 'unmapped' ? 'is-unclassified' : !r.group_account_id ? 'is-unmapped' : undefined}><td data-label={t('groupAccounting.companyAccount')}><bdi dir="ltr">{r.code}</bdi> {ar && r.name_ar ? r.name_ar : r.name}{r.has_activity && !r.group_account_id ? <strong> ⚠ {t('groupAccounting.hasActivity')}</strong> : null}</td>
          <td data-label={t('groupAccounting.accountType')}>{t(`groupAccounting.accountTypes.${r.account_type}`)}</td><td data-label={t('groupAccounting.statementCategory')}>{t(`groupAccounting.categories.${r.statement_category}`)}</td>
          <td data-label={t('groupAccounting.groupAccount')}>{r.statement_category === 'unmapped' ? <span>{t('groupAccounting.categories.unmapped')} — {t('groupAccounting.val.classifyFirst')}</span> :
            <select aria-label={t('groupAccounting.groupAccount')} value={r.group_account_id ?? ''} onChange={(e) => void change(r, e.target.value)}><option value="">{t('groupAccounting.notMapped')}</option>{options.map((a) => <option key={a.id} value={a.id}>{a.code} — {ar ? a.name_ar : a.name_en}</option>)}</select>}</td></tr>; })}
    </tbody></table></div>}</div>;
}
