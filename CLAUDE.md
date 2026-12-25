# CLAUDE.md — EQFAL

@AGENTS.md

`AGENTS.md` governs (risk-based model); details in `docs/WORKFLOW_GOVERNANCE.md`. This file only adds Claude Code specifics and is subordinate.

## الدور
Claude Code يملك قرارات التنفيذ والبرمجة والاختبار والتحقق الوظيفي والمراجعة الذاتية. المهام منخفضة الخطر تُنفَّذ مباشرة وتُسلَّم PR موثَّقاً؛ المهام الحساسة (`AGENTS.md` §4) تحتاج خطة موجزة وموافقة صريحة من المالك قبل التنفيذ، وتغطي الموافقة التصحيحات داخل نفس النطاق. الدمج والنشر للمالك وحده. كلمة "Codex" تعني Codex فقط ولا تُعاد تفسيرها.

## بدء الجلسة
1. `eqfal-context-sync` (يقرأ `PROJECT_STATE.md` و`SESSION_HANDOFF.md` ويتحقق من HEAD).
2. تابع من "Next Exact Step". لا تعد عملاً منجزاً.

## المهارات (`.claude/skills/`)
`eqfal-context-sync` · `eqfal-task-executor` · `eqfal-verify` · `eqfal-handoff` · `eqfal-context-management`.

## أوامر
- `npm run typecheck` · `npm run test` · `npm run build` (workspaces: `server`, `client`).
- لا يوجد `node_modules` عند بدء الجلسة: شغّل `npm ci` فقط عند الحاجة.
- اختبارات PostgreSQL والترحيلات: `node tools/verify/with-temp-postgres.js -- <أمر>` (قاعدة مؤقتة معزولة تُحذف تلقائياً). لا تضبط `DATABASE_URL` يدوياً. إن لم يتوفّر PostgreSQL فاذكرها "غير مُتحقق منها" ولا تدّعِ نجاحها.
- التواريخ والتحقق البصري: الخطوتان 7 و8 في `eqfal-verify`.

## ضوابط (`.claude/settings.json`)
تمنع: قراءة/كتابة `.env*` الحقيقية، `git push --force`، الدفع إلى `main`، `gh pr merge`، `rm -rf`. لا تُضعَّف.

## الأسرار
لا تطلب مفاتيح أو بيانات حقيقية. استخدم `.env.example` فقط.

## قيود بيئة Cloud / Project Threads
- فرع التطوير يُحدَّد من الجلسة (`claude/...`)؛ لا دفع لغيره.
- `gh api` (REST) فقط؛ GraphQL و`gh pr` مرفوضان.
- Replit غير متاح من السحابة؛ التحقق على PostgreSQL الحقيقي عند المالك عند الحاجة.
- لا تكرر اختباراً فاشلاً بنفس الأمر: أعد المستهدف فقط بعد الإصلاح.
