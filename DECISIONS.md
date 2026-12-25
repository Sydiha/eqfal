# DECISIONS

## 2026-08-14 — المرجع الدائم
**القرار:** `GitHub/main` هو المرجع الدائم والوحيد للكود والحالة المدمجة.

**السبب:** منع الاعتماد على Workspace مؤقت أو ذاكرة المحادثة وضمان إمكانية استئناف العمل من المستودع.

## 2026-08-14 — دور Replit
**القرار:** Replit يُستخدم كبيئة تشغيل/Preview عند الحاجة بأقل استهلاك ممكن، وليس كمرجع دائم للمشروع.

**السبب:** ضبط التكلفة وتقليل الارتباط بالمنصة.

## 2026-08-14 — Staging وProduction
**القرار:** اعتماد بيئتين منفصلتين في البيانات والأسرار: Staging للاختبار وProduction للبيانات الحقيقية.

**الضوابط:**
- لا مشاركة لقواعد البيانات أو الأسرار أو ملفات Production مع Staging.
- الأصل استخدام بيانات تجريبية في Staging، ولا تستخدم بيانات Production إلا بعد إخفاء/تنقيح مناسب.
- كل Migration أو ميزة تمر Staging ثم الاختبار والمراجعة والموافقة قبل Production.
- لا Production دون موافقة صريحة.
- الفصل يحقق بأقل تكلفة ممكنة؛ لا يشترط شراء خادمين دائمين.

## 2026-08-14 — سياسة التكلفة
**القرار:** الهدف صفر تكلفة إضافية قدر الإمكان فوق الأدوات والاشتراكات الحالية. لا خدمة مدفوعة أو API مدفوع أو Credits إضافية أو ترقية خطة دون موافقة صريحة.

## 2026-08-14 — نمط التنفيذ
**القرار:** مهمة برمجية واحدة فقط في كل مرة، مع branch/PR ومراجعة قبل الدمج إلى `main`.

---

## 2026-08-15 — فصل المستخدم العالمي عن عضوية الشركة
**القرار:** المستخدم كيان عالمي، ووصوله لكل شركة يتم عبر Membership مستقلة.

**النتائج:**
- المستخدم الواحد يمكن أن يرتبط بعدة شركات.
- تعطيل عضوية في شركة لا يعطل الحساب عالميًا.
- الأدوار والصلاحيات التشغيلية تُقيّم ضمن سياق الشركة.
- أي عملية Tenant-scoped تتحقق من المستخدم + الشركة + العضوية.

## 2026-08-15 — Roles company-scoped وCapabilities تشغيلية
**القرار:** Roles مرتبطة بشركة محددة، بينما Capabilities تمثل صلاحيات تشغيلية صريحة ولا تستبدل بصلاحيات صفحات واجهة.

**الضوابط:**
- لا ربط Membership بدور من شركة أخرى.
- Backend هو المرجع في enforcement.
- إخفاء زر/صفحة في Frontend ليس Authorization.
- كل عملية حساسة تحدد Capability مناسبة.

## 2026-08-15 — Grant Ceiling إلزامي
**القرار:** من يمنح Roles/Capabilities لا يستطيع منح أعلى من قدراته الفعلية داخل الشركة المستهدفة.

**الضوابط:**
- منع self-escalation.
- لا قبول company context خاص بالمانح من Client.
- حساب السقف يعتمد على سياق موثوق وبيانات Backend.

## 2026-08-15 — `company_id` وحده غير كافٍ لعزل الشركات
**القرار:** وجود `company_id` شرط أساسي لكنه ليس Authorization كاملًا.

**كل وصول Tenant-scoped يتحقق عند الحاجة من:**
1. authenticated user.
2. active membership.
3. trusted active company context.
4. required capability.
5. company-scoped query.

## 2026-08-15 — حماية Fiscal Year من السباقات المتزامنة
**القرار:** العمليات الحساسة على Fiscal Years تستخدم transaction واحدة مع locking مناسب.

**التنفيذ:**
- transaction-scoped advisory lock في سيناريوهات overlap.
- `SELECT ... FOR UPDATE` عند update/close.
- status check + write + audit داخل نفس transaction/client.

## 2026-08-15 — Audit Log أولي مع Sanitization مركزي
**القرار:** الأحداث الحساسة تسجل في Audit Log مع before/after عند الحاجة، وتنقى البيانات الحساسة مركزيًا قبل التخزين.

**الضوابط:**
- لا passwords أو secrets.
- Sanitization recursive للـobjects والـarrays.
- sensitive-key matching case-insensitive.
- state change وaudit ذريًا داخل نفس transaction عندما تكون العملية حساسة.

**ملاحظة:** Audit Log الحالي append-only على مستوى التطبيق؛ لا يوصف بأنه DB-immutable دون enforcement صريح في قاعدة البيانات.

## 2026-08-15 — Fiscal Years قبل Accounting Periods
**القرار:** Core MVP يثبت Fiscal Years أولًا، ولا يبني Accounting periods أو VAT periods أو reopen workflow في هذه المرحلة.

## 2026-08-15 — العربية default مع دعم الإنجليزية
**القرار:** النظام ثنائي اللغة من النواة: Arabic + English، والعربية default.

**الضوابط:**
- Arabic = RTL.
- English = LTR.
- اختيار اللغة محلي في الواجهة.
- `document.lang` و`document.dir` يتزامنان مع اللغة.
- Business Logic لا تعتمد على اللغة.

## 2026-08-15 — Company Switcher ليس Security Boundary
**القرار:** Company Switcher مسؤول عن UX وحالة الشركة النشطة في الواجهة، وليس آلية حماية نهائية.

**الضوابط:**
- يعرض allowed companies من مصدر موثوق.
- لا runtime demo/placeholder companies.
- Backend يعيد التحقق من العضوية والشركة عند switch وكل request حساس.

