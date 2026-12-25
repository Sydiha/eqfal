import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { useCompany } from '../context/CompanyContext';
import { StatusBadge, WorkspaceState } from './SharedUI';
import './PartnerTransactions.css';
import './RelatedParties.css';
import { operationalToday } from '../operational-date';

type Rel = 'parent' | 'subsidiary' | 'sister' | 'other';
type Party = { id: string; name: string; relationship_type: Rel; linked_company_id: string | null; is_active: boolean; version: number; is_registered_company: boolean };
type Tx = { id: string; related_party_id: string; related_party_name: string; transaction_type: string; transaction_date: string; amount: string; channel: 'bank' | 'cash'; bank_account_id: string | null; bank_transaction_id?: string | null; document_id?: string | null; reference: string | null; description: string | null; status: 'draft' | 'posted' | 'reversed'; version: number; linked: boolean };
type Account = { id: string; code: string; name: string; account_type: string };
type Mapping = { related_party_id: string; mapping_key: string; account_id: string; valid: boolean };
type Statement = { classes: Record<string, { opening_balance: string; increases: string; decreases: string; closing_balance: string }>; movements: { date: string; kind: string; transaction_type: string; class: string; effect: string; running_balance: string; reference: string | null }[]; draft_transactions_excluded: number };
type Recon = { status: string; discrepancies: { mine_class: string; theirs_class: string; mine: string; theirs: string; difference: string }[]; unmatched_mine: Tx[]; unmatched_theirs: Tx[]; suggestions: { mine_transaction_id: string; theirs_transaction_id: string; amount: string; mine_date: string; theirs_date: string; same_reference: boolean }[]; counterpart_company_id?: string };

export const RP_TYPES = ['loan_given', 'loan_repayment_received', 'loan_received', 'loan_repayment_paid', 'current_paid', 'current_collected', 'current_received', 'current_repaid', 'investment_contribution', 'investment_recovery', 'dividend_received', 'dividend_paid'] as const;
const RELS: Rel[] = ['parent', 'subsidiary', 'sister', 'other'];
const KEYS = ['loan_receivable', 'loan_payable', 'current_receivable', 'current_payable', 'investment', 'dividend_income', 'distribution'] as const;
const CLASSES = ['loan_receivable', 'loan_payable', 'current_receivable', 'current_payable', 'investment', 'dividends_received', 'dividends_paid'];
const KEY_TYPES: Record<string, string[]> = { loan_receivable: ['asset'], current_receivable: ['asset'], investment: ['asset'], dividend_income: ['revenue'], distribution: ['equity'], loan_payable: ['liability'], current_payable: ['liability'] };
const today = () => operationalToday();

class ApiError extends Error { constructor(public status: number, public code: string | null) { super(code ?? String(status)); } }
async function api<T>(url: string, options: RequestInit, onUnauthorized: () => void): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401) onUnauthorized();
  if (response.status === 204) return undefined as T;
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, json && typeof json.code === 'string' ? json.code : null);
  return json as T;
}
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const money = (v: string) => <span className={`ptx-num${v.startsWith('-') ? ' is-negative' : ''}`} dir="ltr">{v}</span>;

export function RelatedParties(props: { capabilities: string[]; onUnauthorized: () => void }) {
  return props.capabilities.includes('related_party.view') ? <RelatedPartiesView {...props} /> : null;
}

