import { FormEvent, ReactNode, useEffect, useState } from 'react';
import { Dialog } from './Dialog';
import { CONFIDENCE, Call, PROVENANCE, SOURCE_TYPES, STATEMENT_TYPES, errorMessage, isValidAmount, isValidCurrency, isValidLineCode, jsonInit, normalizeAmount, pick } from './historicalLabels';
import { useTranslation } from 'react-i18next';

export type Tx = (a: string, e: string) => string;
export interface DocOption { id: string; original_filename: string }
export interface VersionRow {
  id: string; period_id: string; kind: 'official' | 'internal'; statement_type: string; version_no: number; state: 'draft' | 'sealed' | 'voided'; functional_currency: string;
  submitted_to: string | null; submission_date: string | null; submission_reference: string | null; proof_level: string | null; proof_document_id: string | null;
  internal_purpose: string | null; basis_version_id: string | null; source_type: string | null; confidence: string | null; evidence_reference: string | null;
  evidence_document_id: string | null; method_note: string | null; fingerprint: string | null; sealed_at: string | null; review_status: 'none' | 'reviewed' | 'approved';
  reviewed_at: string | null; approved_at: string | null; void_reason: string | null; created_at: string; provenance: string;
}
export interface LineRow { id: string; line_no: number; line_code: string; label_ar: string | null; label_en: string | null; amount: string; supporting_document_id: string | null; note: string | null }

/** Existing company-owned documents, loaded once when a form needs them. Without document.view the list stays empty and the form says so. */
export function useDocuments(call: Call) {
  const [docs, setDocs] = useState<DocOption[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    call('/api/documents').then((body) => { if (live) setDocs(((body.documents as DocOption[]) ?? []).map((d) => ({ id: d.id, original_filename: d.original_filename }))); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [call]);
  return { docs, failed };
}

function DocSelect({ label, value, onChange, docs, failed, required }: { label: string; value: string; onChange: (id: string) => void; docs: DocOption[]; failed: boolean; required?: boolean; tx: Tx }) {
  const { t } = useTranslation();
  return <label>{label}
    <select value={value} required={required} onChange={(e) => onChange(e.target.value)}>
      <option value="">{required ? t('historicalForms.chooseADocument') : t('historicalForms.noDocument')}</option>
      {docs.map((d) => <option key={d.id} value={d.id}>{d.original_filename}</option>)}
    </select>
    {failed && <span className="hr-hint">{t('historicalForms.documentsCouldNotBeLoaded')}</span>}
    {!failed && docs.length === 0 && <span className="hr-hint">{t('historicalForms.noUploadedDocumentsUploadThe')}</span>}
  </label>;
}

function FormShell({ title, busy, error, onClose, onSubmit, submitLabel, canSubmit, children, danger }: { title: string; busy: boolean; error: string | null; onClose: () => void; onSubmit: (e: FormEvent) => void;
  submitLabel: string; canSubmit: boolean; tx: Tx; children: ReactNode; danger?: boolean }) {
  const { t } = useTranslation();
  return <Dialog title={title} busy={busy} onClose={onClose} size="wide" className="hr-dialog">
    {error && <div className="hr-error" role="alert">{error}</div>}
    <form onSubmit={onSubmit} className="hr-form">
      {children}
      <div className="modal-actions"><button type="button" onClick={onClose} disabled={busy}>{t('historicalForms.back')}</button>
        <button type="submit" className={danger ? 'danger' : 'primary'} disabled={busy || !canSubmit}>{busy ? t('historicalForms.working') : submitLabel}</button></div>
    </form>
  </Dialog>;
}

function useSubmit(ar: boolean, run: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null);
    try { await run(); } catch (failure) { if ((failure as Error).message !== 'unauthorized') setError(errorMessage(failure, ar)); } finally { setBusy(false); }
  };
  return { busy, error, submit };
}

