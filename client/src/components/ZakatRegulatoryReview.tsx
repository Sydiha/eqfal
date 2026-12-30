import { useState, type FormEvent } from 'react';
import { formatMinorUnits } from '../money-format';
import { useTranslation } from 'react-i18next';
import { DateInput } from './DateInput';

const gates = ['B0', 'B3', 'B4', 'B7', 'B9'] as const;
type Gate = typeof gates[number];
type Decision = {
  id: string;
  gate: Gate;
  status: 'pending' | 'verified' | 'stale' | 'ended';
  evidence_document_id: string;
  authority_reference: string;
  facts: Record<string, unknown>;
  can_approve?: boolean;
  can_end?: boolean;
  reviewed_by: string | null;
  approved_at: string | null;
  end_reason: string | null;
};
export type RegulatoryState = {
  regulatory_binding?: { engine_version: string; reference_suite_digest: string };
  regulatory_decisions?: Decision[];
  regulatory_reviewers?: { id: string; name: string }[];
  finalization?: { status: 'BLOCKED' | 'READY' | 'EXEMPT'; blockers: string[]; payable_amount_halalas: string | null };
};
type Props = {
  data: RegulatoryState;
  ar: boolean;
  busy: boolean;
  reviewed: boolean;
  canSubmit: boolean;
  canApprove: boolean;
  canViewDocuments: boolean;
  version: number | undefined;
  documents: { id: string; original_filename: string; status?: string }[];
  write: (path: string, method: string, body?: object) => Promise<boolean>;
  blockerLabel: (code: string) => string;
};
const requirements: Record<Gate, readonly [string, string]> = {
  B0: ['قرار تطبيق التعديل 1248 على الفترة ونشاط الشركة، مع تقييم المشروعات وتوزيع الأصول.', 'Decision 1248 period applicability, project assessment, and supporting asset allocations.'],
  B3: ['مرجع طريقة التقريب وإثبات نوع الفترة. لفترة التوقف، أرفق مستند التوقف الفعلي وتاريخه.', 'Authority for rounding and verified period type. For cessation, attach official cessation evidence and date.'],
  B4: ['مرجع ترتيب حدود الالتزامات ومعالجة الفائض، مع تسويات التصنيف والخسائر المدعومة.', 'Authority for liability cap ordering and surplus treatment, with evidenced reclassifications and loss reconciliations.'],
  B7: ['القوائم النهائية وتسوية الربح المعدل مع القيود الفعلية للزكاة والضريبة، أو مرجع معتمد لحالة عدم وجودها.', 'Final accounts and adjusted profit reconciliation to recorded Zakat and tax charges, or an authoritative decision addressing their absence.'],
  B9: ['اعتماد المحاسب المخوّل لكامل الحالات المرجعية الرقمية للإصدار الحالي.', 'Authorized accountant sign-off on the complete numerical reference suite for this version.'],
};
const examples: Record<Exclude<Gate, 'B3'>, string> = {
  B0: '{"projects":[],"deductibleAssets":[],"undeductedAssets":[{"accountId":"…","amountSar":"0.00"}]}',
  B4: '{"liabilityReclassifications":[],"lossReconciliations":[]}',
  B7: '{"charges":[],"adjustments":[]}',
  B9: '{}',
};

