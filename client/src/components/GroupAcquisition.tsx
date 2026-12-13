import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { StatusBadge, WorkspaceState } from './SharedUI';
import { Field, FieldErrors, focusFirstInvalid, hasErrors } from './GroupFields';
import { Detail, GroupAccount, GroupApiError, groupApi, jsonInit } from './groupApi';
import { ReasonDialog, useGroupError } from './GroupAccounting';

type Tax = { id: string; group_company_id: string; effective_from: string; effective_to: string | null; deferred_tax_applicable: boolean; tax_rate: string; evidence_reference: string; status: string; version: number };
type Line = { kind: 'equity' | 'fair_value'; group_account_id: string; book_amount: string; fair_value_amount: string | null; life_months: number | null; expense_group_account_id: string | null };
type Meas = { id: string; investee_group_company_id: string; acquisition_date: string; parent_percentage: string; nci_basis: string; rule_set: string | null; status: string; version: number; investment_carrying_amount: string; lines: Line[] };
type Input = { id: string; measurement_id: string; period_start: string; period_end: string; dividends_declared_total: string; goodwill_impairment: string; contingent_change: string; status: string; version: number };
type Ov = { roles: Array<{ role: string; group_account_id: string }>; supported_roles: string[]; tax_settings: Tax[]; measurements: Meas[]; period_inputs: Input[] };
type Acq = { id: string; investee_group_company_id: string; acquisition_date: string; status: string };
const ROLE_TYPES: Record<string, string[]> = { goodwill: ['asset'], goodwill_amortisation_expense: ['expense'], goodwill_impairment_expense: ['expense'], nci_equity: ['equity'], nci_attribution: ['equity'], retained_earnings_opening: ['equity'],
  deferred_tax_liability: ['liability'], deferred_tax_asset: ['asset'], deferred_tax_expense: ['expense'], bargain_purchase_gain: ['revenue'], acquisition_cost_expense: ['expense'] };
const MONEY = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/, SIGNED = /^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/, PCT = /^(?:100(?:\.0{1,4})?|\d{1,2}(?:\.\d{1,4})?)$/;