## 2026-08-15 — مزامنة Active Company مع تغير العضويات
**القرار:** إذا تغيرت الشركات المسموحة، يعاد ضبط Active Company بصورة آمنة.

**السلوك:**
- تبقى الشركة الحالية إذا ما زالت مسموحة.
- إذا لم تعد مسموحة ينتقل النظام إلى fallback مسموح.
- same-company switch = no-op.
- تغيير الشركة الحقيقي يعيد تهيئة company-scoped state.

## 2026-08-15 — لا بيانات Placeholder للشركات في Runtime
**القرار:** لا تستخدم شركات وهمية داخل Runtime Company Switcher.

## 2026-08-15 — استخدام scripts الرسمية فقط للتحقق
**القرار:** نتائج TypeScript/Tests/Build المعتمدة في تقارير المشروع تأتي فقط من scripts الرسمية المعرفة في المستودع أو من CI الذي يشغل هذه scripts نفسها.

## 2026-08-15 — إيقاف Replit Agent عن البرمجة
**القرار:** لا يستخدم Replit Agent لتعديل كود مشروع إقفال.

**تقسيم المسؤولية:**
- Chat + GitHub: إدارة المشروع، Design Check، مراجعة، PR/CI/merge ضمن الأدوات المتاحة.
- Codex: تنفيذ برمجي عند الحاجة وفق المهمة المعتمدة.
- Replit: Runtime/Preview يدوي فقط عند الحاجة.

## 2026-08-15 — قاعدة توثيق رصيد الإنجاز
**القرار:** بعد كل حزمة جوهرية أو قرار معماري/تشغيلي مؤثر، يحدث رصيد المشروع قبل بدء المهمة التالية.

**الملفات الأساسية:**
- `TODO.md`
- `DECISIONS.md`
- `RECAP_SESSION.md`
- `SECURITY_AND_TENANCY_CHECKLIST.md` عند تغير حالة أمنية فعلية.

## 2026-08-15 — Server-side Session بدل JWT في Client
**القرار:** Core MVP يستخدم Server-side sessions في PostgreSQL مع opaque random token في HttpOnly Cookie، ولا يستخدم JWT في localStorage كمرجع أمني.

**الضوابط:**
- DB تخزن hash للتوكن وليس التوكن الخام.
- Session لها expiry ويمكن إبطالها Server-side.
- Logout يبطل Session الحالية ويمسح Cookie.
- user/session المعطل أو المنتهي لا يمنح وصولًا.

## 2026-08-15 — Active Company محفوظة في Session ويعاد التحقق منها
**القرار:** `activeCompanyId` جزء من Session الموثوقة وليس قيمة Client مستقلة تحدد Tenant authority.

**الضوابط:**
- allowed companies من Active Memberships + Active Companies.
- switch يعاد التحقق منه Server-side.
- failed switch لا يغير الشركة الحالية.
- لا client-controlled `company_id` يتجاوز الشركة النشطة في المسارات الحساسة.

## 2026-08-15 — Capabilities لا تُجمّد كمرجع أمني داخل Session
**القرار:** capabilities قد تعاد للواجهة لتحسين UX، لكن Backend يعتمد على الحالة الحالية في DB عند enforcement.

**النتيجة:** تغيير Membership/Role/Capabilities ينعكس في الطلبات اللاحقة دون انتظار انتهاء Session.

## 2026-08-15 — Fiscal Year HTTP/Application Boundary
**القرار:** Fiscal Year endpoints تعتمد authenticated Session وActive Company الموثوقة ولا تقبل company context من Client كمرجع أمني.

**الضوابط:**
- `fiscal_year.view` للقراءة.
- `fiscal_year.manage` للإنشاء/التعديل/الإقفال.
- cross-company lookup لا يكشف وجود سجل شركة أخرى.
- Domain service الحالي يبقى مصدر business rules والlocking/audit.

## 2026-08-15 — Fiscal Years هي أول شاشة تشغيلية بعد Login
**القرار:** أول authenticated application shell يبقى minimal ويعرض Fiscal Years كأول module فعلي، بدون Dashboard/Sidebar/Router framework موسع قبل الحاجة.

**السبب:** تثبيت تدفق Auth → Company → Capability → Business Module بأقل تعقيد.

## 2026-08-15 — GitHub Actions CI أصبح طبقة التحقق الدائمة
**القرار:** اعتماد GitHub Actions Workflow بسيط لكل PR إلى `main` ولكل push إلى `main` لتشغيل dependency install ثم TypeScript ثم Tests ثم Build.

**الضوابط:**
- standard hosted runner فقط.
- timeout محدود.
- read-only repository contents permission.
- concurrency cancellation للتشغيلات المتجاوزة.
- لا Production deployment داخل CI.
- لا خدمة مدفوعة أو Runner مدفوع جديد دون موافقة.

**السبب:** جعل التحقق مربوطًا بنفس commit/PR الموجود على GitHub بدل الاعتماد على Workspace محلي قد يكون ناقص dependencies أو مختلف البيئة، وتقليل النقل اليدوي بين Chat وCodex.

**هذا القرار لا يتعارض مع قرار «لا CI مدفوع» السابق:** الاعتماد الحالي مشروط بعدم إنشاء تكلفة تشغيلية جديدة؛ إذا احتاج CI مستقبلًا دفعًا أو توسعًا مدفوعًا، يجب التوقف وطلب موافقة.

## 2026-08-15 — لا يعتمد المستخدم كوسيط نقل يدوي بين Chat وCodex
**القرار:** النسخ/اللصق المتكرر للـpatches والـSHAs والأوامر بين Chat وCodex ليس workflow طبيعيًا للمشروع.