const ConfirmCheck = ({ checked, onChange, text }: { checked: boolean; onChange: (v: boolean) => void; text: string }) =>
  <label className="hr-check"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /><span>{text}</span></label>;

// ------------------------------------------------------------------ period

export function PeriodForm({ call, ar, tx, onClose, onDone }: { call: Call; ar: boolean; tx: Tx; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [label, setLabel] = useState(''); const [start, setStart] = useState(''); const [end, setEnd] = useState('');
  const [completeness, setCompleteness] = useState('incomplete'); const [reason, setReason] = useState('');
  const { busy, error, submit } = useSubmit(ar, async () => {
    await call('/api/historical/periods', jsonInit('POST', { label: label.trim(), period_start: start, period_end: end, completeness, reason: reason.trim() })); onDone();
  });
  const rangeBad = !!start && !!end && start >= end;
  return <FormShell title={t('historicalForms.newHistoricalPeriod')} busy={busy} error={error} onClose={onClose} onSubmit={submit} tx={tx} submitLabel={t('historicalForms.createPeriod')}
    canSubmit={!!label.trim() && !!start && !!end && !rangeBad && !!reason.trim()}>
    <label>{t('historicalForms.periodLabel')}<input value={label} maxLength={200} onChange={(e) => setLabel(e.target.value)} required /></label>
    <div className="hr-grid">
      <label>{t('historicalForms.from')}<input type="date" value={start} onChange={(e) => setStart(e.target.value)} required /></label>
      <label>{t('historicalForms.to')}<input type="date" value={end} aria-invalid={rangeBad || undefined} onChange={(e) => setEnd(e.target.value)} required /></label>
    </div>
    {rangeBad && <p className="hr-error" role="alert">{t('historicalForms.theStartDateMustBe')}</p>}
    <label>{t('historicalForms.recordCompleteness')}
      <select value={completeness} onChange={(e) => setCompleteness(e.target.value)}>
        <option value="incomplete">{t('historicalForms.incomplete')}</option><option value="complete">{t('historicalForms.complete')}</option></select></label>
    <label>{t('historicalForms.reasonRequired')}<textarea value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} required /></label>
    <p className="hr-hint">{t('historicalForms.aHistoricalPeriodMayCoexist')}</p>
  </FormShell>;
}

export function PeriodStatusForm({ call, ar, tx, period, onClose, onDone }: { call: Call; ar: boolean; tx: Tx; period: { id: string; completeness: string; reconstruction_status: string }; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const next = period.reconstruction_status === 'not_started' ? 'in_progress' : period.reconstruction_status === 'in_progress' ? 'completed' : null;
  const [completeness, setCompleteness] = useState(period.completeness); const [advance, setAdvance] = useState(false); const [reason, setReason] = useState('');
  const changed = completeness !== period.completeness || advance;
  const { busy, error, submit } = useSubmit(ar, async () => {
    const body: Record<string, unknown> = { reason: reason.trim() };
    if (completeness !== period.completeness) body['completeness'] = completeness;
    if (advance && next) body['reconstruction_status'] = next;
    await call(`/api/historical/periods/${period.id}/status`, jsonInit('PATCH', body)); onDone();
  });
  return <FormShell title={t('historicalForms.updatePeriodStatus')} busy={busy} error={error} onClose={onClose} onSubmit={submit} tx={tx} submitLabel={t('historicalForms.saveStatus')} canSubmit={changed && !!reason.trim()}>
    <label>{t('historicalForms.recordCompleteness')}
      <select value={completeness} onChange={(e) => setCompleteness(e.target.value)}>
        <option value="incomplete">{t('historicalForms.incomplete')}</option><option value="complete">{t('historicalForms.complete')}</option></select></label>
    {next ? <ConfirmCheck checked={advance} onChange={setAdvance} text={next === 'in_progress' ? t('historicalForms.startReconstructionMoveToIn') : t('historicalForms.completeReconstructionAfterThisNo')} />
      : <p className="hr-hint">{t('historicalForms.reconstructionIsCompletedUseReopen')}</p>}
    <label>{t('historicalForms.reasonRequired')}<textarea value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} required /></label>
  </FormShell>;
}

