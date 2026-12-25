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
6. قاعدة البيانات: `node tools/verify/with-temp-postgres.js -- npm run test -w server -- <file>`. الأداة تنشئ PostgreSQL مؤقتاً محلياً، تتجاهل أي `DATABASE_URL` موروث، تطبّق كل الترحيلات على قاعدة فارغة مرتين (الثانية بلا أثر)، ثم تحذف كل شيء. الاختبارات ترفض أي قاعدة لم تنشئها هذه الأداة في التشغيل نفسه، حتى لو كانت محلية واسمها `eqfal_test` (الاستثناء الوحيد: قاعدة CI على GitHub-hosted runner)؛ لا تتجاوز هذا الرفض. إن لم يتوفّر PostgreSQL فاكتب "غير مُتحقق منها".
7. منطق التواريخ: شغّل الاختبار المتأثر مرتين `--tz UTC` و`--tz Asia/Riyadh`، وعند الحاجة `--at <لحظة ISO>` لنهاية شهر/ربع/سنة أو يوم كبيس (يحتاج `libfaketime`). التاريخ المحاسبي يوم تقويمي نصي (`::text`) لا يتغير بالمنطقة؛ و"اليوم" التشغيلي من `operationalDate()` بتوقيت الرياض. لا تفرض UTC ولا تغيّر التوقعات لإخفاء فشل.
8. التغييرات البصرية: `node tools/verify/with-temp-postgres.js -- npx tsx tools/verify/visual-check.ts --only <screens>` (`--list` للأسماء؛ أضف الشاشة المتأثرة إلى `SCREENS`). يلتقط العربية RTL والإنجليزية LTR على 1440 و390 ببيانات تجريبية. افتح الصور وافحصها بنفسك؛ "ok" الآلي لا يكفي. الصور خارج المستودع (`/mnt/project-files/audits/...` عند الحاجة لحفظها).
9. مراجعة ذاتية للـ diff الفعلي (النطاق، الأمان، عزل الشركات، الصلاحيات، التدقيق، سلامة المحاسبة).
10. المراجعة المستقلة وتحقق Replit وUAT المالك تُطبَّق بحسب الخطر ومعايير القبول فقط؛ عند تحقق Replit أثبت `PR HEAD SHA == SHA المُتحقَّق`.
11. لا تقل "تم" دون دليل: الأمر، النتيجة، SHA، حالة CI من GitHub.
