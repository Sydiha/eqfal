import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import './ZakatWorksheet.css';
import { formatMinorUnits } from '../money-format';
import { localizedAccountName } from './accounting-contracts';
import { ZakatRegulatoryReview, type RegulatoryState } from './ZakatRegulatoryReview';
import { Dialog } from './Dialog';

type Account = { account_id: string; code: string; name: string; name_ar: string | null; name_en?: string | null; statement_category: string; amount_cents: string };
type Classification = { id: string; account_id: string; zakat_type: string; reg_article: string; evidence_document_id: string | null; note: string | null };
type Adjustment = { id: string; description: string; direction: 'add' | 'deduct'; professional_review_required?: boolean; amount: string; reg_article: string; evidence_document_id: string | null; evidence_note: string | null; version: number };
type Eligibility = { id: string; partner_id: string; partner_name: string; ownership_class: string; effective_from: string; effective_to: string | null; evidence_document_id: string; verification_status: string; entity_ultimate_ownership_note: string | null; version: number };
type Gate = { code: string; title: string; blocks_approval: boolean; status: string; article_ref: string };
type Preview = {
  status: 'BLOCKED' | 'COMPONENTS_ONLY';
  calculation_performed: false;
  final_zakat_base_halalas: null;
  payable_amount_halalas: null;
  totals: null | { equityAdditionsHalalas: string; equityReductionsHalalas: string; equityNetHalalas: string; verifiedDeductibleAssetCandidatesHalalas: string; article23ProfitDifferenceHalalas: string };
  lines: { id: string; component: string; direction: string; amountHalalas: string; includedInComponentTotals: boolean }[];
  blockers: { code: string; path: string }[];
  missing_requirements: string[];
  worksheet_blockers: string[];
  blocker_groups: { user_data: string[]; mapping: string[]; regulatory_review: string[] };
};
type OwnershipPartner = { partner_id: string; name: string; ownership_bps4: string; eligibility: null | { ownership_class: string; evidence_document_id: string } };
type Data = RegulatoryState & {
  scope: { unsupported_reason: string | null; fiscal_year: { start_date: string; end_date: string } };
  worksheet: null | { id: string; revision_no: number; status: string; version: number; revision_reason: string | null; non_financing_confirmed: boolean; accounting_records_confirmed: boolean; snapshot_captured_at: string | null; balances_snapshot: { as_of_date: string; accounts: Account[] } | null };
  revisions: { id: string; revision_no: number; status: string; revision_reason: string | null; approved_at: string | null }[];
  classifications: Classification[]; adjustments: Adjustment[]; eligibility: Eligibility[];
  ownership_live: { qualified: boolean; blockers: string[]; as_of_date: string; total_ownership_bps4: string; partners: OwnershipPartner[] };
  gates: Gate[];
  preview: Preview;
  readiness: { preparation_blockers: string[]; gate_blockers: string[]; unclassified_account_count: number; can_submit: boolean; can_approve: boolean };
};
export type ZakatWorksheetProps = {
  yearId: string; canCreate: boolean; canEdit: boolean; canCreateAdjustment: boolean; canEditAdjustment: boolean; canDeleteAdjustment: boolean;
  canSubmit: boolean; canReview: boolean; canApprove: boolean; canCreateOwnership?: boolean; canConfirmOwnership?: boolean; canEditOwnership?: boolean; canViewDocuments?: boolean;
  onUnauthorized: () => void; onChanged?: () => void;
};

const headers = { 'Content-Type': 'application/json' };
const TYPES = ['equity_capital', 'equity_reserve', 'retained_earnings', 'carried_forward_loss', 'treasury_shares', 'provision_equity_like', 'provision_eosb_leave', 'partner_loan_credit_liability', 'partner_loan_credit_equity', 'non_current_liability', 'current_liability', 'deductible_fixed_asset', 'deductible_intangible', 'deductible_spare_or_raw_material', 'statutory_deposit', 'deferred_tax_asset', 'deductible_investment', 'non_deductible_asset', 'other_manual'];
const CLASSES = ['saudi_natural', 'gcc_natural', 'saudi_entity', 'gcc_entity', 'other', 'unknown'];
const CLASSIFIABLE = ['current_asset', 'non_current_asset', 'current_liability', 'non_current_liability', 'equity'];