export function ReasonConfirmForm({ title, reasonLabel, confirmText, submitLabel, url, method = 'POST', ar, tx, call, danger, onClose, onDone, extraBody }: { title: string; reasonLabel: string; confirmText: string;
  submitLabel: string; url: string; method?: string; ar: boolean; tx: Tx; call: Call; danger?: boolean; onClose: () => void; onDone: () => void; extraBody?: Record<string, unknown> }) {
  const [reason, setReason] = useState(''); const [ok, setOk] = useState(false);
  const { busy, error, submit } = useSubmit(ar, async () => { await call(url, jsonInit(method, { ...extraBody, reason: reason.trim(), confirm: true })); onDone(); });
  return <FormShell title={title} busy={busy} error={error} onClose={onClose} onSubmit={submit} tx={tx} submitLabel={submitLabel} canSubmit={ok && !!reason.trim()} danger={danger}>
    <label>{reasonLabel}<textarea value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} required /></label>
    <ConfirmCheck checked={ok} onChange={setOk} text={confirmText} />
  </FormShell>;
}

/** Confirm-only action (seal, review, approve): no reason field, explicit tick, `confirm: true` goes to the API. */
export function ConfirmForm({ title, lines, confirmText, submitLabel, url, body, ar, tx, call, onClose, onDone }: { title: string; lines: string[]; confirmText: string; submitLabel: string; url: string;
  body?: Record<string, unknown>; ar: boolean; tx: Tx; call: Call; onClose: () => void; onDone: () => void }) {
  const [ok, setOk] = useState(false);
  const { busy, error, submit } = useSubmit(ar, async () => { await call(url, jsonInit('POST', { ...body, confirm: true })); onDone(); });
  return <FormShell title={title} busy={busy} error={error} onClose={onClose} onSubmit={submit} tx={tx} submitLabel={submitLabel} canSubmit={ok}>
    {lines.map((l) => <p key={l} className="hr-note">{l}</p>)}
    <ConfirmCheck checked={ok} onChange={setOk} text={confirmText} />
  </FormShell>;
}

// ----------------------------------------------------------------- version

const emptyToNull = (v: string): string | null => (v.trim() ? v.trim() : null);

