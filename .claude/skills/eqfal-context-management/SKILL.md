---
name: eqfal-context-management
description: Keep EQFAL sessions lean and continuable: compact context, update state files, prepare a new-session handoff.
---

# EQFAL Context Management

- اقرأ أقل ما يلزم؛ لا تقرأ README/TODO/ROADMAP/DECISIONS كاملة بلا سبب. استخدم Grep/نطاق أسطر محدد.
- مهمة واحدة لكل جلسة؛ عند تغيّر الموضوع أو تضخّم السياق لخّص ثم تابع أو افتح جلسة جديدة.
- عند "نكمل في محادثة جديدة": حدّث `SESSION_HANDOFF.md` (<50 سطراً) بالأقسام: Current Objective, Completed This Session, Current Decisions, Open Item, Next Exact Step, Do Not Repeat؛ و`PROJECT_STATE.md` (<100 سطر) عند تغيّر الحالة فقط. ثم استخدم `eqfal-handoff`.
- لا تخزّن SHA أو PR حالياً في التعليمات؛ مكانها ملفا الحالة فقط.
- لا تكرر تاريخاً مسجّلاً في المستودع.