export function ZakatWorksheet(p: ZakatWorksheetProps) {
  const { t, i18n } = useTranslation();
  const ar = i18n.language === 'ar';
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Data | null>(null);
  const [documents, setDocuments] = useState<{ id: string; original_filename: string; status?: string }[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [entityClass, setEntityClass] = useState('saudi_natural');
  const [endingEligibility, setEndingEligibility] = useState<Eligibility | null>(null);
  const [endDate, setEndDate] = useState('');
  const [endReason, setEndReason] = useState('');
  const [endDateError, setEndDateError] = useState(false);
  const [endReasonError, setEndReasonError] = useState(false);

  const money = (cents: string) => formatMinorUnits(cents);
  const pct = (bps4: string) => (Number(bps4) / 10000).toLocaleString(ar ? 'ar-SA-u-nu-latn' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const blockerLabel = (code: string) => t(`zakatWorksheet.blockers.${code}`, { defaultValue: t('zakatWorksheet.previewRequirements.unknown') });

  const load = useCallback(async () => {
    const base = `/api/zakat-worksheets/${encodeURIComponent(p.yearId)}`;
    const [r, previewResponse] = await Promise.all([fetch(base), fetch(`${base}/preview`)]);
    if (r.status === 401 || previewResponse.status === 401) { p.onUnauthorized(); return; }
    if (!r.ok || !previewResponse.ok) throw new Error();
    setData({ ...(await r.json() as Omit<Data, 'preview'>), preview: await previewResponse.json() as Preview });
  }, [p.yearId]);
  useEffect(() => {
    if (!open || !p.yearId) return;
    void load().catch(() => setError(t('zakatWorksheet.error')));
    if (p.canViewDocuments) {
      void fetch('/api/documents').then(async (r) => { if (r.ok) setDocuments(((await r.json()) as { documents: { id: string; original_filename: string; status?: string }[] }).documents); }).catch(() => undefined);
    }
  }, [open, p.yearId, p.canViewDocuments]);

  const call = async (path: string, method: string, body?: object) => {
    setBusy(true); setError('');
    try {
      const r = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
      if (r.status === 401) { p.onUnauthorized(); return false; }
      if (!r.ok) { const j = (await r.json().catch(() => ({}))) as { code?: string }; setError(j.code ? t(`zakatWorksheet.errors.${j.code}`, { defaultValue: t('zakatWorksheet.error') }) : t('zakatWorksheet.error')); return false; }
      await load(); p.onChanged?.(); return true;
    } finally { setBusy(false); }
  };
  const ws = (path: string, method: string, body?: object) => call(`/api/zakat-worksheets/${encodeURIComponent(p.yearId)}${path}`, method, body);

  const docSelect = (name: string, required = false, defaultValue = '') => (
    p.canViewDocuments
      ? <select name={name} defaultValue={defaultValue} required={required} aria-label={t('zakatWorksheet.evidenceDoc')}><option value="">{t('zakatWorksheet.selectDoc')}</option>{documents.map((d) => <option key={d.id} value={d.id}>{d.original_filename}</option>)}</select>
      : <span className="zw-muted">{t('zakatWorksheet.noDocPermission')}</span>
  );
  const val = (f: FormData, k: string) => { const v = f.get(k); return typeof v === 'string' && v.trim() ? v.trim() : null; };

  const toggle = (
    <button type="button" className="ac-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
      {open ? t('zakatWorksheet.hide') : t('zakatWorksheet.show')}
    </button>
  );
  if (!open) return <section className="zw" aria-labelledby="zw-title"><h3 id="zw-title">{t('zakatWorksheet.title')}</h3><p className="zw-muted">{t('zakatWorksheet.intro')}</p>{toggle}</section>;
  if (!data) return <section className="zw" aria-labelledby="zw-title"><h3 id="zw-title">{t('zakatWorksheet.title')}</h3>{toggle}{error ? <p role="alert">{error}</p> : <p>{t('zakatWorksheet.loading')}</p>}</section>;

  const w = data.worksheet;
  const draft = w?.status === 'draft';
  const classByAccount = new Map(data.classifications.map((c) => [c.account_id, c]));
  const accounts = (w?.balances_snapshot?.accounts ?? []).filter((a) => CLASSIFIABLE.includes(a.statement_category));
  const r = data.readiness;
  const previewGateRows: Gate[] = data.preview.blocker_groups.regulatory_review
    .filter((code) => code.startsWith('B'))
    .map((code) => data.gates.find((gate) => gate.code === code) ?? { code, title: code, article_ref: '—', blocks_approval: true, status: 'unverified' });
  const previewBlockerLabel = (key: string) => t(`zakatWorksheet.previewRequirements.${key}`, { defaultValue: blockerLabel(key) });
  const previewAction = (key: string): { href: string; label: string } | null => {
    const targets: Record<string, string> = {
      worksheet: 'worksheet', balances_not_captured: 'worksheet',
      scope_declaration_missing: 'declarations', account_classifications: 'classification', classification_mapping: 'classification',
      categorized_adjustments: 'adjustments', ownership_eligibility: 'ownership',
      balances_source_drift: 'worksheet', ownership_source_drift: 'worksheet',
    };
    const target = targets[key];
    if (!target) return null;
    const action = key === 'balances_source_drift' || key === 'ownership_source_drift' ? 'refresh' : key === 'classification_mapping' ? 'correctMapping' : target;
    return { href: `#zakat-${target}`, label: t(`zakatWorksheet.previewActions.${action}`) };
  };

  const addEligibility = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = new FormData(e.currentTarget);
    if (await call('/api/zakat-eligibility', 'POST', { partner_id: val(f, 'partner_id'), ownership_class: val(f, 'ownership_class'), effective_from: val(f, 'effective_from'), effective_to: val(f, 'effective_to'), evidence_document_id: val(f, 'evidence_document_id'), entity_ultimate_ownership_note: val(f, 'entity_note'), note: null })) (e.target as HTMLFormElement).reset();
  };
  const saveClassification = (a: Account) => async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = new FormData(e.currentTarget);
    await ws(`/classifications/${a.account_id}`, 'PUT', { zakat_type: val(f, 'zakat_type'), reg_article: val(f, 'reg_article'), evidence_document_id: val(f, 'evidence_document_id'), note: null, version: w!.version });
  };
  const addAdjustment = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = new FormData(e.currentTarget);
    if (await ws('/adjustments', 'POST', { description: val(f, 'description'), direction: val(f, 'direction'), amount: val(f, 'amount'), reg_article: val(f, 'reg_article'), evidence_document_id: val(f, 'evidence_document_id'), evidence_note: val(f, 'evidence_note'), professional_review_required: f.get('professional_review_required') === 'on', version: w!.version })) (e.target as HTMLFormElement).reset();
  };
  const workflow = (name: string, extra: object = {}) => ws(`/${name}`, 'POST', { version: w!.version, ...extra });
  const submitEndEligibility = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const missingDate = !endDate;
    const missingReason = !endReason.trim();
    setEndDateError(missingDate);
    setEndReasonError(missingReason);
    if (missingDate || missingReason || !endingEligibility) return;
    if (await call(`/api/zakat-eligibility/${endingEligibility.id}/end`, 'POST', { version: endingEligibility.version, effective_to: endDate, reason: endReason.trim() })) {
      setEndingEligibility(null); setEndDate(''); setEndReason('');
    }
  };

  return (
    <section className="zw" aria-labelledby="zw-title">
      <h3 id="zw-title">{t('zakatWorksheet.title')}</h3>{toggle}
      {error && <p role="alert" className="zw-error">{error}</p>}
      <nav className="zw-nav" aria-label={t('zakatWorksheet.title')}>
        <div className="zw-nav__stats">
          {w && <span className="ac-badge">{t(`zakatWorksheet.statuses.${w.status}`)}</span>}
          <span className={`ac-badge ${r.unclassified_account_count > 0 ? 'ac-badge--warn' : 'ac-badge--ok'}`}>{t('zakatWorksheet.unclassified')}: <bdi>{r.unclassified_account_count}</bdi></span>
          <span className={`ac-badge ${r.gate_blockers.length > 0 ? 'ac-badge--bad' : 'ac-badge--ok'}`}>{t('zakatWorksheet.gatesTitle')}: <bdi>{r.gate_blockers.length}</bdi></span>
        </div>
        <div className="zw-nav__links">
          <a href="#zakat-ownership">{t('zakatWorksheet.ownershipTitle')}</a>
          <a href="#zakat-worksheet">{t('zakatWorksheet.worksheetTitle')}</a>
          {w && <a href="#zakat-classification">{t('zakatWorksheet.classTitle')}</a>}
          {w && <a href="#zakat-adjustments">{t('zakatWorksheet.adjTitle')}</a>}
          {w && <a href="#zakat-review">{t('zakatWorksheet.reviewTitle')}</a>}
        </div>
      </nav>

      {data.finalization ? <ZakatRegulatoryReview data={data} ar={ar} busy={busy} reviewed={w?.status === 'reviewed'}
        canSubmit={p.canEdit} canApprove={p.canApprove} canViewDocuments={Boolean(p.canViewDocuments)}
        version={w?.version} documents={documents} write={ws}
        blockerLabel={(code) => t(`zakatWorksheet.finalizationBlockers.${code}`, { defaultValue: t(`zakatWorksheet.blockers.${code}`, { defaultValue: `${t('zakatWorksheet.finalizationBlockerAction')} (${code})` }) })}
      /> : <div className="zw-card" role="status">
        <h4>{t('zakatWorksheet.readinessTitle')}</h4>
        <p><strong>{t('zakatWorksheet.payableWithheld')}</strong></p>
      </div>}

      {(!data.finalization || !w || !['reviewed', 'approved'].includes(w.status)) && <div className="zw-card zw-preview" dir={ar ? 'rtl' : 'ltr'} aria-labelledby="zw-preview-title">
        <h4 id="zw-preview-title">{t('zakatWorksheet.previewTitle')}</h4>
        <p className="zw-muted">{t('zakatWorksheet.previewIntro')}</p>
        {data.preview.status === 'BLOCKED' ? <>
          <p className="zw-preview-status" role="status">{t('zakatWorksheet.previewBlocked')}</p>
          {data.preview.blocker_groups.user_data.length > 0 && <section aria-labelledby="zw-user-data-title"><h5 id="zw-user-data-title">{t('zakatWorksheet.blockerSections.userData')}</h5><ul className="zw-preview-requirements">{data.preview.blocker_groups.user_data.map((key) => <li key={key}>{previewBlockerLabel(key)} {previewAction(key) && <>— <a href={previewAction(key)!.href}>{previewAction(key)!.label}</a></>}</li>)}</ul>{data.preview.blocker_groups.user_data.some((key) => !previewAction(key)) && <p className="zw-muted">{t('zakatWorksheet.previewNoAction')}</p>}</section>}
          {data.preview.blocker_groups.mapping.length > 0 && <section aria-labelledby="zw-mapping-title"><h5 id="zw-mapping-title">{t('zakatWorksheet.blockerSections.mapping')}</h5><ul className="zw-preview-requirements">{data.preview.blocker_groups.mapping.map((key) => <li key={key}>{previewBlockerLabel(key)} {previewAction(key) && <>— <a href={previewAction(key)!.href}>{previewAction(key)!.label}</a></>}</li>)}</ul></section>}
          {data.preview.blocker_groups.regulatory_review.length > 0 && <section aria-labelledby="zw-regulatory-title"><h5 id="zw-regulatory-title">{t('zakatWorksheet.blockerSections.regulatory')}</h5>
            <p className="zw-muted">{t('zakatWorksheet.previewAuthorizedReview')}</p>
            {data.preview.blocker_groups.regulatory_review.includes('regulatory_decision_evidence') && <p>{previewBlockerLabel('regulatory_decision_evidence')}</p>}
            <div className="table-wrap"><table className="ac-table"><caption className="zw-caption">{t('zakatWorksheet.gatesTitle')}</caption><thead><tr><th>{t('zakatWorksheet.gate')}</th><th>{t('zakatWorksheet.reference')}</th><th>{t('zakatWorksheet.statusLabel')}</th><th>{t('zakatWorksheet.blocksApproval')}</th></tr></thead>
              <tbody>{previewGateRows.map((g) => <tr key={g.code}><td>{t(`zakatWorksheet.gates.${g.code}`, { defaultValue: g.title })}</td><td><bdi>{g.article_ref}</bdi></td><td><span className={`ac-badge ${g.status === 'verified' ? 'ac-badge--ok' : 'ac-badge--warn'}`}>{t(`zakatWorksheet.gateStatus.${g.status}`)}</span></td><td>{g.blocks_approval ? t('zakatWorksheet.yes') : t('zakatWorksheet.no')}</td></tr>)}</tbody></table></div>
          </section>}
        </> : <>
          <p className="zw-preview-status">{t('zakatWorksheet.previewComponentsOnly')}</p>
          <div className="zw-preview-lines">{data.preview.lines.map((line) => <div className="zw-preview-line" key={line.id}>
            <span>{t(`zakatWorksheet.previewComponents.${line.component}`, { defaultValue: line.component })}</span>
            <bdi className="zw-num">{money(line.amountHalalas)}</bdi>
          </div>)}</div>
        </>}
        <p className="zw-muted">{t('zakatWorksheet.previewNoPayable')}</p>
      </div>}

      <div className="zw-pair">
      <div className="zw-card" id="zakat-ownership">
        <h4>{t('zakatWorksheet.ownershipTitle')}</h4>
        <p>{t('zakatWorksheet.asOf')}: <bdi>{data.ownership_live.as_of_date}</bdi> · <span className={`ac-badge ${data.ownership_live.qualified ? 'ac-badge--ok' : 'ac-badge--bad'}`}>{data.ownership_live.qualified ? t('zakatWorksheet.qualified') : t('zakatWorksheet.notQualified')}</span></p>
        {data.ownership_live.partners.length > 0 && <div className="table-wrap"><table className="ac-table"><thead><tr><th>{t('zakatWorksheet.partner')}</th><th>{t('zakatWorksheet.percent')}</th><th>{t('zakatWorksheet.ownershipClass')}</th></tr></thead>
          <tbody>{data.ownership_live.partners.map((o) => <tr key={o.partner_id}><td>{o.name}</td><td>{pct(o.ownership_bps4)}%</td><td>{o.eligibility ? t(`zakatWorksheet.classes.${o.eligibility.ownership_class}`) : t('zakatWorksheet.noEligibility')}</td></tr>)}</tbody></table></div>}
        <h5>{t('zakatWorksheet.eligibilityTitle')}</h5>
        {data.eligibility.length === 0 ? <p className="zw-muted">{t('zakatWorksheet.noEligibilityRows')}</p> :
          <div className="table-wrap"><table className="ac-table"><thead><tr><th>{t('zakatWorksheet.partner')}</th><th>{t('zakatWorksheet.ownershipClass')}</th><th>{t('zakatWorksheet.effectiveFrom')}</th><th>{t('zakatWorksheet.effectiveTo')}</th><th>{t('zakatWorksheet.statusLabel')}</th><th /></tr></thead>
            <tbody>{data.eligibility.map((e) => <tr key={e.id}><td>{e.partner_name}</td><td>{t(`zakatWorksheet.classes.${e.ownership_class}`)}</td><td><bdi>{e.effective_from}</bdi></td><td><bdi>{e.effective_to ?? '—'}</bdi></td><td>{t(`zakatWorksheet.verification.${e.verification_status}`)}</td>
              <td className="zw-actions">
                {e.verification_status === 'unconfirmed' && p.canConfirmOwnership && <button type="button" className="ac-btn" disabled={busy} onClick={() => void call(`/api/zakat-eligibility/${e.id}/confirm`, 'POST', { version: e.version })}>{t('zakatWorksheet.confirm')}</button>}
                {e.verification_status === 'unconfirmed' && p.canEditOwnership && <button type="button" className="ac-btn" disabled={busy} onClick={() => void call(`/api/zakat-eligibility/${e.id}`, 'DELETE', { version: e.version })}>{t('zakatWorksheet.remove')}</button>}
                {e.verification_status === 'confirmed' && !e.effective_to && p.canEditOwnership && <button type="button" className="ac-btn" disabled={busy} onClick={() => { setEndingEligibility(e); setEndDate(data.ownership_live.as_of_date); setEndReason(''); setEndDateError(false); setEndReasonError(false); }}>{t('zakatWorksheet.end')}</button>}
              </td></tr>)}</tbody></table></div>}
        {p.canCreateOwnership && <details className="zw-disclosure" open={data.eligibility.length === 0}><summary>{t('zakatWorksheet.addEligibility')}</summary><form className="zw-form" onSubmit={(e) => void addEligibility(e)}>
          <label>{t('zakatWorksheet.partner')}<select name="partner_id" required>{data.ownership_live.partners.map((o) => <option key={o.partner_id} value={o.partner_id}>{o.name}</option>)}</select></label>
          <label>{t('zakatWorksheet.ownershipClass')}<select name="ownership_class" value={entityClass} onChange={(e) => setEntityClass(e.target.value)}>{CLASSES.map((c) => <option key={c} value={c}>{t(`zakatWorksheet.classes.${c}`)}</option>)}</select></label>
          <label>{t('zakatWorksheet.effectiveFrom')}<input name="effective_from" type="date" required /></label>
          <label>{t('zakatWorksheet.effectiveTo')}<input name="effective_to" type="date" /></label>
          <label>{t('zakatWorksheet.evidenceDoc')}{docSelect('evidence_document_id', true)}</label>
          {entityClass.endsWith('_entity') && <label>{t('zakatWorksheet.entityNote')}<textarea name="entity_note" required maxLength={2000} /></label>}
          <button className="ac-btn ac-btn--primary" disabled={busy || !p.canViewDocuments}>{t('zakatWorksheet.addEligibility')}</button>
        </form></details>}
      </div>

      <div className="zw-card" id="zakat-worksheet">
        <h4>{t('zakatWorksheet.worksheetTitle')}</h4>
        {!w ? <>{p.canCreate && !data.scope.unsupported_reason && <button type="button" className="ac-btn ac-btn--primary" disabled={busy} onClick={() => void ws('', 'POST', {})}>{t('zakatWorksheet.create')}</button>}{!p.canCreate && <p className="zw-muted">{t('zakatWorksheet.notStarted')}</p>}</> : <>
          <p>{t('zakatWorksheet.revision')} <bdi>{w.revision_no}</bdi> · <span className="ac-badge">{t(`zakatWorksheet.statuses.${w.status}`)}</span>{w.revision_reason && <> · {t('zakatWorksheet.revisionReason')}: {w.revision_reason}</>}</p>
          {!draft && <p className="zw-muted" role="status">{t(`zakatWorksheet.readOnly.${w.status}`, { defaultValue: t('zakatWorksheet.readOnly.default') })}</p>}
          {draft && !p.canEdit && <p className="zw-muted" role="status">{t('zakatWorksheet.readOnly.noEdit')}</p>}
          {w.snapshot_captured_at && <p className="zw-muted">{t('zakatWorksheet.capturedAt')}: <bdi>{w.snapshot_captured_at}</bdi></p>}
          <fieldset id="zakat-declarations" className="zw-declarations" disabled={!draft || !p.canEdit || busy}><legend>{t('zakatWorksheet.declarations')}</legend>
            <label className="zw-check"><input type="checkbox" checked={w.non_financing_confirmed} onChange={(e) => void ws('/declarations', 'PATCH', { non_financing_confirmed: e.target.checked, accounting_records_confirmed: w.accounting_records_confirmed, version: w.version })} /> {t('zakatWorksheet.nonFinancing')}</label>
            <label className="zw-check"><input type="checkbox" checked={w.accounting_records_confirmed} onChange={(e) => void ws('/declarations', 'PATCH', { non_financing_confirmed: w.non_financing_confirmed, accounting_records_confirmed: e.target.checked, version: w.version })} /> {t('zakatWorksheet.accountingRecords')}</label>
          </fieldset>
          {draft && p.canEdit && <button type="button" className="ac-btn" disabled={busy} onClick={() => void ws('/refresh', 'POST', { version: w.version })}>{t('zakatWorksheet.refresh')}</button>}
        </>}
      </div>

      </div>

      {w && <div className="zw-card" id="zakat-classification">
        <h4>{t('zakatWorksheet.classTitle')}</h4>
        <p className="zw-muted">{t('zakatWorksheet.classHelp')}</p>
        {draft && !p.canEdit && <p className="zw-muted" role="status">{t('zakatWorksheet.readOnly.noEdit')}</p>}
        <div className="table-wrap"><table className="ac-table zw-class-table"><thead><tr><th>{t('zakatWorksheet.account')}</th><th>{t('zakatWorksheet.category')}</th><th>{t('zakatWorksheet.balance')}</th><th>{t('zakatWorksheet.classification')}</th></tr></thead>
          <tbody>{accounts.map((a) => { const c = classByAccount.get(a.account_id); const name = localizedAccountName(a, i18n.language); return (
            <tr key={`${a.account_id}-${c?.zakat_type ?? 'none'}-${w.version}`}><td data-label={t('zakatWorksheet.account')}><bdi>{a.code}</bdi> {name}</td><td data-label={t('zakatWorksheet.category')}>{t(`zakatWorksheet.categories.${a.statement_category}`)}</td><td className="zw-num" data-label={t('zakatWorksheet.balance')}><bdi>{money(a.amount_cents)}</bdi></td>
              <td data-label={t('zakatWorksheet.classification')}>{draft && p.canEdit ? <form className="zw-inline zw-class-form" onSubmit={(e) => void saveClassification(a)(e)}>
                <select name="zakat_type" defaultValue={c?.zakat_type ?? ''} required aria-label={t('zakatWorksheet.classification')}><option value="">{t('zakatWorksheet.unclassified')}</option>{TYPES.map((x) => <option key={x} value={x}>{t(`zakatWorksheet.types.${x}`)}</option>)}</select>
                <input name="reg_article" defaultValue={c?.reg_article ?? ''} required maxLength={100} placeholder={t('zakatWorksheet.article')} aria-label={t('zakatWorksheet.article')} />
                {docSelect('evidence_document_id', false, c?.evidence_document_id ?? '')}
                <button className="ac-btn" disabled={busy}>{t('zakatWorksheet.save')}</button>
                {c && <button type="button" className="ac-btn" disabled={busy} onClick={() => void ws(`/classifications/${a.account_id}`, 'DELETE', { version: w.version })}>{t('zakatWorksheet.clear')}</button>}
              </form> : c ? <span>{t(`zakatWorksheet.types.${c.zakat_type}`)} — <bdi>{c.reg_article}</bdi></span> : <span className="ac-badge ac-badge--warn">{t('zakatWorksheet.unclassified')}</span>}</td></tr>); })}</tbody></table></div>
      </div>}

      {w && <div className="zw-card" id="zakat-adjustments">
        <h4>{t('zakatWorksheet.adjTitle')}</h4>
        {data.adjustments.length === 0 ? <p className="zw-muted">{t('zakatWorksheet.noAdjustments')}</p> :
          <div className="table-wrap"><table className="ac-table"><thead><tr><th>{t('zakatWorksheet.description')}</th><th>{t('zakatWorksheet.direction')}</th><th>{t('zakatWorksheet.amount')}</th><th>{t('zakatWorksheet.article')}</th><th>{t('zakatWorksheet.evidence')}</th><th /></tr></thead>
            <tbody>{data.adjustments.map((a) => <tr key={a.id}><td>{a.description}{a.professional_review_required && <> <span className="ac-badge ac-badge--warn">{t('zakatWorksheet.professionalReviewFlag')}</span></>}</td><td>{t(`zakatWorksheet.directions.${a.direction}`)}</td><td className="zw-num"><bdi>{a.amount}</bdi></td><td><bdi>{a.reg_article}</bdi></td><td>{a.evidence_document_id ? documents.find((d) => d.id === a.evidence_document_id)?.original_filename ?? t('zakatWorksheet.document') : a.evidence_note}</td>
              <td>{draft && p.canDeleteAdjustment && <button type="button" className="ac-btn" disabled={busy} onClick={() => void ws(`/adjustments/${a.id}`, 'DELETE', { version: w.version })}>{t('zakatWorksheet.delete')}</button>}</td></tr>)}</tbody></table></div>}
        {draft && p.canCreateAdjustment && <details className="zw-disclosure" open={data.adjustments.length === 0}><summary>{t('zakatWorksheet.addAdjustment')}</summary><form className="zw-form zw-form--adj" onSubmit={(e) => void addAdjustment(e)}>
          <label className="zw-wide">{t('zakatWorksheet.description')}<input name="description" required maxLength={500} /></label>
          <label>{t('zakatWorksheet.direction')}<select name="direction"><option value="add">{t('zakatWorksheet.directions.add')}</option><option value="deduct">{t('zakatWorksheet.directions.deduct')}</option></select></label>
          <label>{t('zakatWorksheet.amount')}<input name="amount" required inputMode="decimal" pattern="(?:0|[1-9][0-9]{0,15})\.[0-9]{2}" placeholder="0.00" dir="ltr" /></label>
          <label>{t('zakatWorksheet.article')}<input name="reg_article" required maxLength={100} /></label>
          <label>{t('zakatWorksheet.evidenceDoc')}{docSelect('evidence_document_id')}</label>
          <label className="zw-wide">{t('zakatWorksheet.evidenceNote')}<input name="evidence_note" maxLength={2000} /></label>
          <label className="zw-check"><input type="checkbox" name="professional_review_required" /> {t('zakatWorksheet.professionalReview')}</label>
          <button className="ac-btn ac-btn--primary" disabled={busy}>{t('zakatWorksheet.addAdjustment')}</button>
        </form></details>}
      </div>}

      {w && <div className="zw-card zw-review-card" id="zakat-review">
        <h4>{t('zakatWorksheet.reviewTitle')}</h4>
        {(['in_review', 'reviewed', 'approved'].includes(w.status)) && <label className="zw-reason">{t('zakatWorksheet.reason')}<input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} /></label>}
        <div className="zw-actions">
          {w.status === 'draft' && p.canSubmit && <button type="button" className="ac-btn ac-btn--primary" disabled={busy || !r.can_submit} onClick={() => void workflow('submit')}>{t('zakatWorksheet.submit')}</button>}
          {w.status === 'in_review' && p.canReview && <button type="button" className="ac-btn ac-btn--primary" disabled={busy || !r.can_submit} onClick={() => void workflow('review')}>{t('zakatWorksheet.review')}</button>}
          {w.status === 'reviewed' && p.canApprove && <button type="button" className="ac-btn ac-btn--primary" disabled={busy || !r.can_approve} onClick={() => void workflow('approve')}>{t('zakatWorksheet.approve')}</button>}
          {['in_review', 'reviewed'].includes(w.status) && p.canReview && <button type="button" className="ac-btn" disabled={busy || !reason.trim()} onClick={() => void workflow('return', { reason }).then((ok) => { if (ok) setReason(''); })}>{t('zakatWorksheet.return')}</button>}
          {['reviewed', 'approved'].includes(w.status) && p.canApprove && <button type="button" className="ac-btn" disabled={busy || !reason.trim()} onClick={() => void workflow('revise', { reason }).then((ok) => { if (ok) setReason(''); })}>{t('zakatWorksheet.revise')}</button>}
        </div>
        {w.status === 'reviewed' && r.gate_blockers.length > 0 && <p className="zw-error">{t('zakatWorksheet.approvalBlocked', { gates: r.gate_blockers.map((c) => t(`zakatWorksheet.gates.${c}`, { defaultValue: c })).join('، ') })}</p>}
        <h5>{t('zakatWorksheet.revisionsTitle')}</h5>
        <ul>{data.revisions.map((v) => <li key={v.id}><bdi>#{v.revision_no}</bdi> — {t(`zakatWorksheet.statuses.${v.status}`)}{v.revision_reason ? ` — ${v.revision_reason}` : ''}</li>)}</ul>
      </div>}
      {endingEligibility && <Dialog title={t('zakatWorksheet.end')} busy={busy} onClose={() => setEndingEligibility(null)}>
        <form noValidate onSubmit={(event) => void submitEndEligibility(event)}>
          <label>{t('zakatWorksheet.effectiveTo')}<input autoFocus type="date" value={endDate} onChange={(event) => { setEndDate(event.target.value); if (event.target.value) setEndDateError(false); }} aria-invalid={endDateError} aria-describedby={endDateError ? 'zakat-end-date-error' : undefined}/></label>
          {endDateError && <p id="zakat-end-date-error" role="alert" className="zw-error">{t('common.required')}</p>}
          <label>{t('zakatWorksheet.endReasonPrompt')}<textarea value={endReason} onChange={(event) => { setEndReason(event.target.value); if (event.target.value.trim()) setEndReasonError(false); }} aria-invalid={endReasonError} aria-describedby={endReasonError ? 'zakat-end-reason-error' : undefined}/></label>
          {endReasonError && <p id="zakat-end-reason-error" role="alert" className="zw-error">{t('common.required')}</p>}
          <div className="zw-actions"><button type="button" className="ac-btn" disabled={busy} onClick={() => setEndingEligibility(null)}>{t('common.cancel')}</button><button type="submit" className="ac-btn ac-btn--primary" disabled={busy}>{t('common.confirm')}</button></div>
        </form>
      </Dialog>}
    </section>
  );
}