/** Creates an official or an internal-reconstruction draft, or edits the metadata of an existing draft. */
export function VersionForm({ mode, periodId, version, basisChoices, call, ar, tx, onClose, onDone }: { mode: 'official' | 'internal'; periodId: string; version?: VersionRow;
  basisChoices: VersionRow[]; call: Call; ar: boolean; tx: Tx; onClose: () => void; onDone: (id: string) => void }) {
  const { t } = useTranslation();
  const editing = !!version;
  const { docs, failed } = useDocuments(call);
  const [statement, setStatement] = useState(version?.statement_type ?? 'financial_position');
  const [currency, setCurrency] = useState(version?.functional_currency ?? '');
  const [to, setTo] = useState(version?.submitted_to ?? ''); const [date, setDate] = useState(version?.submission_date ?? ''); const [ref, setRef] = useState(version?.submission_reference ?? '');
  const [proof, setProof] = useState(version?.proof_level ?? 'declared_unverified'); const [proofDoc, setProofDoc] = useState(version?.proof_document_id ?? '');
  const [source, setSource] = useState(version?.source_type ?? 'management_reconciliation'); const [confidence, setConfidence] = useState(version?.confidence ?? 'medium');
  const [evidenceRef, setEvidenceRef] = useState(version?.evidence_reference ?? ''); const [evidenceDoc, setEvidenceDoc] = useState(version?.evidence_document_id ?? '');
  const [note, setNote] = useState(version?.method_note ?? ''); const [basis, setBasis] = useState(version?.basis_version_id ?? '');
  const [ackUnverified, setAckUnverified] = useState(editing);
  const official = mode === 'official';
  const unverified = official && proof === 'declared_unverified';
  const { busy, error, submit } = useSubmit(ar, async () => {
    let body: Record<string, unknown>;
    if (official) {
      body = { functional_currency: currency, submitted_to: to.trim(), submission_date: date, submission_reference: emptyToNull(ref), proof_level: proof, proof_document_id: proof === 'proof_attached' ? proofDoc : null };
    } else {
      body = { functional_currency: currency, source_type: source, confidence, evidence_reference: emptyToNull(evidenceRef), evidence_document_id: evidenceDoc || null, method_note: emptyToNull(note) };
      if (!editing || version?.internal_purpose === 'reconstruction') body['basis_version_id'] = basis || null;
    }
    if (editing) {
      await call(`/api/historical/versions/${version!.id}`, jsonInit('PATCH', body)); onDone(version!.id);
    } else {
      const created = await call(`/api/historical/periods/${periodId}/versions`, jsonInit('POST', { kind: mode, statement_type: statement, ...(official ? {} : { internal_purpose: 'reconstruction' }), ...body }));
      onDone((created.version as VersionRow).id);
    }
  });
  const valid = isValidCurrency(currency) && (!official || (!!to.trim() && !!date && (proof === 'declared_unverified' ? ackUnverified : !!proofDoc)));
  const title = editing ? t('historicalForms.editDraftDetails') : official ? t('historicalForms.officialSubmissionRecord') : t('historicalForms.internalReconstructionDraft');
  return <FormShell title={title} busy={busy} error={error} onClose={onClose} onSubmit={submit} tx={tx} canSubmit={valid} submitLabel={editing ? t('historicalForms.save') : t('historicalForms.createDraft')}>
    <div className="hr-grid">
      <label>{t('historicalForms.statementType')}
        <select value={statement} disabled={editing} onChange={(e) => setStatement(e.target.value)}>{Object.entries(STATEMENT_TYPES).map(([k, v]) => <option key={k} value={k}>{pick(v, ar)}</option>)}</select></label>
      <label>{t('historicalForms.statementCurrency3LetterCode')}
        <input value={currency} maxLength={3} dir="ltr" placeholder="SAR" aria-invalid={(!!currency && !isValidCurrency(currency)) || undefined} onChange={(e) => setCurrency(e.target.value.toUpperCase())} required /></label>
    </div>
    {official ? <>
      <div className="hr-grid">
        <label>{t('historicalForms.submittedTo')}<input value={to} maxLength={200} onChange={(e) => setTo(e.target.value)} required /></label>
        <label>{t('historicalForms.submissionDate')}<input type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></label>
      </div>
      <label>{t('historicalForms.referenceNumberOptional')}<input value={ref} maxLength={200} dir="ltr" onChange={(e) => setRef(e.target.value)} /></label>
      <fieldset className="hr-fieldset"><legend>{t('historicalForms.levelOfProof')}</legend>
        <label className="hr-check"><input type="radio" name="proof" checked={proof === 'proof_attached'} onChange={() => setProof('proof_attached')} /><span>{t('historicalForms.withProofAttachAnExisting')}</span></label>
        <label className="hr-check"><input type="radio" name="proof" checked={proof === 'declared_unverified'} onChange={() => setProof('declared_unverified')} /><span>{t('historicalForms.userDeclarationWithoutProofUnverified')}</span></label>
      </fieldset>
      {proof === 'proof_attached' && <DocSelect label={t('historicalForms.proofDocument')} value={proofDoc} onChange={setProofDoc} docs={docs} failed={failed} required tx={tx} />}
      {unverified && <div className="hr-unverified" role="note"><strong>{pick(PROVENANCE['official_declared_unverified']!, ar)}</strong><p>{pick(PROVENANCE['official_declared_unverified']!.note, ar)}</p>
        {!editing && <ConfirmCheck checked={ackUnverified} onChange={setAckUnverified} text={t('historicalForms.iAcknowledgeIAmRecording')} />}</div>}
    </> : <>
      <div className="hr-grid">
        <label>{t('historicalForms.sourceType')}<select value={source} onChange={(e) => setSource(e.target.value)}>{Object.entries(SOURCE_TYPES).map(([k, v]) => <option key={k} value={k}>{pick(v, ar)}</option>)}</select></label>
        <label>{t('historicalForms.confidence')}<select value={confidence} onChange={(e) => setConfidence(e.target.value)}>{Object.entries(CONFIDENCE).map(([k, v]) => <option key={k} value={k}>{pick(v, ar)}</option>)}</select></label>
      </div>
      <label>{t('historicalForms.evidenceReferenceOptional')}<input value={evidenceRef} maxLength={500} onChange={(e) => setEvidenceRef(e.target.value)} /></label>
      <DocSelect label={t('historicalForms.evidenceDocumentOptional')} value={evidenceDoc} onChange={setEvidenceDoc} docs={docs} failed={failed} tx={tx} />
      {(!editing || version?.internal_purpose === 'reconstruction') && <label>{t('historicalForms.basisVersionToCompareWith')}
        <select value={basis} onChange={(e) => setBasis(e.target.value)}><option value="">{t('historicalForms.noBasis')}</option>
          {basisChoices.filter((v) => v.state === 'sealed' && v.statement_type === statement).map((v) => <option key={v.id} value={v.id}>{`v${v.version_no} — ${pick(PROVENANCE[v.provenance], ar)}`}</option>)}</select></label>}
      <label>{t('historicalForms.methodNoteOptional')}<textarea value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} /></label>
      <p className="hr-hint">{pick(PROVENANCE['internal_reconstruction']!.note, ar)}</p>
    </>}
  </FormShell>;
}