function RelatedPartiesView({ capabilities, onUnauthorized }: { capabilities: string[]; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation();
  const has = (c: string) => capabilities.includes(c);
  const [tab, setTab] = useState<'transactions' | 'parties' | 'statement' | 'reconciliation' | 'mappings'>('transactions');
  const [parties, setParties] = useState<Party[]>([]);
  const [txs, setTxs] = useState<Tx[]>([]);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [form, setForm] = useState<Tx | 'new' | null>(null);
  const [reverseOf, setReverseOf] = useState<Tx | null>(null);
  const [partyId, setPartyId] = useState('');
  const err = useCallback((e: unknown): string => {
    const code = e instanceof ApiError ? e.code : null;
    return code && i18n.exists(`relatedParties.errors.${code}`) ? t(`relatedParties.errors.${code}`) : e instanceof ApiError && e.status === 403 ? t('relatedParties.errors.FORBIDDEN') : t('relatedParties.errors.generic');
  }, [t, i18n]);
  const load = useCallback(async () => {
    try {
      const [p, x] = await Promise.all([api<{ related_parties: Party[] }>('/api/related-parties', {}, onUnauthorized), api<{ transactions: Tx[] }>('/api/related-parties/transactions', {}, onUnauthorized)]);
      setParties(p.related_parties); setTxs(x.transactions); setProblem(null);
    } catch (e) { setProblem(err(e)); } finally { setLoading(false); }
  }, [onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); setProblem(null); await load(); } catch (e) { setProblem(err(e)); } };

  const tabs: typeof tab[] = ['transactions', 'parties', 'statement', ...(has('related_party.reconcile') ? ['reconciliation' as const] : []), 'mappings'];
  return <section className="pt-view rp-view" aria-labelledby="rp-title">
    <h2 id="rp-title">{t('relatedParties.title')}</h2>
    <p className="pt-muted">{t('relatedParties.description')}</p>
    {problem && <WorkspaceState tone="error">{problem}</WorkspaceState>}
    <div className="rp-tabs" role="tablist">{tabs.map((k) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'is-active' : ''} onClick={() => setTab(k)}>{t(`relatedParties.tabs.${k}`)}</button>)}</div>
    {loading ? <WorkspaceState>{t('relatedParties.loading')}</WorkspaceState> : <>
      {tab === 'parties' && <PartiesTab parties={parties} canManage={has('related_party.manage')} act={act} onUnauthorized={onUnauthorized} err={err} />}
      {tab === 'transactions' && <div>
        {has('related_party.transaction.create') && <div className="pt-actions"><button type="button" className="pt-primary" onClick={() => setForm('new')}>{t('relatedParties.newTx')}</button></div>}
        {txs.length === 0 ? <WorkspaceState>{t('relatedParties.emptyTx')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr>
          <th>{t('relatedParties.date')}</th><th>{t('relatedParties.party')}</th><th>{t('relatedParties.type')}</th><th>{t('relatedParties.amount')}</th><th>{t('relatedParties.reference')}</th><th>{t('relatedParties.status')}</th><th>{t('relatedParties.actions')}</th></tr></thead><tbody>
          {txs.map((x) => <tr key={x.id}>
            <td data-label={t('relatedParties.date')}><bdi dir="ltr">{x.transaction_date}</bdi></td><td data-label={t('relatedParties.party')}>{x.related_party_name}</td>
            <td data-label={t('relatedParties.type')}>{t(`relatedParties.types.${x.transaction_type}`)}</td><td data-label={t('relatedParties.amount')}>{money(x.amount)}</td>
            <td data-label={t('relatedParties.reference')}><bdi>{x.reference ?? '—'}</bdi></td>
            <td data-label={t('relatedParties.status')}><StatusBadge status={x.status === 'posted' ? 'open' : x.status === 'reversed' ? 'closed' : 'draft'}>{t(`relatedParties.statuses.${x.status}`)}</StatusBadge>{x.linked && <> <StatusBadge status="open">{t('relatedParties.matched')}</StatusBadge></>}</td>
            <td data-label={t('relatedParties.actions')} className="ptx-actions-cell">
              {x.status === 'draft' && has('related_party.transaction.create') && <button type="button" onClick={() => setForm(x)}>{t('relatedParties.save')}</button>}
              {x.status === 'draft' && has('related_party.transaction.post') && <button type="button" onClick={() => void act(() => api(`/api/related-parties/transactions/${x.id}/post`, jsonInit('POST', {}), onUnauthorized))}>{t('relatedParties.post')}</button>}
              {x.status === 'posted' && has('related_party.transaction.reverse') && <button type="button" onClick={() => setReverseOf(x)}>{t('relatedParties.reverse')}</button>}
              {x.status === 'draft' && has('related_party.transaction.create') && <button type="button" onClick={() => void act(() => api(`/api/related-parties/transactions/${x.id}?version=${x.version}`, { method: 'DELETE' }, onUnauthorized))}>{t('relatedParties.delete')}</button>}
            </td></tr>)}</tbody></table></div>}
      </div>}
      {tab === 'statement' && <StatementTab parties={parties} partyId={partyId} setPartyId={setPartyId} onUnauthorized={onUnauthorized} err={err} />}
      {tab === 'reconciliation' && <ReconTab parties={parties} partyId={partyId} setPartyId={setPartyId} onUnauthorized={onUnauthorized} err={err} />}
      {tab === 'mappings' && <MappingsTab parties={parties} canManage={has('related_party.manage')} onUnauthorized={onUnauthorized} err={err} />}
    </>}
    {form && <TxForm tx={form === 'new' ? null : form} parties={parties.filter((p) => p.is_active)} onClose={() => setForm(null)} err={err}
      onSave={async (payload) => { await api(form === 'new' ? '/api/related-parties/transactions' : `/api/related-parties/transactions/${form.id}`, jsonInit(form === 'new' ? 'POST' : 'PATCH', form === 'new' ? payload : { ...payload, version: form.version }), onUnauthorized); setForm(null); await load(); }} />}
    {reverseOf && <ReverseDialog onClose={() => setReverseOf(null)} err={err} onConfirm={async (date, reason) => { await api(`/api/related-parties/transactions/${reverseOf.id}/reverse`, jsonInit('POST', { reversal_date: date, reason }), onUnauthorized); setReverseOf(null); await load(); }} />}
  </section>;
}