**السلوك المستهدف:**
- GitHub PR هو handoff الدائم.
- CI هو مصدر التحقق التنفيذي.
- Chat يقرأ PR/CI مباشرة من GitHub ويحدد القرار أو الإصلاح.
- يطلب تدخل المستخدم فقط عند قرار/موافقة أو عندما لا توجد أداة تقنية بديلة فعلية.

## 2026-08-15 — تطبيع Registry داخل CI حل مؤقت فقط
**القرار:** لأن `package-lock.json` الحالي يحتوي URLs داخلية قديمة من Replit، يقوم CI حاليًا بتطبيعها إلى `registry.npmjs.org` داخل Runner فقط قبل `npm ci`.

**الحد:** هذا ليس الحل النهائي للـlockfile ولا يغير الملف المدمج نفسه.

**المتابعة:** تنظيف Portable Dependency Lockfile يتم كمهمة تشغيلية مستقلة، مع الحفاظ على dependency graph قدر الإمكان ونجاح CI بعده.

---

## 2026-08-15 — Secure Document Storage Foundation
**القرار:** تخزن PostgreSQL metadata فقط للمستندات، بينما binary files تمر عبر replaceable Storage Adapter؛ لا BLOBs داخل PostgreSQL ولا permanent public URLs ضمن التدفق الحالي.

**الضوابط:**
- file retrieval company-scoped ومصادق عليه.
- storage key ليس client authority.
- file validation قبل القبول: type/extension/signature/size.
- SHA-256 يحسب Server-side.

## 2026-08-15 — فصل Document Review عن Document Approval
**القرار:** `document.review` و`document.approve` صلاحيتان مستقلتان ولا يجوز دمجهما.

**النتيجة:**
- `document.review` يسمح فقط بـ`incomplete` و`rejected` من `needs_review`.
- `document.approve` يسمح فقط بـ`approved` من `needs_review`.
- UI يعكس الفصل للـUX، لكن Backend هو المرجع الأمني النهائي.

## 2026-08-15 — Document Review state machine
**القرار:** التدفق الحالي المغلق هو:
- `uploaded -> needs_review` عبر `document.upload`.
- `needs_review -> incomplete/rejected` عبر `document.review`.
- `needs_review -> approved` عبر `document.approve`.

**الضوابط:**
- mutations تستخدم Same-Origin + Auth + trusted Active Company.
- lookup مقيد بـ`document id + company id` مع `FOR UPDATE` داخل transaction.
- cross-company/not-found = safe 404.
- stale/invalid transition = 409.
- `review_note` max 500؛ required لرفض/نقص، optional للاعتماد.
- submit-review لا يضع reviewer metadata؛ final review decision فقط يضع reviewer/time/note.
- كل transition حساس له Audit action مستقل.

## 2026-08-15 — Design Check عقد تنفيذ ملزم
**القرار:** أي Design Check أو implementation specification معتمدة هي contract ملزم حرفيًا، وأي خروج عن النطاق المعتمد defect وليس improvement.

**الضوابط:**
- لا تغيير architecture/security/capabilities/API/state transitions/validation/limits/schema/UX دون موافقة.
- إذا ظهر تعارض أو استحالة تقنية، يتوقف التنفيذ قبل الانحراف ويتم التصعيد للمستخدم.
- نجاح TypeScript/Tests/Build لا يعوض عدم مطابقة التصميم.

## 2026-08-15 — One-Shot Rule
**القرار:** بعد اعتماد Design Check، يرسل إلى Codex أمر تنفيذ واحد فقط، شامل ومغلق.

**يجب أن يتضمن:** scope، out-of-scope، API، capabilities، schema، transitions، validation، error semantics، tests، Definition of Done.

**الممنوع:** drip-feeding للمتطلبات أو إعادة تصميم المهمة أثناء التنفيذ.

## 2026-08-15 — Zero-Loop Rule
**القرار:** بعد التنفيذ الأول يسمح corrective implementation pass واحد فقط إذا وجد blocker حقيقي.

**الحكم:** إذا احتاجت المهمة corrective pass ثانيًا، تتوقف المهمة فورًا بدل الدخول في fix/review loop إضافية.

**كذلك:** النقل اليدوي المتكرر للـterminal/logs/patches/SHAs عبر المستخدم ليس workflow مقبولًا؛ يفضل GitHub PR + CI + direct inspection.

## 2026-08-15 — معيار القبول
**القرار:** لا يعتمد أي implementation من ملخص Codex أو أي agent summary وحده.

**Definition of acceptance:**
1. مراجعة diff الحقيقي.
2. مطابقة Design Check بندًا بندًا.
3. نجاح الاختبارات/TypeScript/Build المطلوبة.
4. نجاح GitHub CI على نفس الـPR/commit المراد دمجه.
5. لا Merge إذا بقي blocker غير محسوم.

---

## 2026-08-17 — إغلاق Phase 3 بعد Practical End-to-End Gate
**القرار:** إغلاق **Phase 3 — البنوك والدفعات والعهد** رسميًا بعد نجاح البوابة العملية المطلوبة، وليس بمجرد اكتمال الأساس البرمجي.

**الأدلة:**
- استيراد كشف XLSX بنكي حقيقي: Preview `289/289`، `0` duplicate، `0` invalid، ثم Confirm وإنشاء `289` حركة فعلية.
- migrations `013`, `014`, `015` مثبتة فعليًا في PostgreSQL الخاص ببيئة الاختبار.
- Bank transaction ↔ Document Match: PASS.
- Reconciliation: PASS.
- Payment Settlement: PASS.
- Custody journey: Funding `500.00`، Allocation `350.00`، Return `150.00`، Remaining `0.00`، Close = PASS.
- Audit trail: PASS للتسلسل الحساس، بما في ذلك `custody.return.link`.
- Company isolation: PASS باستخدام Fixture مؤقت لشركة ثانية ثم تنظيفه بالكامل.
- Capabilities/permissions: PASS؛ `31/31` اختبارًا نجح عبر 5 ملفات authorization/router مرتبطة.