export function CorrectionForm({ basis, call, ar, tx, onClose, onDone }: { basis: VersionRow; call: Call; ar: boolean; tx: Tx; onClose: () => void; onDone: (id: string) => void }) {
  const { t } = useTranslation();
  const { docs, failed } = useDocuments(call);
  const [source, setSource] = useState('management_reconciliation'); const [confidence, setConfidence] = useState('medium');
  const [evidenceRef, setEvidenceRef] = useState(''); const [evidenceDoc, setEvidenceDoc] = useState(''); const [note, setNote] = useState(''); const [ok, setOk] = useState(false);
  const { busy, error, submit } = useSubmit(ar, async () => {
    const created = await call(`/api/historical/versions/${basis.id}/corrections`, jsonInit('POST', { source_type: source, confidence, evidence_reference: emptyToNull(evidenceRef), evidence_document_id: evidenceDoc || null, method_note: emptyToNull(note), confirm: true }));
    onDone((created.version as VersionRow).id);
  });
  return <FormShell title={t('historicalForms.createInternalCorrection')} busy={busy} error={error} onClose={onClose} onSubmit={submit} tx={tx} submitLabel={t('historicalForms.createCorrectionDraft')} canSubmit={ok}>
    <p className="hr-note">{t('historicalForms.aNewInternalDraftIs', { version_no: basis.version_no })}</p>
    <div className="hr-grid">
      <label>{t('historicalForms.sourceType')}<select value={source} onChange={(e) => setSource(e.target.value)}>{Object.entries(SOURCE_TYPES).map(([k, v]) => <option key={k} value={k}>{pick(v, ar)}</option>)}</select></label>
      <label>{t('historicalForms.confidence')}<select value={confidence} onChange={(e) => setConfidence(e.target.value)}>{Object.entries(CONFIDENCE).map(([k, v]) => <option key={k} value={k}>{pick(v, ar)}</option>)}</select></label>
    </div>
    <label>{t('historicalForms.evidenceReferenceOptional')}<input value={evidenceRef} maxLength={500} onChange={(e) => setEvidenceRef(e.target.value)} /></label>
    <DocSelect label={t('historicalForms.evidenceDocumentOptional')} value={evidenceDoc} onChange={setEvidenceDoc} docs={docs} failed={failed} tx={tx} />
    <label>{t('historicalForms.whyAndHowItIs')}<textarea value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} /></label>
    <ConfirmCheck checked={ok} onChange={setOk} text={t('historicalForms.iConfirmThisIsAn')} />
  </FormShell>;
}

