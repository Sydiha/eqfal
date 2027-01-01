/**
 * Presentation-only localization of system-generated journal text (AUD-05).
 *
 * The server stores generated journal descriptions and line memos in English when a source posts a
 * journal. Posted records are immutable and audit evidence, so nothing is rewritten: this module only
 * decides what to SHOW (journal lists, ledgers, exports). Rules:
 *  - a text is translated only when it matches a known generated template exactly (anchored), so a
 *    user-entered description is never translated or partially rewritten;
 *  - the variable part (name, purpose, number, date, reference) is always kept as stored;
 *  - anything unknown (historical or future source types) falls back to the stored text unchanged.
 */
export type TextLang = 'ar' | 'en';

/** Bidi isolates: a name or number inside Arabic text keeps its own direction instead of reordering the sentence. */
const fsi = (v: string | undefined) => `\u2068${v ?? ''}\u2069`;
const lri = (v: string | undefined) => `\u2066${v ?? ''}\u2069`;
const underscored = (s: string) => s.replace(/ /g, '_');

const PARTNER_TYPE_AR: Record<string, string> = {
  capital_contribution: 'مساهمة رأس المال', capital_reduction: 'تخفيض رأس المال', current_deposit: 'إيداع جاري',
  current_withdrawal: 'سحب جاري', loan_received: 'قرض مستلم', loan_repayment: 'سداد قرض',
  dividend_declaration: 'إعلان توزيعات', dividend_payment: 'دفع توزيعات',
};
const RELATED_TYPE_AR: Record<string, string> = {
  loan_given: 'قرض ممنوح', loan_repayment_received: 'سداد قرض مستلم', loan_received: 'قرض مستلم', loan_repayment_paid: 'سداد قرض مدفوع',
  current_paid: 'مدفوع على الحساب الجاري', current_collected: 'محصّل على الحساب الجاري', current_received: 'مستلم على الحساب الجاري', current_repaid: 'سداد الحساب الجاري',
  investment_contribution: 'مساهمة استثمار', investment_recovery: 'استرداد استثمار', dividend_received: 'توزيعات مستلمة', dividend_paid: 'توزيعات مدفوعة',
};
const BANK_KIND_AR: Record<string, string> = {
  employee_salary: 'راتب موظف', employee_bonus: 'مكافأة موظف', custody_disbursement: 'صرف عهدة', partner_funding: 'تمويل شريك',
  partner_repayment: 'سداد لشريك', capital_contribution: 'مساهمة رأس المال', dividend_payment: 'دفع توزيعات', related_party_transfer_in: 'تحويل وارد من طرف ذي علاقة',
  intercompany_financing_given: 'تمويل ممنوح بين الشركات', intercompany_repayment_received: 'سداد مستلم بين الشركات', investment_funding: 'تمويل استثمار',
  investment_return: 'عائد استثمار', zakat_tax: 'زكاة وضريبة', bank_charge: 'رسوم بنكية', cash_deposit: 'إيداع نقدي', operational_receipt: 'مقبوضات تشغيلية',
  internal_transfer: 'تحويل داخلي',
};