function PartyPicker({ parties, value, onChange }: { parties: Party[]; value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation();
  return <label>{t('relatedParties.party')}<select value={value} onChange={(e) => onChange(e.target.value)}><option value="">{t('relatedParties.chooseParty')}</option>{parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>;
}

function PartiesTab({ parties, canManage, act, onUnauthorized, err }: { parties: Party[]; canManage: boolean; act: (f: () => Promise<unknown>) => Promise<void>; onUnauthorized: () => void; err: (e: unknown) => string }) {
  const { t } = useTranslation();
  const { allowedCompanies, activeCompanyId } = useCompany();
  const [name, setName] = useState(''); const [rel, setRel] = useState<Rel>('other'); const [linked, setLinked] = useState(''); const [fieldErr, setFieldErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { setFieldErr(t('relatedParties.fieldErrors.name')); return; }
    setFieldErr(null);
    try { await api('/api/related-parties', jsonInit('POST', { name: name.trim(), relationship_type: rel, ...(linked ? { linked_company_id: linked } : {}) }), onUnauthorized); setName(''); setLinked(''); await act(async () => undefined); } catch (x) { setFieldErr(err(x)); }
  };
  return <div>
    {canManage && <form className="pt-form rp-inline" onSubmit={(e) => void submit(e)} noValidate>
      <label>{t('relatedParties.name')}<input value={name} maxLength={200} aria-invalid={!!fieldErr} onChange={(e) => setName(e.target.value)} /></label>
      <label>{t('relatedParties.relationship')}<select value={rel} onChange={(e) => setRel(e.target.value as Rel)}>{RELS.map((r) => <option key={r} value={r}>{t(`relatedParties.relationships.${r}`)}</option>)}</select></label>
      <label>{t('relatedParties.linkedCompany')}<select value={linked} onChange={(e) => setLinked(e.target.value)}><option value="">{t('relatedParties.externalOption')}</option>{allowedCompanies.filter((c) => c.id !== activeCompanyId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      <p className="pt-muted">{t('relatedParties.linkedCompanyHelp')}</p>
      {fieldErr && <p className="rp-error" role="alert">{fieldErr}</p>}
      <button type="submit" className="pt-primary">{t('relatedParties.add')}</button>
    </form>}
    {parties.length === 0 ? <WorkspaceState>{t('relatedParties.empty')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('relatedParties.name')}</th><th>{t('relatedParties.relationship')}</th><th>{t('relatedParties.kind')}</th><th>{t('relatedParties.status')}</th></tr></thead><tbody>
      {parties.map((p) => <tr key={p.id}><td data-label={t('relatedParties.name')}>{p.name}</td><td data-label={t('relatedParties.relationship')}>{t(`relatedParties.relationships.${p.relationship_type}`)}</td>
        <td data-label={t('relatedParties.kind')}>{p.is_registered_company ? t('relatedParties.registered') : t('relatedParties.external')}</td><td data-label={t('relatedParties.status')}>{p.is_active ? t('relatedParties.active') : t('relatedParties.inactive')}</td></tr>)}</tbody></table></div>}
  </div>;
}

function TxForm({ tx, parties, onClose, onSave, err }: { tx: Tx | null; parties: Party[]; onClose: () => void; onSave: (p: Record<string, unknown>) => Promise<void>; err: (e: unknown) => string }) {
  const { t } = useTranslation();
  const [v, setV] = useState({ related_party_id: tx?.related_party_id ?? '', transaction_type: tx?.transaction_type ?? '', transaction_date: tx?.transaction_date ?? today(), amount: tx?.amount ?? '', channel: tx?.channel ?? 'bank', bank_account_id: tx?.bank_account_id ?? '', reference: tx?.reference ?? '', description: tx?.description ?? '' });
  const [errors, setErrors] = useState<Record<string, string>>({}); const [top, setTop] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [banks, setBanks] = useState<{ id: string; display_name: string; currency_code: string }[]>([]);
  useEffect(() => { fetch('/api/bank-accounts', { credentials: 'same-origin' }).then((r) => r.ok ? r.json() : null).then((j) => setBanks(((j?.accounts ?? []) as { id: string; display_name: string; currency_code: string; is_active?: boolean }[]).filter((a) => a.is_active !== false))).catch(() => setBanks([])); }, []);
  const set = (k: keyof typeof v, x: string) => setV((s) => ({ ...s, [k]: x }));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); const er: Record<string, string> = {};
    if (!v.related_party_id) er.related_party_id = t('relatedParties.fieldErrors.party');
    if (!v.transaction_type) er.transaction_type = t('relatedParties.fieldErrors.type');
    if (!v.transaction_date) er.transaction_date = t('relatedParties.fieldErrors.date');
    if (!/^\d{1,13}(\.\d{1,2})?$/.test(v.amount) || Number(v.amount) <= 0) er.amount = t('relatedParties.fieldErrors.amount');
    if (!v.reference.trim()) er.reference = t('relatedParties.errors.RELATED_PARTY_SUPPORT_REQUIRED');
    if (v.channel === 'bank' && !v.bank_account_id) er.bank_account_id = t('relatedParties.chooseBank');
    setErrors(er); if (Object.keys(er).length) return;
    setBusy(true); setTop(null);
    try { await onSave({ ...v, bank_transaction_id: v.channel === 'bank' ? tx?.bank_transaction_id ?? null : null, document_id: tx?.document_id ?? null, bank_account_id: v.channel === 'bank' ? v.bank_account_id : null, reference: v.reference.trim(), description: v.description.trim() || null }); } catch (x) { setTop(err(x)); } finally { setBusy(false); }
  };
  const help = v.transaction_type ? t(`relatedParties.typeHelp.${v.transaction_type}`) : null;
  return <Dialog title={t('relatedParties.newTx')} onClose={onClose}><form className="pt-form" onSubmit={(e) => void submit(e)} noValidate>
    {top && <p className="rp-error" role="alert">{top}</p>}
    <PartyPicker parties={parties} value={v.related_party_id} onChange={(x) => set('related_party_id', x)} />{errors.related_party_id && <p className="rp-error" role="alert">{errors.related_party_id}</p>}
    <label>{t('relatedParties.type')}<select value={v.transaction_type} onChange={(e) => set('transaction_type', e.target.value)}><option value="">—</option>{RP_TYPES.map((k) => <option key={k} value={k}>{t(`relatedParties.types.${k}`)}</option>)}</select></label>
    {errors.transaction_type && <p className="rp-error" role="alert">{errors.transaction_type}</p>}{help && <p className="pt-muted">{help}</p>}
    <label>{t('relatedParties.date')}<input type="date" value={v.transaction_date} onChange={(e) => set('transaction_date', e.target.value)} /></label>{errors.transaction_date && <p className="rp-error" role="alert">{errors.transaction_date}</p>}
    <label>{t('relatedParties.amount')}<input inputMode="decimal" dir="ltr" value={v.amount} aria-invalid={!!errors.amount} onChange={(e) => set('amount', e.target.value)} /></label>{errors.amount && <p className="rp-error" role="alert">{errors.amount}</p>}
    <label>{t('relatedParties.channel')}<select value={v.channel} onChange={(e) => set('channel', e.target.value)}><option value="bank">{t('relatedParties.bank')}</option><option value="cash">{t('relatedParties.cash')}</option></select></label>
    {v.channel === 'bank' && <label>{t('relatedParties.bankAccount')}<select value={v.bank_account_id} onChange={(e) => set('bank_account_id', e.target.value)}><option value="">{t('relatedParties.chooseBank')}</option>{banks.map((b) => <option key={b.id} value={b.id}>{b.display_name} ({b.currency_code})</option>)}</select></label>}
    {errors.bank_account_id && <p className="rp-error" role="alert">{errors.bank_account_id}</p>}
    <label>{t('relatedParties.reference')}<input value={v.reference} maxLength={200} aria-invalid={!!errors.reference} onChange={(e) => set('reference', e.target.value)} /></label><p className="pt-muted">{t('relatedParties.referenceHelp')}</p>
    {errors.reference && <p className="rp-error" role="alert">{errors.reference}</p>}
    <label>{t('relatedParties.description2')}<textarea value={v.description} maxLength={1000} onChange={(e) => set('description', e.target.value)} /></label>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('relatedParties.cancel')}</button><button type="submit" className="pt-primary" disabled={busy}>{t('relatedParties.save')}</button></div>
  </form></Dialog>;
}

function ReverseDialog({ onClose, onConfirm, err }: { onClose: () => void; onConfirm: (d: string, r: string) => Promise<void>; err: (e: unknown) => string }) {
  const { t } = useTranslation(); const [d, setD] = useState(today()); const [r, setR] = useState(''); const [m, setM] = useState<string | null>(null);
  return <Dialog title={t('relatedParties.reverseTitle')} onClose={onClose}><form className="pt-form" noValidate onSubmit={(e) => { e.preventDefault(); if (!r.trim()) { setM(t('relatedParties.fieldErrors.reason')); return; } onConfirm(d, r.trim()).catch((x) => setM(err(x))); }}>
    {m && <p className="rp-error" role="alert">{m}</p>}
    <label>{t('relatedParties.reversalDate')}<input type="date" value={d} onChange={(e) => setD(e.target.value)} /></label>
    <label>{t('relatedParties.reason')}<textarea value={r} maxLength={500} onChange={(e) => setR(e.target.value)} /></label>
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('relatedParties.cancel')}</button><button type="submit" className="pt-primary">{t('relatedParties.reverse')}</button></div></form></Dialog>;
}