export function LineForm({ versionId, line, currency, call, ar, tx, onClose, onDone }: { versionId: string; line?: LineRow; currency: string; call: Call; ar: boolean; tx: Tx; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const { docs, failed } = useDocuments(call);
  const [code, setCode] = useState(line?.line_code ?? ''); const [labelAr, setLabelAr] = useState(line?.label_ar ?? ''); const [labelEn, setLabelEn] = useState(line?.label_en ?? '');
  const [amount, setAmount] = useState(line?.amount ?? ''); const [doc, setDoc] = useState(line?.supporting_document_id ?? ''); const [note, setNote] = useState(line?.note ?? '');
  const normalized = normalizeAmount(amount);
  const amountBad = !!amount && !isValidAmount(normalized);
  const { busy, error, submit } = useSubmit(ar, async () => {
    const body = { line_code: code.trim(), label_ar: emptyToNull(labelAr), label_en: emptyToNull(labelEn), amount: normalized, supporting_document_id: doc || null, note: emptyToNull(note) };
    if (line) await call(`/api/historical/versions/${versionId}/lines/${line.id}`, jsonInit('PATCH', body));
    else await call(`/api/historical/versions/${versionId}/lines`, jsonInit('POST', { ...body, label_ar: body.label_ar ?? undefined, label_en: body.label_en ?? undefined, supporting_document_id: body.supporting_document_id ?? undefined, note: body.note ?? undefined }));
    onDone();
  });
  return <FormShell title={line ? t('historicalForms.editLine') : t('historicalForms.addLine')} busy={busy} error={error} onClose={onClose} onSubmit={submit} tx={tx} submitLabel={t('historicalForms.saveLine')}
    canSubmit={isValidLineCode(code) && isValidAmount(normalized) && (!!labelAr.trim() || !!labelEn.trim())}>
    <label>{t('historicalForms.lineCode')}<input value={code} maxLength={100} dir="ltr" onChange={(e) => setCode(e.target.value)} required />
      <span className="hr-hint">{t('historicalForms.thereIsNoApprovedLine')}</span></label>
    <div className="hr-grid">
      <label>{t('historicalForms.arabicLabel')}<input value={labelAr} maxLength={300} dir="rtl" onChange={(e) => setLabelAr(e.target.value)} /></label>
      <label>{t('historicalForms.englishLabel')}<input value={labelEn} maxLength={300} dir="ltr" onChange={(e) => setLabelEn(e.target.value)} /></label>
    </div>
    <p className="hr-hint">{t('historicalForms.atLeastOneLabelIs')}</p>
    <label>{t('historicalForms.amountCurrency', { currency })}<input value={amount} inputMode="decimal" dir="ltr" aria-invalid={amountBad || undefined} onChange={(e) => setAmount(e.target.value)} required />
      {amountBad && <span className="hr-error" role="alert">{t('historicalForms.enterADecimalNumberWith')}</span>}</label>
    <DocSelect label={t('historicalForms.supportingDocumentOptional')} value={doc} onChange={setDoc} docs={docs} failed={failed} tx={tx} />
    <label>{t('historicalForms.noteOptional')}<textarea value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /></label>
  </FormShell>;
}
