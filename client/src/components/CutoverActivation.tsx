import { useMemo, useRef, useState } from 'react';
import { CutoverFileImport } from './CutoverFileImport';
import { useTranslation } from 'react-i18next';

export interface CutoverRange { id: string; from_date: string; to_date: string }
export interface CutoverAccount { id: string; code: string; name: string; name_ar: string | null; name_en: string | null; is_active: boolean; account_type: string }
type Call = (url: string, init?: RequestInit) => Promise<Record<string, unknown>>;
type Blocker = { code: string; detail?: unknown };
type Summary = { line_count: number; total_debit: string; total_credit: string; cash_balance: string; profit_or_loss_to_date: string; retained_earnings_balance: string; warnings: Array<{ code: string }> };

export const CUTOVER_MESSAGES: Record<string, { ar: string; en: string }> = {
  CUTOVER_LINES_INVALID: { ar: 'سطور ميزان المراجعة غير صالحة (حساب مكرر أو سطر بمدين ودائن معاً أو أقل من حسابين).', en: 'The trial balance lines are not valid (duplicate account, a line with both debit and credit, or fewer than two accounts).' },
  CUTOVER_JOURNAL_UNBALANCED: { ar: 'ميزان المراجعة غير متوازن: إجمالي المدين لا يساوي إجمالي الدائن.', en: 'The trial balance is not balanced: total debit differs from total credit.' },
  CUTOVER_ACCOUNT_NOT_FOUND: { ar: 'أحد الحسابات غير موجود في دليل حسابات هذه الشركة.', en: 'An account does not exist in this company chart of accounts.' },
  CUTOVER_ACCOUNT_INACTIVE: { ar: 'أحد الحسابات غير نشط.', en: 'An account is inactive.' },
  CUTOVER_ACCOUNT_UNMAPPED: { ar: 'أحد الحسابات غير مربوط بتصنيف القوائم المالية.', en: 'An account has no financial statement classification.' },
  CUTOVER_RETAINED_ACCOUNT_INVALID: { ar: 'حساب الأرباح المبقاة يجب أن يكون حساب حقوق ملكية.', en: 'The retained earnings account must be an equity account.' },
  CUTOVER_CASH_CLASSIFICATION_UNCONFIRMED: { ar: 'حسابات تبدو نقداً أو بنكاً لكنها مصنفة غير نقدية. أكّد كل حساب على حدة.', en: 'Accounts that look like cash or bank are classified non-cash. Confirm each one individually.' },
  CUTOVER_CASH_CONFIRMATION_INVALID: { ar: 'تأكيد نقدي لحساب لا يستوجبه.', en: 'A cash confirmation was given for an account that does not need one.' },
  CUTOVER_DATE_NOT_MONTH_END: { ar: 'تاريخ القطع يجب أن يكون آخر يوم في الشهر.', en: 'The cutover date must be a month end.' },
  CUTOVER_DATE_IN_FUTURE: { ar: 'تاريخ القطع في المستقبل.', en: 'The cutover date is in the future.' },
  AUTHORITY_ALREADY_ACTIVE: { ar: 'هذا الإعداد مفعّل بالفعل.', en: 'This configuration is already active.' },
  AUTHORITY_NOT_DRAFT: { ar: 'هذا الإعداد ليس مسودة.', en: 'This configuration is not a draft.' },
  AUTHORITY_RANGE_CLOSED_PERIOD: { ar: 'الفترة أو السنة المالية مقفلة.', en: 'The period or fiscal year is closed.' },
  AUTHORITY_DRAFT_FISCAL_YEAR_INVALID: { ar: 'السنة المالية للإعداد غير صالحة.', en: 'The fiscal year of this configuration is not valid.' },
  AUTHORITY_IDEMPOTENCY_KEY_REUSED: { ar: 'مفتاح الطلب مستخدم من قبل.', en: 'The request key was already used.' },
  CUTOVER_JOURNAL_EXISTS: { ar: 'يوجد قيد قطع لهذه الشركة بالفعل.', en: 'A cutover journal already exists for this company.' },
  CUTOVER_JOURNAL_INVALID: { ar: 'تعذر ترحيل قيد القطع.', en: 'The cutover journal could not be posted.' },
  CONFIRMATION_REQUIRED: { ar: 'يلزم تأكيد صريح.', en: 'Explicit confirmation is required.' },
  FORBIDDEN: { ar: 'لا تملك صلاحية تفعيل القطع.', en: 'You do not have permission to activate a cutover.' },
};
const WARNINGS: Record<string, { ar: string; en: string }> = {
  CUTOVER_ACCOUNT_LEVEL_ONLY: { ar: 'الأرصدة على مستوى الحساب فقط، دون تفاصيل الفواتير أو الأطراف.', en: 'Balances are account-level only, without invoice or party detail.' },
  CUTOVER_RETAINED_EARNINGS_ZERO: { ar: 'رصيد الأرباح المبقاة صفر.', en: 'The retained earnings balance is zero.' },
  CUTOVER_EQUITY_MATCHES_PNL: { ar: 'يوجد حساب حقوق ملكية يطابق مبلغه ربح/خسارة الفترة؛ تأكد من عدم التكرار.', en: 'An equity account equals the period profit/loss; check it is not double counted.' },
  CUTOVER_PNL_EMPTY_WITH_RETAINED_EARNINGS: { ar: 'لا توجد أرصدة أرباح وخسائر رغم وجود أرباح مبقاة.', en: 'No profit-and-loss balances although retained earnings exist.' },
  CUTOVER_NO_CASH_BALANCE: { ar: 'لا يوجد رصيد نقدي أو بنكي.', en: 'There is no cash or bank balance.' },
  CUTOVER_CASH_FLOW_UNMAPPED: { ar: 'حسابات بلا تصنيف للتدفقات النقدية.', en: 'Accounts without a cash-flow classification.' },
};
const VAT_CODES = /VAT/i;

