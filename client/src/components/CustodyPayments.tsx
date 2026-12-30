import { FormEvent, useState } from 'react';
import { Alert, Button, Table, Text, TextInput, Title } from '@mantine/core';
import { Dialog } from './Dialog';
import { CustodyDocumentPicker, EligibleDocument } from './CustodyDocumentPicker';
import { formatMoney } from '../money-format';
import { formatDisplayDateLtr } from '../date-format';
import { operationalToday } from '../operational-date';
import { DateInput } from './DateInput';

/**
 * EQFAL-CUSTODY-UI-001: pay eligible expense obligations from a custody, and reverse or cancel those payments.
 * The server owns every rule (caps, dates, journals, permissions); this component only collects document, amount, date and note,
 * and turns the server's error codes into actionable text. No accounting or VAT inputs exist here by design.
 */
export type CustodyPaymentItem = {
  id: string; document_id: string; amount: string; payment_date: string; note: string | null; original_filename?: string;
  reversed_at: string | null; reversal_date: string | null; reversal_reason: string | null; journal_status?: string | null;
};
type Props = {
  custodyId: string; currency?: string; language: string; open: boolean; remaining: string; payments: CustodyPaymentItem[];
  canManage: boolean; canReverse: boolean; busy: boolean;
  /** Runs the request and reloads; returns true on success. Failures reach `report` as already-localized text. */
  run: (url: string, init: RequestInit, report: (message: string) => void) => Promise<boolean>;
  onUnauthorized: () => void;
};