function StatementTab({ parties, partyId, setPartyId, onUnauthorized, err }: { parties: Party[]; partyId: string; setPartyId: (v: string) => void; onUnauthorized: () => void; err: (e: unknown) => string }) {
  const { t } = useTranslation(); const [from, setFrom] = useState(`${operationalToday().slice(0, 4)}-01-01`); const [to, setTo] = useState(today()); const [st, setSt] = useState<Statement | null>(null); const [m, setM] = useState<string | null>(null);
  useEffect(() => { setSt(null); if (!partyId) return; api<Statement>(`/api/related-parties/${partyId}/statement?from=${from}&to=${to}`, {}, onUnauthorized).then((s) => { setSt(s); setM(null); }).catch((e) => setM(err(e))); }, [partyId, from, to, onUnauthorized, err]);
  return <div>
    <div className="pt-form rp-inline"><PartyPicker parties={parties} value={partyId} onChange={setPartyId} />
      <label>{t('relatedParties.statementFrom')}<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label><label>{t('relatedParties.statementTo')}<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label></div>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    {st && <>
      <div className="ptx-class-grid">{CLASSES.map((c) => <dl key={c} className="ptx-class-card" data-testid={`rp-class-${c}`}><dt>{t(`relatedParties.classes.${c}`)}</dt>
        <dd><span>{t('relatedParties.opening')}</span>{money(st.classes[c].opening_balance)}</dd><dd><span>{t('relatedParties.increases')}</span>{money(st.classes[c].increases)}</dd>
        <dd><span>{t('relatedParties.decreases')}</span>{money(st.classes[c].decreases)}</dd><dd><span>{t('relatedParties.closing')}</span>{money(st.classes[c].closing_balance)}</dd></dl>)}</div>
      {st.draft_transactions_excluded > 0 && <p className="pt-muted">{t('relatedParties.draftsExcluded')}</p>}
      {st.movements.length === 0 ? <WorkspaceState>{t('relatedParties.noMovements')}</WorkspaceState> : <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('relatedParties.date')}</th><th>{t('relatedParties.type')}</th><th>{t('relatedParties.movement')}</th><th>{t('relatedParties.balance')}</th></tr></thead><tbody>
        {st.movements.map((x, i) => <tr key={i}><td data-label={t('relatedParties.date')}><bdi dir="ltr">{x.date}</bdi></td><td data-label={t('relatedParties.type')}>{t(`relatedParties.types.${x.transaction_type}`)}{x.kind === 'reversal' ? ` (${t('relatedParties.statuses.reversed')})` : ''}</td><td data-label={t('relatedParties.movement')}>{money(x.effect)}</td><td data-label={t('relatedParties.balance')}>{money(x.running_balance)}</td></tr>)}</tbody></table></div>}
    </>}
  </div>;
}

