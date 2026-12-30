import { useMemo, useState } from 'react';
import { ROLES, TB_MESSAGES } from './CutoverFileImport';
import { useTranslation } from 'react-i18next';
import { FileField } from './FileField';

// T7.2: annual opening balances from a CSV / XLSX trial balance. The server parses with the cut-over parser (read-only preview);
// the accountant chooses a category (and partner where required) for every row, confirms, and the rows are saved as DRAFT items only.
// Nothing is inferred, approved or posted here. Import is allowed only into an empty draft.
type Mapping = { header_row: number; code: number; name?: number; debit?: number; credit?: number; balance?: number; currency?: number };
type Line = { row: number; code: string; name: string | null; debit: string; credit: string; account_id: string | null; status: string };
type Issue = { code: string; row?: number; detail?: string };
type Parsed = { status: 'parsed'; lines: Line[]; total_debit: string; total_credit: string; balanced: boolean; errors: Issue[]; warnings: Issue[]; import_allowed: boolean };
type NeedsMapping = { status: 'needs_mapping'; headers: string[]; header_row: number; issues: Issue[] };
type Account = { id: string; code: string; name: string };
type Partner = { id: string; name: string; is_active: boolean };

const PARTNER_CATEGORIES = ['partner_capital', 'partner_current', 'partner_loan'];
const IMPORT_MESSAGES: Record<string, { ar: string; en: string }> = {
  IMPORT_NOT_DRAFT: { ar: 'الاستيراد متاح فقط والأرصدة الافتتاحية في حالة مسودة.', en: 'Import is available only while the opening balance is a draft.' },
  IMPORT_DRAFT_NOT_EMPTY: { ar: 'توجد بنود في المسودة. الاستيراد متاح فقط لمسودة فارغة، ولا يستبدل أو يحذف أي بند.', en: 'The draft already has items. Import is allowed only into an empty draft and never replaces or deletes items.' },
  IMPORT_PARTNER_INVALID: { ar: 'بنود الشركاء تتطلب اختيار شريك نشط، وغيرها لا يقبل شريكاً.', en: 'Partner items need an active partner; other categories cannot have one.' },
  IMPORT_INVALID: { ar: 'طلب الاستيراد غير صالح.', en: 'The import request is invalid.' },
  FISCAL_YEAR_CLOSED: { ar: 'السنة المالية مغلقة.', en: 'The fiscal year is closed.' },
  ACCOUNTING_PERIOD_CLOSED: { ar: 'الفترة المحاسبية لبداية السنة مغلقة.', en: 'The accounting period at the year start is closed.' },
  ONBOARDING_PATH_CUTOVER_ACTIVE: { ar: 'هذه السنة تتبع مسار القطع (Cutover)، فلا تُستورد لها أرصدة افتتاحية.', en: 'This fiscal year follows the cut-over path, so opening balances cannot be imported.' },
};

