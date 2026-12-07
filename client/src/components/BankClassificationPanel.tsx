import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from './Dialog';
import { WorkspaceState } from './SharedUI';
import './PartnerTransactions.css';
import './RelatedParties.css';

type Entry = { code: string; group: string; direction: 'in' | 'out' | 'either'; requires_partner: boolean; journal_draft: boolean };
type Row = { id: string; transaction_date: string; amount: string; description: string | null; classification: string | null; partner_id: string | null; classification_version: number | null; unresolved: boolean };
type Account = { id: string; code: string; name: string; account_type: string };
type Partner = { id: string; name: string };
class ApiError extends Error { constructor(public status: number, public code: string | null) { super(code ?? String(status)); } }
async function api<T>(url: string, options: RequestInit, onUnauthorized: () => void): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401) onUnauthorized();
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, json && typeof json.code === 'string' ? json.code : null);
  return json as T;
}
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const COUNTER_TYPES: Record<string, string[]> = { bank_charge: ['expense'], cash_deposit: ['asset'], cash_withdrawal: ['asset'], internal_transfer: ['asset'] };

/** Classification is a label for grouping and filtering. Accounting is prepared only as a draft journal that an accountant reviews and posts elsewhere. */
export function BankClassificationPanel(props: { canClassify: boolean; canDraft: boolean; onUnauthorized: () => void }) {
  const { t } = useTranslation(); const [open, setOpen] = useState(false);
  return <section className="pt-view rp-view"><button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{t('bankClassify.title')}</button>{open && <BankClassificationBody {...props} />}</section>;
}

