import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDisplayDate } from '../date-format';
import { PeriodForm, PeriodStatusForm, ReasonConfirmForm, VersionForm, VersionRow } from './HistoricalForms';
import { HistoricalVersion, Provenance } from './HistoricalVersion';
import { COMPLETENESS, RECONSTRUCTION, STATE, STATEMENT_TYPES, createCall, errorMessage, lookup } from './historicalLabels';
import './HistoricalRecords.css';
import { IndependentScopeNote } from './IndependentScopeNote';

interface Period { id: string; label: string; period_start: string; period_end: string; completeness: string; reconstruction_status: string; status_reason: string; version_count?: number }
type Dialog = null | 'create' | 'status' | 'reopen' | 'official' | 'internal';

// C5-P4: historical financial records. Records only: nothing here reads or writes journals, fiscal years, closes or tax. The server enforces every
// capability and rule; this screen only hides what the user cannot do and explains the rest.
export function HistoricalRecords({ canManage, canApprove, onUnauthorized }: { canManage: boolean; canApprove: boolean; onUnauthorized: () => void }) {
  const { t } = useTranslation();
  const { i18n } = useTranslation();
  const ar = i18n.language === 'ar';
  const tx = (a: string, e: string) => (ar ? a : e);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const call = useMemo(() => createCall(unauthorized), []);

  const [periods, setPeriods] = useState<Period[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [periodId, setPeriodId] = useState<string | null>(null);
  const [versionId, setVersionId] = useState<string | null>(null);
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [dialog, setDialog] = useState<Dialog>(null);

  const loadPeriods = useCallback(async () => {
    setLoading(true); setLoadFailed(false);
    try { setPeriods(((await call('/api/historical/periods')).periods as Period[]) ?? []); } catch (failure) { if ((failure as Error).message !== 'unauthorized') setLoadFailed(true); } finally { setLoading(false); }
  }, [call]);
  const loadVersions = useCallback(async (id: string) => {
    try { setVersions(((await call(`/api/historical/periods/${id}`)).versions as VersionRow[]) ?? []); }
    catch (failure) { if ((failure as Error).message !== 'unauthorized') { setVersions([]); setError(errorMessage(failure, ar)); } }
  }, [call, ar]);
  useEffect(() => { void loadPeriods(); }, [loadPeriods]);
  useEffect(() => { if (periodId) void loadVersions(periodId); else setVersions([]); }, [periodId, loadVersions]);

  const period = periods.find((p) => p.id === periodId) ?? null;
  const date = (value: string) => formatDisplayDate(value, i18n.language);
  const badge = (group: Record<string, { ar: string; en: string }>, key: string) => <span className={`hr-badge is-${key}`}>{lookup(group, key, ar)}</span>;
  const afterChange = () => { setDialog(null); void loadPeriods(); if (periodId) void loadVersions(periodId); };
  const completed = period?.reconstruction_status === 'completed';

  const periodTable = <div className="hr-table"><table><thead><tr><th>{t('historicalRecords.period')}</th><th>{t('historicalRecords.from')}</th><th>{t('historicalRecords.to')}</th><th>{t('historicalRecords.completeness')}</th>
    <th>{t('historicalRecords.reconstruction')}</th><th className="hr-num">{t('historicalRecords.versions')}</th><th /></tr></thead>
    <tbody>{periods.map((p) => <tr key={p.id}><td><bdi dir="auto">{p.label}</bdi></td><td><bdi dir="ltr">{date(p.period_start)}</bdi></td><td><bdi dir="ltr">{date(p.period_end)}</bdi></td>
      <td>{badge(COMPLETENESS, p.completeness)}</td><td>{badge(RECONSTRUCTION, p.reconstruction_status)}</td><td className="hr-num">{p.version_count ?? 0}</td>
      <td className="hr-row-actions"><button type="button" className="hr-ghost" onClick={() => { setPeriodId(p.id); setVersionId(null); setError(null); }}>{t('historicalRecords.open')}</button></td></tr>)}</tbody></table></div>;

  const byStatement = Object.keys(STATEMENT_TYPES).map((key) => ({ key, rows: versions.filter((v) => v.statement_type === key) })).filter((g) => g.rows.length > 0);

  return <section className="panel historical-records" aria-labelledby="hr-title" dir={ar ? 'rtl' : 'ltr'}>
    <header className="hr-header"><h2 id="hr-title">{t('historicalRecords.historicalFinancialRecords')}</h2>
      <p>{t('historicalRecords.recordsOfStatementsForEarlier')}</p></header>
    <IndependentScopeNote page="historicalRecords" />
    {error && <div className="hr-error" role="alert">{error}</div>}

    {versionId && period ? <HistoricalVersion key={versionId} versionId={versionId} siblings={versions} reconstructionCompleted={completed} call={call} ar={ar} tx={tx} language={i18n.language}
      canManage={canManage} canApprove={canApprove} onBack={() => setVersionId(null)} onOpen={setVersionId} onChanged={() => { void loadPeriods(); void loadVersions(period.id); }} />
    : period ? <section className="hr-card" aria-labelledby="hr-period-title">
      <div className="hr-card__head"><div><button type="button" className="hr-ghost" onClick={() => { setPeriodId(null); setError(null); }}>{t('historicalRecords.allPeriods')}</button><h3 id="hr-period-title"><bdi dir="auto">{period.label}</bdi></h3></div>
        <div className="hr-badges">{badge(COMPLETENESS, period.completeness)}{badge(RECONSTRUCTION, period.reconstruction_status)}</div></div>
      <dl className="hr-facts"><div><dt>{t('historicalRecords.dates')}</dt><dd><bdi dir="ltr">{date(period.period_start)} → {date(period.period_end)}</bdi></dd></div>
        <div><dt>{t('historicalRecords.lastStatusReason')}</dt><dd><bdi dir="auto">{period.status_reason}</bdi></dd></div></dl>
      <div className="hr-actions">
        {canManage && <button type="button" className="hr-ghost" onClick={() => setDialog('status')}>{t('historicalRecords.updateStatus')}</button>}
        {canApprove && completed && <button type="button" className="hr-dark" onClick={() => setDialog('reopen')}>{t('historicalRecords.reopenReconstruction')}</button>}
        {canManage && <button type="button" className="hr-primary" onClick={() => setDialog('official')}>{t('historicalRecords.recordOfficialSubmission')}</button>}
        {canManage && <button type="button" className="hr-primary" disabled={completed} title={completed ? t('historicalRecords.reconstructionIsCompletedReopenIt') : undefined}
          onClick={() => setDialog('internal')}>{t('historicalRecords.newInternalReconstruction')}</button>}
      </div>
      {byStatement.length === 0 ? <p className="hr-state">{t('historicalRecords.noVersionsForThisPeriod')}</p> : byStatement.map(({ key, rows }) =>
        <section key={key} className="hr-section" aria-label={lookup(STATEMENT_TYPES, key, ar)}><h4>{lookup(STATEMENT_TYPES, key, ar)}</h4>
          <div className="hr-table"><table><thead><tr><th>{t('historicalRecords.version')}</th><th>{t('historicalRecords.type')}</th><th>{t('historicalRecords.state')}</th><th>{t('historicalRecords.currency')}</th><th /></tr></thead>
            <tbody>{rows.map((v) => <tr key={v.id}><td>v{v.version_no}</td><td><Provenance provenance={v.provenance} ar={ar} /></td><td>{lookup(STATE, v.state, ar)}</td><td><bdi dir="ltr">{v.functional_currency}</bdi></td>
              <td className="hr-row-actions"><button type="button" className="hr-ghost" onClick={() => setVersionId(v.id)}>{t('historicalRecords.open')}</button></td></tr>)}</tbody></table></div></section>)}
    </section>
    : <section className="hr-card" aria-labelledby="hr-list-title">
      <div className="hr-card__head"><h3 id="hr-list-title">{t('historicalRecords.historicalPeriods')}</h3>
        {canManage && <button type="button" className="hr-primary" onClick={() => setDialog('create')}>{t('historicalRecords.newPeriod')}</button>}</div>
      {loading ? <p role="status" className="hr-state">{t('historicalRecords.loading')}</p>
        : loadFailed ? <div className="hr-error" role="alert">{t('historicalRecords.thePeriodsCouldNotBe')} <button type="button" className="hr-ghost" onClick={() => void loadPeriods()}>{t('historicalRecords.retry')}</button></div>
        : periods.length === 0 ? <p className="hr-state">{t('historicalRecords.noHistoricalPeriodsYet')}</p> : periodTable}
    </section>}

    {dialog === 'create' && <PeriodForm call={call} ar={ar} tx={tx} onClose={() => setDialog(null)} onDone={afterChange} />}
    {dialog === 'status' && period && <PeriodStatusForm call={call} ar={ar} tx={tx} period={period} onClose={() => setDialog(null)} onDone={afterChange} />}
    {dialog === 'reopen' && period && <ReasonConfirmForm title={t('historicalRecords.reopenReconstruction')} url={`/api/historical/periods/${period.id}/reopen-reconstruction`} call={call} ar={ar} tx={tx} danger
      reasonLabel={t('historicalRecords.reasonForReopeningRequired')} onClose={() => setDialog(null)} onDone={afterChange}
      confirmText={t('historicalRecords.iConfirmReopeningReconstructionFor')} submitLabel={t('historicalRecords.reopen')} />}
    {(dialog === 'official' || dialog === 'internal') && period && <VersionForm mode={dialog} periodId={period.id} basisChoices={versions} call={call} ar={ar} tx={tx} onClose={() => setDialog(null)}
      onDone={(id) => { setDialog(null); void loadPeriods(); void loadVersions(period.id); setVersionId(id); }} />}
  </section>;
}
