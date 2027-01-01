// Differences of earlier payroll runs carried by the run in preparation (G-08), English and Arabic kept together.
type Pair = readonly [string, string];
const texts = {
  title: ['Differences of earlier months', 'فروقات أشهر سابقة'],
  help: ['For a posted payroll month that can no longer be reversed. The difference is added to this run and to its entry; the earlier entry stays unchanged.', 'لشهر رواتب مرحّل لم يعد عكسه ممكناً. يُضاف الفرق إلى هذه الدورة وقيدها، ويبقى القيد السابق كما هو.'],
  add: ['Record a difference', 'تسجيل فرق'],
  addTitle: ['Difference of an earlier month', 'فرق شهر سابق'],
  employee: ['Employee', 'الموظف'],
  month: ['Month of the difference', 'شهر الفرق'],
  kind: ['Type', 'النوع'],
  earnings: ['Salary, allowances or overtime', 'راتب أو بدلات أو عمل إضافي'],
  employer_contributions: ['Employer contributions', 'مساهمات صاحب العمل'],
  effect: ['Effect', 'الأثر'],
  increase: ['Increase: less was recorded than due', 'زيادة: المسجل أقل من المستحق'],
  decrease: ['Decrease: more was recorded than due', 'نقص: المسجل أكثر من المستحق'],
  amount: ['Amount', 'المبلغ'],
  amountInvalid: ['Enter an amount greater than zero with at most two decimal places.', 'أدخل مبلغاً أكبر من صفر وبحد أقصى منزلتين عشريتين.'],
  reason: ['Reason (at least 10 characters)', 'السبب (10 أحرف على الأقل)'],
  otherYear: ['This month belongs to an earlier fiscal year, so the difference is a prior-period error (IAS 8). Only an error that is not material goes in the current year. A material one restates the earlier year from Corrections.', 'يقع هذا الشهر في سنة مالية سابقة، لذلك فالفرق خطأ فترة سابقة (معيار المحاسبة الدولي 8). لا يُحمَّل على السنة الحالية إلا الخطأ غير الجوهري، أما الجوهري فتُعاد به عرض السنة السابقة من شاشة التصحيحات.'],
  materiality: ['Assessment', 'التقييم'],
  not_material: ['Not material', 'غير جوهري'],
  material: ['Material', 'جوهري'],
  basis: ['Basis of the assessment (at least 10 characters)', 'أساس التقييم (10 أحرف على الأقل)'],
  choose: ['Choose', 'اختر'],
  save: ['Add to this run', 'إضافة إلى هذه الدورة'],
  remove: ['Remove', 'إزالة'],
  removeTitle: ['Remove this difference', 'إزالة هذا الفرق'],
  removeBody: ['The difference of {{name}} for {{month}} is removed from this run. The removal stays in the audit log.', 'يُزال فرق {{name}} عن {{month}} من هذه الدورة، وتبقى الإزالة في سجل التدقيق.'],
  none: ['No differences in this run.', 'لا توجد فروقات في هذه الدورة.'],
  noLines: ['Add the employee to this run first.', 'أضف الموظف إلى هذه الدورة أولاً.'],
  actions: ['Actions', 'الإجراءات'],
  loadError: ['Unable to load the differences of earlier months.', 'تعذر تحميل فروقات الأشهر السابقة.'],
  error: ['The change was not saved. Refresh the page and try again.', 'لم يُحفظ التغيير. حدّث الصفحة وحاول مجدداً.'],
  editorEarnings: ['Differences of earlier months', 'فروقات أشهر سابقة'],
} as const satisfies Record<string, Pair>;
const errors = {
  PAYROLL_DIFFERENCE_REVERSE_RUN: ['That payroll month can still be reversed and prepared again. Correct its entry from the journal instead.', 'ما زال عكس شهر الرواتب هذا وتجهيزه من جديد ممكناً. صحّح قيده من دفتر القيود.'],
  PAYROLL_DIFFERENCE_ORIGIN_INVALID: ['Choose an earlier payroll month that is posted.', 'اختر شهر رواتب سابقاً مرحّلاً.'],
  PAYROLL_DIFFERENCE_MATERIAL_RESTATE: ['A material error of an earlier year is not charged to the current year. Restate the earlier year from Corrections.', 'لا يُحمَّل الخطأ الجوهري لسنة سابقة على السنة الحالية. أعد عرض السنة السابقة من شاشة التصحيحات.'],
  PAYROLL_DIFFERENCE_ASSESSMENT_REQUIRED: ['Record whether the error of the earlier year is material, and why.', 'سجّل هل خطأ السنة السابقة جوهري أم لا، وسبب ذلك.'],
  PAYROLL_DIFFERENCE_ASSESSMENT_NOT_APPLICABLE: ['The assessment applies only to a month of an earlier fiscal year.', 'ينطبق التقييم على شهر من سنة مالية سابقة فقط.'],
  PAYROLL_DIFFERENCE_EXCEEDS_RECORDED: ['The decrease is more than what was recorded for this employee in that month.', 'النقص أكبر من المسجل لهذا الموظف في ذلك الشهر.'],
  PAYROLL_DIFFERENCE_EXISTS: ['This run already has a difference of the same type for this employee and month. Remove it first.', 'توجد في هذه الدورة فروقات من النوع نفسه لهذا الموظف والشهر. أزلها أولاً.'],
  PAYROLL_DIFFERENCE_EXCEEDS_LINE: ['The decrease is more than this month’s earnings or contributions of the employee. Spread it over more runs.', 'النقص أكبر من استحقاقات الموظف أو مساهماته هذا الشهر. وزّعه على أكثر من دورة.'],
  PAYROLL_RECOVERY_EXCEEDS_NET: ['Deductions and advance recoveries would exceed the earnings of the employee. Lower them first.', 'ستتجاوز الخصومات واستقطاعات السلف استحقاقات الموظف. خفّضها أولاً.'],
} as const satisfies Record<string, Pair>;
const pick = (source: Record<string, Pair>, i: 0 | 1) => Object.fromEntries(Object.entries(source).map(([key, value]) => [key, value[i]]));
export const PAYROLL_DIFFERENCE_ERROR_CODES = Object.keys(errors);
export const payrollDifferencesEn = { payrollDifference: pick(texts, 0) }, payrollDifferencesAr = { payrollDifference: pick(texts, 1) };
export const payrollDifferenceErrorsEn = pick(errors, 0), payrollDifferenceErrorsAr = pick(errors, 1);
