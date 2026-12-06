import { ReactNode, useCallback, useEffect, useState } from 'react';
import { Dialog } from './Dialog';
import { formatDisplayDateTime } from '../date-format';
import { formatMoney } from '../money-format';
import { ConfirmForm, CorrectionForm, LineForm, LineRow, ReasonConfirmForm, Tx, VersionForm, VersionRow } from './HistoricalForms';
import { CONFIDENCE, Call, DIFF_STATUS, PROVENANCE, REVIEW, REVIEW_DISCLAIMER, SOURCE_TYPES, STATE, STATEMENT_TYPES, errorMessage, lookup, pick } from './historicalLabels';
import { useTranslation } from 'react-i18next';

interface Comparison {
  version: CompareSide; basis: CompareSide; basis_source: string;
  lines: { line_code: string; label_ar: string | null; label_en: string | null; basis_amount: string | null; version_amount: string | null; difference: string; status: string }[];
  summary: { matching: number; changed: number; only_in_basis: number; only_in_version: number; net_difference: string };
}
interface CompareSide { id: string; version_no: number; state: string; provenance: string; source_type: string | null; confidence: string | null; evidence_reference: string | null; review_status: string }

type Dialogs = null | 'edit' | 'seal' | 'void' | 'correction' | 'review' | 'approve' | { line: LineRow | 'new' } | { remove: LineRow };

export const Provenance = ({ provenance, ar, withNote }: { provenance: string; ar: boolean; withNote?: boolean }) => {
  const p = PROVENANCE[provenance];
  if (!p) return null;
  return <>
    <span className={`hr-badge is-${p.tone}`} data-provenance={provenance}>{pick(p, ar)}</span>
    {withNote && <p className={`hr-banner is-${p.tone}`} role="note">{pick(p.note, ar)}</p>}
  </>;
};