function ReconTab({ parties, partyId, setPartyId, onUnauthorized, err }: { parties: Party[]; partyId: string; setPartyId: (v: string) => void; onUnauthorized: () => void; err: (e: unknown) => string }) {
  const { t } = useTranslation(); const [asOf, setAsOf] = useState(today()); const [r, setR] = useState<Recon | null>(null); const [m, setM] = useState<string | null>(null);
  const run = useCallback(() => { if (!partyId) return; api<Recon>(`/api/related-parties/${partyId}/reconciliation?as_of=${asOf}`, {}, onUnauthorized).then((x) => { setR(x); setM(null); }).catch((e) => { setR(null); setM(err(e)); }); }, [partyId, asOf, onUnauthorized, err]);
  const match = (s: Recon['suggestions'][number]) => api(`/api/related-parties/transactions/${s.mine_transaction_id}/link`, jsonInit('POST', { counterpart_company_id: r?.counterpart_company_id, counterpart_transaction_id: s.theirs_transaction_id }), onUnauthorized).then(run).catch((e) => setM(err(e)));
  const linked = parties.filter((p) => p.is_registered_company);
  return <div>
    <p className="pt-muted">{t('relatedParties.reconcileNote')}</p>
    <div className="pt-form rp-inline"><PartyPicker parties={linked} value={partyId} onChange={setPartyId} /><label>{t('relatedParties.asOf')}<input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></label>
      <button type="button" className="pt-primary" disabled={!partyId} onClick={run}>{t('relatedParties.run')}</button></div>
    {m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    {r?.status === 'reciprocal_party_missing' && <WorkspaceState>{t('relatedParties.missingReciprocal')}</WorkspaceState>}
    {r && r.status !== 'reciprocal_party_missing' && <>
      <p><StatusBadge status={r.status === 'reconciled' ? 'open' : 'draft'}>{r.status === 'reconciled' ? t('relatedParties.reconciled') : t('relatedParties.differences')}</StatusBadge></p>
      <h3>{t('relatedParties.discrepancies')}</h3>
      <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('relatedParties.mine')}</th><th>{t('relatedParties.theirs')}</th><th>{t('relatedParties.difference')}</th></tr></thead><tbody>
        {r.discrepancies.map((d, i) => <tr key={i}><td data-label={t('relatedParties.mine')}>{t(`relatedParties.classes.${d.mine_class}`)} {money(d.mine)}</td><td data-label={t('relatedParties.theirs')}>{t(`relatedParties.classes.${d.theirs_class}`)} {money(d.theirs)}</td><td data-label={t('relatedParties.difference')}>{money(d.difference)}</td></tr>)}</tbody></table></div>
      {([['unmatchedMine', r.unmatched_mine], ['unmatchedTheirs', r.unmatched_theirs]] as const).map(([k, rows]) => rows.length > 0 && <div key={k}><h3>{t(`relatedParties.${k}`)}</h3><ul className="rp-list">{rows.map((x) => <li key={x.id}><bdi dir="ltr">{x.transaction_date}</bdi> {t(`relatedParties.types.${x.transaction_type}`)} {money(x.amount)} <bdi>{x.reference}</bdi></li>)}</ul></div>)}
      {r.suggestions.length > 0 && <div><h3>{t('relatedParties.suggestions')}</h3><ul className="rp-list">{r.suggestions.map((s) => <li key={`${s.mine_transaction_id}${s.theirs_transaction_id}`}>{money(s.amount)} <bdi dir="ltr">{s.mine_date} / {s.theirs_date}</bdi> {s.same_reference && <StatusBadge status="open">{t('relatedParties.sameReference')}</StatusBadge>} <button type="button" onClick={() => void match(s)}>{t('relatedParties.matchAction')}</button></li>)}</ul></div>}
    </>}
  </div>;
}

