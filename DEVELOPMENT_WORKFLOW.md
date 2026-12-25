# DEVELOPMENT_WORKFLOW

Concise day-to-day procedure. Subordinate to `AGENTS.md` (governs) and `docs/WORKFLOW_GOVERNANCE.md` (detail). On material conflict, stop and report to the Owner.

## Flow

1. **Context**: read `PROJECT_STATE.md` and `SESSION_HANDOFF.md`; verify `origin/main` (skill `eqfal-context-sync`).
2. **Classify** the task by impact (list in `AGENTS.md` §4).
   - Low risk: go to step 3 directly.
   - Sensitive: give the Owner a concise plan (baseline SHA, goal, files, out-of-scope, tests, risks, acceptance criteria) and wait for explicit approval.
3. **Implement** on a dedicated branch, within scope, smallest change that satisfies the task.
4. **Verify** (skill `eqfal-verify`): targeted tests, typecheck/build as relevant, functional validation (isolated temporary database if needed), visual checks for UI (desktop + mobile, Arabic RTL + English LTR where applicable), self-review of the diff. Fix in-scope failures without asking again.
5. **Deliver**: commit, push, open one PR; confirm on GitHub (head SHA, files, CI). Report unverified items honestly. Do not merge or deploy.
6. **Risk-driven extras**, only when the task's risk or acceptance criteria call for them: independent review (Codex or human), Replit runtime validation by the Owner (prove `PR HEAD SHA == validated SHA`), Owner UAT with a concrete checklist.
7. **Owner** decides merge and deployment.

## Escalate or stop

Scope or risk class increases, accounting/tax rule is unproven, Production/Staging/credentials/cost/destructive action, force push, or a governance conflict. Approval already given for a scope covers corrections inside it.

## Always

- One task at a time; minimum context; targeted tests first.
- No Replit Agent; no automatic merge; no autonomous task selection or unattended multi-agent runs; no new cost without Owner approval.
- No success claim without evidence (command, result, SHA, CI state).