export function ZakatRegulatoryReview(p: Props) {
  const { t } = useTranslation();
  const [formGate, setFormGate] = useState<Gate | null>(null);
  const [ending, setEnding] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const { finalization, regulatory_decisions: decisions = [], regulatory_reviewers: reviewers = [] } = p.data;
  if (!finalization) return null;
  const reviewer = (id: string) => reviewers.find((row) => row.id === id)?.name ?? id;
  const submit = async (event: FormEvent<HTMLFormElement>, gate: Gate) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    let facts: unknown;
    try {
      if (gate === 'B3') {
        const activityDate = form.get('activity_date');
        facts = { activityPeriod: form.get('activity_period'), rounding: form.get('rounding'), ...(activityDate ? { activityDate } : {}) };
      } else {
        facts = gate === 'B9' ? {
          engineVersion: p.data.regulatory_binding?.engine_version,
          referenceSuiteDigest: p.data.regulatory_binding?.reference_suite_digest,
        } : JSON.parse(String(form.get('facts')));
      }
    } catch {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (await p.write('/regulatory-decisions', 'POST', {
      gate, version: p.version, evidence_document_id: form.get('document'), authority_reference: form.get('reference'), facts,
    })) setFormGate(null);
  };

  return <section className="zw-card zw-review" id="zakat-regulatory-review" dir={p.ar ? 'rtl' : 'ltr'} aria-labelledby="zakat-regulatory-title">
    <h4 id="zakat-regulatory-title">{t('zakatRegulatoryReview.regulatoryReviewAndZakatApproval')}</h4>
    <div role="status">
      {finalization.status === 'READY' && finalization.payable_amount_halalas !== null
        ? <p>{t('zakatRegulatoryReview.zakatPayable')} <strong><bdi>{formatMinorUnits(finalization.payable_amount_halalas)}</bdi> {t('zakatRegulatoryReview.sar')}</strong></p>
        : <p>{finalization.status === 'EXEMPT' ? t('zakatRegulatoryReview.verifiedArticle15CessationExemption')
          : t('zakatRegulatoryReview.payableAmountWithheldPendingApproval')}</p>}
    </div>
    {finalization.blockers.length > 0 && <ul>{finalization.blockers.filter((code) => !gates.some((gate) => code.startsWith(`${gate}_`) && !code.startsWith('B4_AGGREGATE'))).map((code) => <li key={code}>{p.blockerLabel(code)}</li>)}</ul>}
    <p>{t('zakatRegulatoryReview.appointedReviewers')} · {reviewers.length
      ? reviewers.map(({ name }) => name).join(t('zakatRegulatoryReview.text'))
      : t('zakatRegulatoryReview.aTrustedOperatorMustAppoint')}</p>
    <div className="zw-gates">
    {gates.map((gate) => {
      const history = decisions.filter((row) => row.gate === gate);
      const active = history.find((row) => row.status !== 'ended');
      const status = active?.status === 'verified' ? t('zakatRegulatoryReview.approved')
        : active?.status === 'pending' ? t('zakatRegulatoryReview.awaitingIndependentReview')
          : active?.status === 'stale' ? t('zakatRegulatoryReview.evidenceOrSourceChangedEnd')
            : t('zakatRegulatoryReview.submitTheRequiredEvidenceAfter');
      return <div key={gate} className="zw-card zw-gate">
        <h5><bdi>{gate}</bdi> · {status}</h5>
        <p>{requirements[gate][p.ar ? 0 : 1]}</p>
        {gate === 'B9' && p.data.regulatory_binding && <p dir="ltr">
          {t('zakatRegulatoryReview.engineVersion')}: <code>{p.data.regulatory_binding.engine_version}</code><br />
          {t('zakatRegulatoryReview.referenceSuiteDigest')}: <code>{p.data.regulatory_binding.reference_suite_digest}</code>
        </p>}
        {active?.approved_at && active.reviewed_by && <p>{t('zakatRegulatoryReview.approvedBy')} {reviewer(active.reviewed_by)} · <bdi>{active.approved_at}</bdi></p>}
        {active && p.canViewDocuments && <details>
          <summary>{t('zakatRegulatoryReview.submittedEvidenceAndFacts')}</summary>
          <p>{active.authority_reference} · <a href={`/api/documents/${active.evidence_document_id}/file`} target="_blank" rel="noreferrer">{t('zakatRegulatoryReview.openEvidenceDocument')}</a></p>
          <pre dir="ltr" className="zw-decision-facts">{JSON.stringify(active.facts, null, 2)}</pre>
        </details>}
        {active?.can_approve && p.canApprove && p.canViewDocuments && <button className="ac-btn" type="button" disabled={p.busy} onClick={() => void p.write(`/regulatory-decisions/${active.id}/approve`, 'POST', {})}>{t('zakatRegulatoryReview.approveAfterVerifyingEvidence')}</button>}
        {active?.can_end && <button className="ac-btn" type="button" disabled={p.busy} onClick={() => setEnding(active.id)}>{t('zakatRegulatoryReview.endDecision')}</button>}
        {active && ending === active.id && <form className="zw-form zw-form--stack" onSubmit={async (event) => {
          event.preventDefault();
          const reason = new FormData(event.currentTarget).get('reason');
          if (await p.write(`/regulatory-decisions/${active.id}/end`, 'POST', { reason })) setEnding(null);
        }}>
          <label>{t('zakatRegulatoryReview.reasonForEnding')} <input name="reason" required maxLength={2000} /></label>
          <button className="ac-btn" disabled={p.busy}>{t('zakatRegulatoryReview.confirmEnding')}</button>
          <button className="ac-btn" type="button" onClick={() => setEnding(null)}>{t('zakatRegulatoryReview.cancel')}</button>
        </form>}
        {history.some((row) => row.status === 'ended') && <details>
          <summary>{t('zakatRegulatoryReview.endedDecisionHistory')}</summary>
          <ul>{history.filter((row) => row.status === 'ended').map((row) => <li key={row.id}>{row.end_reason}{row.approved_at && row.reviewed_by && <> · {reviewer(row.reviewed_by)} · <bdi>{row.approved_at}</bdi></>}</li>)}</ul>
        </details>}
        {!active && p.reviewed && p.canSubmit && p.canViewDocuments && (formGate !== gate
          ? <button className="ac-btn" type="button" disabled={p.busy} onClick={() => { setFormGate(gate); setInvalid(false); }}>{t('zakatRegulatoryReview.submitEvidenceForReview')}</button>
          : <form className="zw-form zw-form--stack" onSubmit={(event) => void submit(event, gate)}>
            <label>{t('zakatRegulatoryReview.approvedEvidenceDocument')} <select name="document" required defaultValue="">
              <option value="">{t('zakatRegulatoryReview.selectDocument')}</option>
              {p.documents.filter((d) => d.status === 'approved').map((d) => <option value={d.id} key={d.id}>{d.original_filename}</option>)}
            </select></label>
            <label>{t('zakatRegulatoryReview.authorityAndEvidenceLocation')} <input name="reference" required maxLength={2000} /></label>
            {gate === 'B3' ? <>
              <label>{t('zakatRegulatoryReview.periodType')} <select name="activity_period" required>
                <option value="regular">{t('zakatRegulatoryReview.regular')}</option>
                <option value="commencement">{t('zakatRegulatoryReview.commencement')}</option>
                <option value="cessation">{t('zakatRegulatoryReview.cessation')}</option>
              </select></label>
              <label>{t('zakatRegulatoryReview.activityStartOrCessationDate')} <DateInput name="activity_date" /></label>
              <label>{t('zakatRegulatoryReview.roundingSupportedByEvidence')} <select name="rounding" required defaultValue="">
                <option value="">{t('zakatRegulatoryReview.selectMethod')}</option>
                <option>HALF_UP</option><option>HALF_EVEN</option><option>DOWN</option>
              </select></label>
            </> : gate !== 'B9' && <label>{t('zakatRegulatoryReview.evidenceBackedReconciliationFactsJson')}
              <textarea name="facts" required dir="ltr" rows={4} placeholder={examples[gate]} />
            </label>}
            {invalid && <p role="alert">{t('zakatRegulatoryReview.invalidJson')}</p>}
            <button className="ac-btn" disabled={p.busy}>{t('zakatRegulatoryReview.sendForReview')}</button>
            <button className="ac-btn" type="button" onClick={() => setFormGate(null)}>{t('zakatRegulatoryReview.cancel')}</button>
          </form>)}
      </div>;
    })}
    </div>
  </section>;
}