**الحد:** هذا الإغلاق لا يوسع نطاق Phase 3 إلى المطابقة التلقائية، many-to-many matching، multiple funding sources، advanced over/prepayment، الدفع الشخصي نيابة عن الشركة، أو GL/VAT classification؛ هذه تبقى مؤجلة لمراحل/مهام مستقلة.

**ملاحظة UX:** مشاكل الجداول/RTL/LTR/الأعمدة/المبالغ/التواريخ/الresponsive المسجلة لا تعيد فتح Phase 3؛ تعالج في مهمة UI/UX مستقلة وعلى مستوى النمط المشترك والصفحات المتأثرة.

---

## 2026-09-11 — Governance Reconciliation, Replit Free Mode, and Codex Recovery

**القرار:** اعتماد reconciliation جديد لحالة المشروع والحوكمة مقابل GitHub/main baseline `6b1b75382d9cedb9d2b2fb229aa3e9a860cbbc69` بتاريخ `2026-09-11`. هذا SHA هو audit/reconciliation baseline فقط وليس ضمانًا بأنه current HEAD مستقبلًا.

### Authority hierarchy
اعتماد الترتيب التالي لحل تعارض الوثائق:

`GitHub/main → AGENTS.md → docs/WORKFLOW_GOVERNANCE.md → docs/TOOLING_RECOVERY_PLAYBOOK.md → docs/EXECUTION_ROADMAP.md → TODO.md → Historical records`

الأعلى يحكم عند التعارض، وأي ambiguity جوهري غير محسوم = STOP + escalate.

### Current roadmap interpretation
- Phase 6 — VAT: **DONE FOR CURRENTLY APPROVED SCOPE** فقط؛ لا يغلق أو يوافق مسبقًا على أي نطاق ضريبي مستقبلي.
- Phase 8 — Integrated Monthly Close: **PARTIAL / STRONG FOUNDATION** حتى تنفيذ Dedicated Completeness Gap Audit مقابل أحدث Roadmap.
- بعد أعمال Agent readiness، **Phase 5 — Financial Statement Mapping** هو NEXT REAL PRODUCT GAP.

### Replit Agent policy — superseding decision
هذا القرار **supersedes** أي قرار أو نص سابق يفرض حظرًا مطلقًا ودائمًا على Replit Agent.

Replit Agent مسموح فقط في **FREE MODE**، subject to successful **Replit Sync Proof of Concept**، وللنطاق التشغيلي التالي فقط:
- GitHub main → Replit sync;
- Git state checks;
- application startup;
- basic smoke tests;
- runtime/latest-approved-main SHA verification.

يبقى ممنوعًا في:
- coding/refactoring/feature implementation;
- accounting/tax logic changes;
- DB/schema design/migrations;
- PR rescue/branch reconstruction/patch relay;
- push/write/PR actions to GitHub;
- Power Mode;
- Max Mode;
- paid credits/additional paid usage.

إذا Free Mode لم يعد مجانيًا فعليًا: **STOP**.

السماح بالسياسة لا يعني أن autonomous/end-to-end Replit synchronization قدرة مثبتة؛ **Replit Sync PoC يبقى Agent-readiness blocker مستقلًا** حتى ينجح عمليًا.

### Codex recovery architecture
المبدأ الدائم:

**GitHub = durable project state. Codex session = disposable executor.**

- تصنف الحوادث إلى PROJECT FAILURE أو TOOLING FAILURE.
- يسمح بـone tooling retry maximum.
- ثم fresh Codex session from verified GitHub state.
- ثم approved fallback / STOP.
- no infinite retry loops.
- no automatic paid credits.
- no rebuilding valid pushed commits/branches/PRs from scratch.
- session-local/non-durable work لا يعتبر محفوظًا بعد session failure ما لم يوجد durable GitHub checkpoint.

التفاصيل canonical في `docs/TOOLING_RECOVERY_PLAYBOOK.md`.

### Historical records
القرارات القديمة تبقى محفوظة للتاريخ ولا تحذف، لكن أي قرار سابق متعارض مع هذا القرار يعتبر superseded في نطاق التعارض فقط. Historical status must never override current authoritative state.

---

## 2026-09-11 — EQFAL Autonomous Operating Model

> **Status: SUPERSEDED — current governance is defined by AGENTS.md** (see decision 2026-10-03 below). The text of this decision is kept as history only.

**القرار:** اعتماد نموذج حوكمة يجعل **EQFAL Project = Product Owner + Lead PM + Roadmap Authority** فوق أدوار التنفيذ، بحيث يقرر WHAT / WHY / WHEN، يقرأ `GitHub/main` والRoadmap، يختار المهمة التالية تلقائيًا من dependency order، ينفذ Read-only Design Check، ويصدر Execution Contract. لا يكتب EQFAL Project Product code بنفسه.

### Superseded routine approvals
بعد دمج هذا القرار إلى `main`:
- routine user Design Approval **superseded** للمهمات المؤهلة داخل approved roadmap/direct dependencies؛
- routine user Merge Approval **superseded** عندما يمر Automatic Merge Gate كاملًا؛
- أي Governance PR يغير هذه القواعد قبل دمجها يظل خاضعًا للحوكمة الموجودة على `main` وقت التنفيذ.

