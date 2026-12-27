---
name: eqfal-task-executor
description: Execute one assigned EQFAL task (risk-based) with minimal scope, targeted validation, self-review, and automatic recovery within scope.
---

# EQFAL Task Executor

## Purpose
Execute one assigned task end-to-end while minimizing context, unnecessary file reads, unnecessary tests, and Owner interruptions.

## Inputs
Require:
- Task
- Scope
- Success criteria
- Baseline SHA
- Risk class (per `AGENTS.md` §3-4). Low risk: proceed directly. Sensitive: proceed only after explicit Owner approval of a concise plan; that approval covers in-scope corrections.

## Execution
1. Run the `eqfal-context-sync` procedure.
2. Verify the required baseline against current `origin/main`.
3. If the baseline differs unexpectedly, stop and report.
4. Create or use the task branch.
5. Read only files needed for the scope.
6. Make the smallest change that satisfies the task.
7. Run targeted tests first.
8. Run typecheck when relevant.
9. Run build or full test suite only when required by the task, affected surface, or CI.
10. Functional validation proportional to risk (isolated temporary database if needed); for visual changes check desktop and mobile, Arabic RTL and English LTR where applicable.
11. For sensitive/financial diffs, `eqfal-verify` step 1 applies (`risk-triage.js` + `financial-invariants.md`): trace direct dependents only, run the applicable adversarial checks, and add regression coverage. Low-risk tasks skip this. Self-review the actual diff (scope, security, tenant isolation, permissions, audit, accounting integrity). Report unavailable checks honestly.
12. If validation fails because of this task and the fix remains inside scope and risk boundary, diagnose, fix, and retest automatically without asking again.
13. If the fix exceeds scope or crosses into a sensitive area, stop and report.
14. Update `PROJECT_STATE.md` only when project/task state changed.
15. Update `SESSION_HANDOFF.md` with the exact continuation point before stopping or handing off.
16. Commit, push, and open the PR on the task branch; never merge or deploy.
17. Finish using the `eqfal-handoff` format.

## Automatic Recovery Allowed
Automatic fixes are allowed only when caused by the current task and contained within approved scope, including:
- test fixture corrections
- import/export corrections
- type errors caused by the task
- formatting or lint corrections
- variable renaming required by the task
- test expectation updates directly caused by the approved change

## Owner Boundaries
Stop and request Owner approval before:
- any sensitive change not yet approved (accounting, VAT/Zakat/tax, settlement/reconciliation/obligations, schema/migrations/real data, authorization/tenant isolation/auth/audit/security, servers/infrastructure/production/credentials/costs)
- scope expansion or a higher risk class
- Production or Staging changes, deployment
- paid services or cost
- force push or history rewrite, destructive real-data actions
- merging to `main` (Owner only)

## Context Rules
- One task at a time.
- Do not refactor unrelated code.
- Do not inspect unrelated modules merely for background.
- Prefer targeted validation over full-suite validation unless the task or CI requires more.
- Do not generate long narrative reports.
- All user-facing execution summaries, blockers, decisions, and handoffs must be in Arabic by default, unless the Owner explicitly requests another language.
