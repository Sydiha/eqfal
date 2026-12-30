import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCompany } from '../context/CompanyContext';
import { formatDisplayDate, formatDisplayDateTime } from '../date-format';
import { formatMoney } from '../money-format';
import { auditPackageExport, generalLedgerExport, generatedStamp, statementExport, sumDecimals, trialBalanceExport, type AuditBlock, type StatementKind } from '../export/reportExport';
import { localizeJournalDescription } from '../labels/generatedText';
import { localizedAccountName } from './accounting-contracts';
import type { ExportCell } from '../export/xlsx-builder';
import { ExportButtons } from './ExportButtons';
import { StatusBadge, WorkspaceState } from './SharedUI';
import './ExternalAudit.css';
import { DateInput } from './DateInput';

type Year = { id: string; name: string; start_date: string; end_date: string; status: string; expires_at: string | null };
type Section = { key: string; source: string; status: 'available' | 'unavailable'; completeness: 'complete' | 'incomplete' | 'unknown'; detail_level: 'full' | 'summary'; data: any; reason_code?: string };
type Check = { key: string; ok: boolean | null; expected: string | null; actual: string | null };
type Pkg = { meta: { company: { name: string; name_ar: string | null }; fiscal_year: Year; reporting_period: { start_date: string; end_date: string }; generated_at: string; package_state: string; fiscal_year_closed: boolean; drift: boolean;
  fingerprint: { version: number | null }; limitations: string[]; excluded_sections: string[]; package_complete: boolean; page_token: string; snapshot_consistent?: boolean; unavailable_sections: string[]; incomplete_sections: string[] }; sections: Section[]; reconciliation: { checks: Check[] } };
type Grant = { id: string; user_email: string; user_display_name: string | null; fiscal_year_name: string; granted_at: string; expires_at: string | null; status: 'active' | 'expired' | 'revoked'; note: string | null };
type Options = { members: Array<{ membership_id: string; email: string; display_name: string | null }>; fiscal_years: Array<{ id: string; name: string; start_date: string; end_date: string }> };