### Internal Design Approval
يجوز لـEQFAL Project اعتماد Design داخليًا فقط عندما:
- المهمة داخل approved roadmap أو direct dependency واضحة؛
- current `GitHub/main` مقروء؛
- scope/out-of-scope محددان؛
- لا material ambiguity؛
- لا Human Gate؛
- لا Production؛
- لا new paid cost؛
- لا destructive real-data action؛
- لا material new accounting/tax policy؛
- لا new sensitive security/permission policy خارج approved roadmap؛
- tenancy/security/audit/capability boundaries محفوظة.

Execution Contract يتضمن على الأقل: baseline SHA, goal, scope, out-of-scope, affected boundaries, schema/migrations if applicable, acceptance criteria, tests, Human Gates, Definition of Done.

**Design self-approval لا يعني implementation self-approval.**

### Orchestrator
Orchestrator = execution lifecycle manager وليس Product Authority. مسؤول عن baseline/preflight، Builder routing، durable checkpoints، failure classification، Tooling Recovery Playbook، Reviewer routing، CI monitoring، Merge Gate، compliant merge، post-merge baseline recording، Replit/runtime validation coordination، وإعادة evidence/state إلى EQFAL Project.

ممنوع عليه تغيير roadmap/scope/Execution Contract أو تجاوز Reviewer/CI/Human Gate أو اختراع accounting/tax/security policy.

### Builder / Cloud Codex
**Builder = governance role. Cloud Codex = Primary Execution Engine.**

Builder مسؤول عن clean verified checkout، exact approved baseline، independent branch، implementation، approved migrations فقط، tests، commit، push، PR.

Builder لا يملك Design/Roadmap/Reviewer/Merge/Production/Cost Authority، وممنوع من self-review أو self-merge.

Tooling recovery الطبيعي:

`Cloud Codex → one bounded tooling retry → fresh Cloud Codex session → approved Local Codex/fallback when applicable → STOP or Human Gate only when required`

GitHub durable state يسبق دائمًا session-local state.

### Independent Reviewer
Reviewer مستقل عن Builder، وليس Product Owner أو Design Authority. يراجع actual GitHub diff ويحدد هل التنفيذ مطابق للعقد وآمن.

يفحص عند الصلة: scope، Design/Execution Contract compliance، accounting integrity، tax integrity، tenant isolation، permissions/capabilities، auditability، migrations/schema، regression risk، tests، exact-SHA CI evidence.

النتائج فقط: `PASS`, `FAIL`, `NEEDS_CORRECTION`.

Reviewer PASS وحده لا يكفي للmerge، وCI PASS وحده لا يكفي للmerge.

### Automatic Merge Gate
Orchestrator يمكنه merge بدون routine user approval فقط إذا تحققت جميع الشروط:
1. Actual GitHub PR targeting `main`.
2. Correct approved task/baseline lineage.
3. Scope matches Execution Contract.
4. No unapproved expansion.
5. Independent Reviewer = `PASS`.
6. Required CI = `PASS` on exact intended PR head SHA.
7. No unresolved PROJECT blocker.
8. No unresolved TOOLING blocker affecting correctness/delivery.
9. No Human Gate.
10. No Production change.
11. No new paid service/API/infrastructure/credits/plan.
12. No destructive real-data action.
13. No secrets/credentials action.
14. No sensitive real-user permission action requiring Human Gate.
15. No material accounting/tax policy ambiguity/change requiring Human Gate.
16. No exceptional Git recovery such as force/history rewrite.

إذا فشل شرط واحد: **NO MERGE**.

### Human Gates
`HUMAN DECISION REQUIRED` فقط لـ:
- Production deployment/change؛
- new paid service/API/infrastructure/credits/plan؛
- destructive real-data action؛
- material accounting/tax policy change غير معتمد مسبقًا؛
- secrets/credentials؛
- material requirement ambiguity غير قابل للحسم؛
- sensitive real-user access changes: Administrator-level access، cross-company expansion، approve/post/reopen/user-administration privileges، أو real-user credentials/secrets؛
- exceptional recovery مثل force push/history rewrite/destructive Git recovery.

تطوير permission features داخل approved roadmap ليس Human Gate تلقائيًا.

### User communication states
اعتماد أربع حالات:
- `NO ACTION REQUIRED`؛
- `SYNC ASSISTANCE REQUIRED` — مؤقتة فقط لتدخل GitHub → Replit sync التشغيلي؛ ليست approval أو acceptance أو Human Decision؛
- `HUMAN DECISION REQUIRED` — Human Gates فقط؛
- `USER VALIDATION REQUIRED` — بعد Phase أو meaningful testable increment مع خطوات الفحص والنتيجة المتوقعة.

دور المستخدم = Human Decisions + User Acceptance Validation عند الحاجة، وليس routine Git/PR/CI/Codex integration work.

### Replit proven state
**Replit Sync PoC: PASS WITH HUMAN ACTION**.

Proven:
- GitHub/main synchronized successfully to Replit؛
- verified PoC SHA: `2644c9fde0062221240409d47795ae2ee0d022e3`؛
- Preview startup: `PASS`.

Not proven:
- Full autonomous GitHub → Replit sync؛
- runtime SHA verification from the running application.

Replit يبقى runtime/practical validation target only وممنوع من Product coding/refactoring/migrations/design، branch reconstruction، PR rescue، GitHub push/write/PR، Power، Max، أو paid credits.

### Safety controls
هذا النموذج لا يسمح بـ:
- uncontrolled self-approval؛
- Builder self-merge؛
- Reviewer bypass؛
- CI bypass؛
- Production بلا Human Gate؛
- paid usage بلا Human Gate؛
- autonomous accounting/tax policy expansion؛
- Replit GitHub writes؛
- infinite tooling retries؛
- session-local state كمصدر حقيقة؛
- automatic destructive Git recovery.

`GitHub/main` يبقى sole source of truth.

---

## 2026-09-20 — حظر Replit Agent نهائيًا واعتماد Replit Shell فقط