/** Acquisition-accounting inputs (Batch 2A). The server re-validates everything; this screen only collects accountant-approved inputs. */
export function GroupAcquisition({ detail, acquisitions, has, onUnauthorized }: { detail: Detail; acquisitions: Acq[]; has: (c: string) => boolean; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation(); const gErr = useGroupError(); const ar = i18n.language.startsWith('ar');
  const g = detail.group.id;
  const err = useCallback((e: unknown) => (e instanceof GroupApiError && e.code && i18n.exists(`groupAcquisition.errors.${e.code}`) ? t(`groupAcquisition.errors.${e.code}`) : gErr(e)), [i18n, t, gErr]);
  const [ov, setOv] = useState<Ov | null>(null); const [accounts, setAccounts] = useState<GroupAccount[]>([]); const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { const o = await groupApi<Partial<Ov>>(`/api/groups/${g}/acquisition-accounting`, undefined, onUnauthorized); setOv({ roles: o.roles ?? [], supported_roles: o.supported_roles ?? [], tax_settings: o.tax_settings ?? [], measurements: o.measurements ?? [], period_inputs: o.period_inputs ?? [] });
      const a = await groupApi<GroupAccount[]>(`/api/groups/${g}/accounts`, undefined, onUnauthorized); setAccounts(Array.isArray(a) ? a : []); setMsg(null); } catch (e) { setMsg(err(e)); }
  }, [g, onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); setMsg(null); await load(); } catch (e) { setMsg(err(e)); } };
  const co = (id: string) => { const c = detail.companies.find((x) => x.id === id); return !c ? '—' : c.accessible ? ((ar && c.name_ar ? c.name_ar : c.name) ?? '') : t('groupAccounting.inaccessible'); };
  const acctName = (id: string) => { const a = accounts.find((x) => x.id === id); return a ? `${a.code} ${ar ? a.name_ar : a.name_en}` : '—'; };
  const [dlg, setDlg] = useState<'tax' | 'meas' | 'input' | null>(null); const [withdraw, setWithdraw] = useState<{ url: string; version: number } | null>(null);
  if (!ov) return msg ? <WorkspaceState tone="error">{msg}</WorkspaceState> : <WorkspaceState>{t('groupAcquisition.loading')}</WorkspaceState>;
  const canDraft = has('group.ownership.manage'), canApprove = has('group.assessment.approve'), canRoles = has('group.chart.manage');
  const rowActions = (base: string, r: { id: string; status: string; version: number }) => <>
    {r.status === 'draft' && canApprove && <button type="button" onClick={() => void act(() => groupApi(`${base}/${r.id}/approve`, jsonInit('POST', { version: r.version }), onUnauthorized))}>{t('groupAcquisition.approve')}</button>}
    {((r.status === 'draft' && canDraft) || (r.status === 'approved' && canApprove)) && <button type="button" onClick={() => setWithdraw({ url: `${base}/${r.id}/withdraw`, version: r.version })}>{t('groupAcquisition.withdraw')}</button>}</>;
  const badge = (s: string) => <StatusBadge status={s === 'approved' ? 'open' : s === 'draft' ? 'draft' : 'closed'}>{t(`groupAcquisition.statusValues.${s}`)}</StatusBadge>;
  const base = `/api/groups/${g}`;
  return <div className="ga-section" data-testid="group-acquisition">
    <h3>{t('groupAcquisition.title')}</h3>
    <div className="ga-banner" role="note">{t('groupAcquisition.notice')}</div>
    {msg && <WorkspaceState tone="error">{msg}</WorkspaceState>}

    <h4>{t('groupAcquisition.roles.heading')}</h4><p className="ga-small">{t('groupAcquisition.roles.help')}</p>
    <div className="pt-form">{ov.supported_roles.map((role) => {
      const cur = ov.roles.find((x) => x.role === role)?.group_account_id ?? '';
      return <Field key={role} label={t(`groupAcquisition.roles.names.${role}`)}>{(c) => <select {...c} disabled={!canRoles} value={cur} onChange={(e) => void act(() => groupApi(`${base}/consolidation-roles/${role}`, jsonInit('PUT', { group_account_id: e.target.value || null }), onUnauthorized))}>
        <option value="">{t('groupAcquisition.choose')}</option>{accounts.filter((a) => a.is_active && (ROLE_TYPES[role] ?? []).includes(a.account_type)).map((a) => <option key={a.id} value={a.id}>{a.code} {ar ? a.name_ar : a.name_en}</option>)}</select>}</Field>;
    })}</div>

    <h4>{t('groupAcquisition.tax.heading')}</h4><p className="ga-small">{t('groupAcquisition.tax.help')}</p>
    {canDraft && <button type="button" className="pt-primary" onClick={() => setDlg('tax')}>{t('groupAcquisition.tax.new')}</button>}
    {ov.tax_settings.length === 0 ? <WorkspaceState>{t('groupAcquisition.tax.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAcquisition.tax.company')}</th><th>{t('groupAcquisition.from')}</th><th>{t('groupAcquisition.tax.applicable')}</th><th>{t('groupAcquisition.tax.rate')}</th><th>{t('groupAcquisition.status')}</th><th>{t('groupAcquisition.actions')}</th></tr></thead><tbody>
      {ov.tax_settings.map((x) => <tr key={x.id}><td data-label={t('groupAcquisition.tax.company')}>{co(x.group_company_id)}</td><td data-label={t('groupAcquisition.from')}><bdi dir="ltr">{x.effective_from}</bdi></td><td data-label={t('groupAcquisition.tax.applicable')}>{x.deferred_tax_applicable ? t('groupAcquisition.tax.yes') : t('groupAcquisition.tax.no')}</td>
        <td data-label={t('groupAcquisition.tax.rate')}><bdi dir="ltr">{x.tax_rate}</bdi></td><td data-label={t('groupAcquisition.status')}>{badge(x.status)}</td><td data-label={t('groupAcquisition.actions')}>{rowActions(`${base}/tax-settings`, x)}</td></tr>)}</tbody></table></div>}

    <h4>{t('groupAcquisition.meas.heading')}</h4><p className="ga-small">{t('groupAcquisition.meas.help')}</p>
    {canDraft && <button type="button" className="pt-primary" onClick={() => setDlg('meas')}>{t('groupAcquisition.meas.new')}</button>}
    {ov.measurements.length === 0 ? <WorkspaceState>{t('groupAcquisition.meas.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAcquisition.tax.company')}</th><th>{t('groupAcquisition.meas.acquisition')}</th><th>{t('groupAcquisition.meas.ownership')}</th><th>{t('groupAcquisition.meas.nciBasis')}</th><th>{t('groupAcquisition.meas.ruleSet')}</th><th>{t('groupAcquisition.status')}</th><th>{t('groupAcquisition.actions')}</th></tr></thead><tbody>
      {ov.measurements.map((m) => <tr key={m.id}><td data-label={t('groupAcquisition.tax.company')}>{co(m.investee_group_company_id)}</td><td data-label={t('groupAcquisition.meas.acquisition')}><bdi dir="ltr">{m.acquisition_date}</bdi></td><td data-label={t('groupAcquisition.meas.ownership')}><bdi dir="ltr">{m.parent_percentage}%</bdi></td>
        <td data-label={t('groupAcquisition.meas.nciBasis')}>{t(m.nci_basis === 'fair_value' ? 'groupAcquisition.meas.fair_value' : 'groupAcquisition.meas.proportionate')}</td><td data-label={t('groupAcquisition.meas.ruleSet')}>{m.rule_set ? t(`groupAcquisition.meas.ruleSets.${m.rule_set}`) : '—'}</td>
        <td data-label={t('groupAcquisition.status')}>{badge(m.status)}</td><td data-label={t('groupAcquisition.actions')}>{rowActions(`${base}/acquisition-measurements`, m)}</td></tr>)}</tbody></table></div>}

    <h4>{t('groupAcquisition.inputs.heading')}</h4><p className="ga-small">{t('groupAcquisition.inputs.help')}</p>
    {canDraft && ov.measurements.some((m) => m.status === 'approved') && <button type="button" className="pt-primary" onClick={() => setDlg('input')}>{t('groupAcquisition.inputs.new')}</button>}
    {ov.period_inputs.length === 0 ? <WorkspaceState>{t('groupAcquisition.inputs.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table ga-stack"><thead><tr><th>{t('groupAcquisition.inputs.periodStart')}</th><th>{t('groupAcquisition.inputs.periodEnd')}</th><th>{t('groupAcquisition.inputs.dividends')}</th><th>{t('groupAcquisition.inputs.impairment')}</th><th>{t('groupAcquisition.status')}</th><th>{t('groupAcquisition.actions')}</th></tr></thead><tbody>
      {ov.period_inputs.map((i) => <tr key={i.id}><td data-label={t('groupAcquisition.inputs.periodStart')}><bdi dir="ltr">{i.period_start}</bdi></td><td data-label={t('groupAcquisition.inputs.periodEnd')}><bdi dir="ltr">{i.period_end}</bdi></td><td data-label={t('groupAcquisition.inputs.dividends')}><bdi dir="ltr">{i.dividends_declared_total}</bdi></td>
        <td data-label={t('groupAcquisition.inputs.impairment')}><bdi dir="ltr">{i.goodwill_impairment}</bdi></td><td data-label={t('groupAcquisition.status')}>{badge(i.status)}</td><td data-label={t('groupAcquisition.actions')}>{rowActions(`${base}/acquisition-inputs`, i)}</td></tr>)}</tbody></table></div>}

    {dlg === 'tax' && <TaxDialog companies={detail.companies.filter((c) => c.is_active && c.accessible && !c.is_parent)} onClose={() => setDlg(null)} onSave={async (b) => { await groupApi(`${base}/tax-settings`, jsonInit('POST', b), onUnauthorized); setDlg(null); await load(); }} />}
    {dlg === 'meas' && <MeasDialog acquisitions={acquisitions.filter((a) => a.status === 'approved' && !ov.measurements.some((m) => m.status !== 'withdrawn' && m.investee_group_company_id === a.investee_group_company_id && m.acquisition_date === a.acquisition_date))} co={co} accounts={accounts.filter((a) => a.is_active)} ar={ar}
      onClose={() => setDlg(null)} onSave={async (b) => { await groupApi(`${base}/acquisition-measurements`, jsonInit('POST', b), onUnauthorized); setDlg(null); await load(); }} />}
    {dlg === 'input' && <InputDialog measurements={ov.measurements.filter((m) => m.status === 'approved')} co={co} onClose={() => setDlg(null)} onSave={async (b) => { await groupApi(`${base}/acquisition-inputs`, jsonInit('POST', b), onUnauthorized); setDlg(null); await load(); }} />}
    {withdraw && <ReasonDialog title={t('groupAcquisition.withdraw')} onClose={() => setWithdraw(null)} onSave={async (r) => { await groupApi(withdraw.url, jsonInit('POST', { version: withdraw.version, reason: r }), onUnauthorized); setWithdraw(null); await load(); }} />}
    <span hidden>{acctName('')}</span>
  </div>;
}

function useSubmit(onSave: (b: Record<string, unknown>) => Promise<void>) {
  const { t, i18n } = useTranslation(); const gErr = useGroupError();
  const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<FieldErrors>({});
  const run = (ev: FormEvent, e: FieldErrors, body: () => Record<string, unknown>) => {
    ev.preventDefault(); const form = ev.currentTarget as HTMLElement; setFe(e);
    if (hasErrors(e)) { setM(t('groupAcquisition.fixBelow')); focusFirstInvalid(form); return; }
    setM(null);
    onSave(body()).catch((x) => setM(x instanceof GroupApiError && x.code && i18n.exists(`groupAcquisition.errors.${x.code}`) ? t(`groupAcquisition.errors.${x.code}`) : gErr(x)));
  };
  return { m, fe, run };
}
const req = (t: (k: string) => string, v: string) => (v.trim() ? undefined : t('groupAcquisition.required'));
const bad = (t: (k: string) => string, v: string, re: RegExp) => (!v.trim() ? t('groupAcquisition.required') : re.test(v.trim()) ? undefined : t('groupAcquisition.invalid'));
const compact = (o: Record<string, string | undefined>): FieldErrors => Object.fromEntries(Object.entries(o).filter(([, v]) => v)) as FieldErrors;

function TaxDialog({ companies, onClose, onSave }: { companies: Detail['companies']; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t, i18n } = useTranslation(); const ar = i18n.language.startsWith('ar'); const { m, fe, run } = useSubmit(onSave);
  const [co, setCo] = useState(''); const [from, setFrom] = useState(''); const [applicable, setApplicable] = useState(true); const [rate, setRate] = useState(''); const [ev, setEv] = useState(''); const [ref, setRef] = useState('');
  return <Dialog title={t('groupAcquisition.tax.new')} onClose={onClose} className="ga-dialog"><form className="pt-form" noValidate onSubmit={(e) => run(e, compact({ co: req(t, co), from: req(t, from), rate: bad(t, rate, PCT), ev: req(t, ev) }), () => ({ group_company_id: co, effective_from: from, deferred_tax_applicable: applicable, tax_rate: rate.trim(), evidence_reference: ev.trim(), accountant_reference: ref.trim() || undefined }))}>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <Field label={t('groupAcquisition.tax.company')} error={fe['co']}>{(c) => <select {...c} value={co} onChange={(e) => setCo(e.target.value)}><option value="">{t('groupAcquisition.choose')}</option>{companies.map((x) => <option key={x.id} value={x.id}>{(ar && x.name_ar ? x.name_ar : x.name) ?? ''}</option>)}</select>}</Field>
    <Field label={t('groupAcquisition.from')} error={fe['from']}>{(c) => <input {...c} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.tax.applicable')}>{(c) => <select {...c} value={applicable ? 'y' : 'n'} onChange={(e) => setApplicable(e.target.value === 'y')}><option value="y">{t('groupAcquisition.tax.yes')}</option><option value="n">{t('groupAcquisition.tax.no')}</option></select>}</Field>
    <Field label={t('groupAcquisition.tax.rate')} error={fe['rate']}>{(c) => <input {...c} dir="ltr" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.evidence')} error={fe['ev']}>{(c) => <input {...c} maxLength={500} value={ev} onChange={(e) => setEv(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.tax.accountantRef')}>{(c) => <input {...c} maxLength={300} value={ref} onChange={(e) => setRef(e.target.value)} />}</Field>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAcquisition.cancel')}</button><button type="submit" className="pt-primary">{t('groupAcquisition.save')}</button></div></form></Dialog>;
}

type LineDraft = { kind: 'equity' | 'fair_value'; account: string; book: string; fair: string; life: string; expense: string; dta: string };
const emptyLine = (kind: LineDraft['kind']): LineDraft => ({ kind, account: '', book: '', fair: '', life: '', expense: '', dta: '' });
function MeasDialog({ acquisitions, co, accounts, ar, onClose, onSave }: { acquisitions: Acq[]; co: (id: string) => string; accounts: GroupAccount[]; ar: boolean; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const { m, fe, run } = useSubmit(onSave);
  const [acq, setAcq] = useState(''); const [pct, setPct] = useState(''); const [nci, setNci] = useState('proportionate'); const [nciFv, setNciFv] = useState(''); const [life, setLife] = useState(''); const [costs, setCosts] = useState('0.00'); const [loc, setLoc] = useState('expensed_in_parent_pl');
  const [cont, setCont] = useState('0.00'); const [contCls, setContCls] = useState('none'); const [prob, setProb] = useState(false); const [invAcc, setInvAcc] = useState(''); const [invAmt, setInvAmt] = useState(''); const [barg, setBarg] = useState(''); const [ev, setEv] = useState('');
  const [lines, setLines] = useState<LineDraft[]>([emptyLine('equity')]);
  const set = (i: number, p: Partial<LineDraft>) => setLines((ls) => ls.map((l, n) => (n === i ? { ...l, ...p } : l)));
  const name = (a: GroupAccount) => `${a.code} ${ar ? a.name_ar : a.name_en}`;
  const submit = (e: FormEvent) => {
    const errs: Record<string, string | undefined> = { acq: req(t, acq), pct: bad(t, pct, PCT), invAcc: req(t, invAcc), invAmt: bad(t, invAmt, MONEY), costs: bad(t, costs, MONEY), cont: bad(t, cont, MONEY), ev: req(t, ev), nciFv: nci === 'fair_value' ? bad(t, nciFv, MONEY) : undefined, life: life ? (/^\d{1,4}$/.test(life) ? undefined : t('groupAcquisition.invalid')) : undefined };
    lines.forEach((l, i) => { errs[`la${i}`] = req(t, l.account); errs[`lb${i}`] = bad(t, l.book, MONEY); if (l.kind === 'fair_value') { errs[`lf${i}`] = bad(t, l.fair, MONEY); errs[`ll${i}`] = l.life && !/^\d{1,4}$/.test(l.life) ? t('groupAcquisition.invalid') : undefined; } });
    run(e, compact(errs), () => ({ acquisition_record_id: acq, parent_percentage: pct.trim(), nci_basis: nci, nci_fair_value: nci === 'fair_value' ? nciFv.trim() : undefined, goodwill_useful_life_months: life ? Number(life) : undefined, acquisition_costs: costs.trim(), costs_location: loc,
      contingent_amount: cont.trim(), contingent_classification: contCls, contingent_probable_measurable: prob, investment_group_account_id: invAcc, investment_carrying_amount: invAmt.trim(), bargain_reassessment_evidence: barg.trim() || undefined, evidence_reference: ev.trim(),
      lines: lines.map((l) => ({ kind: l.kind, group_account_id: l.account, book_amount: l.book.trim(), ...(l.kind === 'fair_value' ? { fair_value_amount: l.fair.trim(), life_months: l.life ? Number(l.life) : undefined, expense_group_account_id: l.expense || undefined, dta_recoverability_evidence: l.dta.trim() || undefined } : {}) })) }));
  };
  const sel = (label: string, value: string, on: (v: string) => void, opts: Array<[string, string]>, error?: string) => <Field label={label} error={error}>{(c) => <select {...c} value={value} onChange={(e) => on(e.target.value)}><option value="">{t('groupAcquisition.choose')}</option>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}</Field>;
  const txt = (label: string, value: string, on: (v: string) => void, error?: string, ltr = true) => <Field label={label} error={error}>{(c) => <input {...c} dir={ltr ? 'ltr' : undefined} value={value} onChange={(e) => on(e.target.value)} />}</Field>;
  return <Dialog title={t('groupAcquisition.meas.new')} onClose={onClose} className="ga-dialog"><form className="pt-form" noValidate onSubmit={submit}>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    {sel(t('groupAcquisition.meas.acquisition'), acq, setAcq, acquisitions.map((a) => [a.id, `${co(a.investee_group_company_id)} ${a.acquisition_date}`]), fe['acq'])}
    {txt(t('groupAcquisition.meas.parentPct'), pct, setPct, fe['pct'])}
    <Field label={t('groupAcquisition.meas.nciBasis')}>{(c) => <select {...c} value={nci} onChange={(e) => setNci(e.target.value)}><option value="proportionate">{t('groupAcquisition.meas.proportionate')}</option><option value="fair_value">{t('groupAcquisition.meas.fair_value')}</option></select>}</Field>
    {nci === 'fair_value' && txt(t('groupAcquisition.meas.nciFairValue'), nciFv, setNciFv, fe['nciFv'])}
    {txt(t('groupAcquisition.meas.lifeMonths'), life, setLife, fe['life'])}
    {txt(t('groupAcquisition.meas.costs'), costs, setCosts, fe['costs'])}
    <Field label={t('groupAcquisition.meas.costsLocation')}>{(c) => <select {...c} value={loc} onChange={(e) => setLoc(e.target.value)}><option value="expensed_in_parent_pl">{t('groupAcquisition.meas.expensed_in_parent_pl')}</option><option value="capitalised_in_parent_investment">{t('groupAcquisition.meas.capitalised_in_parent_investment')}</option></select>}</Field>
    {txt(t('groupAcquisition.meas.contingent'), cont, setCont, fe['cont'])}
    <Field label={t('groupAcquisition.meas.contingentClass')}>{(c) => <select {...c} value={contCls} onChange={(e) => setContCls(e.target.value)}>{['none', 'liability', 'equity'].map((v) => <option key={v} value={v}>{t(`groupAcquisition.meas.${v}`)}</option>)}</select>}</Field>
    <Field label={t('groupAcquisition.meas.probable')}>{(c) => <input {...c} type="checkbox" checked={prob} onChange={(e) => setProb(e.target.checked)} />}</Field>
    {sel(t('groupAcquisition.meas.investmentAccount'), invAcc, setInvAcc, accounts.filter((a) => a.account_type === 'asset').map((a) => [a.id, name(a)]), fe['invAcc'])}
    {txt(t('groupAcquisition.meas.investmentCarrying'), invAmt, setInvAmt, fe['invAmt'])}
    {txt(t('groupAcquisition.meas.bargain'), barg, setBarg, undefined, false)}
    {txt(t('groupAcquisition.evidence'), ev, setEv, fe['ev'], false)}
    <h4>{t('groupAcquisition.meas.linesHeading')}</h4>
    {lines.map((l, i) => <fieldset key={i} className="ga-section">
      <Field label={t('groupAcquisition.meas.kind')}>{(c) => <select {...c} value={l.kind} onChange={(e) => set(i, { kind: e.target.value as LineDraft['kind'] })}><option value="equity">{t('groupAcquisition.meas.kindEquity')}</option><option value="fair_value">{t('groupAcquisition.meas.kindFv')}</option></select>}</Field>
      {sel(t('groupAcquisition.meas.account'), l.account, (v) => set(i, { account: v }), accounts.filter((a) => (l.kind === 'equity' ? a.account_type === 'equity' : ['asset', 'liability'].includes(a.account_type))).map((a) => [a.id, name(a)]), fe[`la${i}`])}
      {txt(t('groupAcquisition.meas.book'), l.book, (v) => set(i, { book: v }), fe[`lb${i}`])}
      {l.kind === 'fair_value' && <>{txt(t('groupAcquisition.meas.fair'), l.fair, (v) => set(i, { fair: v }), fe[`lf${i}`])}{txt(t('groupAcquisition.meas.life'), l.life, (v) => set(i, { life: v }), fe[`ll${i}`])}
        {sel(t('groupAcquisition.meas.expenseAccount'), l.expense, (v) => set(i, { expense: v }), accounts.filter((a) => a.account_type === 'expense').map((a) => [a.id, name(a)]))}{txt(t('groupAcquisition.meas.dtaEvidence'), l.dta, (v) => set(i, { dta: v }), undefined, false)}</>}
      {lines.length > 1 && <button type="button" onClick={() => setLines((ls) => ls.filter((_, n) => n !== i))}>{t('groupAcquisition.meas.removeLine')}</button>}</fieldset>)}
    <div className="pt-actions"><button type="button" onClick={() => setLines((ls) => [...ls, emptyLine('fair_value')])}>{t('groupAcquisition.meas.addLine')}</button></div>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAcquisition.cancel')}</button><button type="submit" className="pt-primary">{t('groupAcquisition.save')}</button></div></form></Dialog>;
}

function InputDialog({ measurements, co, onClose, onSave }: { measurements: Meas[]; co: (id: string) => string; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const { m, fe, run } = useSubmit(onSave);
  const [mid, setMid] = useState(''); const [s, setS] = useState(''); const [e2, setE] = useState(''); const [div, setDiv] = useState('0.00'); const [imp, setImp] = useState('0.00'); const [chg, setChg] = useState('0.00'); const [ev, setEv] = useState('');
  return <Dialog title={t('groupAcquisition.inputs.new')} onClose={onClose} className="ga-dialog"><form className="pt-form" noValidate onSubmit={(e) => run(e, compact({ mid: req(t, mid), s: req(t, s), e: req(t, e2) ?? (s && e2 < s ? t('groupAcquisition.invalid') : undefined), div: bad(t, div, MONEY), imp: bad(t, imp, MONEY), chg: bad(t, chg, SIGNED), ev: req(t, ev) }),
    () => ({ measurement_id: mid, period_start: s, period_end: e2, dividends_declared_total: div.trim(), goodwill_impairment: imp.trim(), contingent_change: chg.trim(), evidence_reference: ev.trim() }))}>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    <Field label={t('groupAcquisition.meas.acquisition')} error={fe['mid']}>{(c) => <select {...c} value={mid} onChange={(e) => setMid(e.target.value)}><option value="">{t('groupAcquisition.choose')}</option>{measurements.map((x) => <option key={x.id} value={x.id}>{co(x.investee_group_company_id)} {x.acquisition_date}</option>)}</select>}</Field>
    <Field label={t('groupAcquisition.inputs.periodStart')} error={fe['s']}>{(c) => <input {...c} type="date" value={s} onChange={(e) => setS(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.inputs.periodEnd')} error={fe['e']}>{(c) => <input {...c} type="date" min={s || undefined} value={e2} onChange={(e) => setE(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.inputs.dividends')} error={fe['div']}>{(c) => <input {...c} dir="ltr" inputMode="decimal" value={div} onChange={(e) => setDiv(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.inputs.impairment')} error={fe['imp']}>{(c) => <input {...c} dir="ltr" inputMode="decimal" value={imp} onChange={(e) => setImp(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.inputs.contingentChange')} error={fe['chg']}>{(c) => <input {...c} dir="ltr" inputMode="decimal" value={chg} onChange={(e) => setChg(e.target.value)} />}</Field>
    <Field label={t('groupAcquisition.evidence')} error={fe['ev']}>{(c) => <input {...c} maxLength={500} value={ev} onChange={(e) => setEv(e.target.value)} />}</Field>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('groupAcquisition.cancel')}</button><button type="submit" className="pt-primary">{t('groupAcquisition.save')}</button></div></form></Dialog>;
}
