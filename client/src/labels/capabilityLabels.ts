/**
 * Human-readable names for capability IDs (UI only). IDs stay untouched in state and API payloads.
 * A label is composed as "<verb> <object>": the last ID segment is the verb, the preceding
 * segments (longest known prefix) name the object. Unknown parts fall back to a readable form.
 */
export type Lang = 'ar' | 'en';
type Pair = readonly [en: string, ar: string];
export const langOf = (language: string | undefined): Lang => (language?.startsWith('ar') ? 'ar' : 'en');
const pick = (pair: Pair, lang: Lang) => (lang === 'ar' ? pair[1] : pair[0]);

const VERBS: Record<string, Pair> = {
  view: ['View', 'عرض'], create: ['Create', 'إنشاء'], edit: ['Edit', 'تعديل'], manage: ['Manage', 'إدارة'],
  approve: ['Approve', 'اعتماد'], correct: ['Correct', 'تصحيح'], review: ['Review', 'مراجعة'], submit: ['Submit', 'إرسال'], post: ['Post', 'ترحيل'],
  close: ['Close', 'إغلاق'], reopen: ['Reopen', 'إعادة فتح'], cancel: ['Cancel', 'إلغاء'], disable: ['Disable', 'تعطيل'],
  confirm: ['Confirm', 'تأكيد'], settle: ['Settle', 'تسوية'], delete: ['Delete', 'حذف'], dispose: ['Dispose of', 'استبعاد'],
  import: ['Import', 'استيراد'], match: ['Match', 'مطابقة'], reconcile: ['Reconcile', 'تسوية'], upload: ['Upload', 'رفع'],
  grant: ['Grant', 'منح'], revoke: ['Revoke', 'سحب'], assign: ['Assign', 'تعيين'], finalize: ['Finalize', 'اعتماد نهائي لـ'],
  handoff: ['Hand off', 'تسليم'], file: ['File', 'تقديم'], remove: ['Remove', 'إزالة'], update: ['Update', 'تحديث'],
  reverse: ['Reverse', 'عكس'],
  prepare: ['Prepare', 'إعداد'],
  adjust: ['Adjust', 'تعديل'], void: ['Void', 'إلغاء'],
};
const OBJECTS: Record<string, Pair> = {
  access: ['access administration', 'إدارة الصلاحيات'],
  'access.membership': ['company memberships', 'عضويات المستخدمين'],
  'access.membership.role': ['membership roles', 'أدوار الأعضاء'],
  'access.membership.status': ['membership status', 'حالة العضوية'],
  'access.role': ['roles', 'الأدوار'],
  'access.role.capability': ['role permissions', 'صلاحيات الدور'],
  accounting: ['accounting', 'المحاسبة'], 'accounting.chart': ['chart of accounts', 'دليل الحسابات'],
  'accounting.journal': ['journal entries', 'قيود اليومية'],
  annual_close: ['annual closing', 'الإقفال السنوي'], 'annual_close.package': ['annual closing packages', 'حزم الإقفال السنوي'],
  'annual_close.package.snapshot': ['annual closing package snapshots', 'لقطات حزمة الإقفال السنوي'],
  asset: ['fixed assets', 'الأصول الثابتة'], 'asset.estimate_change': ['asset estimate changes', 'تغييرات تقدير الأصول'],
  'asset.policy': ['depreciation policies', 'سياسات الإهلاك'],
  audit: ['audit log', 'سجل التدقيق'],
  bank: ['bank data', 'بيانات البنك'], 'bank.account': ['bank accounts', 'الحسابات البنكية'], 'bank.import': ['bank imports', 'استيرادات البنك'],
  company: ['companies', 'الشركات'], 'company.status': ['company status', 'حالة الشركة'],
  company_accounting_profile: ['company accounting profile', 'الملف المحاسبي للشركة'],
  counterparty: ['counterparties', 'الأطراف المقابلة'],
  invoice: ['invoices', 'الفواتير'], 'invoice.adjust': ['invoice adjustments', 'تعديلات الفواتير'],
  custody: ['custody advances', 'العهد'], document: ['documents', 'المستندات'],
  fiscal_year: ['fiscal years', 'السنوات المالية'], 'fiscal_year.carryforward': ['fiscal year carryforwards', 'ترحيلات السنة المالية'], monthly_close: ['monthly closing', 'الإقفال الشهري'],
  historical: ['historical records', 'السجلات التاريخية'],
  obligation: ['obligations', 'الالتزامات'], 'obligation.settlement': ['obligation settlements', 'تسويات الالتزامات'],
  opening_balance: ['opening balances', 'الأرصدة الافتتاحية'], 'opening_balance.item': ['opening balance items', 'بنود الأرصدة الافتتاحية'],
  partner: ['partners', 'الشركاء'], 'partner.ownership': ['partner ownership', 'ملكية الشركاء'],
  employee: ['employees', 'الموظفون'], employee_cost: ['employee costs', 'تكاليف الموظفين'],
  periodic_adjustment: ['periodic adjustments', 'التسويات الدورية'], report: ['reports', 'التقارير'],
  tax_workpaper: ['tax working papers', 'أوراق العمل الضريبية'], 'tax_workpaper.adjustment': ['tax working paper adjustments', 'تعديلات أوراق العمل الضريبية'], 'tax_workpaper.adjust': ['tax working paper adjustments', 'تعديلات أوراق العمل الضريبية'],
  vat: ['VAT', 'ضريبة القيمة المضافة'], wht_review: ['withholding tax reviews', 'مراجعات الضريبة المقتطعة'],
};
/** Group headings shown above related capabilities (first ID segment). */
const GROUPS: Record<string, Pair> = {
  access: ['Access', 'إدارة الصلاحيات'], accounting: ['Accounting', 'المحاسبة'], annual_close: ['Annual closing', 'الإقفال السنوي'],
  asset: ['Fixed assets', 'الأصول الثابتة'], audit: ['Audit log', 'سجل التدقيق'], bank: ['Banking', 'البنوك'], company: ['Companies', 'الشركات'],
  company_accounting_profile: ['Company accounting profile', 'الملف المحاسبي للشركة'], counterparty: ['Counterparties', 'الأطراف المقابلة'],
  custody: ['Custody', 'العهد'], document: ['Documents', 'المستندات'], fiscal_year: ['Fiscal years', 'السنوات المالية'],
  monthly_close: ['Monthly closing', 'الإقفال الشهري'], obligation: ['Obligations', 'الالتزامات'], opening_balance: ['Opening balances', 'الأرصدة الافتتاحية'],
  partner: ['Partners', 'الشركاء'], periodic_adjustment: ['Periodic adjustments', 'التسويات الدورية'], report: ['Reports', 'التقارير'],
  employee: ['Employees', 'الموظفون'], employee_cost: ['Employee costs', 'تكاليف الموظفين'],
  tax_workpaper: ['Tax working papers', 'أوراق العمل الضريبية'], vat: ['VAT', 'ضريبة القيمة المضافة'], wht_review: ['Withholding tax reviews', 'مراجعات الضريبة المقتطعة'],
  source_authority: ['Ledger source authority', 'صلاحية مصدر الدفتر'], invoice: ['Invoices', 'الفواتير'], payment: ['Payments', 'المدفوعات'], personal_payment: ['Personal payments', 'المدفوعات الشخصية'],
  historical: ['Historical records', 'السجلات التاريخية'], eqfal: ['EQFAL operations', 'عمليات إقفال'],
};
/** Whole-ID overrides where composition would read poorly. */
const OVERRIDES: Record<string, Pair> = {
  'opening_balance.evidence.verify': ['Verify physical cash opening evidence', 'التحقق من أدلة النقد الافتتاحي'],
  'opening_balance.exception.accept': ['Accept or revoke opening balance evidence exceptions', 'قبول استثناءات أدلة الأرصدة الافتتاحية أو سحبها'],
  'access.view': ['View users & permissions', 'عرض المستخدمين والصلاحيات'], 'access.manage': ['Manage users & permissions', 'إدارة الصلاحيات'],
  'access.membership.create': ['Add company members', 'إنشاء عضوية مستخدم'], 'access.membership.role.assign': ['Assign roles to members', 'تعيين دور للعضو'],
  'access.user.password.reset': ['Reset member passwords', 'إعادة تعيين كلمات مرور الأعضاء'],
  'access.membership.status.edit': ['Change membership status', 'تعديل حالة العضوية'], 'access.role.create': ['Create roles', 'إنشاء دور'],
  'access.role.capability.grant': ['Grant permissions to roles', 'منح صلاحيات للدور'], 'access.role.capability.revoke': ['Revoke permissions from roles', 'سحب صلاحيات من الدور'],
  'annual_close.package.finalize': ['Finalize annual closing packages', 'الاعتماد النهائي لحزمة الإقفال السنوي'],
  'annual_close.package.handoff': ['Hand off annual closing packages', 'تسليم حزمة الإقفال السنوي'],
  'annual_close.package.snapshot.create': ['Create annual closing package snapshots', 'إنشاء لقطة لحزمة الإقفال السنوي'],
  'audit.view': ['View audit log', 'عرض سجل التدقيق'],
  'bank.import': ['Import bank statements', 'استيراد كشوف البنك'], 'bank.match': ['Match bank transactions', 'مطابقة المعاملات البنكية'],
  'bank.transaction.manual': ['Enter manual bank transactions', 'إدخال حركات بنكية يدوية'],
  'bank.reconcile': ['Reconcile bank transactions', 'تسوية المعاملات البنكية'],
  'bank.statement.manage': ['Prepare bank statement balances', 'إعداد أرصدة كشوف البنك'],
  'bank.statement.confirm': ['Confirm or replace bank statement balances', 'اعتماد أرصدة كشوف البنك أو استبدالها'],
  'bank.reconciliation.settings': ['Activate bank reconciliation checks', 'تفعيل فحوصات المطابقة البنكية'],
  'obligation.settle': ['Settle obligations', 'تسوية الالتزامات'], 'invoice.create': ['Create invoices', 'إنشاء الفواتير'],
  'invoice.mapping.view': ['View invoice account mappings', 'عرض ربط حسابات الفواتير'], 'invoice.mapping.manage': ['Manage invoice account mappings (also needs view)', 'إدارة ربط حسابات الفواتير (يتطلب صلاحية العرض أيضًا)'],
  'invoice.adjust_approve': ['Approve invoice adjustments', 'اعتماد تعديلات الفواتير'], 'invoice.adjust_void': ['Void invoice adjustments', 'إلغاء تعديلات الفواتير'],
  'invoice.recurring': ['Manage recurring invoices', 'إدارة الفواتير المتكررة'],
  'fiscal_year.monthly_close_policy.manage': ['Change the monthly closing policy of a fiscal year', 'تغيير سياسة الإقفال الشهري للسنة المالية'],
  'payment.settle': ['Settle payments', 'تسوية الدفعات'],
  'partner.transaction.view': ['View partner transactions and ledgers', 'عرض معاملات الشركاء وكشوفهم'],
  'partner.transaction.create': ['Prepare partner transactions', 'إعداد معاملات الشركاء'],
  'partner.transaction.post': ['Post partner transactions', 'ترحيل معاملات الشركاء'],
  'partner.transaction.reverse': ['Reverse partner transactions', 'عكس معاملات الشركاء'],
  'partner.account_mapping.manage': ['Manage partner account mappings', 'إدارة ربط حسابات الشركاء'],
  'correction.view': ['View accounting corrections', 'عرض التصحيحات المحاسبية'],
  'correction.create': ['Prepare accounting correction cases and evidence', 'إعداد حالات التصحيح المحاسبي ومستنداتها'],
  'correction.assess': ['Assess correction classification, materiality and treatment', 'تقييم تصنيف التصحيح وأهميته ومعالجته المحاسبية'],
  'correction.approve': ['Approve or reject accounting corrections', 'اعتماد التصحيحات المحاسبية أو رفضها'],
  'correction.post': ['Post approved accounting corrections', 'ترحيل التصحيحات المحاسبية المعتمدة'],
  'correction.addendum': ['Issue correction addenda to auditor packages', 'إصدار ملاحق التصحيح لحزم المدقق'],
  'restatement.view': ['View restatements and comparative statements', 'عرض إعادة العرض وقوائم المقارنة'],
  'restatement.create': ['Prepare restatements of prior-period comparatives', 'إعداد إعادة عرض أرقام المقارنة للفترات السابقة'],
  'restatement.approve': ['Approve or reject restatements', 'اعتماد إعادة العرض أو رفضها'],
  'related_party.view': ['View related parties and intercompany records', 'عرض الأطراف ذات العلاقة وسجلاتها'],
  'related_party.manage': ['Manage related parties and account mappings', 'إدارة الأطراف ذات العلاقة وربط حساباتها'],
  'related_party.transaction.create': ['Prepare related-party transactions', 'إعداد معاملات الأطراف ذات العلاقة'],
  'related_party.transaction.post': ['Post related-party transactions', 'ترحيل معاملات الأطراف ذات العلاقة'],
  'related_party.transaction.reverse': ['Reverse related-party transactions', 'عكس معاملات الأطراف ذات العلاقة'],
  'related_party.reconcile': ['Reconcile related-party records with the other entity', 'مطابقة سجلات الطرف ذي العلاقة مع الكيان الآخر'],
  'personal_payment.view': ['View personal payments', 'عرض المدفوعات الشخصية'],
  'personal_payment.create': ['Create and edit personal payment drafts', 'إنشاء وتعديل مسودات المدفوعات الشخصية'],
  'personal_payment.submit': ['Submit personal payments for review', 'إرسال المدفوعات الشخصية للمراجعة'],
  'personal_payment.review': ['Approve or reject personal payments', 'اعتماد أو رفض المدفوعات الشخصية'],
  'personal_payment.reimburse': ['Reimburse personal payments from the bank', 'استرداد المدفوعات الشخصية من البنك'],
  'personal_payment.audit.view': ['View personal payment history and journals', 'عرض سجل المدفوعات الشخصية وقيودها'],
  'personal_payment.payer.manage': ['Manage personal payers', 'إدارة الدافعين الشخصيين'],
  'employee.view': ['View employee registry', 'عرض سجل الموظفين'],
  'employee.manage': ['Manage employee records', 'إدارة سجلات الموظفين'],
  'payroll.view': ['View monthly payroll (sensitive)', 'عرض مسير الرواتب الشهري (حساس)'],
  'payroll.edit': ['Edit monthly payroll drafts (sensitive)', 'تعديل مسودات الرواتب الشهرية (حساس)'],
  'payroll.approve': ['Approve monthly payroll (sensitive)', 'اعتماد مسير الرواتب الشهري (حساس)'],
  'payroll.accounting.mapping.view': ['View payroll account mappings', 'عرض ربط حسابات الرواتب'],
  'payroll.accounting.mapping.manage': ['Manage payroll account mappings', 'إدارة ربط حسابات الرواتب'],
  'payroll.accounting.post': ['Post payroll accounting', 'ترحيل محاسبة الرواتب'],
  'payroll.accounting.preview': ['Preview payroll accounting (sensitive)', 'معاينة محاسبة الرواتب (حساس)'],
  'payroll.employee_advance_recovery.view': ['View employee salary advance recovery balances and history (sensitive)', 'عرض أرصدة وسجل استرداد سلف الموظفين (حساس)'],
  'payroll.employee_advance_recovery.select': ['Select salary advance recoveries in payroll drafts (sensitive)', 'اختيار استرداد سلف الموظفين في مسودات الرواتب (حساس)'],
  'payroll.employee_advance_recovery.configure': ['Configure payroll recovery expiry settings (sensitive)', 'ضبط إعدادات انتهاء حجوزات الاسترداد (حساس)'],
  'payroll.employee_advance_recovery.correct': ['Request or post salary advance recovery corrections (critical)', 'طلب أو ترحيل تصحيحات استرداد سلف الموظفين (حرج)'],
  'payroll.employee_advance_recovery.correct.approve': ['Independently approve salary advance recovery corrections (critical)', 'الاعتماد المستقل لتصحيحات استرداد سلف الموظفين (حرج)'],
  'payroll.settlement.view': ['View payroll settlements (sensitive)', 'عرض تسويات الرواتب (حساس)'],
  'payroll.settlement.create': ['Post payroll settlements (sensitive)', 'ترحيل تسويات الرواتب (حساس)'],
  'payroll.settlement.exception.approve': ['Approve a one-time payroll settlement SoD exception (critical)', 'اعتماد استثناء لمرة واحدة للفصل بين مهام تسوية الرواتب (حرج)'],
  'employee_cost.view': ['View employee cost reports', 'عرض تقارير تكاليف الموظفين'],
  'employee_cost.salary.view': ['View employee earnings and deductions (sensitive)', 'عرض استحقاقات الموظفين واستقطاعاتهم (حساس)'],
  'employee_cost.create': ['Record employee costs', 'تسجيل تكاليف الموظفين'],
  'employee_cost.approve': ['Approve employee costs', 'اعتماد تكاليف الموظفين'],
  'employee_cost.correct': ['Correct approved employee costs', 'تصحيح تكاليف الموظفين المعتمدة'],
  'employee_cost.payment.view': ['View employee cost payments', 'عرض مدفوعات تكاليف الموظفين'],
  'employee_cost.payment.allocate': ['Allocate bank payments to employee costs', 'تخصيص المدفوعات البنكية لتكاليف الموظفين'],
  'employee_cost.payment.reverse': ['Reverse employee cost payments', 'عكس مدفوعات تكاليف الموظفين'],
  'employee_salary_advance.view': ['View employee salary advances (sensitive)', 'عرض سلف الموظفين (حساس)'],
  'employee_salary_advance.create': ['Create employee salary advance drafts', 'إنشاء مسودات سلف الموظفين'],
  'employee_salary_advance.approve': ['Approve employee salary advances', 'اعتماد سلف الموظفين'],
  'employee_salary_advance.issue': ['Issue employee salary advances from bank transactions (sensitive)', 'صرف سلف الموظفين من الحركات البنكية (حساس)'],
  'employee_salary_advance.cancel': ['Cancel a pending employee salary advance issuance (sensitive)', 'إلغاء صرف سلفة موظف قيد المعالجة (حساس)'],
  'employee_salary_advance.mapping.manage': ['Manage the employee advance receivable account mapping', 'إدارة ربط حساب سلف الموظفين المدينة'],
  'employee_salary_advance.installment.manage': ['Manage salary advance installment plans (sensitive)', 'إدارة خطط أقساط سلف الموظفين (حساس)'],
  'employee_salary_advance.installment.approve': ['Approve salary advance installment plans (sensitive)', 'اعتماد خطط أقساط سلف الموظفين (حساس)'],
  'payroll.deduction_policy.manage': ['Manage payroll deduction limit policies (sensitive)', 'إدارة سياسات حدود استقطاع الرواتب (حساس)'],
  'payroll.deduction_policy.approve': ['Approve payroll deduction limit policies (sensitive)', 'اعتماد سياسات حدود استقطاع الرواتب (حساس)'],
  'document.upload': ['Upload documents', 'رفع المستندات'], 'document.submit': ['Submit documents for review', 'إرسال المستندات للمراجعة'],
  'source_authority.activate': ['Activate ledger source authority', 'تفعيل صلاحية مصدر الدفتر'],
  'source_authority.manage': ['Manage ledger source authority', 'إدارة صلاحية مصدر الدفتر'],
  'source_authority.view': ['View ledger source authority', 'عرض صلاحية مصدر الدفتر'],
  'source_authority.supplement_approve': ['Approve historical supplements', 'اعتماد الملاحق التاريخية'],
  'source_authority.supplement_manage': ['Manage historical supplements', 'إدارة الملاحق التاريخية'],
  'access.full_access.grant': ['Grant full access', 'منح صلاحية الوصول الكامل'],
  'eqfal.adjustment_void': ['Void EQFAL adjustments', 'إلغاء تسويات إقفال'],
  'eqfal.asset_estimate_change': ['Manage asset estimate changes', 'إدارة تغييرات تقديرات الأصول'],
  'eqfal.asset_policy_sync': ['Synchronize asset policies', 'مزامنة سياسات الأصول'],
};