**القرار:** يُمنع استخدام **Replit Agent** منعًا باتًا في مشروع **إقفال | EQFAL** في جميع الحالات ودون أي استثناء، بما في ذلك FREE MODE أو المزامنة أو الفحص أو التشغيل أو الاختبارات أو Preview أو التحقق من Runtime أو Git أو الاستعادة.

**المسموح فقط:** استخدام **Replit Shell** يدويًا لتنفيذ أوامر المزامنة والتشغيل والفحص والتحقق المعتمدة ضمن Workflow المشروع.

**الأثر الحاكم:** هذا القرار **supersedes** قرار 2026-09-11 وأي نص تاريخي آخر سمح باستخدام Replit Agent كليًا أو جزئيًا. تبقى النصوص القديمة محفوظة كسجل تاريخي فقط ولا تمنح أي صلاحية تشغيلية حالية.

**الحدود المستمرة:**
- GitHub/main يبقى Source of Truth.
- Replit يبقى Runtime / Practical Validation فقط.
- Replit Shell لا يُستخدم لتجاوز Owner Approval أو GitHub/PR/CI governance أو لإعادة بناء تغييرات Product غير معتمدة.
- لا Production ولا تكلفة مدفوعة جديدة دون موافقة صريحة من Owner.


---

## 2026-10-03 — توحيد الحوكمة: AGENTS.md هو المرجع الحاكم، وAutonomous Operating Model أصبح SUPERSEDED

**القرار:** `AGENTS.md` هو المرجع الحاكم الحالي للحوكمة. قرار **2026-09-11 — EQFAL Autonomous Operating Model** وما يرتبط به من **Automatic Merge Gate** و**Orchestrator / Builder Role / Independent Reviewer** و**Autonomous Agent PoC** أصبح **SUPERSEDED — current governance is defined by AGENTS.md**.

**الحوكمة الحالية (ملخص؛ المرجع الكامل `AGENTS.md`):**
- قرار الدمج النهائي يبقى للمالك (Owner) وحده؛ لا automatic merge، ولا يُعد نجاح CI وحده موافقة دمج.
- لا autonomous أو multi-agent workflow؛ لا سلسلة Orchestrator/Builder/Reviewer autonomous كسلوك حاكم حالي.
- Codex Cloud مسموح فقط كـ Coding Engine محدود بعد اجتياز بوابات ما قبل البرمجة.
- Workflow: READ-ONLY → PLAN → OWNER APPROVAL → CODEX PREFLIGHT → CODEX EXECUTION → EQFAL REVIEW → TESTS / CI → GITHUB HANDOFF → REPLIT SAME-SHA VALIDATION → OWNER UAT → OWNER MERGE DECISION.

**الأثر:** نص قرار 2026-09-11 يبقى في هذا الملف كسجل تاريخي فقط ولا يُعد تعليمات تشغيلية سارية. أي تعارض بينه وبين `AGENTS.md` يُحسم لصالح `AGENTS.md`. هذا القرار لا يغيّر قرار 2026-09-20 (حظر Replit Agent) ولا نطاق Product.

**الحدود المستمرة:** GitHub/main يبقى Source of Truth؛ لا Production ولا تكلفة مدفوعة جديدة دون موافقة صريحة من Owner.


---

## 2026-10-15 — إعادة تنظيم الوصول: System Admin عام، Full Access wildcard، دور Company Manager

**القرار (المالك):**
- **System Admin** صلاحية عامة على مستوى المستخدم (`users.is_system_admin`) منفصلة عن أدوار الشركات. يملك كل capability حالية ومستقبلية في كل شركة نشطة دون عضوية، بما فيها البيانات والعمليات المالية، ويدير الشركات والمستخدمين والعضويات والأدوار. يُطبَّق مركزيًا في حل الصلاحيات (`getActiveCapabilities`) واختيار الشركة النشطة وإدارة الشركات، لا في الواجهة. لا يتجاوز أي قيد سلامة محاسبية أو تحقق أو تدقيق.
- أول System Admin يُعيَّن عبر CLI صريح لمرة واحدة (`npm run -w server bootstrap:system-admin`) بعد موافقة منفصلة من المالك؛ لا ترقية تلقائية، ولا بيانات اعتماد أو معرفات ثابتة في الكود. آخر System Admin نشط محمي على مستوى DB.
- **Full Access** wildcard لكل capability حالية ومستقبلية داخل شركته فقط. أُلغي استثناء `implicit_full_access = FALSE` (migration 063) بقيد CHECK. منح Full Access يتطلب capability جديدة `access.full_access.grant`.
- **Company Manager** دور افتراضي محافظ لكل شركة حالية وجديدة: إدارة الموظفين والأدوار ضمن السقف، وبدون إنشاء/ترحيل قيود يدوية أو إقفال/إعادة فتح أو اعتماد ضريبي نهائي أو منح Full Access إلا بتفويض صريح. الأدوار المخصصة لم تتغير.
- **اعتماد الفاتورة** يحتاج `invoice.approve` فقط (`invoice.adjust_approve` لإشعارات التصحيح)، مع بقاء الآثار الذرية والقيد DRAFT وكل الضوابط.
- تحذيرات منح الصلاحيات بأربعة مستويات (عادي، حساس، حرج، Full Access) للمنح فقط لا للسحب، والخادم يفرض التفويض ويسجل التدقيق.
- **إنشاء شركة بواسطة System Admin** (`POST /api/admin/companies`) يعيد استخدام `CompanyManagementService.create` كما هو: يُنشئ الأدوار الافتراضية الخمسة ويضيف المنشئ عضوًا بدور Full Access في الشركة الجديدة. هذا سلوك قائم مقصود، فكل شركة تبدأ بعضو Full Access نشط واحد على الأقل (يتوافق مع حماية آخر Full Access)، وتبقى للشركة إدارة على مستوى الشركة حتى لو سُحبت صفة System Admin لاحقًا. يمكن نقل Full Access لمستخدم آخر ثم تعطيل عضوية المنشئ.
- Owner اعتمد مبدئيًا (2026-10-15) قائمة صلاحيات Company Manager وتصنيف الحساسية كما اقتُرحا في PR #441.