class ApiError extends Error { constructor(public status: number, public code: string | null) { super(code ?? String(status)); } }
async function api<T>(url: string, options: RequestInit, onUnauthorized: () => void): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401) onUnauthorized();
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, json && typeof json.code === 'string' ? json.code : null);
  return json as T;
}
const jsonInit = (method: string, body?: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const num = (v: unknown) => <span className="ea-num" dir="ltr">{typeof v === 'string' ? formatMoney(v, '0.00') : '—'}</span>;

/** Auditors (exactly the external_audit.access capability) get the read-only workspace; managers get the grant administration. */
export function ExternalAudit({ capabilities, onUnauthorized }: { capabilities: string[]; onUnauthorized: () => void }) {
  if (capabilities.includes('external_audit.grant.manage')) return <GrantAdministration onUnauthorized={onUnauthorized} />;
  if (capabilities.includes('external_audit.access')) return <AuditorWorkspace onUnauthorized={onUnauthorized} />;
  return null;
}
export const isExternalAuditorOnly = (capabilities: readonly string[]) => capabilities.length === 1 && capabilities[0] === 'external_audit.access';

function useErrorText() {
  const { t } = useTranslation();
  return (e: unknown, fallback: 'load' | 'default' = 'default') => {
    const code = e instanceof ApiError ? e.code : null;
    return code && t(`externalAudit.errors.${code}`, { defaultValue: '' }) ? t(`externalAudit.errors.${code}`) : t(`externalAudit.errors.${fallback}`);
  };
}

function AuditorWorkspace({ onUnauthorized }: { onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const errText = useErrorText(); const { activeCompanyId } = useCompany();
  const ar = i18n.language.startsWith('ar'); const lang = i18n.language;
  const [years, setYears] = useState<Year[] | null>(null); const [yearId, setYearId] = useState(''); const [pkg, setPkg] = useState<Pkg | null>(null);
  const [loading, setLoading] = useState(false); const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true; setYears(null); setPkg(null); setError(null);
    api<{ years: Year[] }>('/api/external-audit/years', {}, onUnauthorized).then((r) => { if (live) { setYears(r.years); setYearId(r.years[0]?.id ?? ''); } }).catch((e) => { if (live) { setYears([]); setError(errText(e, 'load')); } });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCompanyId, onUnauthorized]);
  const [paging, setPaging] = useState(false);
  // The first response carries bounded first pages; the rest of the ledger and the document list are fetched here page by page so the export is never silently partial.
  const completePages = useCallback(async (first: Pkg, fy: string): Promise<Pkg> => {
    const next: Pkg = { ...first, sections: first.sections.map((x) => ({ ...x, data: x.data && typeof x.data === 'object' ? { ...x.data } : x.data })) };
    const gl = next.sections.find((x) => x.key === 'general_ledger'); const ev = next.sections.find((x) => x.key === 'supporting_documents');
    let guard = 0; let broken = false;
    const tokenQ = `&token=${first.meta.page_token}`;
    try {
    while (gl?.status === 'available' && gl.data.next_offset != null && guard++ < 200) {
      const page = await api<any>(`/api/external-audit/years/${fy}/ledger?offset=${gl.data.next_offset}&limit=400${tokenQ}`, {}, onUnauthorized);
      gl.data = { ...gl.data, accounts: [...gl.data.accounts, ...page.accounts], accounts_included: gl.data.accounts.length + page.accounts.length, next_offset: page.next_offset, truncated: page.truncated };
      if (!page.truncated) gl.completeness = 'complete';
    }
    while (ev?.status === 'available' && ev.data.next_offset != null && guard++ < 200) {
      const page = await api<any>(`/api/external-audit/years/${fy}/documents?offset=${ev.data.next_offset}&limit=2000${tokenQ}`, {}, onUnauthorized);
      const documents = [...ev.data.documents, ...page.documents];
      ev.data = { ...ev.data, documents, document_count: documents.length, next_offset: page.next_offset, truncated: page.truncated };
      if (!page.truncated) ev.completeness = ev.data.exceptions.documents_not_approved_count || ev.data.exceptions.manual_obligations_without_document ? 'incomplete' : 'complete';
    }
    } catch (e) {
      // The data moved on after this package was generated: later pages would be a different point in time. Never present the mix as complete or reconciled.
      if (e instanceof ApiError && e.code === 'EXTERNAL_AUDIT_SOURCE_CHANGED') broken = true; else throw e;
    }
    next.meta = { ...next.meta, incomplete_sections: next.sections.filter((x) => x.completeness === 'incomplete').map((x) => x.key), snapshot_consistent: !broken, package_complete: !broken && next.sections.every((x) => x.status === 'available' && x.completeness === 'complete') };
    return next;
  }, [onUnauthorized]);
  const open = useCallback(async () => {
    if (!yearId) return; setLoading(true); setError(null); setPkg(null);
    try {
      const first = await api<Pkg>(`/api/external-audit/years/${yearId}/package`, {}, onUnauthorized);
      setPaging(true); setPkg(first); // shown at once; replaced when the remaining pages are in
      setPkg(await completePages(first, yearId));
    } catch (e) { setPkg(null); setError(errText(e, 'load')); } finally { setLoading(false); setPaging(false); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yearId, onUnauthorized, completePages]);
  // Revocation takes effect on the server's next request; on return to the tab, drop anything already on screen if the grant is gone.
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === 'hidden' || !yearId) return;
      api<{ years: Year[] }>('/api/external-audit/years', {}, onUnauthorized).then((r) => {
        setYears(r.years);
        if (!r.years.some((y) => y.id === yearId)) { setPkg(null); setYearId(r.years[0]?.id ?? ''); setError(t('externalAudit.errors.EXTERNAL_AUDIT_NOT_GRANTED')); }
      }).catch(() => { setPkg(null); setError(t('externalAudit.errors.EXTERNAL_AUDIT_NOT_GRANTED')); });
    };
    document.addEventListener('visibilitychange', recheck); window.addEventListener('focus', recheck);
    return () => { document.removeEventListener('visibilitychange', recheck); window.removeEventListener('focus', recheck); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yearId, onUnauthorized]);
  const reasonText = (code: string) => t(`externalAudit.reasons.${code}`, { defaultValue: t('externalAudit.reasons.SECTION_UNAVAILABLE') });
  const sec = (k: string) => pkg?.sections.find((s) => s.key === k);
  const tb: any[] = sec('trial_balance')?.status === 'available' ? sec('trial_balance')!.data.accounts : [];
  const evidence = sec('supporting_documents'); const life = sec('package_lifecycle')?.data;
  const companyName = pkg ? (ar && pkg.meta.company.name_ar ? pkg.meta.company.name_ar : pkg.meta.company.name) : '';
  const stateLabel = (s: string) => t(`externalAudit.states.${s}`, { defaultValue: t('externalAudit.states.unknown') });
  const exportDoc = useMemo(() => {
    if (!pkg || paging || pkg.meta.snapshot_consistent === false) return null; const s = (k: string) => t(`externalAudit.sections.${k}`, { defaultValue: k });
    const fy = pkg.meta.fiscal_year; const base = { ar, company: companyName, generatedAt: generatedStamp(new Date(pkg.meta.generated_at)) };
    const accountName = (a: Parameters<typeof localizedAccountName>[0]) => localizedAccountName(a, lang);
    const textLang = ar ? 'ar' : 'en'; const blocks: AuditBlock[] = [];
    blocks.push({ title: t('externalAudit.sectionsTitle'), header: [t('externalAudit.section'), t('externalAudit.availability'), t('externalAudit.completeness'), t('externalAudit.detail'), t('externalAudit.source'), t('externalAudit.reason')],
      rows: pkg.sections.map((x): ExportCell[] => [s(x.key), t(`externalAudit.${x.status}`), t(`externalAudit.${x.completeness}`), t(x.detail_level === 'full' ? 'externalAudit.detailFull' : 'externalAudit.detailSummary'), x.source, x.reason_code ? reasonText(x.reason_code) : '—']) });
    blocks.push({ title: t('externalAudit.reconTitle'), header: [t('externalAudit.section'), t('externalAudit.availability'), t('externalAudit.expected'), t('externalAudit.actual')],
      rows: pkg.reconciliation.checks.map((c): ExportCell[] => [t(`externalAudit.checks.${c.key}`, { defaultValue: c.key }), c.ok === null ? t('externalAudit.reconNa') : c.ok ? t('externalAudit.reconOk') : t('externalAudit.reconFail'), c.expected === null ? null : { num: c.expected }, c.actual === null ? null : { num: c.actual }]) });
    // Detailed reports come from the existing builders; an unavailable report is listed with its reason, never dropped.
    const missing = (key: string) => blocks.push({ title: s(key), header: [t('externalAudit.availability'), t('externalAudit.reason')], rows: [[t('externalAudit.unavailable'), sec(key)?.reason_code ? reasonText(sec(key)!.reason_code!) : '—']] });
    const trial = sec('trial_balance');
    if (trial?.status === 'available') blocks.push({ embedded: trialBalanceExport({ ...base, t, accountName, sum: sumDecimals, rows: trial.data.accounts, yearName: fy.name }) }); else missing('trial_balance');
    const kinds: Array<[StatementKind, string, string?]> = [['financialPosition', 'statement_of_financial_position', trial ? undefined : undefined], ['profitOrLoss', 'profit_or_loss'], ['changesInEquity', 'changes_in_equity'], ['cashFlow', 'cash_flow']];
    for (const [kind, key] of kinds) {
      const x = sec(key);
      if (x?.status === 'available') blocks.push({ embedded: statementExport({ ...base, t, kind, accountName, yearName: fy.name, startDate: x.data.start_date ?? fy.start_date, endDate: x.data.end_date ?? fy.end_date, asOfDate: x.data.as_of_date ?? fy.end_date, data: x.data }) }); else missing(key);
    }
    const gl = sec('general_ledger');
    if (gl?.status === 'available') {
      if (gl.data.truncated) blocks.push({ title: s('general_ledger'), header: [t('externalAudit.completeness')], rows: [[t('externalAudit.glTruncated')]] });
      for (const a of gl.data.accounts) {
        const acct = a.ledger.account;
        blocks.push({ title: `${s('general_ledger')}: ${acct.code} — ${accountName(acct)}`, embedded: generalLedgerExport({ ...base, t, sum: sumDecimals, yearName: fy.name, accountCode: acct.code, accountLabel: `${acct.code} — ${accountName(acct)}`,
          rows: a.ledger.activity.map((row: any) => ({ ...row, description: localizeJournalDescription(row.description, textLang).replace(/[\u2066-\u2069]/g, '') })) }) });
      }
    } else missing('general_ledger');
    if (evidence?.status === 'available') blocks.push({ title: t('externalAudit.evidenceTitle'), header: [t('externalAudit.file'), t('externalAudit.docDate'), t('externalAudit.docStatus'), 'SHA-256'], rows: evidence.data.documents.map((d: any): ExportCell[] => [d.original_filename, d.document_date, d.status, d.sha256]) });
    else missing('supporting_documents');
    return auditPackageExport({ ...base, title: t('externalAudit.portalTitle'), fiscalYear: fy.name,
      scope: [[t('externalAudit.year'), fy.name], [t('externalAudit.period'), `${pkg.meta.reporting_period.start_date} — ${pkg.meta.reporting_period.end_date}`], [t('externalAudit.packageState'), stateLabel(pkg.meta.package_state)], [t('externalAudit.basis'), t('externalAudit.liveBasis')],
        [t('externalAudit.completeness'), pkg.meta.package_complete ? t('externalAudit.complete') : t('externalAudit.incomplete')]],
      blocks, notesTitle: t('externalAudit.limitationsTitle'), notes: [...pkg.meta.limitations.map((k) => t(`externalAudit.limits.${k}`, { defaultValue: k })), ...pkg.meta.excluded_sections.map((k) => `${t('externalAudit.excludedTitle')}: ${t(`externalAudit.excluded.${k}`, { defaultValue: k })}`)] });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pkg, lang, paging]);

  return <section className="panel ea-view" aria-labelledby="ea-title">
    <header className="page-heading"><div><h2 id="ea-title">{t('externalAudit.portalTitle')}</h2><p>{t('externalAudit.readOnlyNote')}</p></div></header>
    {years === null && <WorkspaceState>{t('externalAudit.loading')}</WorkspaceState>}
    {years && years.length === 0 && <WorkspaceState tone={error ? 'error' : 'neutral'}>{error ?? t('externalAudit.noYears')}</WorkspaceState>}
    {years && years.length > 0 && <div className="ea-toolbar">
      <label>{t('externalAudit.year')}<select value={yearId} onChange={(e) => { setYearId(e.target.value); setPkg(null); setError(null); }}>{years.map((y) => <option key={y.id} value={y.id}>{y.name} ({formatDisplayDate(y.start_date, lang)} — {formatDisplayDate(y.end_date, lang)})</option>)}</select></label>
      <button type="button" className="primary" disabled={loading || !yearId} onClick={() => void open()}>{loading ? t('externalAudit.loading') : t('externalAudit.view')}</button>
    </div>}
    {years && years.length > 0 && error && <WorkspaceState tone="error">{error}</WorkspaceState>}
    {pkg && <>
      <div className="warning-alert" role="note"><strong>{t('externalAudit.liveBasis')}.</strong> {t('externalAudit.limits.LIVE_DATA_NOT_IMMUTABLE_SNAPSHOT')}</div>
      {paging && <WorkspaceState>{t('externalAudit.loadingRest')}</WorkspaceState>}
      {!paging && pkg.meta.snapshot_consistent === false && <div className="warning-alert" role="alert"><strong>{t('externalAudit.changedDuringLoad')}</strong> <button type="button" onClick={() => void open()}>{t('externalAudit.reload')}</button></div>}
      {!paging && pkg.meta.snapshot_consistent !== false && !pkg.meta.package_complete && <div className="warning-alert" role="alert"><strong>{t('externalAudit.incompletePackage')}</strong><ul>{[...new Set([...pkg.meta.unavailable_sections, ...pkg.meta.incomplete_sections])].map((k) => <li key={k}>{t(`externalAudit.sections.${k}`, { defaultValue: k })}</li>)}</ul></div>}
      <dl className="ea-meta">
        <div><dt>{t('externalAudit.company')}</dt><dd>{companyName}</dd></div>
        <div><dt>{t('externalAudit.year')}</dt><dd>{pkg.meta.fiscal_year.name} · {pkg.meta.fiscal_year_closed ? t('externalAudit.closed') : t('externalAudit.notClosed')}</dd></div>
        <div><dt>{t('externalAudit.period')}</dt><dd><bdi>{formatDisplayDate(pkg.meta.reporting_period.start_date, lang)} — {formatDisplayDate(pkg.meta.reporting_period.end_date, lang)}</bdi></dd></div>
        <div><dt>{t('externalAudit.generatedAt')}</dt><dd><bdi>{formatDisplayDateTime(pkg.meta.generated_at, lang)}</bdi></dd></div>
        <div><dt>{t('externalAudit.packageState')}</dt><dd><StatusBadge status={pkg.meta.package_state}>{stateLabel(pkg.meta.package_state)}</StatusBadge></dd></div>
        <div><dt>{t('externalAudit.drift')}</dt><dd className={pkg.meta.drift ? 'ea-bad' : ''}>{pkg.meta.drift ? t('externalAudit.driftYes') : t('externalAudit.driftNo')}</dd></div>
        <div><dt>{t('externalAudit.fingerprint')}</dt><dd>{pkg.meta.fingerprint.version === 2 ? t('externalAudit.fingerprintV2') : pkg.meta.fingerprint.version === 1 ? t('externalAudit.fingerprintV1') : t('externalAudit.fingerprintNone')}</dd></div>
      </dl>
      <ExportButtons language={lang} document={exportDoc} landscape />
      <p className="muted">{t('externalAudit.exportNote')}</p>

      <h3>{t('externalAudit.sectionsTitle')}</h3>
      <div className="table-wrap"><table className="ea-table"><thead><tr><th>{t('externalAudit.section')}</th><th>{t('externalAudit.availability')}</th><th>{t('externalAudit.completeness')}</th><th>{t('externalAudit.detail')}</th><th>{t('externalAudit.reason')}</th></tr></thead>
        <tbody>{pkg.sections.map((x) => <tr key={x.key}><td data-label={t('externalAudit.section')}>{t(`externalAudit.sections.${x.key}`, { defaultValue: x.key })}</td>
          <td data-label={t('externalAudit.availability')}><StatusBadge status={x.status === 'available' ? 'approved' : 'rejected'}>{t(`externalAudit.${x.status}`)}</StatusBadge></td>
          <td data-label={t('externalAudit.completeness')}><StatusBadge status={x.completeness === 'complete' ? 'approved' : 'incomplete'}>{t(`externalAudit.${x.completeness}`)}</StatusBadge></td>
          <td data-label={t('externalAudit.detail')}>{t(x.detail_level === 'full' ? 'externalAudit.detailFull' : 'externalAudit.detailSummary')}</td>
          <td data-label={t('externalAudit.reason')}>{x.reason_code ? reasonText(x.reason_code) : '—'}</td></tr>)}</tbody></table></div>

      <h3>{t('externalAudit.reconTitle')}</h3>
      {pkg.reconciliation.checks.length === 0 ? <WorkspaceState>{t('externalAudit.reconNone')}</WorkspaceState> :
        <div className="table-wrap"><table className="ea-table"><thead><tr><th>{t('externalAudit.section')}</th><th>{t('externalAudit.availability')}</th><th>{t('externalAudit.expected')}</th><th>{t('externalAudit.actual')}</th></tr></thead>
          <tbody>{pkg.reconciliation.checks.map((c) => <tr key={c.key}><td data-label={t('externalAudit.section')}>{t(`externalAudit.checks.${c.key}`, { defaultValue: c.key })}</td>
            <td data-label={t('externalAudit.availability')} className={c.ok === false ? 'ea-bad' : c.ok ? 'ea-good' : ''}>{c.ok === null ? t('externalAudit.reconNa') : c.ok ? t('externalAudit.reconOk') : t('externalAudit.reconFail')}</td>
            <td data-label={t('externalAudit.expected')}>{num(c.expected)}</td><td data-label={t('externalAudit.actual')}>{num(c.actual)}</td></tr>)}</tbody></table></div>}

      {tb.length > 0 && <><h3>{t('externalAudit.tbTitle')}</h3>
        <div className="table-wrap"><table className="ea-table"><thead><tr><th>{t('externalAudit.code')}</th><th>{t('externalAudit.account')}</th><th>{t('externalAudit.debitMovement')}</th><th>{t('externalAudit.creditMovement')}</th><th>{t('externalAudit.debitBalance')}</th><th>{t('externalAudit.creditBalance')}</th></tr></thead>
          <tbody>{tb.map((a) => <tr key={a.account_id}><td data-label={t('externalAudit.code')}><bdi dir="ltr">{a.code}</bdi></td><td data-label={t('externalAudit.account')}>{ar ? (a.name_ar ?? a.name) : (a.name_en ?? a.name)}</td>
            <td data-label={t('externalAudit.debitMovement')}>{num(a.debit_movement)}</td><td data-label={t('externalAudit.creditMovement')}>{num(a.credit_movement)}</td><td data-label={t('externalAudit.debitBalance')}>{num(a.debit_balance)}</td><td data-label={t('externalAudit.creditBalance')}>{num(a.credit_balance)}</td></tr>)}</tbody></table></div>
        {sec('general_ledger')?.status === 'available' && <p className="muted">{t('externalAudit.glNote')}: {sec('general_ledger')!.data.accounts_included}{sec('general_ledger')!.data.truncated ? ` — ${t('externalAudit.glTruncated')}` : ''}</p>}</>}

      <h3>{t('externalAudit.evidenceTitle')}</h3>
      {evidence?.status !== 'available' ? <WorkspaceState tone="error">{t('externalAudit.unavailable')}: {evidence?.reason_code ? reasonText(evidence.reason_code) : '—'}</WorkspaceState> : <>
        {evidence.data.truncated && <div className="warning-alert" role="alert">{t('externalAudit.evidenceTruncated')}</div>}
        {evidence.data.documents.length === 0 ? <WorkspaceState>{t('externalAudit.noEvidence')}</WorkspaceState> :
          <div className="table-wrap"><table className="ea-table"><thead><tr><th>{t('externalAudit.file')}</th><th>{t('externalAudit.docDate')}</th><th>{t('externalAudit.docStatus')}</th><th>{t('externalAudit.actions')}</th></tr></thead>
            <tbody>{evidence.data.documents.map((d: any) => <tr key={d.id}><td data-label={t('externalAudit.file')}><bdi>{d.original_filename}</bdi></td><td data-label={t('externalAudit.docDate')}>{d.document_date ? formatDisplayDate(d.document_date, lang) : '—'}</td>
              <td data-label={t('externalAudit.docStatus')}><StatusBadge status={d.status}>{t(`documents.statuses.${d.status}`, { defaultValue: d.status })}</StatusBadge></td>
              <td data-label={t('externalAudit.actions')}><a className="button-link" href={`/api/external-audit/years/${yearId}/documents/${d.id}/file`}>{t('externalAudit.download')}</a></td></tr>)}</tbody></table></div>}
        <h3>{t('externalAudit.exceptionsTitle')}</h3>
        {evidence.data.exceptions.documents_not_approved_count === 0 && evidence.data.exceptions.manual_obligations_without_document === 0 ? <WorkspaceState>{t('externalAudit.noExceptions')}</WorkspaceState> :
          <ul className="ea-list"><li>{t('externalAudit.notApproved')}: {evidence.data.exceptions.documents_not_approved_count}</li><li>{t('externalAudit.manualNoDoc')}: {evidence.data.exceptions.manual_obligations_without_document}</li></ul>}</>}

      <h3>{t('externalAudit.historyTitle')}</h3>
      {!life || life.state === 'no_package' ? <WorkspaceState>{t('externalAudit.noHistory')}</WorkspaceState> :
        <ul className="ea-list">
          {life.finalized_at && <li>{t('externalAudit.finalizedAt')}: <bdi>{formatDisplayDateTime(life.finalized_at, lang)}</bdi></li>}
          {life.handed_off_at && <li>{t('externalAudit.handoff')}: <bdi>{formatDisplayDateTime(life.handed_off_at, lang)}</bdi>{life.handoff_note ? ` — ${life.handoff_note}` : ''}</li>}
          {life.reviewed_at && <li>{t('externalAudit.reviewedBy')}: <bdi>{formatDisplayDateTime(life.reviewed_at, lang)}</bdi>{life.reviewed_by ? ` — ${life.reviewed_by}` : ''}{life.review_note ? ` — ${life.review_note}` : ''}</li>}
          {life.approved_at && <li>{t('externalAudit.approvedBy')}: <bdi>{formatDisplayDateTime(life.approved_at, lang)}</bdi>{life.approved_by ? ` — ${life.approved_by}` : ''}{life.approval_note ? ` — ${life.approval_note}` : ''}</li>}
          {life.history?.map((h: any, i: number) => <li key={i}><bdi dir="ltr">{h.action}</bdi> · <bdi>{formatDisplayDateTime(h.created_at, lang)}</bdi></li>)}
        </ul>}

      <h3>{t('externalAudit.limitationsTitle')}</h3>
      <ul className="ea-list">{pkg.meta.limitations.map((k) => <li key={k}>{t(`externalAudit.limits.${k}`, { defaultValue: k })}</li>)}</ul>
      <h3>{t('externalAudit.excludedTitle')}</h3>
      <ul className="ea-list">{pkg.meta.excluded_sections.map((k) => <li key={k}>{t(`externalAudit.excluded.${k}`, { defaultValue: k })}</li>)}</ul>
    </>}
  </section>;
}