type Rule = { test: RegExp; ar: (m: RegExpExecArray) => string };
const RULES: Rule[] = [
  { test: /^Payroll (\d{4}-\d{2})$/, ar: (m) => `رواتب ${lri(m[1])}` },
  { test: /^Opening balance$/, ar: () => 'أرصدة افتتاحية' },
  { test: /^Payroll liability settlement$/, ar: () => 'تسوية التزام الرواتب' },
  { test: /^Cut-over balances as at (\d{4}-\d{2}-\d{2})$/, ar: (m) => `أرصدة الانتقال كما في ${lri(m[1])}` },
  { test: /^Obligation settlement: (.+)$/s, ar: (m) => `تسوية التزام: ${fsi(m[1])}` },
  { test: /^Obligation: (.+)$/s, ar: (m) => `التزام: ${fsi(m[1])}` },
  { test: /^Document settlement: (.+)$/s, ar: (m) => `تسوية مستند: ${fsi(m[1])}` },
  { test: /^Custody allocation: (.+)$/s, ar: (m) => `مستند عهدة: ${fsi(m[1])}` },
  { test: /^Custody funding: (.+)$/s, ar: (m) => `صرف عهدة: ${fsi(m[1])}` },
  { test: /^Custody return: (.+)$/s, ar: (m) => `مرتجع عهدة: ${fsi(m[1])}` },
  { test: /^Asset depreciation: (.+)$/s, ar: (m) => `إهلاك أصل: ${fsi(m[1])}` },
  { test: /^Asset disposal: (.+)$/s, ar: (m) => `استبعاد أصل: ${fsi(m[1])}` },
  { test: /^Customer advance: (.+)$/s, ar: (m) => `دفعة مقدمة من عميل: ${fsi(m[1])}` },
  { test: /^Supplier advance: (.+)$/s, ar: (m) => `دفعة مقدمة لمورد: ${fsi(m[1])}` },
  { test: /^Offset of a counterparty balance$/, ar: () => 'مقاصة رصيد جهة' },
  { test: /^VAT correction: (.+)$/s, ar: (m) => `تصحيح ضريبة: ${fsi(m[1])}` },
  { test: /^Reversal of journal: (.+)$/s, ar: (m) => `عكس قيد: ${fsi(localizeJournalDescription(m[1]!, 'ar'))}` },
  { test: /^Personal payment reimbursement: (.+)$/s, ar: (m) => `استرداد دفعة شخصية: ${fsi(m[1])}` },
  { test: /^Personal payment: (.+)$/s, ar: (m) => `دفعة شخصية: ${fsi(m[1])}` },
  { test: /^Employee salary advance recovery correction$/, ar: () => 'تصحيح استرداد سلفة راتب موظف' },
  { test: /^Employee salary advance: (.+)$/s, ar: (m) => `سلفة راتب موظف: ${fsi(m[1])}` },
  { test: /^Employee bonus recognition$/, ar: () => 'إثبات مكافأة موظف' },
  { test: /^Employee bonus adjustment$/, ar: () => 'تعديل مكافأة موظف' },
  { test: /^Employee bonus refund$/, ar: () => 'استرداد مكافأة موظف' },
  { test: /^Reversal of related-party transaction ([0-9a-f]{8})$/, ar: (m) => `عكس معاملة طرف ذي علاقة ${lri(m[1])}` },
  { test: /^Reversal of partner transaction ([0-9a-f]{8})$/, ar: (m) => `عكس معاملة شريك ${lri(m[1])}` },
  { test: /^Correction: (.+)$/s, ar: (m) => `تصحيح: ${fsi(m[1])}` },
  { test: /^Sales invoice (.+)$/s, ar: (m) => `فاتورة مبيعات ${fsi(m[1])}` },
  { test: /^Purchase invoice (.+)$/s, ar: (m) => `فاتورة مشتريات ${fsi(m[1])}` },
  { test: /^Credit note (.+)$/s, ar: (m) => `إشعار دائن ${fsi(m[1])}` },
  { test: /^Debit note (.+)$/s, ar: (m) => `إشعار مدين ${fsi(m[1])}` },
  { test: /^Related party ([a-z ]+): (.+)$/s, ar: (m) => { const k = underscored(m[1]!); return RELATED_TYPE_AR[k] ? `طرف ذو علاقة — ${RELATED_TYPE_AR[k]}: ${fsi(m[2])}` : ''; } },
  { test: /^Partner ([a-z ]+): (.+)$/s, ar: (m) => { const k = underscored(m[1]!); return PARTNER_TYPE_AR[k] ? `شريك — ${PARTNER_TYPE_AR[k]}: ${fsi(m[2])}` : ''; } },
  { test: /^([a-z]+(?: [a-z]+)*): (.*)$/s, ar: (m) => { const k = underscored(m[1]!); return BANK_KIND_AR[k] ? `${BANK_KIND_AR[k]}: ${fsi(m[2])}` : ''; } },
];

