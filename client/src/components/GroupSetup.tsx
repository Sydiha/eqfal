import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WorkspaceState } from './SharedUI';
import { Detail, GroupAccount, groupApi, jsonInit } from './groupApi';
import { useGroupError } from './GroupAccounting';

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
  const [v, setV] = useState({ code: '', name_en: '', name_ar: '', account_type: 'asset', statement_category: 'current_asset' });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!v.code.trim() || !v.name_en.trim() || !v.name_ar.trim()) { setM(t('groupAccounting.errors.GROUP_INVALID')); return; }
    try { await groupApi(`/api/groups/${groupId}/accounts`, jsonInit('POST', { ...v, code: v.code.trim(), name_en: v.name_en.trim(), name_ar: v.name_ar.trim() }), onUnauthorized); setV({ ...v, code: '', name_en: '', name_ar: '' }); setM(null); await reload(); } catch (x) { setM(err(x)); }
  };
  const toggle = async (a: GroupAccount) => { try { await groupApi(`/api/groups/${groupId}/accounts/${a.id}`, jsonInit('PATCH', { version: a.version, is_active: !a.is_active }), onUnauthorized); await reload(); } catch (x) { setM(err(x)); } };
  return <div><h3>{t('groupAccounting.chart')}</h3><p className="ga-small">{t('groupAccounting.chartHelp')}</p>
    {canManage && <form className="pt-form ga-row" onSubmit={(e) => void submit(e)} noValidate>
      <label>{t('groupAccounting.code')}<input dir="ltr" value={v.code} maxLength={50} onChange={(e) => setV({ ...v, code: e.target.value })} /></label>
      <label>{t('groupAccounting.nameEn')}<input value={v.name_en} maxLength={200} onChange={(e) => setV({ ...v, name_en: e.target.value })} /></label>
      <label>{t('groupAccounting.nameAr')}<input dir="rtl" value={v.name_ar} maxLength={200} onChange={(e) => setV({ ...v, name_ar: e.target.value })} /></label>
      <label>{t('groupAccounting.accountType')}<select value={v.account_type} onChange={(e) => setV({ ...v, account_type: e.target.value, statement_category: CATS[e.target.value]![0]! })}>{TYPES.map((k) => <option key={k} value={k}>{t(`groupAccounting.accountTypes.${k}`)}</option>)}</select></label>
      <label>{t('groupAccounting.statementCategory')}<select value={v.statement_category} onChange={(e) => setV({ ...v, statement_category: e.target.value })}>{CATS[v.account_type]!.map((k) => <option key={k} value={k}>{t(`groupAccounting.categories.${k}`)}</option>)}</select></label>
      <button type="submit" className="pt-primary">{t('groupAccounting.newAccount')}</button></form>}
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
  const [gc, setGc] = useState(''); const [rows, setRows] = useState<MapRow[]>([]);
  const companies = detail.companies.filter((c) => c.is_active && c.accessible);
  const load = useCallback(async (id: string) => { if (!id) { setRows([]); return; } try { setRows((await groupApi<{ accounts: MapRow[] }>(`/api/groups/${groupId}/companies/${id}/mappings`, undefined, onUnauthorized)).accounts); setM(null); } catch (e) { setM(err(e)); } }, [groupId, onUnauthorized, err, setM]);
  useEffect(() => { void load(gc); }, [gc, load]);
  const change = async (r: MapRow, value: string) => {
    try { await groupApi(`/api/groups/${groupId}/companies/${gc}/mappings`, { ...jsonInit('PUT', { company_account_id: r.id, group_account_id: value || null }) }, onUnauthorized); await load(gc); } catch (e) { setM(err(e)); }
  };
  return <div><h3>{t('groupAccounting.mapping')}</h3><p className="ga-small">{t('groupAccounting.mappingHelp')}</p>
    <label>{t('groupAccounting.company')}<select value={gc} onChange={(e) => setGc(e.target.value)}><option value="">{t('groupAccounting.chooseCompany')}</option>{companies.map((c) => <option key={c.id} value={c.id}>{ar && c.name_ar ? c.name_ar : c.name}</option>)}</select></label>
    {rows.length > 0 && <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAccounting.companyAccount')}</th><th>{t('groupAccounting.accountType')}</th><th>{t('groupAccounting.statementCategory')}</th><th>{t('groupAccounting.groupAccount')}</th></tr></thead><tbody>
      {rows.map((r) => { const options = accounts.filter((a) => a.is_active && a.account_type === r.account_type && a.statement_category === r.statement_category);
        return <tr key={r.id}><td data-label={t('groupAccounting.companyAccount')}><bdi dir="ltr">{r.code}</bdi> {ar && r.name_ar ? r.name_ar : r.name}{r.has_activity && !r.group_account_id ? <strong> ⚠ {t('groupAccounting.hasActivity')}</strong> : null}</td>
          <td data-label={t('groupAccounting.accountType')}>{t(`groupAccounting.accountTypes.${r.account_type}`)}</td><td data-label={t('groupAccounting.statementCategory')}>{t(`groupAccounting.categories.${r.statement_category}`)}</td>
          <td data-label={t('groupAccounting.groupAccount')}>{r.statement_category === 'unmapped' ? <span>{t('groupAccounting.categories.unmapped')}</span> :
            <select aria-label={t('groupAccounting.groupAccount')} value={r.group_account_id ?? ''} onChange={(e) => void change(r, e.target.value)}><option value="">{t('groupAccounting.notMapped')}</option>{options.map((a) => <option key={a.id} value={a.id}>{a.code} — {ar ? a.name_ar : a.name_en}</option>)}</select>}</td></tr>; })}
    </tbody></table></div>}</div>;
}