function BankClassificationBody({ canClassify, canDraft, onUnauthorized }: { canClassify: boolean; canDraft: boolean; onUnauthorized: () => void }) {
  const { t, i18n } = useTranslation();
  const [catalog, setCatalog] = useState<Entry[]>([]); const [rows, setRows] = useState<Row[]>([]); const [partners, setPartners] = useState<Partner[]>([]);
  const [group, setGroup] = useState(''); const [unclassified, setUnclassified] = useState(false);
  const [edit, setEdit] = useState<Row | null>(null); const [draftFor, setDraftFor] = useState<Row | null>(null);
  const [loading, setLoading] = useState(true); const [problem, setProblem] = useState<string | null>(null); const [notice, setNotice] = useState<string | null>(null);
  const err = useCallback((e: unknown) => { const c = e instanceof ApiError ? e.code : null; return c && i18n.exists(`bankClassify.errors.${c}`) ? t(`bankClassify.errors.${c}`) : t('bankClassify.errors.generic'); }, [t, i18n]);
  useEffect(() => { api<{ classifications: Entry[] }>('/api/bank-classifications/catalog', {}, onUnauthorized).then((r) => setCatalog(r.classifications ?? [])).catch((e) => setProblem(err(e))); }, [onUnauthorized, err]);
  useEffect(() => { fetch('/api/partners', { credentials: 'same-origin' }).then((r) => r.ok ? r.json() : null).then((j) => setPartners((Array.isArray(j) ? j : j?.partners ?? []) as Partner[])).catch(() => setPartners([])); }, []);
  const load = useCallback(async () => {
    try { const q = new URLSearchParams(); if (group) q.set('group', group); if (unclassified) q.set('unclassified', 'true'); const r = await api<{ transactions: Row[] }>(`/api/bank-classifications?${q}`, {}, onUnauthorized); setRows(r.transactions ?? []); setProblem(null); }
    catch (e) { setProblem(err(e)); } finally { setLoading(false); }
  }, [group, unclassified, onUnauthorized, err]);
  useEffect(() => { void load(); }, [load]);
  const groups = useMemo(() => [...new Set(catalog.map((c) => c.group))], [catalog]);
  return <div aria-labelledby="bc-title">
    <h2 id="bc-title">{t('bankClassify.title')}</h2><p className="pt-muted">{t('bankClassify.note')}</p>
    <div className="pt-form rp-inline">
      <label>{t('bankClassify.filterGroup')}<select value={group} onChange={(e) => setGroup(e.target.value)}><option value="">{t('bankClassify.allGroups')}</option>{groups.map((g) => <option key={g} value={g}>{t(`bankClassify.groups.${g}`)}</option>)}</select></label>
      <label className="rp-check"><input type="checkbox" checked={unclassified} onChange={(e) => setUnclassified(e.target.checked)} /> {t('bankClassify.onlyUnclassified')}</label>
    </div>
    {problem && <WorkspaceState tone="error">{problem}</WorkspaceState>}{notice && <WorkspaceState>{notice}</WorkspaceState>}
    {loading ? <WorkspaceState>{t('bankClassify.loading')}</WorkspaceState> : rows.length === 0 ? <WorkspaceState>{t('bankClassify.empty')}</WorkspaceState> :
      <div className="ptx-table-wrap"><table className="ptx-table"><thead><tr><th>{t('bankClassify.date')}</th><th>{t('bankClassify.description')}</th><th>{t('bankClassify.amount')}</th><th>{t('bankClassify.classification')}</th><th>{t('bankClassify.state')}</th><th /></tr></thead><tbody>
        {rows.map((r) => { const entry = catalog.find((c) => c.code === r.classification); return <tr key={r.id}>
          <td data-label={t('bankClassify.date')}><bdi dir="ltr">{r.transaction_date}</bdi></td><td data-label={t('bankClassify.description')}><bdi>{r.description ?? '—'}</bdi></td>
          <td data-label={t('bankClassify.amount')}><span className={`ptx-num${r.amount.startsWith('-') ? ' is-negative' : ''}`} dir="ltr">{r.amount}</span></td>
          <td data-label={t('bankClassify.classification')}>{r.classification ? t(`bankClassify.codes.${r.classification}`) : t('bankClassify.none')}</td>
          <td data-label={t('bankClassify.state')}>{r.unresolved ? t('bankClassify.unresolved') : t('bankClassify.resolved')}</td>
          <td className="ptx-actions-cell">{canClassify && <button type="button" onClick={() => setEdit(r)}>{t('bankClassify.save')}</button>}
            {canDraft && entry?.journal_draft && r.unresolved && <button type="button" onClick={() => setDraftFor(r)}>{t('bankClassify.prepareDraft')}</button>}</td></tr>; })}</tbody></table></div>}
    {edit && <ClassifyDialog row={edit} catalog={catalog} partners={partners} err={err} onClose={() => setEdit(null)} onSave={async (body) => { await api(`/api/bank-transactions/${edit.id}/classification`, jsonInit('PUT', { ...body, version: edit.classification_version ?? undefined }), onUnauthorized); setEdit(null); await load(); }} />}
    {draftFor && <DraftDialog row={draftFor} code={draftFor.classification!} rows={rows} err={err} onUnauthorized={onUnauthorized} onClose={() => setDraftFor(null)} onDone={async () => { setDraftFor(null); setNotice(t('bankClassify.draftCreated')); await load(); }} />}
  </div>;
}

