// Group consolidation Batch 2A (acquisition accounting). Arabic and English stay in one module so both move together.
type Leaf = readonly [string, string];
type Tree = { [k: string]: Leaf | Tree };
const pick = (node: Leaf | Tree, i: 0 | 1): unknown =>
  Array.isArray(node) ? (node as Leaf)[i] : Object.fromEntries(Object.entries(node as Tree).map(([k, v]) => [k, pick(v, i)]));

const dict: Tree = {
  title: ['Acquisition accounting (Batch 2A)', 'محاسبة الاستحواذ (الدفعة 2أ)'],
  notice: ['Computes investment elimination, non-controlling interest, goodwill, acquisition-related deferred tax and opening continuity from accountant-approved inputs. Intercompany revenue and expense, unrealized profit and its deferred tax are not computed yet, so a run is never a complete consolidation. Not an accounting compliance conclusion until a qualified accountant approves it.',
    'يحسب حذف الاستثمار وحقوق غير المسيطرين والشهرة والضريبة المؤجلة المرتبطة بالاستحواذ واستمرارية الأرصدة الافتتاحية من مدخلات يعتمدها المحاسب. إيرادات ومصروفات المعاملات بين الشركات والأرباح غير المحققة وضريبتها المؤجلة لا تُحسب بعد، فلا يُعد أي تشغيل توحيداً كاملاً. ليس استنتاج امتثال محاسبي إلى أن يعتمده محاسب مؤهل.'],
  loading: ['Loading…', 'جارٍ التحميل…'], cancel: ['Cancel', 'إلغاء'], save: ['Save', 'حفظ'], approve: ['Approve', 'اعتماد'], withdraw: ['Withdraw', 'سحب'], actions: ['Actions', 'إجراءات'], choose: ['Select…', 'اختر…'],
  from: ['Effective from', 'ساري من'], to: ['Effective to', 'ساري حتى'], status: ['Status', 'الحالة'], evidence: ['Evidence reference', 'مرجع الدليل'], required: ['Required.', 'مطلوب.'], invalid: ['Invalid value.', 'قيمة غير صالحة.'], fixBelow: ['Fix the fields marked below.', 'صحّح الحقول المعلَّمة أدناه.'],
  statusValues: { draft: ['Draft', 'مسودة'], approved: ['Approved', 'معتمد'], withdrawn: ['Withdrawn', 'مسحوب'], proposed: ['Proposed', 'مقترح'], applied: ['Applied', 'مطبَّق'] },
  roles: {
    heading: ['Consolidation account roles', 'أدوار حسابات التوحيد'], help: ['Pick the group account that carries each consolidation balance. A run stays blocked while a role it needs is unmapped.', 'اختر حساب المجموعة الذي يحمل كل رصيد توحيد. يبقى التشغيل محجوباً ما دام دور مطلوب غير مربوط.'],
    names: { goodwill: ['Goodwill', 'الشهرة'], goodwill_amortisation_expense: ['Goodwill amortisation expense', 'مصروف إطفاء الشهرة'], goodwill_impairment_expense: ['Goodwill impairment expense', 'مصروف هبوط الشهرة'], nci_equity: ['Non-controlling interests (equity)', 'حقوق غير المسيطرين (حقوق ملكية)'],
      nci_attribution: ['NCI attribution (equity, offsets NCI movement)', 'توزيع غير المسيطرين (حقوق ملكية، يقابل حركة الحقوق)'], retained_earnings_opening: ['Opening retained earnings (cumulative prior effects)', 'الأرباح المبقاة الافتتاحية (الآثار التراكمية السابقة)'],
      deferred_tax_liability: ['Deferred tax liability', 'التزام ضريبي مؤجل'], deferred_tax_asset: ['Deferred tax asset', 'أصل ضريبي مؤجل'], deferred_tax_expense: ['Deferred tax expense', 'مصروف الضريبة المؤجلة'], bargain_purchase_gain: ['Gain on a bargain purchase', 'ربح الشراء بسعر منخفض'],
      acquisition_cost_expense: ['Acquisition-related costs expense', 'مصروف تكاليف الاستحواذ'] },
  },
  tax: {
    heading: ['Deferred tax settings per company', 'إعدادات الضريبة المؤجلة لكل شركة'], help: ['An accountant decision: whether deferred tax applies to the investee and at which rate. It may state that deferred tax does not apply. Approved settings cannot be edited.', 'قرار محاسبي: هل تنطبق الضريبة المؤجلة على الشركة المستثمر فيها وبأي معدل. يمكن أن يُقرّ بعدم الانطباق. لا تُعدَّل الإعدادات المعتمدة.'],
    new: ['New tax setting', 'إعداد ضريبي جديد'], empty: ['No tax settings.', 'لا توجد إعدادات ضريبية.'], company: ['Company', 'الشركة'], applicable: ['Deferred tax applies', 'الضريبة المؤجلة منطبقة'], rate: ['Rate (%)', 'المعدل (%)'], accountantRef: ['Accountant reference', 'مرجع المحاسب'],
    yes: ['Applies', 'منطبقة'], no: ['Does not apply', 'غير منطبقة'],
  },
  meas: {
    heading: ['Acquisition measurements', 'قياسات الاستحواذ'], help: ['Per-acquisition inputs and judgments: fair values, NCI basis, costs, contingent consideration. Approval fixes the rule set (full IFRS, IFRS for SMEs 2015 or 2025) from the approved policy and the acquisition date.', 'مدخلات وأحكام لكل استحواذ: القيم العادلة وأساس غير المسيطرين والتكاليف والمقابل المحتمل. الاعتماد يثبّت مجموعة القواعد (IFRS الكامل أو SMEs 2015 أو 2025) من السياسة المعتمدة وتاريخ الاستحواذ.'],
    new: ['New measurement', 'قياس جديد'], empty: ['No measurements.', 'لا توجد قياسات.'], acquisition: ['Acquisition record', 'سجل الاستحواذ'], parentPct: ['Parent ownership (%)', 'ملكية الأم (%)'], nciBasis: ['NCI measurement basis', 'أساس قياس غير المسيطرين'],
    proportionate: ['Proportionate share of net assets', 'الحصة النسبية من صافي الأصول'], fair_value: ['Fair value (full IFRS only)', 'القيمة العادلة (IFRS الكامل فقط)'], nciFairValue: ['NCI fair value', 'القيمة العادلة لغير المسيطرين'],
    lifeMonths: ['Goodwill useful life (months)', 'العمر الإنتاجي للشهرة (أشهر)'], costs: ['Acquisition-related costs', 'تكاليف الاستحواذ'], costsLocation: ['Where the parent recorded the costs', 'أين سجّلت الأم التكاليف'],
    capitalised_in_parent_investment: ['Capitalised in the investment', 'رُسملت ضمن الاستثمار'], expensed_in_parent_pl: ['Expensed in the parent’s profit or loss', 'حُمّلت على ربح الأم أو خسارتها'],
    contingent: ['Contingent consideration', 'المقابل المحتمل'], contingentClass: ['Contingent classification', 'تصنيف المقابل المحتمل'], none: ['None', 'لا يوجد'], liability: ['Liability', 'التزام'], equity: ['Equity', 'حقوق ملكية'],
    probable: ['Probable and reliably measurable (SMEs 2015)', 'محتمل وقابل للقياس بموثوقية (SMEs 2015)'], investmentAccount: ['Investment account (group)', 'حساب الاستثمار (المجموعة)'], investmentCarrying: ['Parent’s carrying amount of the investment', 'القيمة الدفترية للاستثمار لدى الأم'],
    bargain: ['Bargain purchase reassessment evidence', 'دليل إعادة تقييم الشراء بسعر منخفض'], linesHeading: ['Equity at acquisition and fair value adjustments', 'حقوق الملكية وقت الاستحواذ وتسويات القيمة العادلة'],
    kind: ['Kind', 'النوع'], kindEquity: ['Equity at acquisition', 'حقوق ملكية وقت الاستحواذ'], kindFv: ['Fair value adjustment', 'تسوية قيمة عادلة'], account: ['Group account', 'حساب المجموعة'], book: ['Book amount', 'المبلغ الدفتري'], fair: ['Fair value', 'القيمة العادلة'],
    life: ['Remaining life (months)', 'العمر المتبقي (أشهر)'], expenseAccount: ['Depreciation expense account', 'حساب مصروف الإهلاك'], dtaEvidence: ['Deferred tax asset recoverability evidence', 'دليل إمكانية استرداد الأصل الضريبي المؤجل'],
    addLine: ['Add line', 'إضافة سطر'], removeLine: ['Remove', 'حذف'], ruleSet: ['Rule set', 'مجموعة القواعد'], ruleSets: { ifrs: ['Full IFRS', 'IFRS الكامل'], smes_2015: ['IFRS for SMEs 2015', 'IFRS للمنشآت الصغيرة والمتوسطة 2015'], smes_2025: ['IFRS for SMEs 2025', 'IFRS للمنشآت الصغيرة والمتوسطة 2025'] },
    ownership: ['Ownership', 'الملكية'],
  },
  inputs: {
    heading: ['Period inputs', 'مدخلات الفترة'], help: ['Per period and acquisition: dividends declared by the subsidiary, the goodwill impairment test result (0 is a result) and any change in contingent consideration. Required for every run.', 'لكل فترة واستحواذ: توزيعات الأرباح المعلنة من التابعة ونتيجة اختبار هبوط الشهرة (الصفر نتيجة) وأي تغيّر في المقابل المحتمل. مطلوبة لكل تشغيل.'],
    new: ['New period input', 'مدخل فترة جديد'], empty: ['No period inputs.', 'لا توجد مدخلات فترة.'], periodStart: ['Period start', 'بداية الفترة'], periodEnd: ['Period end', 'نهاية الفترة'], dividends: ['Dividends declared (total)', 'التوزيعات المعلنة (الإجمالي)'],
    impairment: ['Goodwill impairment', 'هبوط الشهرة'], contingentChange: ['Change in contingent consideration', 'تغيّر المقابل المحتمل'],
  },
  results: {
    heading: ['Acquisition accounting results', 'نتائج محاسبة الاستحواذ'], empty: ['This run has no acquisition accounting results.', 'لا توجد نتائج محاسبة استحواذ لهذا التشغيل.'], notFinal: ['Not a complete consolidation. Outstanding treatments:', 'ليس توحيداً كاملاً. المعالجات المتبقية:'],
    outstanding: { intercompany_revenue_expense: ['Intercompany revenue and expense', 'إيرادات ومصروفات بين الشركات'], unrealized_profit: ['Unrealized profit', 'الأرباح غير المحققة'], deferred_tax_on_unrealized_profit: ['Deferred tax on unrealized profit', 'الضريبة المؤجلة على الأرباح غير المحققة'],
      step_acquisitions_and_loss_of_control: ['Step acquisitions and loss of control', 'الاستحواذ على مراحل وفقد السيطرة'], associates_and_joint_arrangements: ['Associates and joint arrangements', 'الشركات الزميلة والترتيبات المشتركة'], foreign_currency_translation: ['Foreign currency translation', 'ترجمة العملات الأجنبية'],
      automated_goodwill_impairment_testing: ['Automated goodwill impairment testing', 'اختبار هبوط الشهرة الآلي'] },
    subsidiary: ['Subsidiary', 'التابعة'], rule: ['Rule set', 'مجموعة القواعد'], goodwill: ['Goodwill (closing)', 'الشهرة (ختامي)'], nci: ['NCI (closing)', 'غير المسيطرين (ختامي)'], adjusted: ['Adjusted subsidiary profit', 'ربح التابعة المعدّل'], reported: ['Reported subsidiary profit', 'ربح التابعة المُبلَّغ'],
    apply: ['Apply to the run', 'تطبيق على التشغيل'], applyTitle: ['Apply the acquisition accounting result', 'تطبيق نتيجة محاسبة الاستحواذ'], applyHelp: ['Creates one approved, balanced group adjustment from the result. The reason is audited.', 'ينشئ تسوية مجموعة واحدة معتمدة ومتوازنة من النتيجة. يُدقَّق السبب.'],
    tab: ['Acquisition accounting', 'محاسبة الاستحواذ'], details: ['Details', 'التفاصيل'],
  },
  errors: {
    GROUP_POLICY_SCHEMA_REQUIRED: ['An approved schema-2 accounting policy covering the acquisition date is required.', 'يلزم سياسة محاسبية معتمدة بالمخطط 2 تغطي تاريخ الاستحواذ.'],
    GROUP_TAX_SETTING_MISSING: ['An approved tax setting for the investee covering the acquisition date is required.', 'يلزم إعداد ضريبي معتمد للشركة المستثمر فيها يغطي تاريخ الاستحواذ.'],
    GROUP_ACQUISITION_MEASUREMENT_INVALID: ['The measurement does not reconcile; check the equity lines, the investment amount and the NCI basis.', 'القياس لا يتطابق؛ راجع أسطر حقوق الملكية ومبلغ الاستثمار وأساس غير المسيطرين.'],
    GROUP_ACQUISITION_NOT_APPROVED: ['The acquisition record must be approved first.', 'يجب اعتماد سجل الاستحواذ أولاً.'], GROUP_ACQUISITION_RECORD_IMMUTABLE: ['An approved record cannot be changed; withdraw it and enter a new one.', 'لا يمكن تعديل سجل معتمد؛ اسحبه وأدخل سجلاً جديداً.'],
    GROUP_ACQUISITION_RESULT_STALE: ['Inputs changed since the run was captured; capture a new run.', 'تغيّرت المدخلات منذ التقاط التشغيل؛ التقط تشغيلاً جديداً.'], GROUP_RUN_ACQUISITION_PENDING: ['Apply every acquisition accounting result first.', 'طبّق كل نتائج محاسبة الاستحواذ أولاً.'],
    GROUP_ROLE_ACCOUNT_TYPE_INVALID: ['The account type does not fit this role.', 'نوع الحساب لا يناسب هذا الدور.'], GROUP_POLICY_SCHEMA_OUTDATED: ['New policy versions must use the corrected policy schema.', 'يجب أن تستخدم إصدارات السياسة الجديدة المخطط المصحَّح.'],
    GROUP_ACQUISITION_FRAMEWORK_MISSING: ['The parent company has no approved accounting profile covering the acquisition date. Open the parent’s accounting profile and approve a version whose effective period includes that date (without changing the acquisition date), then retry.', 'لا يوجد ملف محاسبي معتمد للشركة الأم يغطي تاريخ الاستحواذ. افتح الملف المحاسبي للشركة الأم واعتمد نسخة تشمل فترة سريانها هذا التاريخ (دون تغيير تاريخ الاستحواذ)، ثم أعد المحاولة.'],
    GROUP_NO_PARENT: ['The group has no active parent company. Set an active parent company in the group, then retry.', 'لا توجد شركة أم نشطة في المجموعة. حدّد شركة أم نشطة للمجموعة ثم أعد المحاولة.'],
    GROUP_RULE_SET_UNSUPPORTED: ['The parent’s accounting framework or the policy edition cannot be mapped to a supported rule set. Check the framework in the parent’s profile and the edition in the group policy.', 'تعذّر ربط إطار الشركة الأم المحاسبي أو إصدار السياسة بمجموعة قواعد مدعومة. راجع الإطار في ملف الشركة الأم والإصدار في سياسة المجموعة.'],
    GROUP_ACQUISITION_RECORD_NOT_FOUND: ['The acquisition record was not found; reload the page.', 'سجل الاستحواذ غير موجود؛ أعد تحميل الصفحة.'],
    GROUP_ACQUISITION_RESULT_NOT_FOUND: ['The acquisition result was not found; reload the page.', 'نتيجة الاستحواذ غير موجودة؛ أعد تحميل الصفحة.'],
    GROUP_ACCOUNT_NOT_FOUND: ['A selected group account was not found; choose another account.', 'حساب المجموعة المختار غير موجود؛ اختر حساباً آخر.'],
    GROUP_ACCOUNT_INACTIVE: ['A selected group account is inactive; choose an active account.', 'حساب المجموعة المختار غير نشط؛ اختر حساباً نشطاً.'],
    GROUP_VERSION_CONFLICT: ['The record changed; reload and retry.', 'تغيّر السجل؛ أعد التحميل وحاول مجدداً.'],
  },
  blockers: {
    CONSOLIDATION_ACCOUNT_ROLE_MISSING: ['A consolidation account role is not mapped.', 'دور حساب توحيد غير مربوط.'], ACQUISITION_PERIOD_INPUT_MISSING: ['The approved period input (dividends, impairment test) is missing.', 'مدخل الفترة المعتمد (التوزيعات واختبار الهبوط) غير موجود.'],
    OPENING_BALANCE_CONTINUITY_MISSING: ['No approved prior run carries the applied acquisition result.', 'لا يوجد تشغيل سابق معتمد يحمل نتيجة الاستحواذ المطبَّقة.'], POLICY_VERSION_OUTDATED: ['An approved schema-2 policy is required.', 'يلزم سياسة معتمدة بالمخطط 2.'],
    INVESTMENT_CARRYING_MISMATCH: ['The parent’s investment amount differs from the amount the rules expect.', 'مبلغ استثمار الأم يختلف عن المبلغ المتوقع وفق القواعد.'], INVESTMENT_BALANCE_INSUFFICIENT: ['The parent ledger carries less than the investment being eliminated.', 'دفتر الأم يحمل أقل من الاستثمار المراد حذفه.'],
    OWNERSHIP_CHANGED_UNSUPPORTED: ['Ownership differs from the acquisition measurement; changes in ownership are not supported.', 'الملكية تختلف عن قياس الاستحواذ؛ تغييرات الملكية غير مدعومة.'], INDIRECT_HOLDING_UNSUPPORTED: ['Only direct holdings of the parent are supported.', 'المدعوم هو الملكية المباشرة للأم فقط.'],
    NCI_FAIR_VALUE_NOT_ALLOWED_FOR_FRAMEWORK: ['Fair-value NCI is not allowed under IFRS for SMEs.', 'قياس غير المسيطرين بالقيمة العادلة غير مسموح في IFRS للمنشآت الصغيرة والمتوسطة.'], CONTINGENT_COST_ADJUSTMENT_UNSUPPORTED: ['Post-acquisition contingent consideration changes are unsupported under IFRS for SMEs 2015.', 'تغيّرات المقابل المحتمل بعد الاستحواذ غير مدعومة في SMEs 2015.'],
    PERIOD_NOT_WHOLE_MONTHS: ['The period must consist of whole calendar months.', 'يجب أن تتكون الفترة من أشهر تقويمية كاملة.'], BARGAIN_PURCHASE_REASSESSMENT_EVIDENCE_MISSING: ['Reassessment evidence is required before a bargain purchase gain.', 'يلزم دليل إعادة التقييم قبل إثبات ربح الشراء بسعر منخفض.'],
    GOODWILL_USEFUL_LIFE_REQUIRED: ['Goodwill useful life is required.', 'العمر الإنتاجي للشهرة مطلوب.'], DEFERRED_TAX_ASSET_EVIDENCE_MISSING: ['Deferred tax asset recoverability evidence is required.', 'دليل إمكانية استرداد الأصل الضريبي المؤجل مطلوب.'],
    IMPAIRMENT_EXCEEDS_CARRYING: ['The impairment exceeds the goodwill carrying amount.', 'الهبوط يتجاوز القيمة الدفترية للشهرة.'], POLICY_TAX_SETTING_CONFLICT: ['The policy says deferred tax does not apply but the tax setting says it does.', 'السياسة تقرّ بعدم انطباق الضريبة المؤجلة لكن الإعداد الضريبي يقرّ بانطباقها.'],
    MEASUREMENT_TAX_SETTING_MISSING: ['The approved tax setting or rule set of the measurement is missing.', 'الإعداد الضريبي المعتمد أو مجموعة القواعد للقياس مفقودة.'], CONSOLIDATION_ENTRY_UNBALANCED: ['The computed entry is not balanced; nothing was recorded.', 'القيد المحسوب غير متوازن؛ لم يُسجَّل شيء.'],
    EQUITY_LINES_MISMATCH: ['Equity lines do not equal the acquired book equity.', 'أسطر حقوق الملكية لا تساوي حقوق الملكية الدفترية المستحوذ عليها.'],
  },
};
export const groupAcquisitionEn = { groupAcquisition: pick(dict, 0) };
export const groupAcquisitionAr = { groupAcquisition: pick(dict, 1) };