const text = {
  en: {
    title: 'Payments from custody', empty: 'No obligation payments from this custody yet.', pay: 'Pay an obligation from custody', payHelp: 'Pick an approved expense invoice that is already recorded as a payable. The expense and VAT were recognised once when the obligation was confirmed; this payment only settles it from the custody balance.',
    document: 'Invoice to pay', docRemaining: 'Still payable', docEmpty: 'No payable invoices found. Only approved expense invoices with a confirmed, posted payable that still has an unpaid balance are listed.',
    amount: 'Amount', payAmount: 'Payment amount', amountHint: 'Defaults to the most that can be paid now. You may pay less.', date: 'Payment date', note: 'Payment note', submit: 'Pay from custody', date_: 'Date', invoice: 'Invoice', status: 'Status',
    posted: 'Paid', draft: 'Journal not posted', reversed: 'Reversed', reversedOn: 'Reversed on', reverse: 'Reverse', cancel: 'Cancel payment',
    reverseTitle: 'Reverse payment', reverseHelp: 'A compensating journal is posted and the amount returns to the custody balance and to the invoice from the reversal date. The payment stays visible in the history.', reversalDate: 'Reversal date', reason: 'Reason', close: 'Close', confirmReverse: 'Reverse payment',
    cancelTitle: 'Cancel unposted payment', cancelHelp: 'The payment has no posted journal. Cancelling removes it (and its draft journal) and releases the amount.', confirmCancel: 'Cancel payment', paid: 'Paid from custody', available: 'Available balance',
    noPermissionReverse: 'Reversing needs the permission to reverse journals.', closed: 'This custody is closed. Reopen it to pay or reverse payments.',
    shortfall: (d: string, low: string, need: string) => `The custody balance would drop below zero on ${d} or on a later date (lowest available ${low}, needed ${need}). Choose a payment date on or after the date the funds are available, or pay a smaller amount.`,
    codes: {
      CUSTODY_PAYMENT_EXCEEDS_CUSTODY: 'The amount is more than the remaining custody balance.',
      CUSTODY_PAYMENT_EXCEEDS_DOCUMENT: 'The amount is more than what is still payable on this invoice.',
      CUSTODY_PAYMENT_DATE_IN_FUTURE: 'The payment date cannot be in the future.',
      CUSTODY_PAYMENT_DATE_BEFORE_FUNDING: 'The payment date cannot be before the custody was funded.',
      CUSTODY_PAYMENT_DATE_BEFORE_OBLIGATION: 'The payment date cannot be before the invoice was recognised as a payable.',
      CUSTODY_PAYMENT_OVERLAPS_REVERSED_PAYMENT: 'This invoice was already settled on that date by a payment that was reversed later. Use a date on or after that reversal date.',
      CUSTODY_PAYMENT_OBLIGATION_REQUIRED: 'This invoice needs a confirmed payable with its supplier before it can be paid from custody.',
      CUSTODY_PAYMENT_OBLIGATION_NOT_POSTED: 'The payable of this invoice is not posted yet. Ask the accountant to post it first.',
      CUSTODY_PAYMENT_DOCUMENT_INELIGIBLE: 'Only approved expense invoices with a total amount can be paid from custody.',
      CUSTODY_PAYMENT_LEGACY_ALLOCATION_EXISTS: 'This invoice is already linked to a custody as a supporting document.',
      CUSTODY_PAYMENT_ASSET_UNCLASSIFIED: 'This invoice includes a long-term asset whose account has no cash-flow category. Ask the accountant to set it first.',
      CUSTODY_PAYMENT_ASSET_UNSUPPORTED: 'An asset purchase can be paid from custody only when the custody ledger account is classified as cash. Pay this invoice from the bank instead.',
      CUSTODY_PAYMENT_GUARD: 'The payment was refused because the invoice or the custody changed meanwhile. Reload and try again.',
      CUSTODY_PAYMENT_ALREADY_REVERSED: 'This payment is already reversed.',
      CUSTODY_PAYMENT_JOURNAL_NOT_POSTED: 'This payment has no posted journal, so it cannot be reversed. Cancel it instead.',
      CUSTODY_PAYMENT_REVERSAL_DATE_BEFORE_PAYMENT: 'The reversal date cannot be before the payment date.',
      CUSTODY_PAYMENT_REVERSAL_BLOCKED: 'The payment journal cannot be reversed. Its period may be closed or the journal may already be reconciled or reversed.',
      CUSTODY_PAYMENT_HAS_JOURNAL: 'The payment journal is already posted. Reverse the payment instead of cancelling it.',
      CUSTODY_PAYMENT_JOURNAL_DELETE_FORBIDDEN: 'Cancelling a payment that has a draft journal also needs the permission to delete journals.',
      CUSTODY_PAYMENT_JOURNAL_REFERENCED: 'The draft journal of this payment is used by another record.',
      CUSTODY_PAYMENT_REASON_INVALID: 'A reason of up to 500 characters is required.',
      CUSTODY_PAYMENT_DATE_INVALID: 'Enter a valid date.',
      CUSTODY_PAYMENT_AMOUNT_INVALID: 'Enter a positive amount with at most two decimals.',
      CUSTODY_PAYMENT_NOT_FOUND: 'The payment was not found. Reload the page.',
      CUSTODY_CLOSED: 'This custody is closed. Reopen it first.',
    } as Record<string, string>,
  },
  ar: {
    title: 'المدفوعات من العهدة', empty: 'لا توجد مدفوعات التزامات من هذه العهدة بعد.', pay: 'سداد التزام من العهدة', payHelp: 'اختر فاتورة مصروف معتمدة مسجّلة كالتزام مستحق. سُجّل المصروف والضريبة مرة واحدة عند تأكيد الالتزام؛ هذا السداد يسوّي الالتزام من رصيد العهدة فقط.',
    document: 'الفاتورة المراد سدادها', docRemaining: 'المتبقي للسداد', docEmpty: 'لا توجد فواتير قابلة للسداد. تُعرض فقط فواتير المصروفات المعتمدة التي لها التزام مؤكد ومرحّل وما زال عليها رصيد غير مسدد.',
    amount: 'المبلغ', payAmount: 'مبلغ السداد', amountHint: 'يُملأ تلقائيًا بأكبر مبلغ يمكن سداده الآن، ويمكنك سداد أقل.', date: 'تاريخ السداد', note: 'ملاحظة السداد', submit: 'سداد من العهدة', date_: 'التاريخ', invoice: 'الفاتورة', status: 'الحالة',
    posted: 'مسدد', draft: 'القيد غير مرحّل', reversed: 'معكوس', reversedOn: 'عُكس بتاريخ', reverse: 'عكس', cancel: 'إلغاء السداد',
    reverseTitle: 'عكس السداد', reverseHelp: 'يُرحَّل قيد عكسي ويعود المبلغ إلى رصيد العهدة وإلى الفاتورة من تاريخ العكس. يبقى السداد ظاهرًا في السجل.', reversalDate: 'تاريخ العكس', reason: 'السبب', close: 'إغلاق', confirmReverse: 'عكس السداد',
    cancelTitle: 'إلغاء سداد غير مرحّل', cancelHelp: 'هذا السداد بلا قيد مرحّل. الإلغاء يحذفه (مع قيده المسودة) ويحرّر المبلغ.', confirmCancel: 'إلغاء السداد', paid: 'المسدد من العهدة', available: 'الرصيد المتاح',
    noPermissionReverse: 'العكس يتطلب صلاحية عكس القيود.', closed: 'هذه العهدة مغلقة. أعد فتحها للسداد أو عكس المدفوعات.',
    shortfall: (d: string, low: string, need: string) => `سيصبح رصيد العهدة سالبًا بتاريخ ${d} أو بعده (أدنى رصيد متاح ${low} والمطلوب ${need}). اختر تاريخ سداد في أو بعد تاريخ توفر الرصيد، أو سدّد مبلغًا أقل.`,
    codes: {
      CUSTODY_PAYMENT_EXCEEDS_CUSTODY: 'المبلغ أكبر من المتبقي في العهدة.',
      CUSTODY_PAYMENT_EXCEEDS_DOCUMENT: 'المبلغ أكبر من المتبقي للسداد على هذه الفاتورة.',
      CUSTODY_PAYMENT_DATE_IN_FUTURE: 'لا يمكن أن يكون تاريخ السداد في المستقبل.',
      CUSTODY_PAYMENT_DATE_BEFORE_FUNDING: 'لا يمكن أن يسبق تاريخ السداد تاريخ تمويل العهدة.',
      CUSTODY_PAYMENT_DATE_BEFORE_OBLIGATION: 'لا يمكن أن يسبق تاريخ السداد تاريخ تسجيل الفاتورة كالتزام.',
      CUSTODY_PAYMENT_OVERLAPS_REVERSED_PAYMENT: 'سُددت هذه الفاتورة في ذلك التاريخ بدفعة عُكست لاحقًا. استخدم تاريخًا في أو بعد تاريخ العكس.',
      CUSTODY_PAYMENT_OBLIGATION_REQUIRED: 'تحتاج هذه الفاتورة إلى التزام مؤكد مع مورّدها قبل سدادها من العهدة.',
      CUSTODY_PAYMENT_OBLIGATION_NOT_POSTED: 'التزام هذه الفاتورة غير مرحّل بعد. اطلب من المحاسب ترحيله أولًا.',
      CUSTODY_PAYMENT_DOCUMENT_INELIGIBLE: 'يمكن سداد فواتير المصروفات المعتمدة ذات الإجمالي فقط من العهدة.',
      CUSTODY_PAYMENT_LEGACY_ALLOCATION_EXISTS: 'هذه الفاتورة مرتبطة بعهدة كمستند داعم.',
      CUSTODY_PAYMENT_ASSET_UNCLASSIFIED: 'تتضمن الفاتورة أصلًا طويل الأجل لحسابه لا تصنيف تدفق نقدي. اطلب من المحاسب تحديده أولًا.',
      CUSTODY_PAYMENT_ASSET_UNSUPPORTED: 'شراء الأصول يُسدد من العهدة فقط إذا كان حساب العهدة مصنّفًا نقدًا. سدّد هذه الفاتورة من البنك.',
      CUSTODY_PAYMENT_GUARD: 'رُفض السداد لأن الفاتورة أو العهدة تغيّرت أثناء العملية. حدّث الصفحة وأعد المحاولة.',
      CUSTODY_PAYMENT_ALREADY_REVERSED: 'هذا السداد معكوس مسبقًا.',
      CUSTODY_PAYMENT_JOURNAL_NOT_POSTED: 'ليس لهذا السداد قيد مرحّل فلا يمكن عكسه. ألغِه بدلًا من ذلك.',
      CUSTODY_PAYMENT_REVERSAL_DATE_BEFORE_PAYMENT: 'لا يمكن أن يسبق تاريخ العكس تاريخ السداد.',
      CUSTODY_PAYMENT_REVERSAL_BLOCKED: 'لا يمكن عكس قيد السداد. قد تكون فترته مقفلة أو القيد مطابَقًا أو معكوسًا مسبقًا.',
      CUSTODY_PAYMENT_HAS_JOURNAL: 'قيد السداد مرحّل. اعكس السداد بدلًا من إلغائه.',
      CUSTODY_PAYMENT_JOURNAL_DELETE_FORBIDDEN: 'إلغاء سداد له قيد مسودة يتطلب أيضًا صلاحية حذف القيود.',
      CUSTODY_PAYMENT_JOURNAL_REFERENCED: 'قيد المسودة لهذا السداد مستخدم في سجل آخر.',
      CUSTODY_PAYMENT_REASON_INVALID: 'السبب مطلوب (حتى 500 حرف).',
      CUSTODY_PAYMENT_DATE_INVALID: 'أدخل تاريخًا صحيحًا.',
      CUSTODY_PAYMENT_AMOUNT_INVALID: 'أدخل مبلغًا موجبًا بخانتين عشريتين كحد أقصى.',
      CUSTODY_PAYMENT_NOT_FOUND: 'لم يتم العثور على السداد. حدّث الصفحة.',
      CUSTODY_CLOSED: 'هذه العهدة مغلقة. أعد فتحها أولًا.',
    } as Record<string, string>,
  },
};

