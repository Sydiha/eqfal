# AGENTS.md

## EQFAL — Single Governing Authority (Risk-Based Operating Model)

This file is the single governing authority for work on the EQFAL repository (`Sydiha/eqfal`). It applies to Claude Code, Codex, ChatGPT, and any other tool or assistant acting on the repository. Owner decision EQFAL-GOVERNANCE-001 (2026-12-25) replaced the earlier mandatory eleven-stage, approval-before-every-task workflow with the model below.

## 1. Precedence

1. `AGENTS.md` (governs)
2. `docs/WORKFLOW_GOVERNANCE.md` (detail: risk classes, verification, SHA traceability, stop rules)
3. `DEVELOPMENT_WORKFLOW.md` (day-to-day procedure)
4. Operational playbooks and skills (`docs/*`, `.claude/skills/*`), which are subordinate and may not add mandatory approval or review stages.

`GitHub/main` is the source of truth for merged code, history, and governance. Historical or superseded documents (including `DECISIONS.md` and old PR/audit records) are evidence only, never execution instructions.

If active instructions materially conflict and cannot be reconciled safely, stop and report the conflict to the Owner. Do not choose an interpretation silently.

### سياسة الصلاحيات المعتمدة من المالك

تُعد [سياسة الصلاحيات العربية المعتمدة](docs/authorization/PHASE_1_AUTHORIZATION_POLICY_AR.md) مصدر الحقيقة لنطاق الأدوار والصلاحيات. تتقدم على افتراضات الأدوار والصلاحيات الداخلية السابقة أو المتعارضة، بما فيها مصفوفات الأدوار الافتراضية والاختبارات التي توثق سلوكًا سابقًا. مدير النظام يملك نطاقًا عامًا على النظام كله؛ ومدير الشركة والمدير المالي يملكان النطاق الكامل داخل شركتيهما فقط. يجوز لهذه الأدوار تنفيذ مراحل متعددة من مسار العمل، ولا تمنعها قيود فصل الواجبات العامة. لا يجيز ذلك تجاوز سلامة المعاملات أو المتطلبات التنظيمية والبيانات الإلزامية، ولا يغيّر وجوب التدقيق أو عزل الشركات. بقية المستخدمين لا يحصلون إلا على صلاحياتهم المعيّنة صراحةً.

## 2. Roles

- **Owner**: sole authority for sensitive decisions (§4), merge, and deployment. Performs UAT when the acceptance criteria call for it.
- **Claude Code**: owns implementation decisions, coding, testing, functional validation, and self-review. Creates the branch, commits, pushes, and opens the PR. Stops before merge.
- **ChatGPT**: defines outcomes, acceptance criteria, priorities, and risks. Advisory and read-only unless the Owner explicitly authorizes more.
- **Codex**: optional independent reviewer (or, if the Owner assigns a task to it, a bounded coding engine), used when risk or complexity justifies it. Never a mandatory stage. Codex has no merge, deployment, approval, or cost authority.
- **GitHub**: source of truth for code, history, and operating governance.

## 3. Risk-Based Execution

Classify each task by **impact, not change size**. Re-classify and escalate if scope or risk changes materially during the work.

- **Low risk** (everything not listed in §4): execute directly within the assigned scope and deliver a verified PR. No prior approval is needed.
- **Sensitive** (§4): present a concise plan (baseline SHA, goal, expected files, out-of-scope, tests, risks, acceptance criteria) and obtain explicit Owner approval before implementation.

Approval is explicit; silence is not approval. Once a sensitive task is approved, corrections and follow-up fixes within the same authorized scope and risk boundary do not need new approval. Ask again only if scope or risk class changes.

## 4. EQFAL-Sensitive Changes

- Accounting logic, journal posting, financial calculations, opening balances, financial statements, and closing.
- VAT, Zakat, tax treatment, and accounting policies.
- Financial settlement, reconciliation, and obligation logic.
- Database schemas, migrations, and real financial data.
- Authorization, tenant isolation, authentication, audit integrity, and security controls.
- Servers, infrastructure, production, credentials, and costs.

Never guess accounting or tax rules: if a rule is not already proven in the system or in a recorded Owner decision, ask.

## 5. Verification (Claude Code Responsibility)

Before reporting a task done, Claude Code performs and reports honestly:

- targeted tests for the changed behavior and directly affected boundaries; typecheck/build when relevant; broad suites via existing CI unless the change is cross-cutting;
- functional validation proportional to risk, using isolated temporary databases when a database is needed (never shared, Staging, or Production data);
- self-review of the actual diff against scope, security, tenant isolation, permissions, audit, and accounting integrity;
- for visual changes: desktop and mobile layouts, Arabic RTL and English LTR where applicable;
- existing CI and the `eqfal-verify` skill. Checks that cannot run here (for example PostgreSQL tests without `DATABASE_URL`) are reported as "not verified", never as passed.

Independent review (Codex or human), Replit runtime validation, and Owner UAT are applied **when relevant to the task's risk and acceptance criteria**, not to every task. When runtime validation is performed, `GitHub PR HEAD SHA == validated SHA` must be demonstrated; if it cannot be, the validation is not accepted.

Never claim tests, CI, GitHub delivery, validation, or deployment without verifiable evidence. A PR exists only after GitHub confirms it.

## 6. GitHub Delivery

Work on a dedicated branch and deliver one PR per task. Push or PR-creation failure is a handoff problem, not a reason to redo the work: diagnose, reuse durable commits, and retry delivery. Merge and deployment are exclusively the Owner's.

## 7. Replit

Replit is a runtime/validation environment only, never a source of truth or development environment. **Replit Agent is prohibited in all circumstances.** Only the Owner's manual Replit Shell is permitted for approved sync or validation commands.

## 8. Cost and Resource Control

- No paid services, APIs, credits, plan upgrades, new infrastructure, or other new operating cost without explicit Owner approval.
- Read the minimum context needed; avoid repository-wide scans without a task-specific reason; prefer targeted tests; keep reports concise.
- Codex credit (when Codex is used): follow `CODEX_MODEL_ROUTING_POLICY.md`, send short bounded instructions, and do not rerun a task because delivery failed.

## 9. Permanent Prohibitions

- No automatic merge, and no merge by anyone but the Owner.
- No deployment, Production, or Staging change without explicit Owner approval.
- No autonomous task selection, unattended execution, or autonomous/multi-agent orchestration. Claude Code and Codex work only on tasks assigned by the Owner or their delegate.
- No Replit Agent.
- No force push, history rewrite, push to `main`, or destructive action on real data without explicit Owner approval.
- No secrets or credentials requested, stored, or committed; use `.env.example` only.
- No weakening of existing financial or security controls. No scope expansion, unrelated refactors, or dependency upgrades unless the task requires them (material upgrades are sensitive).

## 10. Session Continuity

`PROJECT_STATE.md` and `SESSION_HANDOFF.md` hold current state; fixed SHAs, active PRs, and current tasks belong only there. Start by reading both and verifying `origin/main`. Hand off concisely (see `eqfal-handoff`).