/** Parses "code, debit, credit" lines (comma, tab or semicolon). Pure client-side check; the server stays authoritative. */
export function parseTrialBalance(text: string, accounts: CutoverAccount[]) {
  const byCode = new Map(accounts.map((a) => [a.code.trim(), a]));
  const lines: Array<{ account_id: string; debit: string; credit: string; code: string }> = [];
  const problems: Array<{ row: number; kind: 'format' | 'unknown' | 'duplicate' }> = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim()) return;
    const [code = '', d = '', c = ''] = raw.split(/[,\t;]/).map((x) => x.trim());
    const debit = d === '' ? '0' : d, credit = c === '' ? '0' : c;
    if (/^(code|account)/i.test(code) && i === 0) return;
    if (!/^\d{1,16}(\.\d{1,2})?$/.test(debit) || !/^\d{1,16}(\.\d{1,2})?$/.test(credit) || (Number(debit) > 0) === (Number(credit) > 0)) { problems.push({ row: i + 1, kind: 'format' }); return; }
    const acc = byCode.get(code);
    if (!acc) { problems.push({ row: i + 1, kind: 'unknown' }); return; }
    if (seen.has(acc.id)) { problems.push({ row: i + 1, kind: 'duplicate' }); return; }
    seen.add(acc.id);
    lines.push({ account_id: acc.id, debit, credit, code });
  });
  const cents = (v: string) => { const [w, f = ''] = v.split('.'); return BigInt(w!) * 100n + BigInt((f + '00').slice(0, 2)); };
  let dr = 0n, cr = 0n;
  for (const l of lines) { dr += cents(l.debit); cr += cents(l.credit); }
  const fmt = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, '0')}`;
  return { lines, problems, totalDebit: fmt(dr), totalCredit: fmt(cr), balanced: lines.length >= 2 && dr === cr && dr > 0n };
}

export function CutoverActivation({ range, accounts, accountsFailed, call, tx, ar, onDone, onCancel }: {
  range: CutoverRange; accounts: CutoverAccount[]; accountsFailed: boolean; call: Call; tx: (a: string, e: string) => string; ar: boolean; onDone: () => void; onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [reference, setReference] = useState('');
  const [preparedBy, setPreparedBy] = useState('');
  const [sourceSystem, setSourceSystem] = useState('');
  const [reId, setReId] = useState('');
  const [cashIds, setCashIds] = useState<string[]>([]);
  const [acks, setAcks] = useState({ retained_earnings: false, current_year_pnl: false, cash_balances: false, account_level_limitations: false, pre_closing_trial_balance: false });
  const [preview, setPreview] = useState<{ valid: boolean; blockers: Blocker[]; summary: Summary | null } | null>(null);
  const [finalConfirm, setFinalConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ journal_id: string | null; replayed: boolean } | null>(null);
  const inFlight = useRef(false);
  const key = useRef(`cutover-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`);

  const tb = useMemo(() => parseTrialBalance(text, accounts), [text, accounts]);
  const equity = accounts.filter((a) => a.account_type === 'equity' && a.is_active);
  const name = (a: CutoverAccount) => (ar ? a.name_ar ?? a.name : a.name_en ?? a.name);
  const allAcked = Object.values(acks).every(Boolean);
  const inputsReady = tb.balanced && tb.problems.length === 0 && reference.trim() && preparedBy.trim() && sourceSystem.trim() && reId && allAcked;
  const body = () => ({
    lines: tb.lines.map(({ account_id, debit, credit }) => ({ account_id, debit, credit })), retained_earnings_account_id: reId,
    tb_reference: reference.trim(), tb_prepared_by: preparedBy.trim(), tb_source_system: sourceSystem.trim(), acknowledgements: { retained_earnings: true, current_year_pnl: true, cash_balances: true, account_level_limitations: true, pre_closing_trial_balance: true },
    cash_non_cash_confirmed_account_ids: cashIds,
  });
  const reset = () => { setPreview(null); setFinalConfirm(false); setError(null); };
  const send = async (path: 'cutover/preview' | 'activate', extra: object) => call(`/api/ledger-source-authority/${range.id}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body(), ...extra }) });
  const msg = (code: string) => { const m = CUTOVER_MESSAGES[code]; return m ? tx(m.ar, m.en) : t('cutoverActivation.theRequestCouldNotBe'); };

  const runPreview = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null); setFinalConfirm(false);
    try { setPreview((await send('cutover/preview', {})) as never); }
    catch (e) { setError(msg((e as { code?: string }).code ?? 'UNKNOWN')); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const activate = async () => {
    if (inFlight.current || !preview?.valid || !finalConfirm) return;
    inFlight.current = true; setBusy(true); setError(null);
    try { const r = await send('activate', { confirm: true, idempotency_key: key.current }); setDone({ journal_id: (r.journal_id as string | null) ?? null, replayed: r.replayed === true }); }
    catch (e) { setError(msg((e as { code?: string }).code ?? 'UNKNOWN')); }
    finally { inFlight.current = false; setBusy(false); }
  };

  const cashBlocker = preview?.blockers.find((b) => b.code === 'CUTOVER_CASH_CLASSIFICATION_UNCONFIRMED');
  const cashAccounts = ((cashBlocker?.detail as { accounts?: Array<{ id: string; code: string; name: string }> } | undefined)?.accounts) ?? [];
  const label = (code: string) => (WARNINGS[code] ? tx(WARNINGS[code]!.ar, WARNINGS[code]!.en) : code);

  if (done) return <section className="sa-card ca" role="status" aria-labelledby="ca-done">
    <h3 id="ca-done">{t('cutoverActivation.cutoverActivated')}</h3>
    <p>{done.replayed ? t('cutoverActivation.thisRequestWasAlreadyProcessed') : t('cutoverActivation.theCutoverJournalWasPosted')}</p>
    <p className="sa-muted">{t('cutoverActivation.journal')}: <span className="sa-date">{done.journal_id}</span> · {t('cutoverActivation.effectiveDate')}: <span className="sa-date">{range.to_date}</span></p>
    <div className="sa-actions"><button type="button" className="sa-primary" onClick={onDone}>{t('cutoverActivation.close')}</button></div>
  </section>;

  return <section className="sa-card ca" aria-labelledby="ca-title">
    <div className="sa-card__head"><h3 id="ca-title">{t('cutoverActivation.activateCutover')}</h3><span className="sa-muted sa-date">{range.from_date} → {range.to_date}</span></div>
    <div className="sa-warning" role="note"><div>{t('cutoverActivation.activationPostsOneCutoverJournal')}</div></div>
    {accountsFailed && <div className="sa-error" role="alert">{t('cutoverActivation.theChartOfAccountsCould')}</div>}
    {error && <div className="sa-error" role="alert">{error}</div>}
    <div className="sa-fields">
      <label>{t('cutoverActivation.company')}<input value={t('cutoverActivation.activeCompany')} readOnly /></label>
      <label>{t('cutoverActivation.cutoverDate')}<input value={range.to_date} readOnly dir="ltr" /></label>
      <label>{t('cutoverActivation.approvedTrialBalanceReference')}<input value={reference} maxLength={200} onChange={(e) => { setReference(e.target.value); reset(); }} /></label>
      <label>{t('cutoverActivation.preparedBy')}<input value={preparedBy} maxLength={200} onChange={(e) => { setPreparedBy(e.target.value); reset(); }} /></label>
      <label>{t('cutoverActivation.trialBalanceSourceSystem')}<input value={sourceSystem} maxLength={200} onChange={(e) => { setSourceSystem(e.target.value); reset(); }} /></label>
      <label>{t('cutoverActivation.retainedEarningsAccount')}
        <select value={reId} onChange={(e) => { setReId(e.target.value); reset(); }}><option value="">{t('cutoverActivation.choose')}</option>{equity.map((a) => <option key={a.id} value={a.id}>{a.code} — {name(a)}</option>)}</select></label>
    </div>
    <CutoverFileImport rangeId={range.id} accounts={accounts} call={call} tx={tx} onApply={(t) => { setText(t); reset(); }} />
    <label>{t('cutoverActivation.trialBalanceAccountCodeDebit')}
      <textarea value={text} dir="ltr" rows={8} placeholder="1010, 5000.00, 0" onChange={(e) => { setText(e.target.value); reset(); }} /></label>
    {tb.problems.length > 0 && <div className="sa-error" role="alert">{tb.problems.map((p) => `${t('cutoverActivation.row')} ${p.row}: ${p.kind === 'unknown' ? t('cutoverActivation.unknownAccountCode') : p.kind === 'duplicate' ? t('cutoverActivation.duplicateAccount') : t('cutoverActivation.invalidFormat')}`).join(' · ')}</div>}
    <dl className="ca-totals" aria-label={t('cutoverActivation.totals')}>
      <div><dt>{t('cutoverActivation.totalDebit')}</dt><dd className="sa-date">{tb.totalDebit}</dd></div>
      <div><dt>{t('cutoverActivation.totalCredit')}</dt><dd className="sa-date">{tb.totalCredit}</dd></div>
      <div><dt>{t('cutoverActivation.balance')}</dt><dd><span className={`sa-badge ${tb.balanced ? 'is-active' : ''}`}>{tb.lines.length === 0 ? t('cutoverActivation.noLines') : tb.balanced ? t('cutoverActivation.balanced') : t('cutoverActivation.notBalanced')}</span></dd></div>
    </dl>
    <fieldset className="ca-acks"><legend>{t('cutoverActivation.accountantAcknowledgementsAllFiveRequired')}</legend>
      {([
        ['retained_earnings', 'أُقرّ بأن رصيد الأرباح المبقاة صحيح.', 'I acknowledge the retained earnings balance is correct.'],
        ['current_year_pnl', 'أُقرّ بأن أرباح/خسائر السنة حتى تاريخ القطع صحيحة ومشمولة.', 'I acknowledge the year-to-date profit or loss is correct and included.'],
        ['cash_balances', 'أُقرّ بصحة الأرصدة النقدية والبنكية.', 'I acknowledge the cash and bank balances are correct.'],
        ['account_level_limitations', 'أفهم أن الأرصدة على مستوى الحساب فقط دون تفاصيل الفواتير أو الأطراف.', 'I understand balances are account-level only, without invoice or party detail.'],
        ['pre_closing_trial_balance', 'أُقرّ بأن الميزان قبل الإقفال: حسابات الإيرادات والمصروفات تحمل أرصدة من بداية السنة حتى تاريخ القطع، والأرباح المبقاة هي رصيد بداية السنة. هذا إقرار مسجّل وليس تحققاً.', 'I acknowledge this is a pre-closing trial balance: revenue and expense accounts carry year-start to cutover-date balances, and retained earnings is the year-start balance. This is recorded, not verified.'],
      ] as const).map(([k, a, e]) => <label key={k} className="sa-check"><input type="checkbox" checked={acks[k]} onChange={(ev) => { setAcks({ ...acks, [k]: ev.target.checked }); reset(); }} /><span>{tx(a, e)}</span></label>)}
    </fieldset>
    {cashAccounts.length > 0 && <fieldset className="ca-acks"><legend>{t('cutoverActivation.cashBankClassificationConfirmation')}</legend>
      <p className="sa-muted">{msg('CUTOVER_CASH_CLASSIFICATION_UNCONFIRMED')}</p>
      {cashAccounts.map((a) => <label key={a.id} className="sa-check"><input type="checkbox" checked={cashIds.includes(a.id)} onChange={(ev) => { setCashIds(ev.target.checked ? [...cashIds, a.id] : cashIds.filter((x) => x !== a.id)); reset(); }} />
        <span>{t('cutoverActivation.iConfirmAccountCodeName', { code: a.code, name: a.name })}</span></label>)}
    </fieldset>}
    <div className="sa-actions"><button type="button" className="sa-ghost" onClick={onCancel} disabled={busy}>{t('cutoverActivation.back')}</button>
      <button type="button" className="sa-primary" disabled={busy || !inputsReady} onClick={() => void runPreview()}>{busy && !preview ? t('cutoverActivation.checking') : t('cutoverActivation.checkAndReview')}</button></div>
    {preview && <section className="ca-review" aria-label={t('cutoverActivation.reviewBeforeActivation')}>
      <h4>{t('cutoverActivation.reviewBeforeActivation')}</h4>
      {preview.blockers.length > 0 && <ul className="sa-error" role="alert">{preview.blockers.map((b) => <li key={b.code}>{VAT_CODES.test(b.code) ? `${t('cutoverActivation.vat')}: ` : ''}{msg(b.code)} <span className="sa-muted">({b.code})</span></li>)}</ul>}
      {preview.summary && <>
        <dl className="ca-totals">
          <div><dt>{t('cutoverActivation.accounts')}</dt><dd>{preview.summary.line_count}</dd></div>
          <div><dt>{t('cutoverActivation.cashBalance')}</dt><dd className="sa-date">{preview.summary.cash_balance}</dd></div>
          <div><dt>{t('cutoverActivation.profitLossToDate')}</dt><dd className="sa-date">{preview.summary.profit_or_loss_to_date}</dd></div>
          <div><dt>{t('cutoverActivation.retainedEarnings')}</dt><dd className="sa-date">{preview.summary.retained_earnings_balance}</dd></div>
        </dl>
        <p className="sa-muted">{t('cutoverActivation.effectEqfalPostingStartsThe')}</p>
        {preview.summary.warnings.length > 0 && <ul className="sa-warning">{preview.summary.warnings.map((w) => <li key={w.code}>{label(w.code)}</li>)}</ul>}
      </>}
      {preview.valid && <><label className="sa-check"><input type="checkbox" checked={finalConfirm} onChange={(e) => setFinalConfirm(e.target.checked)} />
        <span>{t('cutoverActivation.iGiveFinalConfirmationTo')}</span></label>
        <div className="sa-actions"><button type="button" className="sa-dark" disabled={busy || !finalConfirm} onClick={() => void activate()}>{busy ? t('cutoverActivation.activating') : t('cutoverActivation.activateCutover')}</button></div></>}
    </section>}
  </section>;
}