function GrantAdministration({ onUnauthorized }: { onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const errText = useErrorText(); const lang = i18n.language;
  const [grants, setGrants] = useState<Grant[] | null>(null); const [options, setOptions] = useState<Options | null>(null);
  const [error, setError] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ membership_id: '', fiscal_year_id: '', expires: '', note: '' });
  const load = useCallback(async () => {
    try { const [g, o] = await Promise.all([api<{ grants: Grant[] }>('/api/external-audit/grants', {}, onUnauthorized), api<Options>('/api/external-audit/options', {}, onUnauthorized)]); setGrants(g.grants); setOptions(o); setError(null); }
    catch (e) { setGrants([]); setError(errText(e, 'load')); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onUnauthorized]);
  useEffect(() => { void load(); }, [load]);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); if (!form.membership_id || !form.fiscal_year_id) return; setBusy(true); setError(null); setOk(null);
    try {
      await api('/api/external-audit/grants', jsonInit('POST', { membership_id: form.membership_id, fiscal_year_id: form.fiscal_year_id,
        ...(form.expires ? { expires_at: `${form.expires}T23:59:59+03:00` } : {}), ...(form.note.trim() ? { note: form.note.trim() } : {}) }), onUnauthorized);
      setForm({ membership_id: '', fiscal_year_id: '', expires: '', note: '' }); setOk(t('externalAudit.granted_ok')); await load();
    } catch (err) { setError(errText(err)); } finally { setBusy(false); }
  };
  const revoke = async (id: string) => {
    if (!window.confirm(t('externalAudit.revokeConfirm'))) return; setBusy(true); setError(null); setOk(null);
    try { await api(`/api/external-audit/grants/${id}/revoke`, jsonInit('POST'), onUnauthorized); setOk(t('externalAudit.revoked_ok')); await load(); }
    catch (err) { setError(errText(err)); } finally { setBusy(false); }
  };
  return <section className="panel ea-view" aria-labelledby="ea-title">
    <header className="page-heading"><div><h2 id="ea-title">{t('externalAudit.manageTitle')}</h2><p>{t('externalAudit.manageIntro')}</p></div></header>
    {error && <WorkspaceState tone="error">{error}</WorkspaceState>}{ok && <p role="status" className="ea-good">{ok}</p>}
    <h3>{t('externalAudit.newGrant')}</h3>
    {options && options.members.length === 0 ? <WorkspaceState>{t('externalAudit.noMembers')}</WorkspaceState> :
      <form className="ea-form" onSubmit={(e) => void submit(e)}>
        <label>{t('externalAudit.member')}<select required value={form.membership_id} onChange={(e) => setForm({ ...form, membership_id: e.target.value })}><option value="">{t('externalAudit.chooseMember')}</option>{options?.members.map((m) => <option key={m.membership_id} value={m.membership_id}>{m.display_name ? `${m.display_name} — ${m.email}` : m.email}</option>)}</select></label>
        <label>{t('externalAudit.year')}<select required value={form.fiscal_year_id} onChange={(e) => setForm({ ...form, fiscal_year_id: e.target.value })}><option value="">{t('externalAudit.chooseYear')}</option>{options?.fiscal_years.map((y) => <option key={y.id} value={y.id}>{y.name}</option>)}</select></label>
        <label>{t('externalAudit.expiresOn')}<DateInput value={form.expires} onChange={(iso)=>setForm({ ...form, expires: iso })} /></label>
        <label>{t('externalAudit.note')}<input type="text" maxLength={500} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
        <button type="submit" className="primary" disabled={busy}>{busy ? t('externalAudit.saving') : t('externalAudit.save')}</button>
      </form>}
    <h3>{t('externalAudit.grantsTitle')}</h3>
    {grants === null ? <WorkspaceState>{t('externalAudit.loading')}</WorkspaceState> : grants.length === 0 ? <WorkspaceState>{t('externalAudit.noGrants')}</WorkspaceState> :
      <div className="table-wrap"><table className="ea-table"><thead><tr><th>{t('externalAudit.auditor')}</th><th>{t('externalAudit.year')}</th><th>{t('externalAudit.granted')}</th><th>{t('externalAudit.expires')}</th><th>{t('externalAudit.status')}</th><th>{t('externalAudit.actions')}</th></tr></thead>
        <tbody>{grants.map((g) => <tr key={g.id}><td data-label={t('externalAudit.auditor')}><bdi>{g.user_display_name ? `${g.user_display_name} — ` : ''}{g.user_email}</bdi></td><td data-label={t('externalAudit.year')}>{g.fiscal_year_name}</td>
          <td data-label={t('externalAudit.granted')}><bdi>{formatDisplayDateTime(g.granted_at, lang)}</bdi></td><td data-label={t('externalAudit.expires')}>{g.expires_at ? <bdi>{formatDisplayDateTime(g.expires_at, lang)}</bdi> : t('externalAudit.never')}</td>
          <td data-label={t('externalAudit.status')}><StatusBadge status={g.status === 'active' ? 'approved' : g.status === 'expired' ? 'incomplete' : 'rejected'}>{t(`externalAudit.grantStatus.${g.status}`)}</StatusBadge></td>
          <td data-label={t('externalAudit.actions')}>{g.status === 'active' && <button type="button" className="danger" disabled={busy} onClick={() => void revoke(g.id)}>{t('externalAudit.revoke')}</button>}</td></tr>)}</tbody></table></div>}
  </section>;
}