**الأثر:** migration 075 (forward-only). قيد CHECK الجديد يعني أن إعادة تشغيل migration 063 أو 070 على قاعدة طُبقت عليها 075 سيفشل؛ لا أثر على التشغيل العادي لأن المهاجرات تُطبق مرة واحدة بالترتيب.

## 2026-10-15 — إدارة كلمات المرور (Phase B4)

- المستخدم يغيّر كلمته من «إعدادات الحساب» بإدخال الحالية؛ الخادم يرفض القصيرة (<8) والأطول من 72 بايت والمطابقة للحالية أو للبريد، وينهي **كل** جلسات المستخدم ويفتح جلسة جديدة لهذا المتصفح.
- إعادة تعيين الإداري: capability جديدة `access.user.password.reset` (migration 082) لا تُمنح لأي دور تلقائيًا (Full Access وSystem Admin فقط بالـ wildcard). تُطبَّق قاعدة الهدف نفسها (Full Access، المدير المساوٍ، System Admin خارج النطاق دون `access.full_access.grant`)، ولا إعادة تعيين للنفس، والحساب المنتمي لشركة أخرى لا يُعاد تعيينه إلا بواسطة System Admin (كلمة المرور على مستوى الحساب لا الشركة).
- كلمة مؤقتة عشوائية (16 حرفًا) تُعرض مرة واحدة للمسؤول فقط وتُخزَّن كـ bcrypt؛ `users.must_change_password` يحجب كل API (403 `PASSWORD_CHANGE_REQUIRED`) عدا قراءة الجلسة وتغيير كلمة المرور وتسجيل الخروج.
- التدقيق `access.user.password.reset` / `auth.password.change` دون أي كلمة أو hash. Rate limiting داخل الذاكرة (بلا خدمة مدفوعة). لا بريد إلكتروني ولا دعوات.
- قرار المالك (2026-10-15): كل مستخدم جديد ينشئه مسؤول عبر `POST /access/users` يُنشأ بـ `must_change_password = TRUE` ويغيّر كلمته عند أول دخول. المستخدمون الحاليون لا يتأثرون (migration 082 لا تعدّل صفوف `users`).

## 2026-10-15 — إدارة المستخدمين والأدوار (Phase B5)

- **تفاصيل العضو** `GET /api/access/memberships/:id/details` (تتطلب `access.view`): معرّف العضوية يجب أن يتبع الشركة النشطة وإلا 404 مطابق للمجهول. تظهر شركات أخرى للحساب نفسه فقط إن كان للمسؤول `access.view` فيها (أو كان System Admin نشطًا)؛ لا عدّاد ولا تلميح لما سواها. تفصل الاستجابة صلاحيات الدور الصريحة `role_capabilities` عن الفعلية `effective_capabilities` ومصدرها (`role` / `full_access_wildcard` / `system_admin_global` / `none`).
- **نسخ دور** `POST /api/access/roles/:id/clone` و**إعادة تسمية** `PATCH /api/access/roles/:id`: كلاهما بصلاحية `access.role.create` القائمة (لا capability جديدة ولا migration). النسخ لا يُسنَد لأحد، ولا يُنسخ دور Full Access (403 `ACCESS_FULL_ACCESS_IMMUTABLE`)، ولا تُنسخ الصلاحيات الإدارية (`access.*` عدا `access.view`) بل تُذكر في `omitted_capabilities` وفي التدقيق، ومنحها لاحقًا يمر بسقف المانح. إعادة التسمية لا تغيّر الصلاحيات ولا العضويات، وتُرفض لـ Full Access، ولدور يحمل صلاحيات إدارية دون `access.full_access.grant`.
- التدقيق: `access.role.clone` و`access.role.rename` في `audit_log` ضمن المعاملة نفسها.

## 2026-10-25 — تأكيد سياسة System Admin وإقفال Phase B

**القرار (المالك):**
- يبقى System Admin ممثلاً لمالك النظام بصلاحية إدارية **ومالية** كاملة في كل شركة نشطة (كما في قرار 2026-10-15). Full Access يبقى محصوراً في شركته. لا تغيير في منطق الصلاحيات ولا أدوار جديدة. حُدِّث R1 في `docs/EQFAL_MASTER_ROADMAP.md` ليطابق ذلك.
- حقل اسم اختياري `users.display_name` (migration 095) يُدخله System Admin أو مدير الشركة عند الإنشاء، ويعدّله System Admin فقط لأن الحساب عام لا يخص شركة. للعرض فقط ولا يُشتق من البريد أبداً؛ عند غيابه يُعرض البريد.
- الحساب الذي ينشئه System Admin يخضع لسياسة كلمة المرور نفسها ويُلزَم بتغييرها عند أول دخول.

**الآثار الأمنية لمنح System Admin:**
- صاحبه يرى ويعدّل البيانات المالية لكل الشركات النشطة دون عضوية، ويستطيع ترحيل القيود والإقفال والاعتماد فيها؛ اختراق حسابه يعادل اختراق النظام كله.
- يستطيع منح صفة System Admin لغيره وتعطيل الحسابات وإعادة تعيين كلمات المرور عبر الشركات.
- لذلك: يُمنح لأقل عدد ممكن من الأشخاص الموثوقين، بكلمة مرور قوية فريدة، ولا يُستخدم للعمل اليومي. كل منح أو سحب يُسجَّل في `system_audit_log`، وآخر System Admin محمي من السحب أو التعطيل.
- لا يتجاوز System Admin أي قيد سلامة محاسبية أو تحقق أو تدقيق.