const toCents = (v: string) => { const [w = '0', f = ''] = v.trim().split('.'); return BigInt(w || '0') * 100n + BigInt((f + '00').slice(0, 2)); };
const fromCents = (v: bigint) => `${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;
const AMOUNT_RE = /^\d{1,16}(?:\.\d{1,2})?$/;

/** Turns a server error into localized, actionable text; the historical-balance error is rebuilt from the dates and amounts in its message. */
export function describeCustodyPaymentError(e: unknown, language: string, fallback: (e: unknown) => string, format: (v: string) => string): string {
  const t = language === 'ar' ? text.ar : text.en;
  const err = e as Error & { code?: string };
  if (err?.code === 'CUSTODY_HISTORICAL_BALANCE_INSUFFICIENT') {
    const m = /on (\d{4}-\d{2}-\d{2}) or on a later date \(lowest available (-?[\d.]+), needed ([\d.]+)\)/.exec(err.message ?? '');
    if (m) return t.shortfall(formatDisplayDateLtr(m[1]!, language), format(m[2]!), format(m[3]!));
    return language === 'ar' ? 'رصيد العهدة لا يكفي في أحد التواريخ. اختر تاريخًا أحدث أو مبلغًا أقل.' : (err.message || 'The custody balance would be negative on a date. Use a later date or a smaller amount.');
  }
  if (err?.code && t.codes[err.code]) return t.codes[err.code]!;
  return fallback(e);
}

export function CustodyPayments({ custodyId, currency, language, open, remaining, payments, canManage, canReverse, busy, run, onUnauthorized }: Props) {
  const t = language === 'ar' ? text.ar : text.en;
  const money = (v: string) => `${formatMoney(v)}${currency ? ` ${currency}` : ''}`;
  const today = operationalToday();
  const [doc, setDoc] = useState<EligibleDocument | null>(null);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today);
  const [note, setNote] = useState('');
  const [pickerKey, setPickerKey] = useState(0);
  const [formError, setFormError] = useState('');
  const [target, setTarget] = useState<{ kind: 'reverse' | 'cancel'; payment: CustodyPaymentItem } | null>(null);
  const [reason, setReason] = useState('');
  const [reversalDate, setReversalDate] = useState(today);
  const [dialogError, setDialogError] = useState('');

  const maxPayable = (d: EligibleDocument) => {
    const docLeft = toCents(d.remaining_amount ?? d.total_amount);
    const custodyLeft = toCents(remaining);
    return fromCents(docLeft < custodyLeft ? docLeft : custodyLeft);
  };
  const select = (d: EligibleDocument | null) => { setDoc(d); setFormError(''); setAmount(d ? maxPayable(d) : ''); };
  const amountValid = AMOUNT_RE.test(amount.trim()) && toCents(amount) > 0n;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!doc || !amountValid) return;
    const ok = await run(`/api/custodies/${custodyId}/payments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document_id: doc.id, amount: amount.trim(), payment_date: date, ...(note.trim() ? { note: note.trim() } : {}) }),
    }, setFormError);
    if (ok) { setDoc(null); setAmount(''); setNote(''); setPickerKey(k => k + 1); }
  };
  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    if (!target || !reason.trim()) return;
    const p = target.payment;
    const init: RequestInit = target.kind === 'reverse'
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reversal_date: reversalDate, reason: reason.trim() }) }
      : { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: reason.trim() }) };
    const url = `/api/custodies/${custodyId}/payments/${p.id}${target.kind === 'reverse' ? '/reverse' : ''}`;
    if (await run(url, init, setDialogError)) setTarget(null);
  };
  const begin = (kind: 'reverse' | 'cancel', payment: CustodyPaymentItem) => { setReason(''); setDialogError(''); setReversalDate(today > payment.payment_date ? today : payment.payment_date); setTarget({ kind, payment }); };

  const statusOf = (p: CustodyPaymentItem) => p.reversed_at ? 'reversed' : p.journal_status === 'posted' ? 'posted' : 'draft';

  return (
    <div className="banking-subsection custody-payments">
      <Title order={3} size="h4" mb="sm">{t.title}</Title>
      {payments.length === 0 ? <Text c="dimmed">{t.empty}</Text> : (
        <Table.ScrollContainer minWidth={0} className="custody-scroll">
          <Table className="custody-table">
            <Table.Thead><Table.Tr>
              <Table.Th>{t.date_}</Table.Th><Table.Th>{t.invoice}</Table.Th><Table.Th className="custody-table__amount">{t.amount}</Table.Th><Table.Th>{t.status}</Table.Th>
              {canManage && open && <Table.Th><span className="sr-only">{t.reverse}</span></Table.Th>}
            </Table.Tr></Table.Thead>
            <Table.Tbody>
              {payments.map(p => {
                const st = statusOf(p);
                return (
                  <Table.Tr key={p.id} className={st === 'reversed' ? 'custody-payment is-reversed' : 'custody-payment'}>
                    <Table.Td data-label={t.date_}><span dir="ltr">{formatDisplayDateLtr(p.payment_date, language)}</span></Table.Td>
                    <Table.Td data-label={t.invoice}><bdi dir="auto">{p.original_filename || t.invoice}</bdi>{p.note && <Text size="xs" c="dimmed"><bdi dir="auto">{p.note}</bdi></Text>}</Table.Td>
                    <Table.Td className="custody-table__amount" data-label={t.amount}><span className="fin-amount">{money(p.amount)}</span></Table.Td>
                    <Table.Td data-label={t.status}>
                      <span className={`custody-payment__status is-${st}`}>{st === 'reversed' ? t.reversed : st === 'posted' ? t.posted : t.draft}</span>
                      {st === 'reversed' && p.reversal_date && <Text size="xs" c="dimmed">{t.reversedOn} <span dir="ltr">{formatDisplayDateLtr(p.reversal_date, language)}</span>{p.reversal_reason && <> · <bdi dir="auto">{p.reversal_reason}</bdi></>}</Text>}
                    </Table.Td>
                    {canManage && open && (
                      <Table.Td className="custody-table__action">
                        {st === 'posted' && (canReverse
                          ? <Button size="xs" color="red" variant="subtle" onClick={() => begin('reverse', p)}>{t.reverse}</Button>
                          : <Text size="xs" c="dimmed">{t.noPermissionReverse}</Text>)}
                        {st === 'draft' && <Button size="xs" color="red" variant="subtle" onClick={() => begin('cancel', p)}>{t.cancel}</Button>}
                      </Table.Td>
                    )}
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}

      {canManage && !open && <Text size="sm" c="dimmed" mt="sm">{t.closed}</Text>}
      {canManage && open && (
        <form onSubmit={submit} className="custody-payments__form">
          <Text fw={700} mb={4} mt="md">{t.pay}</Text>
          <Text size="sm" c="dimmed" mb="sm">{t.payHelp}</Text>
          <div className="custody-payments__stack">
            <CustodyDocumentPicker key={custodyId} source="payable-documents" emptyText={t.docEmpty} remainingLabel={t.docRemaining} custodyId={custodyId} currency={currency} language={language}
              refreshKey={pickerKey + payments.length} selected={doc} onSelect={select} onUnauthorized={onUnauthorized} />
            {formError && <Alert color="red" role="alert">{formError}</Alert>}
            <TextInput label={t.payAmount} description={`${t.amountHint} · ${t.available}: ${money(remaining)}`} value={amount} onChange={e => { setAmount(e.currentTarget.value); setFormError(''); }} inputMode="decimal" dir="ltr" styles={{ input: { textAlign: 'start' } }} disabled={!doc} error={amount && !amountValid ? t.codes.CUSTODY_PAYMENT_AMOUNT_INVALID : undefined} />
            <TextInput label={t.date} type="date" value={date} max={today} onChange={e => { setDate(e.currentTarget.value); setFormError(''); }} dir="ltr" styles={{ input: { textAlign: 'start' } }} required />
            <TextInput label={t.note} value={note} onChange={e => setNote(e.currentTarget.value)} maxLength={500} />
            <Button type="submit" loading={busy} disabled={!doc || !amountValid || !date}>{t.submit}</Button>
          </div>
        </form>
      )}

      {target && (
        <Dialog title={target.kind === 'reverse' ? t.reverseTitle : t.cancelTitle} busy={busy} onClose={() => setTarget(null)}>
          <form className="form-grid" onSubmit={confirm}>
            <p><strong><bdi dir="auto">{target.payment.original_filename}</bdi></strong><br /><span className="fin-amount">{money(target.payment.amount)}</span> <span dir="ltr">({formatDisplayDateLtr(target.payment.payment_date, language)})</span></p>
            <p>{target.kind === 'reverse' ? t.reverseHelp : t.cancelHelp}</p>
            {target.kind === 'reverse' && <label>{t.reversalDate}<DateInput required value={reversalDate} min={target.payment.payment_date} onChange={(iso)=>{ setReversalDate(iso); setDialogError(''); }} dir="ltr" /></label>}
            <label>{t.reason}<textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
            {dialogError && <Alert color="red" role="alert">{dialogError}</Alert>}
            <div className="modal-actions">
              <button type="button" onClick={() => setTarget(null)}>{t.close}</button>
              <button className="primary" disabled={busy || !reason.trim()}>{target.kind === 'reverse' ? t.confirmReverse : t.confirmCancel}</button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