/** Description to show for a journal. `description` stays untouched in storage and in audit evidence. */
export function localizeJournalDescription(description: string, lang: TextLang): string {
  if (lang !== 'ar' || !description) return description;
  for (const rule of RULES) {
    const match = rule.test.exec(description);
    if (match) { const out = rule.ar(match); if (out) return out; }
  }
  return description;
}

const MEMO_AR: Record<string, string> = {
  personal_payment: 'دفعة شخصية', personal_payment_reimbursement: 'استرداد دفعة شخصية', obligation: 'التزام', obligation_settlement: 'تسوية التزام', obligation_offset: 'مقاصة رصيد',
  net_payroll_liability: 'صافي التزام الرواتب', earnings_expense: 'مصروف الاستحقاقات', employee_deduction_liability: 'التزام استقطاعات الموظفين',
  employer_contribution_expense: 'مصروف مساهمة صاحب العمل', employer_contribution_liability: 'التزام مساهمة صاحب العمل',
  employee_salary_advance_receivable: 'ذمة سلفة راتب موظف', recognized_bonus_liability: 'التزام مكافأة معترف بها',
  employee_salary_advance_recovery_reversal: 'عكس استرداد سلفة راتب', employee_salary_advance_payroll_liability_reversal: 'عكس التزام الرواتب لسلفة راتب',
  VAT_OUTPUT: 'ضريبة القيمة المضافة على المبيعات', VAT_INPUT: 'ضريبة القيمة المضافة على المشتريات',
  partner_transaction: 'معاملة شريك', related_party_transaction: 'معاملة طرف ذي علاقة',
};
// Line memos written by the partner, related-party and bank-classification postings are their transaction type / classification key.
Object.assign(MEMO_AR, ...[PARTNER_TYPE_AR, RELATED_TYPE_AR, BANK_KIND_AR].map((map) => Object.fromEntries(Object.entries(map).filter(([k]) => !(k in MEMO_AR)))));
const SNAKE = /^[A-Za-z]+(?:_[A-Za-z]+)+$/;

/** Label for a journal line memo. System keys never show raw; free text a person typed is returned as stored. */
export function localizeLineMemo(memo: string | null | undefined, lang: TextLang): string {
  if (!memo) return '';
  const known = lang === 'ar' ? MEMO_AR[memo] : undefined;
  if (known) return known;
  // A bare snake_case system key in English reads as a label, never as a raw identifier.
  if (SNAKE.test(memo) && (memo in MEMO_AR)) return memo.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return memo;
}

const SOURCE_TYPE_AR: Record<string, string> = {
  obligation: 'ذمة', obligation_settlement: 'تسوية ذمة', obligation_offset: 'مقاصة رصيد', document_settlement: 'تسوية مستند', invoice_adjustment: 'إشعار دائن أو مدين',
  custody_allocation: 'مستند عهدة', custody_funding: 'صرف عهدة', custody_return: 'مرتجع عهدة', employee_advance_funding: 'صرف سلفة موظف',
  asset_depreciation: 'إهلاك أصل', asset_disposal: 'استبعاد أصل', asset_depreciation_adjustment: 'تصحيح إهلاك أصل', periodic_adjustment: 'استحقاق أو مقدم', personal_payment: 'دفعة شخصية', personal_payment_reimbursement: 'استرداد دفعة شخصية',
  vat_correction: 'تصحيح ضريبة', partner_transaction: 'معاملة شريك', partner_transaction_reversal: 'عكس معاملة شريك', related_party_transaction: 'معاملة طرف ذي علاقة', related_party_transaction_reversal: 'عكس معاملة طرف ذي علاقة',
};
/** Source types whose Arabic name contains the text, for a search that runs on the server. */
export const sourceTypesNamedAr = (text: string): string[] => Object.keys(SOURCE_TYPE_AR).filter((type) => SOURCE_TYPE_AR[type]!.includes(text));
/** Label of an operational source type (Accounting > Operational Sources). */
export function sourceTypeLabel(type: string, lang: TextLang): string {
  return (lang === 'ar' ? SOURCE_TYPE_AR[type] : undefined) ?? type.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}