function MappingsTab({ parties, canManage, onUnauthorized, err }: { parties: Party[]; canManage: boolean; onUnauthorized: () => void; err: (e: unknown) => string }) {
  const { t } = useTranslation(); const [maps, setMaps] = useState<Mapping[]>([]); const [accounts, setAccounts] = useState<Account[]>([]); const [m, setM] = useState<string | null>(null);
  const load = useCallback(() => api<{ mappings: Mapping[]; accounts?: Account[] }>('/api/related-parties/account-mappings', {}, onUnauthorized).then((r) => { setMaps(r.mappings); setAccounts(r.accounts ?? []); }).catch((e) => setM(err(e))), [onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  const cur = useMemo(() => new Map(maps.map((x) => [`${x.related_party_id}:${x.mapping_key}`, x])), [maps]);
  const change = async (pid: string, key: string, id: string) => { try { await (id ? api(`/api/related-parties/${pid}/account-mappings/${key}`, jsonInit('PUT', { account_id: id }), onUnauthorized) : api(`/api/related-parties/${pid}/account-mappings/${key}`, { method: 'DELETE' }, onUnauthorized)); setM(null); await load(); } catch (e) { setM(err(e)); } };
  return <div className="ptx-mappings"><p className="pt-muted">{t('relatedParties.mappingsHelp')}</p>{m && <WorkspaceState tone="error">{m}</WorkspaceState>}
    {parties.map((p) => <fieldset key={p.id} className="ptx-map-group"><legend>{p.name}</legend>{KEYS.map((k) => { const c = cur.get(`${p.id}:${k}`); return <label key={k} className="ptx-map-row"><span>{t(`relatedParties.mapKeys.${k}`)}</span>
      {canManage ? <select value={c?.account_id ?? ''} onChange={(e) => void change(p.id, k, e.target.value)}><option value="">{t('relatedParties.notMapped')}</option>{accounts.filter((a) => KEY_TYPES[k].includes(a.account_type)).map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}</select> : <span>{c ? 'OK' : t('relatedParties.notMapped')}</span>}</label>; })}</fieldset>)}
    <p className="pt-muted">{t('relatedParties.cashAccounts')}: {t('partnerTx.mappingsHelp')}</p></div>;
}