function ClassifyDialog({ row, catalog, partners, err, onClose, onSave }: { row: Row; catalog: Entry[]; partners: Partner[]; err: (e: unknown) => string; onClose: () => void; onSave: (b: Record<string, unknown>) => Promise<void> }) {
  const { t } = useTranslation(); const [code, setCode] = useState(row.classification ?? ''); const [partner, setPartner] = useState(row.partner_id ?? ''); const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<string | null>(null);
  const dir = row.amount.startsWith('-') ? 'out' : 'in'; const options = catalog.filter((c) => c.direction === 'either' || c.direction === dir); const entry = catalog.find((c) => c.code === code);
  const groups = [...new Set(options.map((o) => o.group))];
  return <Dialog title={t('bankClassify.title')} onClose={onClose}><form className="pt-form" noValidate onSubmit={(e) => { e.preventDefault(); if (!code) { setFe(t('bankClassify.choose')); return; } if (entry?.requires_partner && !partner) { setFe(t('bankClassify.errors.BANK_CLASSIFICATION_PARTNER_REQUIRED')); return; } setFe(null); onSave({ classification: code, partner_id: entry?.requires_partner ? partner : null }).catch((x) => setM(err(x))); }}>
    {m && <p className="rp-error" role="alert">{m}</p>}
    <label>{t('bankClassify.classification')}<select value={code} aria-invalid={!!fe} onChange={(e) => setCode(e.target.value)}><option value="">{t('bankClassify.choose')}</option>
      {groups.map((g) => <optgroup key={g} label={t(`bankClassify.groups.${g}`)}>{options.filter((o) => o.group === g).map((o) => <option key={o.code} value={o.code}>{t(`bankClassify.codes.${o.code}`)}</option>)}</optgroup>)}</select></label>
    {entry?.requires_partner && <label>{t('bankClassify.partner')}<select value={partner} onChange={(e) => setPartner(e.target.value)}><option value="">{t('bankClassify.choosePartner')}</option>{partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
    {fe && <p className="rp-error" role="alert">{fe}</p>}
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('bankClassify.close')}</button><button type="submit" className="pt-primary">{t('bankClassify.save')}</button></div></form></Dialog>;
}

function DraftDialog({ row, code, rows, err, onUnauthorized, onClose, onDone }: { row: Row; code: string; rows: Row[]; err: (e: unknown) => string; onUnauthorized: () => void; onClose: () => void; onDone: () => Promise<void> }) {
  const { t } = useTranslation(); const [accounts, setAccounts] = useState<Account[]>([]); const [counter, setCounter] = useState(''); const [pair, setPair] = useState(''); const [m, setM] = useState<string | null>(null); const [fe, setFe] = useState<string | null>(null);
  useEffect(() => { api<{ accounts?: Account[] } | Account[]>('/api/accounts', {}, onUnauthorized).then((r) => setAccounts(Array.isArray(r) ? r : r.accounts ?? [])).catch((e) => setM(err(e))); }, [onUnauthorized, err]);
  const types = COUNTER_TYPES[code] ?? []; const candidates = rows.filter((x) => x.id !== row.id && (x.classification === 'internal_transfer' || x.classification === null) && x.unresolved && x.transaction_date === row.transaction_date && x.amount === (row.amount.startsWith('-') ? row.amount.slice(1) : `-${row.amount}`));
  return <Dialog title={t('bankClassify.draftTitle')} onClose={onClose}><form className="pt-form" noValidate onSubmit={(e) => { e.preventDefault(); if (!pair && !counter) { setFe(t('bankClassify.errors.BANK_COUNTER_ACCOUNT_REQUIRED')); return; } setFe(null); api(`/api/bank-transactions/${row.id}/journal-draft`, jsonInit('POST', pair ? { paired_bank_transaction_id: pair } : { counter_account_id: counter }), onUnauthorized).then(onDone).catch((x) => setM(err(x))); }}>
    <p className="pt-muted">{t('bankClassify.draftHelp')}</p>{m && <p className="rp-error" role="alert">{m}</p>}
    {code === 'internal_transfer' && candidates.length > 0 && <label>{t('bankClassify.pairedTransfer')}<select value={pair} onChange={(e) => setPair(e.target.value)}><option value="">{t('bankClassify.noPair')}</option>{candidates.map((c) => <option key={c.id} value={c.id}>{c.transaction_date} {c.amount} {c.description ?? ''}</option>)}</select></label>}
    {!pair && <label>{t('bankClassify.counterAccount')}<select value={counter} aria-invalid={!!fe} onChange={(e) => setCounter(e.target.value)}><option value="">—</option>{accounts.filter((a) => types.includes(a.account_type)).map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}</select></label>}
    {fe && <p className="rp-error" role="alert">{fe}</p>}
    <div className="pt-actions"><button type="button" onClick={onClose}>{t('bankClassify.close')}</button><button type="submit" className="pt-primary">{t('bankClassify.prepareDraft')}</button></div></form></Dialog>;
}
