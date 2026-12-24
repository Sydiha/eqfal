---
name: eqfal-verify
description: Verify an EQFAL change with targeted tests first, then typecheck/build only when required. Use before reporting any task as done.
---

# EQFAL Verify

1. `git diff --stat` — حدّد الملفات المتغيرة فقط.
2. إن لم يوجد `node_modules`: `npm ci` (مرة واحدة، عند الحاجة فقط).
3. اختبارات مستهدفة: `npm run test -w server -- <file>` أو `npm run test -w client -- <file>` للملفات المتأثرة.
4. `npm run typecheck` إن تغيّر TypeScript؛ `npm run build` فقط إن طلبته المهمة أو CI.
5. عند فشل: أعد المستهدف فقط بعد الإصلاح. لا تشغّل الحزمة الكاملة إلا إن فشل أكثر من خُمس الاختبارات أو طُلب ذلك. لا تعطّل أو تتخطّ اختباراً للحصول على أخضر.
6. اختبارات PostgreSQL تُتخطى في السحابة: اذكرها صراحةً كـ "غير مُتحقق منها" للمالك.
7. لا تقل "تم" دون دليل: الأمر، النتيجة، SHA، حالة CI من GitHub.