export function OpeningBalanceFileImport({ yearId, accounts, partners, categories, tx, onImported, onUnauthorized }: {
  yearId: string; accounts: Account[]; partners: Partner[]; categories: Record<string, string>; tx: (a: string, e: string) => string;
  onImported: () => void; onUnauthorized: () => void;
}) {
  const { t } = useTranslation();
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<Parsed | NeedsMapping | null>(null);
  const [draftMap, setDraftMap] = useState<Partial<Record<string, number>>>({});
  const [category, setCategory] = useState<Record<number, string>>({});
  const [partner, setPartner] = useState<Record<number, string>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const all = { ...TB_MESSAGES, ...IMPORT_MESSAGES };
  const m = (code: string) => (all[code] ? tx(all[code]!.ar, all[code]!.en) : code);
  const byId = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const activePartners = useMemo(() => partners.filter((p) => p.is_active), [partners]);

  const request = async (url: string, init: RequestInit) => {
    const r = await fetch(url, { credentials: 'same-origin', ...init });
    if (r.status === 401) { onUnauthorized(); throw new Error('Unauthorized'); }
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw Object.assign(new Error(String(body['error'] ?? 'Request failed')), { code: body['code'], row: body['row'] });
    return body;
  };
  const fail = (e: unknown) => { const x = e as { code?: string; row?: number }; setError(`${x.row ? `${t('openingBalanceFileImport.row')} ${x.row}: ` : ''}${x.code && all[x.code] ? m(x.code) : t('openingBalanceFileImport.theRequestCouldNotBe')}`); };

  const upload = async (f: File, mapping?: Mapping) => {
    setBusy(true); setError(null); setDone(false); setCategory({}); setPartner({}); setConfirmed(false);
    try {
      setResult(await request(`/api/opening-balances/${yearId}/import/parse-file`, { method: 'POST', body: f, headers: {
        'content-type': f.type || (f.name.toLowerCase().endsWith('.csv') ? 'text/csv' : 'application/octet-stream'), 'x-file-name': encodeURIComponent(f.name),
        ...(mapping ? { 'x-tb-mapping': encodeURIComponent(JSON.stringify(mapping)) } : {}) } }) as unknown as Parsed | NeedsMapping);
    } catch (e) { setResult(null); fail(e); } finally { setBusy(false); }
  };

  const parsed = result?.status === 'parsed' ? result : null;
  const needs = result?.status === 'needs_mapping' ? result : null;
  const rowsReady = !!parsed && parsed.lines.every((l) => l.status === 'ok' && category[l.row] && (!PARTNER_CATEGORIES.includes(category[l.row]!) || partner[l.row]));
  const canSave = !!parsed && parsed.import_allowed && parsed.balanced && parsed.errors.length === 0 && rowsReady && confirmed && !busy && !!file;

  const save = async () => {
    if (!parsed || !canSave || !file) return;
    setBusy(true); setError(null);
    try {
      await request(`/api/opening-balances/${yearId}/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        confirm: true, file_name: file.name,
        items: parsed.lines.map((l) => ({ row: l.row, account_id: l.account_id, debit: l.debit, credit: l.credit, category: category[l.row],
          partner_id: PARTNER_CATEGORIES.includes(category[l.row]!) ? partner[l.row] : null })) }) });
      setDone(true); setResult(null); setFile(null); onImported();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const signed = draftMap['balance'] !== undefined;
  const mapReady = draftMap['code'] !== undefined && (signed ? draftMap['debit'] === undefined && draftMap['credit'] === undefined : draftMap['debit'] !== undefined && draftMap['credit'] !== undefined);
  const mapping = (): Mapping => ({ header_row: needs!.header_row, code: draftMap['code']!,
    ...Object.fromEntries((['name', 'debit', 'credit', 'balance', 'currency'] as const).filter((k) => draftMap[k] !== undefined).map((k) => [k, draftMap[k]])) });

  return <section className="ob-card ob-import" aria-labelledby="ob-import-title">
    <h3 id="ob-import-title">{t('openingBalanceFileImport.importFromExcelCsv')}</h3>
    <p className="ob-muted">{t('openingBalanceFileImport.uploadAnOpeningTrialBalance')}</p>
    <FileField accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={busy} aria-label={t('openingBalanceFileImport.openingBalanceFile')}
      onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); setResult(null); setError(null); setDone(false); setDraftMap({}); if (f) void upload(f); }} />
    {busy && <p role="status">{t('openingBalanceFileImport.processing')}</p>}
    {error && <div className="ob-import__error" role="alert">{error}</div>}
    {done && <p role="status" className="ob-muted">{t('openingBalanceFileImport.itemsWereSavedAsDraft')}</p>}
    {needs && <div className="ob-import__map">
      <p role="note">{needs.issues.map((i) => m(i.code)).join(' ')}</p>
      <div className="form-grid">{ROLES.map(([k, ar, en]) => <label key={k}>{tx(ar, en)}
        <select value={draftMap[k] ?? ''} onChange={(e) => setDraftMap({ ...draftMap, [k]: e.target.value === '' ? undefined : Number(e.target.value) })}>
          <option value="">{t('openingBalanceFileImport.none')}</option>{needs.headers.map((h, i) => <option key={i} value={i}>{h || `#${i + 1}`}</option>)}</select></label>)}</div>
      <button type="button" className="primary" disabled={busy || !mapReady || !file} onClick={() => file && void upload(file, mapping())}>{t('openingBalanceFileImport.readFileWithThisMapping')}</button>
    </div>}
    {parsed && <div className="ob-import__preview">
      {!parsed.import_allowed && <div className="ob-import__error" role="alert">{m('IMPORT_DRAFT_NOT_EMPTY')}</div>}
      {parsed.errors.length > 0 && <ul className="ob-import__error" role="alert">{parsed.errors.map((e, i) => <li key={i}>{e.row ? `${t('openingBalanceFileImport.row')} ${e.row}: ` : ''}{m(e.code)}{e.detail ? ` (${e.detail})` : ''}</li>)}</ul>}
      {parsed.warnings.length > 0 && <ul className="ob-muted">{parsed.warnings.map((w, i) => <li key={i}>{w.row ? `${t('openingBalanceFileImport.row')} ${w.row}: ` : ''}{m(w.code)}</li>)}</ul>}
      <p className="ob-muted">{t('openingBalanceFileImport.receivablesAndPayablesAreImported')}</p>
      <div className="table-wrap ob-table"><table><thead><tr><th>{t('openingBalanceFileImport.row')}</th><th>{t('openingBalanceFileImport.code')}</th><th>{t('openingBalanceFileImport.nameInFile')}</th><th>{t('openingBalanceFileImport.account')}</th><th>{t('openingBalanceFileImport.debit')}</th><th>{t('openingBalanceFileImport.credit')}</th><th>{t('openingBalanceFileImport.category')}</th><th>{t('openingBalanceFileImport.partner')}</th></tr></thead>
        <tbody>{parsed.lines.map((l) => { const a = l.account_id ? byId.get(l.account_id) : undefined; const cat = category[l.row] ?? ''; return <tr key={l.row}>
          <td><bdi dir="ltr">{l.row}</bdi></td><td><bdi dir="ltr">{l.code}</bdi></td><td>{l.name ?? '—'}</td>
          <td>{l.status === 'ok' ? (a ? a.name : '—') : <span className="ob-import__error">{m(`TB_ACCOUNT_${l.status.toUpperCase()}`)}</span>}</td>
          <td className="ob-num"><bdi dir="ltr">{l.debit}</bdi></td><td className="ob-num"><bdi dir="ltr">{l.credit}</bdi></td>
          <td><select aria-label={`${t('openingBalanceFileImport.categoryForRow')} ${l.row}`} value={cat} disabled={l.status !== 'ok'} onChange={(e) => setCategory({ ...category, [l.row]: e.target.value })}>
            <option value="">{t('openingBalanceFileImport.select')}</option>{Object.entries(categories).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>
          <td>{PARTNER_CATEGORIES.includes(cat) ? <select aria-label={`${t('openingBalanceFileImport.partnerForRow')} ${l.row}`} value={partner[l.row] ?? ''} onChange={(e) => setPartner({ ...partner, [l.row]: e.target.value })}>
            <option value="">{t('openingBalanceFileImport.select')}</option>{activePartners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select> : '—'}</td></tr>; })}</tbody></table></div>
      <dl className="ob-import__totals"><div><dt>{t('openingBalanceFileImport.totalDebit')}</dt><dd><bdi dir="ltr">{parsed.total_debit}</bdi></dd></div><div><dt>{t('openingBalanceFileImport.totalCredit')}</dt><dd><bdi dir="ltr">{parsed.total_credit}</bdi></dd></div>
        <div><dt>{t('openingBalanceFileImport.balance')}</dt><dd>{parsed.balanced ? t('openingBalanceFileImport.balanced') : t('openingBalanceFileImport.notBalancedCannotImport')}</dd></div></dl>
      <label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> {t('openingBalanceFileImport.iReviewedTheRowsAnd')}</label>
      <button type="button" className="primary" disabled={!canSave} onClick={() => void save()}>{t('openingBalanceFileImport.saveAsDraft')}</button>
    </div>}
  </section>;
}