## R6: دورة حياة المستند وسلامته

- استبدال ملف المستند (`PUT /documents/:id/file`) مسموح فقط في حالتي «مرفوع» و«ناقص»؛ الملف السابق يبقى في التخزين ومفتاحه وبصمته واسمه وحجمه محفوظة في سجل التدقيق (`document.file_replace`، `before_data`).
- **قيد معروف:** لا توجد واجهة للمستخدم لاستعراض أو استرجاع الملف السابق؛ الوصول إليه يتم عبر مفتاح التخزين المسجّل في التدقيق بواسطة المشرف التقني فقط. الاسترجاع من الواجهة قرار مستقبلي منفصل.
- الأرشفة بدل الحذف النهائي مؤجلة لأنها تحتاج عموداً جديداً (migration)؛ الحذف الحالي يرفض المعتمد وكل مستند له ارتباط.
- تنبيه التكرار (نفس الملف أو نفس الطرف + رقم الفاتورة داخل الشركة) استشاري ولا يمنع؛ المتابعة بسبب مدوَّن في التدقيق.

## 2026-11-14 — سياسة الصلاحيات المركزية (المرحلة الأولى، التفعيل مؤجل)

**قرار المالك:** اعتماد سياسة الهدف التالية: System Administrator صلاحياته الوظيفية كاملة عبر الشركات النشطة؛ Company Manager صلاحياته الوظيفية كاملة داخل شركته؛ Finance Manager صلاحياته المالية والمحاسبية كاملة بما فيها الرواتب؛ Accountant صلاحياته المحاسبية محدودة وقابلة للتهيئة؛ والأدوار الأخرى مخصصة ومحددة بالشركة.

- التنفيذ المركزي يستخدم محلّل القدرات الحالي. يبقى System Administrator العام منفصلًا عن Full Access المحصور بالشركة وعن Company Manager. تبقى استثناءات Full Access الحالية وفصل واجبات الرواتب كما هما في المرحلة الأولى.
- **لا تفعيل تلقائيًا:** migration 122 يضيف مفاتيح/إصدارات السياسة، ويضع كل الحسابات والأدوار على الإصدار 0. يوسم الأدوار القياسية القائمة فقط؛ لا يغيّر `role_capabilities` أو العضويات. الأدوار والشركات الجديدة تبدأ بالإصدار 0 أيضًا.
- الإصدار 1 هو طبقة مركزية فوق المنح الصريحة المخزنة. صلاحيات Accountant تبقى صريحة قابلة للتهيئة؛ منح Company Manager لا يضيف `access.*` أو إنشاء الشركة/تغيير حالتها؛ Finance Manager يأخذ المجالات المالية المحددة في سجل السياسة دون `access.*`. لا تُنسخ ملفات السياسة النشطة تلقائيًا عند استنساخ دور.
- التفعيل لاحقًا يتطلب تقرير أثر فعلي من مصدر قراءة فقط وموافقة مالك منفصلة تحدد الأدوار/الحسابات. تتم زيادة الإصدار ضمن تغيير مدقق. التراجع بإعادة الإصدار إلى 0 يعيد المنح المخزنة دون تعديلها.
- تقرير الإسقاط البرمجي محفوظ في `docs/authorization/PHASE_1_IMPACT_PROJECTION.md`. أثر الشركات والمستخدمين الفعلي **PENDING** قاعدة قراءة فقط/لقطة معتمدة؛ لم تُنفذ أي قراءة قاعدة ولا تفعيل في المرحلة الأولى.
- تفاصيل التشغيل العربية في `docs/authorization/PHASE_1_AUTHORIZATION_POLICY_AR.md`.

## 2026-12-10 — وصول المدقق الخارجي وحزمة التدقيق
- المدقق عضوية بدور «External Auditor» المقيّد (صلاحية واحدة `external_audit.access`) مع منح لكل سنة مالية قابل للإلغاء والانتهاء؛ يُتحقق منه عند كل طلب. لا يعادل صلاحية الاعتماد المهني الداخلي.
- الحزمة بيانات حية تُجمَّع من الخدمات القائمة وليست لقطة ثابتة؛ بصمة V2 تكشف التغيّر فقط. الرواتب وسلف الموظفين مستثناة عمدًا.

## 2026-12-25 — EQFAL-GOVERNANCE-001: نموذج تشغيل موحّد قائم على الخطر
- `AGENTS.md` هو المرجع الحاكم الوحيد؛ أُلغيت مراحل الحوكمة الإحدى عشرة الإلزامية والموافقة المسبقة لكل مهمة.
- المهام منخفضة الخطر تُنفَّذ مباشرة وتُسلَّم PR موثَّقاً؛ المهام الحساسة (محاسبة، ضريبة/زكاة، تسويات، مخططات/ترحيلات، صلاحيات/عزل/أمن، بنية/إنتاج/تكلفة) تتطلب خطة موجزة وموافقة صريحة، وتغطي الموافقة التصحيحات داخل نفس النطاق.
- Claude Code يملك التنفيذ والاختبار والتحقق والمراجعة الذاتية؛ Codex مراجع مستقل اختياري؛ المراجعة المستقلة وReplit وUAT بحسب الخطر. تتبّع SHA عند أي تحقق تشغيلي. المالك وحده يدمج وينشر.
- باقية دون تغيير: حظر Replit Agent، الدمج التلقائي، الاختيار الذاتي للمهام، التنفيذ غير المراقب متعدد الوكلاء، النشر غير المصرّح، وضوابط المالية والأمن والتكلفة.