const humanize = (id: string) => id.replace(/[._]+/g, ' ');
export function capabilityGroupKey(id: string): string { return id.split('.')[0]; }
export function capabilityGroupLabel(group: string, lang: Lang): string {
  const pair = GROUPS[group]; return pair ? pick(pair, lang) : lang === 'ar' ? `صلاحيات أخرى [${group}]` : humanize(group);
}
export function capabilityLabel(id: string, lang: Lang): string {
  const override = OVERRIDES[id]; if (override) return pick(override, lang);
  const parts = id.split('.');
  const verb = VERBS[parts[parts.length - 1]];
  const object = OBJECTS[parts.slice(0, -1).join('.')] ?? (parts.length === 1 ? OBJECTS[id] : undefined);
  if (verb && object) return `${pick(verb, lang)} ${pick(object, lang)}`;
  // A future catalog ID remains legible in Arabic without exposing its raw backend identifier.
  if (lang === 'ar') {
    const words: Record<string, string> = {
      access: 'الصلاحيات', role: 'الدور', capability: 'الصلاحية', membership: 'العضوية', status: 'الحالة', user: 'المستخدم', password: 'كلمة المرور', full: 'كامل',
      accounting: 'المحاسبة', chart: 'دليل الحسابات', journal: 'قيد اليومية', annual: 'سنوي', close: 'إغلاق', package: 'الحزمة', snapshot: 'اللقطة', asset: 'الأصل', estimate: 'التقدير', policy: 'السياسة', audit: 'التدقيق', bank: 'البنك', account: 'الحساب', statement: 'الكشف', transaction: 'المعاملة', reconciliation: 'المطابقة البنكية', company: 'الشركة', profile: 'الملف', counterparty: 'الطرف المقابل', custody: 'العهدة', document: 'المستند', fiscal: 'المالية', year: 'السنة', historical: 'التاريخية', invoice: 'الفاتورة', mapping: 'الربط', monthly: 'الشهري', obligation: 'الالتزام', settlement: 'التسوية', opening: 'الافتتاحي', balance: 'الرصيد', partner: 'الشريك', ownership: 'الملكية', periodic: 'الدورية', adjustment: 'التسوية', adjust: 'تعديل', personal: 'الشخصية', payment: 'الدفعة', payer: 'الدافع', report: 'التقرير', source: 'المصدر', authority: 'الصلاحية', tax: 'الضريبي', workpaper: 'ورقة العمل', vat: 'القيمة المضافة', wht: 'الاستقطاع', eqfal: 'إقفال', view: 'عرض', create: 'إنشاء', edit: 'تعديل', manage: 'إدارة', approve: 'اعتماد', review: 'مراجعة', submit: 'إرسال', post: 'ترحيل', reverse: 'عكس', delete: 'حذف', cancel: 'إلغاء', disable: 'تعطيل', enable: 'تفعيل', reopen: 'إعادة فتح', reset: 'إعادة تعيين', confirm: 'تأكيد', settle: 'تسوية', import: 'استيراد', match: 'مطابقة', reconcile: 'تسوية', upload: 'رفع', grant: 'منح', revoke: 'سحب', assign: 'تعيين', prepare: 'إعداد', carryforward: 'ترحيل', activate: 'تفعيل', accept: 'قبول', verify: 'تحقق', finalize: 'اعتماد نهائي', handoff: 'تسليم', supplement: 'ملحق', recurring: 'متكرر', manual: 'يدوي', full_access: 'الوصول الكامل', adjustment_void: 'إلغاء التسوية', asset_estimate_change: 'تغيير تقدير الأصل', asset_policy_sync: 'مزامنة سياسة الأصل',
    };
    const parts = id.split(/[._]+/);
    if (parts.some((part) => !words[part])) return `صلاحية أخرى [${id}]`;
    return parts.map((part) => words[part]).join(' ') || `صلاحية أخرى [${id}]`;
  }
  return humanize(id); // readable English fallback; unknown IDs are still never blank
}
