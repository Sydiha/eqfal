// External auditor access and audit package text (Arabic and English kept in one module so both languages stay in step).
const sections: Record<string, [string, string]> = {
  package_lifecycle: ['Annual package lifecycle', 'دورة حياة الحزمة السنوية'], fiscal_year_closing: ['Fiscal year and closing status', 'السنة المالية وحالة الإقفال'],
  trial_balance: ['Trial balance', 'ميزان المراجعة'], general_ledger: ['General ledger', 'دفتر الأستاذ'], statement_of_financial_position: ['Statement of financial position', 'قائمة المركز المالي'],
  profit_or_loss: ['Profit or loss', 'قائمة الربح أو الخسارة'], changes_in_equity: ['Changes in equity', 'قائمة التغيرات في حقوق الملكية'], cash_flow: ['Cash flow statement', 'قائمة التدفقات النقدية'],
  opening_balances: ['Opening balances', 'الأرصدة الافتتاحية'], bank_reconciliation: ['Bank reconciliation', 'التسوية البنكية'], receivables_payables: ['Receivables and payables', 'الذمم المدينة والدائنة'],
  fixed_assets_depreciation: ['Fixed assets and depreciation', 'الأصول الثابتة والإهلاك'], periodic_adjustments: ['Accruals and prepayments', 'الاستحقاقات والمقدمات'], custody_advances: ['Custody and advances', 'العهد والسلف'],
  partners_ownership: ['Partners and ownership', 'الشركاء والملكية'], vat: ['VAT', 'ضريبة القيمة المضافة'], tax_workpapers: ['Tax working papers', 'أوراق العمل الضريبية'], withholding_tax: ['Withholding tax', 'الضريبة المقتطعة'],
  supporting_documents: ['Supporting documents and evidence', 'المستندات الداعمة والأدلة'],
};
// Safe, actionable reasons a package section can be unavailable (the server sends only these stable codes, never technical detail).
const reasons: Record<string, [string, string]> = {
  CASH_FLOW_CLASSIFICATION_BLOCKED: ['The cash flow statement cannot be produced because some cash movements are not classified (operating, investing or financing). Ask the company to complete the cash flow classification of its accounts, then reload.', 'تعذّر إعداد قائمة التدفقات النقدية لأن بعض الحركات النقدية غير مصنّفة (تشغيلية أو استثمارية أو تمويلية). اطلب من الشركة استكمال تصنيف التدفقات النقدية لحساباتها ثم أعد التحميل.'],
  FINANCIAL_STATEMENT_UNMAPPED_ACCOUNTS: ['This statement cannot be produced because some accounts with activity are not mapped to a statement category. Ask the company to complete the account classification, then reload.', 'تعذّر إعداد هذه القائمة لأن بعض الحسابات ذات الحركة غير مرتبطة بتصنيف في القوائم المالية. اطلب من الشركة استكمال تصنيف الحسابات ثم أعد التحميل.'],
  EXTERNAL_PERIOD_REPORT_UNAVAILABLE: ['This statement is not available for periods kept outside EQFAL (before the cut-over date).', 'هذه القائمة غير متاحة للفترات المحفوظة خارج إقفال (قبل تاريخ التحويل).'],
  CASH_FLOW_EXTERNAL_PERIOD: ['The cash flow statement is not available for periods kept outside EQFAL (before the cut-over date).', 'قائمة التدفقات النقدية غير متاحة للفترات المحفوظة خارج إقفال (قبل تاريخ التحويل).'],
  READINESS_UNAVAILABLE: ['The closing readiness summary could not be read. Reload; if it persists, contact the company.', 'تعذّرت قراءة ملخص جاهزية الإقفال. أعد التحميل، وإن استمر الأمر فتواصل مع الشركة.'],
  SECTION_UNAVAILABLE: ['This section could not be produced right now. Reload the package; if it persists, contact the company and mention the section name and time.', 'تعذّر إعداد هذا القسم حاليًا. أعد تحميل الحزمة، وإن استمر الأمر فتواصل مع الشركة مع ذكر اسم القسم والوقت.'],
};
const checks: Record<string, [string, string]> = {
  trial_balance_movements_debit_equals_credit: ['Trial balance: total debit movement equals total credit movement', 'ميزان المراجعة: إجمالي حركة المدين يساوي الدائن'],
  trial_balance_balances_debit_equals_credit: ['Trial balance: debit balances equal credit balances', 'ميزان المراجعة: الأرصدة المدينة تساوي الدائنة'],
  trial_balance_debits_equal_ledger_source_total: ['Trial balance debits equal the posted ledger total', 'مدين ميزان المراجعة يساوي إجمالي القيود المرحّلة'],
  financial_position_equation_balanced: ['Assets equal liabilities plus equity', 'الأصول تساوي الخصوم مع حقوق الملكية'],
  profit_or_loss_equals_current_period_earnings: ['Profit or loss equals current period earnings in the financial position', 'الربح أو الخسارة يطابق أرباح الفترة في المركز المالي'],
  cash_flow_reconciles_to_cash_balance: ['Cash flow reconciles to the cash balance', 'التدفقات النقدية تتطابق مع رصيد النقد'],
};
const limits: Record<string, [string, string]> = {
  LIVE_DATA_NOT_IMMUTABLE_SNAPSHOT: ['These figures are live data read at the generation time. This package is not an immutable snapshot.', 'هذه الأرقام بيانات حية قُرئت وقت الإنشاء. هذه الحزمة ليست لقطة ثابتة غير قابلة للتغيير.'],
  FINGERPRINT_V2_DETECTS_DRIFT_ONLY: ['The source fingerprint detects relevant changes after finalization. It does not store the historical amounts.', 'بصمة المصدر تكشف التغييرات ذات الصلة بعد الاعتماد النهائي، لكنها لا تحفظ المبالغ التاريخية.'],
  HISTORICAL_AMOUNTS_NOT_REPRODUCIBLE: ['Historical statement amounts cannot be reproduced from the fingerprint.', 'لا يمكن إعادة إنتاج مبالغ القوائم التاريخية من البصمة.'],
  FINGERPRINT_EXCLUDES_VAT_AMOUNTS_AND_ACCOUNT_NAMES: ['The fingerprint does not cover VAT return amounts or account names.', 'البصمة لا تغطي مبالغ إقرارات الضريبة ولا أسماء الحسابات.'],
  DOMAIN_SECTIONS_ARE_SUMMARIES: ['Operational sections (banking, obligations, assets, adjustments, partners, VAT, tax) are status summaries, not detailed registers.', 'الأقسام التشغيلية (البنوك والذمم والأصول والتسويات والشركاء والضريبة) ملخصات حالة وليست سجلات تفصيلية.'],
};
const excluded: Record<string, [string, string]> = {
  payroll_and_employee_salary_advances: ['Payroll and employee salary advances', 'الرواتب وسلف الموظفين'], user_credentials_and_contact_details: ['User credentials and contact details', 'بيانات المستخدمين والاعتماد'],
  other_companies_fiscal_years_and_group_consolidation: ['Other companies, other fiscal years and group consolidation', 'الشركات والسنوات المالية الأخرى وتجميع المجموعة'],
};
const pair = (m: Record<string, [string, string]>, i: 0 | 1) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v[i]]));
const errors: Record<string, [string, string]> = {
  EXTERNAL_AUDIT_SOURCE_CHANGED: ['The data changed after the package was generated. Reload the package.', 'تغيّرت البيانات بعد إنشاء الحزمة. أعد تحميلها.'],
  EXTERNAL_AUDIT_NOT_GRANTED: ['You do not have access to this fiscal year.', 'ليس لديك صلاحية على هذه السنة المالية.'],
  EXTERNAL_AUDIT_ROLE_NOT_RESTRICTED: ['This account is not a restricted external auditor account.', 'هذا الحساب ليس حساب مدقق خارجي مقيّدًا.'],
  EXTERNAL_AUDIT_MEMBERSHIP_INACTIVE: ['The member is not active.', 'العضو غير نشط.'], EXTERNAL_AUDIT_SELF_GRANT: ['You cannot grant audit access to yourself.', 'لا يمكنك منح نفسك صلاحية التدقيق.'],
  EXTERNAL_AUDIT_SYSTEM_ADMIN: ['A System Admin cannot be an external auditor.', 'لا يمكن أن يكون مدير النظام مدققًا خارجيًا.'],
  EXTERNAL_AUDIT_MEMBERSHIP_HAS_INTERNAL_ROLE: ['This member already has an internal role. Use a separate account for the auditor.', 'لدى هذا العضو دور داخلي. استخدم حسابًا منفصلًا للمدقق.'],
  EXTERNAL_AUDIT_INVALID_EXPIRY: ['The expiry date must be in the future.', 'يجب أن يكون تاريخ الانتهاء في المستقبل.'], EXTERNAL_AUDIT_GRANT_EXISTS: ['An active grant already exists for this member and year.', 'توجد صلاحية فعّالة لهذا العضو وهذه السنة.'],
  ACCESS_EXTERNAL_AUDITOR_ROLE_MANAGED: ['The External Auditor role can only be managed through audit access grants.', 'دور المدقق الخارجي يُدار فقط عبر منح صلاحية التدقيق.'],
  load: ['The data could not be loaded.', 'تعذّر تحميل البيانات.'], default: ['The action could not be completed.', 'تعذّر إكمال الإجراء.'],
};
export const externalAuditEn = { externalAudit: {
  changedDuringLoad: 'The data changed while the package was being loaded, so the export is disabled. Reload to get a consistent package.', reload: 'Reload package', loadingRest: 'Loading the remaining ledger and document pages…', incompletePackage: 'This package is incomplete. Review the sections below before relying on it:', title: 'External audit', portalTitle: 'External auditor workspace', manageTitle: 'External auditor access',
  readOnlyNote: 'Read-only access to the fiscal years listed below. You cannot create, edit, post, approve or close anything.',
  manageIntro: 'Give an external auditor read-only access to one fiscal year of this company. Access can be revoked or set to expire at any time and every change is recorded in the audit log.',
  year: 'Fiscal year', noYears: 'No fiscal year has been shared with you, or your access was revoked or has expired.', loading: 'Loading…', view: 'Open package',
  generatedAt: 'Generated at', period: 'Reporting period', company: 'Company', packageState: 'Annual package state', basis: 'Data basis', liveBasis: 'Live data, not an immutable snapshot',
  drift: 'Source changes since finalization', driftYes: 'Detected', driftNo: 'None detected', fingerprint: 'Source fingerprint', fingerprintV2: 'Version 2 (ledger-aware)', fingerprintV1: 'Version 1 (legacy, no ledger amounts)', fingerprintNone: 'Not finalized yet',
  fyClosed: 'Fiscal year', closed: 'Closed', notClosed: 'Not closed', states: { no_package: 'No package yet', draft: 'Draft', finalized: 'Finalized', handed_off: 'Handed off', reviewed: 'Reviewed', approved: 'Approved', unknown: 'Unknown' },
  limitationsTitle: 'Limitations of this package', excludedTitle: 'Not included in this package',
  sectionsTitle: 'Package sections', section: 'Section', availability: 'Availability', completeness: 'Completeness', detail: 'Detail', source: 'Source', reason: 'Reason',
  available: 'Available', unavailable: 'Unavailable', complete: 'Complete', incomplete: 'Incomplete', unknown: 'Unknown', detailFull: 'Full report', detailSummary: 'Status summary',
  reconTitle: 'Reconciliation to authoritative reports', reconOk: 'Reconciled', reconFail: 'Difference', reconNa: 'Not checked', expected: 'Expected', actual: 'Actual', reconNone: 'No reconciliation checks could be performed.',
  tbTitle: 'Trial balance', code: 'Code', account: 'Account', debitMovement: 'Debit movement', creditMovement: 'Credit movement', debitBalance: 'Debit balance', creditBalance: 'Credit balance',
  glNote: 'General ledger accounts included', glTruncated: 'Only part of the accounts is included. Use the export request process for the rest.',
  evidenceTitle: 'Supporting documents', file: 'File', docDate: 'Document date', docStatus: 'Status', download: 'Download', noEvidence: 'No supporting documents are dated within this fiscal year.',
  evidenceTruncated: 'The document list was truncated.', exceptionsTitle: 'Outstanding exceptions', notApproved: 'Documents not approved', manualNoDoc: 'Manual obligations without a document', noExceptions: 'No outstanding exceptions.',
  historyTitle: 'Review, approval and handoff history', reviewedBy: 'Reviewed', approvedBy: 'Approved', handoff: 'Handed off', finalizedAt: 'Finalized', noHistory: 'No annual package has been created for this year.',
  exportNote: 'The export contains the same live figures and carries the same limitations.',
  grantsTitle: 'Access grants', auditor: 'Auditor', granted: 'Granted', expires: 'Expires', status: 'Status', actions: 'Actions', never: 'No expiry', revoke: 'Revoke', revoking: 'Revoking…',
  grantStatus: { active: 'Active', expired: 'Expired', revoked: 'Revoked' }, noGrants: 'No audit access has been granted yet.', newGrant: 'Grant access', member: 'Member', chooseMember: 'Choose a member', chooseYear: 'Choose a fiscal year',
  noMembers: 'No eligible member. Add the auditor as a company member without a role first (Users & Permissions).', expiresOn: 'Access ends on (optional)', note: 'Note (optional)', save: 'Grant read-only access', saving: 'Saving…',
  revokeConfirm: 'Revoke this access now? The auditor loses access on the next request.', granted_ok: 'Access granted.', revoked_ok: 'Access revoked.',
  sections: pair(sections, 0), checks: pair(checks, 0), reasons: pair(reasons, 0), limits: pair(limits, 0), excluded: pair(excluded, 0), errors: pair(errors, 0),
} } as const;
export const externalAuditAr = { externalAudit: {
  changedDuringLoad: 'تغيّرت البيانات أثناء تحميل الحزمة، لذلك عُطّل التصدير. أعد التحميل للحصول على حزمة متسقة.', reload: 'إعادة تحميل الحزمة', loadingRest: 'جارٍ تحميل بقية صفحات الدفتر والمستندات…', incompletePackage: 'هذه الحزمة غير مكتملة. راجع الأقسام التالية قبل الاعتماد عليها:', title: 'التدقيق الخارجي', portalTitle: 'مساحة المدقق الخارجي', manageTitle: 'صلاحية المدقق الخارجي',
  readOnlyNote: 'صلاحية قراءة فقط للسنوات المالية المعروضة أدناه. لا يمكنك إنشاء أي شيء أو تعديله أو ترحيله أو اعتماده أو إقفاله.',
  manageIntro: 'امنح مدققًا خارجيًا صلاحية قراءة فقط على سنة مالية واحدة لهذه الشركة. يمكن إلغاء الصلاحية أو تحديد تاريخ انتهاء لها في أي وقت، ويُسجَّل كل تغيير في سجل التدقيق.',
  year: 'السنة المالية', noYears: 'لم تُشارَك معك أي سنة مالية، أو أُلغيت صلاحيتك أو انتهت.', loading: 'جارٍ التحميل…', view: 'فتح الحزمة',
  generatedAt: 'تاريخ الإنشاء', period: 'فترة التقرير', company: 'الشركة', packageState: 'حالة الحزمة السنوية', basis: 'أساس البيانات', liveBasis: 'بيانات حية وليست لقطة ثابتة',
  drift: 'تغييرات المصدر بعد الاعتماد النهائي', driftYes: 'تم رصدها', driftNo: 'لم تُرصد', fingerprint: 'بصمة المصدر', fingerprintV2: 'الإصدار 2 (تشمل مبالغ الدفتر)', fingerprintV1: 'الإصدار 1 (قديم دون مبالغ الدفتر)', fingerprintNone: 'لم تُعتمد بعد',
  fyClosed: 'السنة المالية', closed: 'مُقفلة', notClosed: 'غير مُقفلة', states: { no_package: 'لا توجد حزمة بعد', draft: 'مسودة', finalized: 'معتمدة نهائيًا', handed_off: 'مُسلَّمة', reviewed: 'تمت مراجعتها', approved: 'مُعتمدة', unknown: 'غير معروفة' },
  limitationsTitle: 'قيود هذه الحزمة', excludedTitle: 'غير مشمول في هذه الحزمة',
  sectionsTitle: 'أقسام الحزمة', section: 'القسم', availability: 'التوفر', completeness: 'الاكتمال', detail: 'التفصيل', source: 'المصدر', reason: 'السبب',
  available: 'متاح', unavailable: 'غير متاح', complete: 'مكتمل', incomplete: 'غير مكتمل', unknown: 'غير معروف', detailFull: 'تقرير كامل', detailSummary: 'ملخص حالة',
  reconTitle: 'مطابقة التقارير المعتمدة', reconOk: 'مطابق', reconFail: 'فرق', reconNa: 'لم يُفحص', expected: 'المتوقع', actual: 'الفعلي', reconNone: 'تعذّر إجراء أي فحص مطابقة.',
  tbTitle: 'ميزان المراجعة', code: 'الرمز', account: 'الحساب', debitMovement: 'حركة مدينة', creditMovement: 'حركة دائنة', debitBalance: 'رصيد مدين', creditBalance: 'رصيد دائن',
  glNote: 'حسابات دفتر الأستاذ المضمّنة', glTruncated: 'المضمّن جزء فقط من الحسابات. اطلب البقية عبر إجراء طلب التصدير.',
  evidenceTitle: 'المستندات الداعمة', file: 'الملف', docDate: 'تاريخ المستند', docStatus: 'الحالة', download: 'تنزيل', noEvidence: 'لا توجد مستندات داعمة بتاريخ ضمن هذه السنة المالية.',
  evidenceTruncated: 'تم اقتطاع قائمة المستندات.', exceptionsTitle: 'الاستثناءات المعلّقة', notApproved: 'مستندات غير معتمدة', manualNoDoc: 'ذمم يدوية بلا مستند', noExceptions: 'لا توجد استثناءات معلّقة.',
  historyTitle: 'سجل المراجعة والاعتماد والتسليم', reviewedBy: 'المراجعة', approvedBy: 'الاعتماد', handoff: 'التسليم', finalizedAt: 'الاعتماد النهائي', noHistory: 'لم تُنشأ حزمة سنوية لهذه السنة.',
  exportNote: 'يحتوي التصدير على الأرقام الحية نفسها ويحمل القيود نفسها.',
  grantsTitle: 'منح الصلاحية', auditor: 'المدقق', granted: 'تاريخ المنح', expires: 'ينتهي', status: 'الحالة', actions: 'الإجراءات', never: 'بلا انتهاء', revoke: 'إلغاء', revoking: 'جارٍ الإلغاء…',
  grantStatus: { active: 'فعّالة', expired: 'منتهية', revoked: 'مُلغاة' }, noGrants: 'لم تُمنح أي صلاحية تدقيق بعد.', newGrant: 'منح صلاحية', member: 'العضو', chooseMember: 'اختر عضوًا', chooseYear: 'اختر سنة مالية',
  noMembers: 'لا يوجد عضو مؤهل. أضف المدقق أولًا كعضو في الشركة بلا دور من صفحة المستخدمون والصلاحيات.', expiresOn: 'تنتهي الصلاحية في (اختياري)', note: 'ملاحظة (اختياري)', save: 'منح صلاحية قراءة فقط', saving: 'جارٍ الحفظ…',
  revokeConfirm: 'إلغاء هذه الصلاحية الآن؟ سيفقد المدقق الوصول عند الطلب التالي.', granted_ok: 'تم منح الصلاحية.', revoked_ok: 'تم إلغاء الصلاحية.',
  sections: pair(sections, 1), checks: pair(checks, 1), reasons: pair(reasons, 1), limits: pair(limits, 1), excluded: pair(excluded, 1), errors: pair(errors, 1),
} } as const;