export function HistoricalVersion({ versionId, siblings, reconstructionCompleted, call, ar, tx, language, canManage, canApprove, onBack, onOpen, onChanged }: {
  versionId: string; siblings: VersionRow[]; reconstructionCompleted: boolean; call: Call; ar: boolean; tx: Tx; language: string; canManage: boolean; canApprove: boolean;
  onBack: () => void; onOpen: (id: string) => void; onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [version, setVersion] = useState<VersionRow | null>(null);
  const [lines, setLines] = useState<LineRow[]>([]);
  const [history, setHistory] = useState<VersionRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [against, setAgainst] = useState('');
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [comparing, setComparing] = useState(false);
  const [removing, setRemoving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError(null); setComparison(null);
    try {
      const body = await call(`/api/historical/versions/${versionId}`);
      setVersion(body.version as VersionRow); setLines((body.lines as LineRow[]) ?? []);
      try { setHistory(((await call(`/api/historical/versions/${versionId}/history`)).versions as VersionRow[]) ?? []); } catch { setHistory([]); }
    } catch (failure) { if ((failure as Error).message !== 'unauthorized') setError(errorMessage(failure, ar)); } finally { setLoading(false); }
  }, [call, versionId, ar]);
  useEffect(() => { void load(); }, [load]);

  const refresh = () => { setDialog(null); onChanged(); void load(); };
  const compare = async () => {
    setComparing(true); setError(null);
    try { setComparison((await call(`/api/historical/versions/${versionId}/comparison${against ? `?against=${against}` : ''}`)) as unknown as Comparison); }
    catch (failure) { if ((failure as Error).message !== 'unauthorized') { setComparison(null); setError(errorMessage(failure, ar)); } } finally { setComparing(false); }
  };
  const removeLine = async (line: LineRow) => {
    setRemoving(true); setError(null);
    try { await call(`/api/historical/versions/${versionId}/lines/${line.id}`, { method: 'DELETE' }); refresh(); }
    catch (failure) { if ((failure as Error).message !== 'unauthorized') setError(errorMessage(failure, ar)); setDialog(null); } finally { setRemoving(false); }
  };

  if (loading && !version) return <p role="status" className="hr-state">{t('historicalVersion.loading')}</p>;
  if (!version) return <div><button type="button" className="hr-ghost" onClick={onBack}>{t('historicalVersion.back')}</button>{error && <div className="hr-error" role="alert">{error}</div>}</div>;

  const v = version;
  const draft = v.state === 'draft';
  const money = (amount: string | null) => (amount === null ? '—' : `${formatMoney(amount)} ${v.functional_currency}`);
  const labelOf = (l: { label_ar: string | null; label_en: string | null }) => (ar ? l.label_ar ?? l.label_en : l.label_en ?? l.label_ar) ?? '—';
  const doc = (id: string | null) => (id ? <a href={`/api/documents/${id}/file`} target="_blank" rel="noreferrer">{t('historicalVersion.openDocument')}</a> : '—');
  const when = (value: string | null) => (value ? formatDisplayDateTime(value, language) : '—');
  const basisVersion = siblings.find((s) => s.id === v.basis_version_id);
  const comparable = siblings.filter((s) => s.id !== v.id && s.statement_type === v.statement_type && s.state !== 'voided');
  // The comparison API does not check currencies, so the UI only compares versions that are known to share one functional currency.
  const target = siblings.find((s) => s.id === (against || v.basis_version_id));
  const currencyMismatch = !!target && target.functional_currency !== v.functional_currency;
  const targetUnknown = !!(against || v.basis_version_id) && !target;
  const canCompare = !!(against || v.basis_version_id) && !currencyMismatch && !targetUnknown;
  const canEditLines = canManage && draft;
  const fact = (label: string, value: ReactNode) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>;

  return <section className="hr-card" aria-labelledby="hr-version-title">
    <div className="hr-card__head">
      <div><button type="button" className="hr-ghost" onClick={onBack}>{t('historicalVersion.backToPeriod')}</button>
        <h3 id="hr-version-title">{lookup(STATEMENT_TYPES, v.statement_type, ar)} · v{v.version_no}</h3></div>
      <div className="hr-badges"><span className={`hr-badge is-${v.state}`}>{lookup(STATE, v.state, ar)}</span>
        {v.state === 'sealed' && <span className={`hr-badge is-review-${v.review_status}`}>{lookup(REVIEW, v.review_status, ar)}</span>}</div>
    </div>
    <div><Provenance provenance={v.provenance} ar={ar} withNote /></div>
    {error && <div className="hr-error" role="alert">{error}</div>}

    <dl className="hr-facts" aria-label={t('historicalVersion.versionDetails')}>
      {fact(t('historicalVersion.statementCurrency'), <bdi dir="ltr">{v.functional_currency}</bdi>)}
      {v.kind === 'official' ? <>
        {fact(t('historicalVersion.submittedTo'), v.submitted_to ?? '—')}
        {fact(t('historicalVersion.submissionDate'), <bdi dir="ltr">{v.submission_date ?? '—'}</bdi>)}
        {fact(t('historicalVersion.reference'), v.submission_reference ?? '—')}
        {fact(t('historicalVersion.proofDocument'), v.proof_level === 'proof_attached' ? doc(v.proof_document_id) : t('historicalVersion.noneUnverified'))}
      </> : <>
        {fact(t('historicalVersion.sourceType'), lookup(SOURCE_TYPES, v.source_type, ar))}
        {fact(t('historicalVersion.confidence'), lookup(CONFIDENCE, v.confidence, ar))}
        {fact(t('historicalVersion.evidenceReference'), v.evidence_reference ?? '—')}
        {fact(t('historicalVersion.evidenceDocument'), doc(v.evidence_document_id))}
        {fact(t('historicalVersion.basis'), basisVersion ? <button type="button" className="hr-link" onClick={() => onOpen(basisVersion.id)}>v{basisVersion.version_no}</button> : '—')}
        {fact(t('historicalVersion.methodNote'), v.method_note ?? '—')}
      </>}
      {v.state === 'sealed' && <>
        {fact(t('historicalVersion.sealedAt'), when(v.sealed_at))}
        {fact(t('historicalVersion.fingerprint'), <bdi dir="ltr" className="hr-fingerprint">{v.fingerprint}</bdi>)}
        {fact(t('historicalVersion.internalReview'), `${lookup(REVIEW, v.review_status, ar)}${v.approved_at ? ` · ${when(v.approved_at)}` : v.reviewed_at ? ` · ${when(v.reviewed_at)}` : ''}`)}
      </>}
      {v.state === 'voided' && fact(t('historicalVersion.voidReason'), v.void_reason ?? '—')}
    </dl>
    {v.state === 'sealed' && <p className="hr-hint">{pick(REVIEW_DISCLAIMER, ar)}</p>}

    <div className="hr-actions">
      {canManage && draft && <button type="button" className="hr-ghost" onClick={() => setDialog('edit')}>{t('historicalVersion.editDetails')}</button>}
      {canManage && draft && <button type="button" className="hr-primary" onClick={() => setDialog('seal')}>{t('historicalVersion.sealVersion')}</button>}
      {canManage && draft && <button type="button" className="hr-dark" onClick={() => setDialog('void')}>{t('historicalVersion.voidDraft')}</button>}
      {canManage && v.state === 'sealed' && <button type="button" className="hr-ghost" disabled={reconstructionCompleted}
        title={reconstructionCompleted ? t('historicalVersion.reconstructionIsCompletedReopenIt') : undefined} onClick={() => setDialog('correction')}>{t('historicalVersion.createInternalCorrection')}</button>}
      {canApprove && v.state === 'sealed' && v.review_status === 'none' && <button type="button" className="hr-primary" onClick={() => setDialog('review')}>{t('historicalVersion.recordInternalReview')}</button>}
      {canApprove && v.state === 'sealed' && v.review_status === 'reviewed' && <button type="button" className="hr-primary" onClick={() => setDialog('approve')}>{t('historicalVersion.approveInternally')}</button>}
    </div>

    <section aria-labelledby="hr-lines-title" className="hr-section">
      <div className="hr-card__head"><h4 id="hr-lines-title">{t('historicalVersion.statementLines')}</h4>
        {canEditLines && <button type="button" className="hr-primary" onClick={() => setDialog({ line: 'new' })}>{t('historicalVersion.addLine')}</button>}</div>
      {lines.length === 0 ? <p className="hr-state">{draft ? t('historicalVersion.noLinesYetAddAt') : t('historicalVersion.noLines')}</p> :
        <div className="hr-table"><table><thead><tr><th>#</th><th>{t('historicalVersion.lineCode')}</th><th>{t('historicalVersion.label')}</th><th className="hr-num">{t('historicalVersion.amount')}</th><th>{t('historicalVersion.supportingDocument')}</th><th>{t('historicalVersion.note')}</th>{canEditLines && <th />}</tr></thead>
          <tbody>{lines.map((l) => <tr key={l.id}><td>{l.line_no}</td><td><bdi dir="ltr">{l.line_code}</bdi></td><td><bdi dir="auto">{labelOf(l)}</bdi></td><td className="hr-num"><bdi dir="ltr">{money(l.amount)}</bdi></td>
            <td>{doc(l.supporting_document_id)}</td><td><bdi dir="auto">{l.note ?? '—'}</bdi></td>
            {canEditLines && <td className="hr-row-actions"><button type="button" className="hr-ghost" onClick={() => setDialog({ line: l })}>{t('historicalVersion.edit')}</button>
              <button type="button" className="hr-ghost" onClick={() => setDialog({ remove: l })}>{t('historicalVersion.remove')}</button></td>}</tr>)}</tbody></table></div>}
    </section>

    <section aria-labelledby="hr-compare-title" className="hr-section">
      <div className="hr-card__head"><h4 id="hr-compare-title">{t('historicalVersion.financialComparison')}</h4></div>
      <p className="hr-hint">{t('historicalVersion.readOnlyAComparisonChanges')}</p>
      <div className="hr-compare-controls">
        <label>{t('historicalVersion.compareWith')}
          <select value={against} onChange={(e) => { setAgainst(e.target.value); setComparison(null); }}>
            <option value="">{v.basis_version_id ? t('historicalVersion.thisVersionSDeclaredBasis') : t('historicalVersion.chooseAVersion')}</option>
            {comparable.map((s) => <option key={s.id} value={s.id}>{`v${s.version_no} — ${pick(PROVENANCE[s.provenance], ar)} (${lookup(STATE, s.state, ar)}) · ${s.functional_currency}`}</option>)}</select></label>
        <button type="button" className="hr-primary" disabled={!canCompare || comparing} onClick={() => { if (canCompare) void compare(); }}>{comparing ? t('historicalVersion.comparing') : t('historicalVersion.showComparison')}</button>
      </div>
      {currencyMismatch && <div className="hr-error" role="alert" data-testid="currency-mismatch">
        {t('historicalVersion.directComparisonIsNotPossible', { functional_currency: v.functional_currency, functional_currency2: target!.functional_currency })}</div>}
      {targetUnknown && <div className="hr-error" role="alert" data-testid="currency-unknown">{t('historicalVersion.theCurrencyOfTheCompared')}</div>}
      {comparison && <div aria-live="polite">
        <div className="hr-sides">{[{ side: comparison.basis, title: t('historicalVersion.originalComparedAgainst') }, { side: comparison.version, title: t('historicalVersion.thisVersion') }].map(({ side, title }) =>
          <div className="hr-side" key={title}><strong>{title} · v{side.version_no}</strong><Provenance provenance={side.provenance} ar={ar} />
            <span>{t('historicalVersion.source')}: {lookup(SOURCE_TYPES, side.source_type, ar)}</span><span>{t('historicalVersion.confidence2')}: {lookup(CONFIDENCE, side.confidence, ar)}</span>
            <span>{t('historicalVersion.review')}: {lookup(REVIEW, side.review_status, ar)}</span></div>)}</div>
        <p className="hr-summary">{t('historicalVersion.matchingMatchingChangedChangedOnly', { matching: comparison.summary.matching, changed: comparison.summary.changed, only_in_basis: comparison.summary.only_in_basis, only_in_version: comparison.summary.only_in_version })} <bdi dir="ltr">{money(comparison.summary.net_difference)}</bdi></p>
        {comparison.lines.length === 0 ? <p className="hr-state">{t('historicalVersion.noLinesToCompare')}</p> :
          <div className="hr-table"><table><thead><tr><th>{t('historicalVersion.line')}</th><th className="hr-num">{t('historicalVersion.originalAmount')}</th><th className="hr-num">{t('historicalVersion.comparedAmount')}</th><th className="hr-num">{t('historicalVersion.difference')}</th><th>{t('historicalVersion.status')}</th></tr></thead>
            <tbody>{comparison.lines.map((l) => <tr key={l.line_code} className={`is-${l.status}`}><td><bdi dir="ltr">{l.line_code}</bdi><br />{labelOf(l)}</td>
              <td className="hr-num"><bdi dir="ltr">{money(l.basis_amount)}</bdi></td><td className="hr-num"><bdi dir="ltr">{money(l.version_amount)}</bdi></td>
              <td className="hr-num"><bdi dir="ltr">{money(l.difference)}</bdi></td><td><span className={`hr-badge is-diff-${l.status}`}>{lookup(DIFF_STATUS, l.status, ar)}</span></td></tr>)}</tbody></table></div>}
      </div>}
    </section>

    <section aria-labelledby="hr-history-title" className="hr-section">
      <div className="hr-card__head"><h4 id="hr-history-title">{t('historicalVersion.versionHistory')}</h4></div>
      {history.length === 0 ? <p className="hr-state">—</p> :
        <div className="hr-table"><table><thead><tr><th>{t('historicalVersion.version')}</th><th>{t('historicalVersion.type')}</th><th>{t('historicalVersion.state')}</th><th>{t('historicalVersion.review')}</th><th>{t('historicalVersion.basis')}</th><th /></tr></thead>
          <tbody>{history.map((h) => <tr key={h.id} aria-current={h.id === v.id || undefined}><td>v{h.version_no}</td><td><Provenance provenance={h.provenance} ar={ar} /></td><td>{lookup(STATE, h.state, ar)}</td>
            <td>{h.state === 'sealed' ? lookup(REVIEW, h.review_status, ar) : '—'}</td><td>{history.find((x) => x.id === h.basis_version_id) ? `v${history.find((x) => x.id === h.basis_version_id)!.version_no}` : '—'}</td>
            <td>{h.id !== v.id && <button type="button" className="hr-ghost" onClick={() => onOpen(h.id)}>{t('historicalVersion.open')}</button>}</td></tr>)}</tbody></table></div>}
    </section>

    {dialog === 'edit' && <VersionForm mode={v.kind} periodId={v.period_id} version={v} basisChoices={siblings} call={call} ar={ar} tx={tx} onClose={() => setDialog(null)} onDone={refresh} />}
    {dialog === 'seal' && <ConfirmForm title={t('historicalVersion.sealVersion')} url={`/api/historical/versions/${v.id}/seal`} call={call} ar={ar} tx={tx} onClose={() => setDialog(null)} onDone={refresh}
      lines={[t('historicalVersion.sealingIsFinalAfterwardsThe'),
        t('historicalVersion.numberOfLinesLength', { length: lines.length })]}
      confirmText={t('historicalVersion.iConfirmIReviewedThe')} submitLabel={t('historicalVersion.sealPermanently')} />}
    {dialog === 'void' && <ReasonConfirmForm title={t('historicalVersion.voidDraft')} url={`/api/historical/versions/${v.id}/void`} call={call} ar={ar} tx={tx} danger onClose={() => setDialog(null)} onDone={refresh}
      reasonLabel={t('historicalVersion.voidReasonRequired')} confirmText={t('historicalVersion.iConfirmVoidingThisDraft')} submitLabel={t('historicalVersion.confirmVoid')} />}
    {dialog === 'correction' && <CorrectionForm basis={v} call={call} ar={ar} tx={tx} onClose={() => setDialog(null)} onDone={(id) => { setDialog(null); onChanged(); onOpen(id); }} />}
    {(dialog === 'review' || dialog === 'approve') && <ConfirmForm title={dialog === 'review' ? t('historicalVersion.recordInternalReview') : t('historicalVersion.approveInternally')}
      url={`/api/historical/versions/${v.id}/review`} body={{ action: dialog }} call={call} ar={ar} tx={tx} onClose={() => setDialog(null)} onDone={refresh}
      lines={[pick(REVIEW_DISCLAIMER, ar), t('historicalVersion.thisDoesNotChangeThe')]}
      confirmText={dialog === 'review' ? t('historicalVersion.iConfirmIReviewedThis') : t('historicalVersion.iConfirmTheInternalApproval')}
      submitLabel={dialog === 'review' ? t('historicalVersion.recordReview') : t('historicalVersion.approveInternally')} />}
    {typeof dialog === 'object' && dialog && 'line' in dialog && <LineForm versionId={v.id} line={dialog.line === 'new' ? undefined : dialog.line} currency={v.functional_currency} call={call} ar={ar} tx={tx} onClose={() => setDialog(null)} onDone={refresh} />}
    {typeof dialog === 'object' && dialog && 'remove' in dialog && <ConfirmRemove line={dialog.remove} busy={removing} tx={tx} onCancel={() => setDialog(null)} onConfirm={() => void removeLine(dialog.remove)} />}
  </section>;
}

function ConfirmRemove({ line, busy, onCancel, onConfirm }: { line: LineRow; busy: boolean; tx: Tx; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation();
  return <Dialog title={t('historicalVersion.removeLine')} busy={busy} onClose={onCancel} className="hr-dialog">
    <p className="hr-note">{t('historicalVersion.lineLineCodeWillBe', { line_code: line.line_code })}</p>
    <div className="modal-actions"><button type="button" onClick={onCancel} disabled={busy}>{t('historicalVersion.back')}</button>
      <button type="button" className="danger" onClick={onConfirm} disabled={busy}>{busy ? t('historicalVersion.removing') : t('historicalVersion.confirmRemoval')}</button></div>
  </Dialog>;
}
