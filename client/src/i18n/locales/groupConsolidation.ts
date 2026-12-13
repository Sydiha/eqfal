// Group consolidation foundation text (ownership source, interests, policies, acquisitions, equity components). Arabic and English stay in one module so both move together.
type Leaf = readonly [string, string];
type Tree = { [k: string]: Leaf | Tree };
const pick = (node: Leaf | Tree, i: 0 | 1): unknown =>
  Array.isArray(node) ? (node as Leaf)[i] : Object.fromEntries(Object.entries(node as Tree).map(([k, v]) => [k, pick(v, i)]));

const dict: Tree = {
  title: ['Consolidation setup', 'إعداد التوحيد'],
  notice: ['Foundation only. Acquisition accounting (Batch 2A) covers direct holdings; intercompany eliminations, unrealized profit and consolidated cash flow are not available yet. Every run stays a preliminary aggregation, and nothing here certifies accounting compliance.',
    'أساس فقط. محاسبة الاستحواذ (الدفعة 2A) تغطي الحيازات المباشرة؛ استبعاد المعاملات بين الشركات والأرباح غير المحققة والتدفقات النقدية الموحدة غير متاحة بعد. تبقى كل التشغيلات تجميعًا أوليًا، ولا يشهد أي شيء هنا بالتوافق المحاسبي.'],
  loading: ['Loading…', 'جارٍ التحميل…'], none: ['None', 'لا يوجد'], open: ['Open', 'مفتوح'], actions: ['Actions', 'إجراءات'], status: ['Status', 'الحالة'], save: ['Save', 'حفظ'], cancel: ['Cancel', 'إلغاء'],
  company: ['Company', 'الشركة'], from: ['Effective from', 'ساري من'], to: ['Effective to', 'ساري حتى'], evidence: ['Evidence reference', 'مرجع الدليل'], reason: ['Reason', 'السبب'], version: ['Version', 'الإصدار'],
  fixBelow: ['Fix the fields marked below and try again.', 'صحّح الحقول المعلَّمة أدناه وأعد المحاولة.'],
  required: ['{{field}} is required.', '{{field}} مطلوب.'],
  pctInvalid: ['Enter a percentage between 0 and 100 with at most 6 decimals.', 'أدخل نسبة بين 0 و100 بحد أقصى 6 منازل عشرية.'],
  ecoPositive: ['Economic ownership must be greater than 0.', 'يجب أن تكون الملكية الاقتصادية أكبر من 0.'],
  rangeOrder: ['The end date cannot be before the start date.', 'لا يمكن أن يسبق تاريخ النهاية تاريخ البداية.'],
  amountInvalid: ['Enter an amount with at most 2 decimals.', 'أدخل مبلغًا بمنزلتين عشريتين كحد أقصى.'],
  missing: {
    approved_accounting_policy: ['approved accounting policy', 'سياسة محاسبية معتمدة'], approved_acquisition_record: ['approved acquisition record', 'سجل استحواذ معتمد'], nci_consolidation_engine: ['non-controlling interest engine (not built yet)', 'محرك حقوق الأقلية (غير متاح بعد)'],
  },
  source: {
    heading: ['Ownership source of truth', 'مصدر حقيقة الملكية'],
    help: ['Each group uses exactly one ownership model. The single-holder model (Structure tab) feeds today’s runs. The interests model records several holders, voting rights and indirect holdings, but has no run engine yet, so runs for such a group stay blocked.',
      'تستخدم كل مجموعة نموذج ملكية واحدًا فقط. النموذج الأحادي (تبويب الهيكل) يغذّي التشغيلات الحالية. نموذج الحصص يسجّل عدة مالكين وحقوق التصويت والملكية غير المباشرة، لكن لا يوجد له محرك تشغيل بعد، فتبقى تشغيلات مجموعته محجوبة.'],
    current: ['Current model', 'النموذج الحالي'], legacy: ['Single holder (Structure tab)', 'مالك واحد (تبويب الهيكل)'], interests: ['Ownership interests', 'حصص الملكية'],
    toInterests: ['Switch to ownership interests', 'التحويل إلى حصص الملكية'], toLegacy: ['Switch back to single holder', 'الرجوع إلى المالك الواحد'],
    switchHint: ['Switching needs the other model to hold no records for this group. Existing approved runs are never changed.', 'يتطلب التحويل ألا تحمل المجموعة أي سجلات في النموذج الآخر. التشغيلات المعتمدة السابقة لا تتغير أبدًا.'],
    legacyNote: ['Ownership of this group is managed on the Structure tab.', 'تُدار ملكية هذه المجموعة من تبويب الهيكل.'],
  },
  interests: {
    heading: ['Ownership interests', 'حصص الملكية'], new: ['New ownership interest', 'حصة ملكية جديدة'], empty: ['No ownership interests recorded.', 'لا توجد حصص ملكية مسجلة.'],
    help: ['Economic ownership, voting rights and control are separate. Control stays a documented assessment and is never derived from these percentages. Total holdings of one company cannot exceed 100% on any date. To change a holding, end the current record and add a new one.',
      'الملكية الاقتصادية وحقوق التصويت والسيطرة أمور منفصلة. تبقى السيطرة تقييمًا موثقًا ولا تُشتق من هذه النسب. لا يمكن أن يتجاوز مجموع حصص أي شركة 100% في أي تاريخ. لتغيير حصة، أنهِ السجل الحالي وأضف سجلًا جديدًا.'],
    owner: ['Holder', 'المالك'], investee: ['Investee', 'المستثمَر فيها'], economic: ['Economic ownership %', 'الملكية الاقتصادية %'], voting: ['Voting rights %', 'حقوق التصويت %'],
    formation: ['How it arose', 'نشأة الاستثمار'], assessment: ['Control assessment', 'تقييم السيطرة'], classification: ['Classification', 'التصنيف'],
    classificationHint: ['The intended classification. It must match the conclusion of the approved assessment; control is never derived from percentages.', 'التصنيف المقصود. يجب أن يطابق خلاصة التقييم المعتمد؛ لا تُشتق السيطرة من النسب.'],
    assessmentHint: ['Required unless the holding is excluded. The assessment must be approved, belong to the investee and cover the whole period of this record.', 'مطلوب ما لم تكن الحصة مستبعدة. يجب أن يكون التقييم معتمدًا وللشركة المستثمَر فيها ويغطي كامل فترة هذا السجل.'],
    assessmentRequired: ['Select an approved assessment that matches the classification.', 'اختر تقييمًا معتمدًا يطابق التصنيف.'], end: ['End record', 'إنهاء السجل'],
    formationTypes: { business_acquisition: ['Business acquisition', 'استحواذ على نشاط'], internally_formed: ['Internally formed', 'تأسيس داخلي'], common_control: ['Common-control transaction', 'معاملة تحت سيطرة مشتركة'], investment_entity_exception: ['Investment-entity exception', 'استثناء المنشأة الاستثمارية'] },
    unsupportedHint: ['Recorded for the file only. This scenario cannot be consolidated and will block runs.', 'يُسجَّل للملف فقط. لا يمكن توحيد هذا السيناريو وسيحجب التشغيلات.'],
  },
  effective: {
    heading: ['Effective ownership (exact)', 'الملكية الفعلية (دقيقة)'], asOf: ['As of date', 'كما في تاريخ'], load: ['Calculate', 'احتساب'], paths: ['Paths', 'المسارات'],
    economic: ['Effective economic %', 'الملكية الاقتصادية الفعلية %'], direct: ['Direct %', 'مباشرة %'], indirect: ['Indirect %', 'غير مباشرة %'], voting: ['Direct voting %', 'التصويت المباشر %'],
    note: ['Percentages are computed exactly from all ownership paths and shown rounded to 6 decimals for display only. Voting rights are shown as direct holdings only.', 'تُحتسب النسب بدقة من كل مسارات الملكية وتُعرض مقرّبة إلى 6 منازل للعرض فقط. تُعرض حقوق التصويت كحصص مباشرة فقط.'],
    empty: ['No holdings in force on this date.', 'لا توجد حصص سارية في هذا التاريخ.'],
  },
  policies: {
    heading: ['Accounting policy versions', 'نسخ السياسات المحاسبية'], new: ['New policy version', 'نسخة سياسة جديدة'], empty: ['No policy versions yet. Without an approved version, anything that needs a policy stays blocked.', 'لا توجد نسخ سياسات بعد. بدون نسخة معتمدة يبقى كل ما يحتاج سياسة محجوبًا.'],
    help: ['A policy version is a decision recorded by the accountant. Approved versions can never be edited: change a policy by creating a new version, then end-date or withdraw the old one. Values are validated against the applicable framework. Nothing is pre-selected.',
      'نسخة السياسة قرار يسجّله المحاسب. لا تُعدَّل النسخ المعتمدة أبدًا: غيّر السياسة بإنشاء نسخة جديدة ثم أنهِ القديمة أو اسحبها. تُفحص القيم وفق الإطار المطبّق. لا يوجد اختيار مسبق.'],
    framework: ['Framework', 'الإطار'], versionNo: ['Version', 'النسخة'], hash: ['Content hash', 'بصمة المحتوى'], accountantRef: ['Accountant reference', 'مرجع المحاسب'],
    approve: ['Approve', 'اعتماد'], endDate: ['End-date', 'إنهاء الصلاحية'], withdraw: ['Withdraw', 'سحب'], approveTitle: ['Approve policy version', 'اعتماد نسخة السياسة'],
    accountantRefHint: ['Name or document of the accountant’s sign-off. Required.', 'اسم المحاسب أو وثيقة موافقته. مطلوب.'],
    choose: ['Select…', 'اختر…'],
    status: { draft: ['Draft', 'مسودة'], approved: ['Approved', 'معتمدة'], withdrawn: ['Withdrawn', 'مسحوبة'] },
    frameworks: { IFRS: ['IFRS (as endorsed in Saudi Arabia)', 'المعايير الدولية (المعتمدة في السعودية)'], 'IFRS for SMEs': ['IFRS for SMEs (as endorsed in Saudi Arabia)', 'المعيار الدولي للمنشآت الصغيرة والمتوسطة (المعتمد في السعودية)'] },
    fields: {
      nci_measurement: ['Non-controlling interest measurement', 'قياس حقوق الأقلية'], goodwill_subsequent: ['Goodwill after acquisition', 'الشهرة بعد الاستحواذ'], unrealized_profit_method: ['Unrealized intercompany profit', 'الأرباح غير المحققة بين الشركات'],
      deferred_tax_applicability: ['Deferred tax on fair value adjustments', 'الضريبة المؤجلة على تسويات القيمة العادلة'], smes_third_edition_application_date: ['IFRS for SMEs 2025 first application date (YYYY-MM-DD) or not_applied', 'تاريخ أول تطبيق IFRS للمنشآت الصغيرة والمتوسطة 2025 (YYYY-MM-DD) أو not_applied'],
      deferred_tax_on_eliminations: ['Deferred tax on eliminations', 'الضريبة المؤجلة على الاستبعادات'], common_control_treatment: ['Common-control transactions', 'المعاملات تحت السيطرة المشتركة'], investment_entity_treatment: ['Investment-entity exception', 'استثناء المنشأة الاستثمارية'],
    },
    values: {
      fair_value: ['Fair value', 'القيمة العادلة'], proportionate_share_of_net_assets: ['Proportionate share of net assets', 'الحصة النسبية من صافي الأصول'], impairment_only: ['Impairment testing only', 'اختبار الانخفاض فقط'],
      applies_evidenced: ['Applies (accountant concluded, with evidence)', 'منطبقة (استنتاج المحاسب مع الدليل)'], not_applicable_evidenced: ['Does not apply (accountant concluded, with evidence)', 'غير منطبقة (استنتاج المحاسب مع الدليل)'],
      amortise_over_useful_life: ['Amortise over useful life', 'الإطفاء على العمر الإنتاجي'], manual_evidenced: ['Manual, evidence-backed', 'يدوي مدعوم بالدليل'], recognise_with_evidence: ['Recognise, with evidence', 'الاعتراف مع الدليل'],
      not_applicable_with_evidence: ['Not applicable, with evidence', 'لا ينطبق، مع الدليل'], unsupported: ['Not supported (blocks runs)', 'غير مدعوم (يحجب التشغيلات)'],
    },
    issue: { POLICY_FIELD_MISSING: ['Required.', 'مطلوب.'], POLICY_FIELD_UNKNOWN: ['Unknown field.', 'حقل غير معروف.'], POLICY_VALUE_NOT_ALLOWED: ['This value is not allowed for the selected framework.', 'هذه القيمة غير مسموحة للإطار المختار.'], POLICY_FRAMEWORK_UNSUPPORTED: ['This framework is not supported.', 'هذا الإطار غير مدعوم.'] },
  },
  acquisitions: {
    heading: ['Acquisition records', 'سجلات الاستحواذ'], new: ['New acquisition record', 'سجل استحواذ جديد'], empty: ['No acquisition records.', 'لا توجد سجلات استحواذ.'],
    help: ['Evidence of a business acquisition: date, consideration and the investee’s book equity. Fair values and goodwill arrive with the consolidation engine. Approved records cannot be edited; withdraw and re-enter to correct.',
      'دليل الاستحواذ على نشاط: التاريخ والمقابل وحقوق ملكية الشركة الدفترية. القيم العادلة والشهرة تأتي مع محرك التوحيد. لا تُعدَّل السجلات المعتمدة؛ اسحب وأعد الإدخال للتصحيح.'],
    date: ['Acquisition date', 'تاريخ الاستحواذ'], consideration: ['Consideration transferred', 'المقابل المحوَّل'], equity: ['Investee book equity at acquisition', 'حقوق ملكية الشركة الدفترية عند الاستحواذ'], notes: ['Notes', 'ملاحظات'],
    approve: ['Approve', 'اعتماد'], withdraw: ['Withdraw', 'سحب'],
  },
  equity: {
    heading: ['Equity classification of group accounts', 'تصنيف حقوق الملكية لحسابات المجموعة'], empty: ['The group chart has no equity accounts.', 'لا توجد حسابات حقوق ملكية في دليل المجموعة.'],
    help: ['Classify each equity account (capital, reserves, retained earnings). Needed later to eliminate investments against equity.', 'صنّف كل حساب حقوق ملكية (رأس المال، الاحتياطيات، الأرباح المبقاة). يلزم لاحقًا لاستبعاد الاستثمارات مقابل حقوق الملكية.'],
    account: ['Account', 'الحساب'], component: ['Component', 'المكوّن'], unclassified: ['Not classified', 'غير مصنَّف'],
    components: { share_capital: ['Share capital', 'رأس المال'], share_premium: ['Share premium', 'علاوة الإصدار'], statutory_reserve: ['Statutory reserve', 'الاحتياطي النظامي'], other_reserves: ['Other reserves', 'احتياطيات أخرى'], retained_earnings: ['Retained earnings', 'الأرباح المبقاة'], other_equity: ['Other equity', 'حقوق ملكية أخرى'] },
  },
};

export const groupConsolidationEn = { groupConsolidation: pick(dict, 0) };
export const groupConsolidationAr = { groupConsolidation: pick(dict, 1) };
