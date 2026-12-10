import { describe, expect, it } from 'vitest';
import { localizeJournalDescription as d, localizeLineMemo as m } from '../labels/generatedText';

describe('AUD-05 generated journal text is localized for display only', () => {
  it.each([
    ['Payroll 2026-10', 'رواتب 2026-10'],
    ['Payroll liability settlement', 'تسوية التزام الرواتب'],
    ['Cut-over balances as at 2026-06-30', 'أرصدة الانتقال كما في 2026-06-30'],
    ['Obligation settlement: Acme Co', 'تسوية التزام: Acme Co'],
    ['Obligation: Acme Co', 'التزام: Acme Co'],
    ['Related party loan given: Beta LLC', 'طرف ذو علاقة — قرض ممنوح: Beta LLC'],
    ['Partner capital contribution: Sara', 'شريك — مساهمة رأس المال: Sara'],
    ['Personal payment: Fuel', 'دفعة شخصية: Fuel'],
    ['Personal payment reimbursement: Fuel', 'استرداد دفعة شخصية: Fuel'],
    ['Employee salary advance: Omar', 'سلفة راتب موظف: Omar'],
    ['Employee bonus recognition', 'إثبات مكافأة موظف'],
    ['Reversal of partner transaction 1a2b3c4d', 'عكس معاملة شريك 1a2b3c4d'],
    ['Sales invoice INV-7', 'فاتورة مبيعات INV-7'],
    ['bank charge: Monthly fee', 'رسوم بنكية: Monthly fee'],
  ])('%s -> Arabic', (en, ar) => expect(d(en, 'ar').replace(/[\u2066\u2068\u2069]/g, '')).toBe(ar));

  it('isolates the variable part so a number or a name never reorders the Arabic sentence', () => {
    expect(d('Payroll 2026-10', 'ar')).toBe('رواتب \u20662026-10\u2069');
    expect(d('Personal payment: Fuel', 'ar')).toBe('دفعة شخصية: \u2068Fuel\u2069');
  });
  it('never changes English text', () => expect(d('Payroll 2026-10', 'en')).toBe('Payroll 2026-10'));
  it('keeps user-entered descriptions untouched, including ones that merely start with a generated word', () => {
    for (const text of ['Payroll for the October team', 'Obligation to buy shares', 'شراء مواد', 'Payroll 2026-10 extra', 'Related party meeting notes']) expect(d(text, 'ar')).toBe(text);
  });
  it('falls back to the stored text for unknown or historical templates', () => {
    expect(d('Related party mystery_type: X', 'ar')).toBe('Related party mystery_type: X');
    expect(d('Some future source: Y', 'ar')).toBe('Some future source: Y');
    expect(d('', 'ar')).toBe('');
  });
  it('shows system line keys as labels and leaves typed memos alone', () => {
    expect(m('net_payroll_liability', 'ar')).toBe('صافي التزام الرواتب');
    expect(m('net_payroll_liability', 'en')).toBe('Net payroll liability');
    expect(m('personal_payment', 'ar')).toBe('دفعة شخصية');
    expect(m('Paid cash to supplier', 'ar')).toBe('Paid cash to supplier');
    expect(m('some_typed_key', 'en')).toBe('some_typed_key');
    expect(m(null, 'ar')).toBe('');
  });
});
