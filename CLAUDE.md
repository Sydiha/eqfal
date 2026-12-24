# CLAUDE.md — EQFAL

@AGENTS.md

كل قواعد الحوكمة في `AGENTS.md` (أعلى أولوية) و`docs/WORKFLOW_GOVERNANCE.md`. لا تكرارها هنا. هذا الملف يضيف فقط ما يخص Claude Code.

## محرك التنفيذ
اعتمد المالك (2026-12-24) أن يكون Claude Code أو Codex Cloud محرك التنفيذ لمهمة محددة بعد موافقته؛ النص الحاكم في `AGENTS.md` §2. لا تُعِد تفسير كلمة "Codex" هنا؛ ما يخص Codex تحديداً (التوجيه بالنماذج، `@codex`) لا ينطبق على Claude Code.

## بدء الجلسة
1. `eqfal-context-sync` (يقرأ `PROJECT_STATE.md` و`SESSION_HANDOFF.md` ويتحقق من HEAD).
2. تابع من "Next Exact Step". لا تعد عملاً منجزاً.

## المهارات (`.claude/skills/`)
- `eqfal-context-sync` — تحميل أقل سياق حالي.
- `eqfal-task-executor` — تنفيذ مهمة معتمدة واحدة.
- `eqfal-verify` — اختبارات مستهدفة ثم typecheck/build حسب الحاجة.
- `eqfal-handoff` — تقرير التسليم.
- `eqfal-context-management` — ضغط السياق وتحديث ملفات الحالة.

## أوامر
- `npm run typecheck` · `npm run test` · `npm run build` (workspaces: `server`, `client`).
- لا يوجد `node_modules` عند بدء الجلسة: شغّل `npm ci` فقط عند الحاجة لاختبار/بناء، لا تلقائياً.
- اختبارات PostgreSQL تحتاج `DATABASE_URL` وغير متاحة في بيئة السحابة؛ تُتخطى وتُنفَّذ عند المالك في Replit Shell.

## ضوابط (`.claude/settings.json`)
تمنع: قراءة/كتابة `.env*` الحقيقية، `git push --force`، الدفع إلى `main`، `gh pr merge`، `rm -rf`. الدمج والنشر للمالك فقط.

## الأسرار
لا تطلب مفاتيح أو بيانات حقيقية. استخدم `.env.example` فقط.

## قيود بيئة Cloud / Project Threads
- فرع التطوير يُحدَّد من الجلسة (`claude/...`)؛ لا دفع لغيره.
- `gh api` (REST) فقط؛ GraphQL و`gh pr` مرفوضان.
- Replit غير متاح من السحابة؛ التحقق على PostgreSQL عند المالك.
- لا تكرر اختباراً فاشلاً بنفس الأمر: أعد المستهدف فقط بعد الإصلاح.
