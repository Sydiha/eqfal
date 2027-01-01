// Purchase line accounts, asset lines, reverse charge and import VAT (G-22), English and Arabic kept together.
type Pair = readonly [string, string];
const text = {
  account: ['Posts to', 'يُسجَّل على'],
  defaultAccount: ['Default purchase account', 'حساب المشتريات الافتراضي'],
  expenses: ['Expense accounts', 'حسابات المصروفات'],
  balances: ['Other asset accounts (inventory, prepayments)', 'حسابات أصول أخرى (مخزون، مصروف مقدم)'],
  assets: ['Fixed asset (creates its draft in the register)', 'أصل ثابت (تُنشأ مسودته في سجل الأصول)'],
  assetHint: ['Approving the invoice creates the draft asset and its cost entry. Complete the asset in Fixed Assets; do not enter it again.', 'اعتماد الفاتورة ينشئ مسودة الأصل وقيد تكلفته. أكمل الأصل من شاشة الأصول الثابتة ولا تُدخله مرة أخرى.'],
  optionsError: ['The accounts could not be loaded. Close the form and open it again.', 'تعذر تحميل الحسابات. أغلق النموذج ثم افتحه من جديد.'],
  reverseHint: ['The supplier charges no VAT. The company reports this VAT itself, as output VAT and as input VAT for the recoverable part. Only the net amount is owed to the supplier.', 'لا يحتسب المورد ضريبة. تقر الشركة بهذه الضريبة بنفسها كضريبة مخرجات، وكضريبة مدخلات للجزء القابل للاسترداد. المستحق للمورد هو الصافي فقط.'],
  importBase: ['Value the import VAT is computed on', 'القيمة التي تُحسب عليها ضريبة الاستيراد'],
  importHint: ['As shown on the customs declaration. This line owes only the VAT to customs; the goods stay on the invoice of the foreign supplier.', 'كما في البيان الجمركي. المستحق للجمارك في هذا البند هو الضريبة فقط، وتبقى البضاعة على فاتورة المورد الأجنبي.'],
  selfVat: ['Reverse-charge VAT {{amount}} at {{rate}}%', 'ضريبة احتساب عكسي {{amount}} بنسبة {{rate}}%'],
  importOn: ['VAT computed on {{amount}}', 'الضريبة محسوبة على {{amount}}'],
  assetLink: ['Fixed asset {{number}}', 'الأصل الثابت {{number}}'],
  assetPending: ['Fixed asset, created on approval', 'أصل ثابت يُنشأ عند الاعتماد'],
  registerAsset: ['Register the asset again', 'تسجيل الأصل من جديد'],
  noteLine: ['Invoice line', 'بند الفاتورة'],
  noteLineAny: ['Not specified', 'غير محدد'],
  noteResultAccount: ['Other income or expense account', 'حساب الإيرادات أو المصروفات الأخرى'],
  noteResultHint: ['The asset left without gain or loss, so the note is recorded in the period of the note on one of these accounts.', 'خرج الأصل دون ربح أو خسارة، لذلك يُسجَّل الإشعار في فترته على أحد هذه الحسابات.'],
  noteLineHint: ['Needed when the lines of the invoice use different accounts or buy assets.', 'مطلوب عندما تستخدم بنود الفاتورة حسابات مختلفة أو تتضمن شراء أصول.'],
  rateBlocked: ['The rate {{entered}}% is not the {{rate}}% in force on the tax point date, so the VAT cannot be recorded. Ask the supplier for a corrected invoice.', 'النسبة {{entered}}% ليست النسبة السارية {{rate}}% في تاريخ الاستحقاق الضريبي، لذلك لا يمكن تسجيل الضريبة. اطلب من المورد فاتورة مصححة.'],
  rateUnknown: ['The VAT rate of the tax point date is not available, so lines with VAT cannot be saved.', 'نسبة الضريبة في تاريخ الاستحقاق الضريبي غير متاحة، لذلك لا يمكن حفظ البنود الخاضعة للضريبة.'],
} as const satisfies Record<string, Pair>;
const errors = {
  INVOICE_LINE_ACCOUNT_INVALID: ['Choose an active expense or asset account for the line. Cash, bank, VAT, payable and fixed asset accounts are not accepted.', 'اختر للبند حساب مصروف أو أصل نشطاً. لا تُقبل حسابات النقد أو البنك أو الضريبة أو الذمم أو الأصول الثابتة.'],
  INVOICE_LINE_ASSET_CATEGORY_INVALID: ['The asset category has no active asset account, or its account changed. Complete the category in Fixed Assets, then save the draft again.', 'فئة الأصل ليس لها حساب أصل نشط، أو تغيّر حسابها. أكمل الفئة من شاشة الأصول الثابتة ثم احفظ المسودة من جديد.'],
  INVOICE_VAT_REGISTRATION_REQUIRED: ['The company is not VAT-registered on the tax point date. Reverse charge cannot be reported, and import VAT can only be recorded as not recoverable.', 'الشركة غير مسجلة في ضريبة القيمة المضافة في تاريخ الاستحقاق الضريبي. لا يمكن الإقرار بالاحتساب العكسي، وتُسجَّل ضريبة الاستيراد غير قابلة للاسترداد فقط.'],
  INVOICE_ASSET_ALREADY_REGISTERED: ['An asset is already registered from the linked document. Cancel that asset, or remove the asset category from the line.', 'يوجد أصل مسجل من المستند المرتبط. ألغِ ذلك الأصل، أو أزل فئة الأصل من البند.'],
  INVOICE_ADJUSTMENT_LINE_REQUIRED: ['Choose the invoice line this note corrects: the lines use different accounts or buy assets.', 'اختر بند الفاتورة الذي يصححه الإشعار: البنود تستخدم حسابات مختلفة أو تتضمن شراء أصول.'],
  INVOICE_ADJUSTMENT_RECOVERABILITY_MISMATCH: ['The VAT recoverability of the note must be the same as on the invoice line it corrects.', 'يجب أن تكون قابلية استرداد الضريبة في الإشعار كما هي في بند الفاتورة الذي يصححه.'],
  INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_REQUIRED: ['This asset was disposed of without gain or loss. Choose the other income or other expense account on the line, then save again.', 'استُبعد هذا الأصل دون ربح أو خسارة. اختر في البند حساب الإيرادات أو المصروفات الأخرى ثم احفظ من جديد.'],
  INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_MISSING: ['This asset was disposed of without gain or loss, and the company has no active other income or other expense account for the note. Add or classify one in Accounting, then save again.', 'استُبعد هذا الأصل دون ربح أو خسارة، وليس في الشركة حساب نشط للإيرادات أو المصروفات الأخرى. أضف حساباً أو صنّفه من المحاسبة ثم احفظ من جديد.'],
  INVOICE_ADJUSTMENT_DISPOSED_ACCOUNT_INVALID: ['This account does not fit the note: only other income or other expense, and only when the disposal had no result.', 'هذا الحساب لا يناسب الإشعار: تُقبل حسابات الإيرادات أو المصروفات الأخرى فقط، وعندما لا يكون للاستبعاد ربح أو خسارة.'],
  INVOICE_ADJUSTMENT_ASSET_RETURN: ['The credit covers the whole cost of the asset. Cancel its draft or record its disposal first, then register the note.', 'يغطي الإشعار كامل تكلفة الأصل. ألغِ مسودته أو سجّل استبعاده أولاً، ثم سجّل الإشعار.'],
} as const satisfies Record<string, Pair>;
const pick = (source: Record<string, Pair>, i: 0 | 1) => Object.fromEntries(Object.entries(source).map(([key, value]) => [key, value[i]]));
export const purchaseLinesEn = { purchaseLine: pick(text, 0) };
export const purchaseLinesAr = { purchaseLine: pick(text, 1) };
export const purchaseLineErrorsEn = pick(errors, 0);
export const purchaseLineErrorsAr = pick(errors, 1);
