# EQFAL Workflow Governance

Detailed operating rules. Subordinate to `AGENTS.md`, which governs if the two ever differ.

## 1. Precedence

`AGENTS.md` → this file → `DEVELOPMENT_WORKFLOW.md` → playbooks/skills. `GitHub/main` is the source of truth. Historical documents are evidence only. A material conflict between active documents means: stop and report to the Owner.

## 2. Roles and Authority

| Party | Authority |
| --- | --- |
| Owner | Sensitive decisions, merge, deployment, UAT when required, all cost decisions |
| Claude Code | Implementation, tests, functional validation, self-review, branch/commit/push/PR |
| ChatGPT | Outcomes, acceptance criteria, priorities, risks; advisory and read-only unless authorized |
| Codex | Optional independent review when risk or complexity justifies it; never mandatory |
| GitHub | Source of truth for code, history, governance |

Prohibited in all cases: automatic merge, unauthorized deployment, Replit Agent, autonomous task selection, unattended multi-agent workflows.

## 3. Risk Classification

Classify by **impact, not change size**; a one-line change can be sensitive. Reclassify if the work reveals a higher-risk surface and escalate before continuing.

**Low risk**: UI text/layout/styling, client-only behavior with no financial effect, tests, docs, tooling, and bug fixes outside the sensitive list. Execute directly and deliver a verified PR.

**Sensitive** (concise plan + explicit Owner approval before implementation):

- accounting logic, journal posting, financial calculations, opening balances, financial statements, closing;
- VAT, Zakat, tax treatment, accounting policies;
- financial settlement, reconciliation, obligation logic;
- database schemas, migrations, real financial data;
- authorization, tenant isolation, authentication, audit integrity, security controls;
- servers, infrastructure, production, credentials, costs.

The plan states: baseline SHA, goal, expected files, out-of-scope items, protected boundaries, tests, risks, acceptance criteria. Keep it concise.

**Approval scope.** Approval covers the whole authorized scope and risk boundary. Corrections, test fixes, and review follow-ups inside it do not need re-approval. Seek renewed approval only when scope grows or the work crosses into a different sensitive area.

## 4. Verification Matrix

Claude Code selects checks proportional to risk and reports what was and was not run.

| Change | Minimum verification |
| --- | --- |
| Docs / governance | Diff review; consistency check of references and conflicting terms |
| Client logic | Targeted client tests; typecheck |
| UI / visual | Targeted tests; desktop and mobile layouts; Arabic RTL and English LTR where applicable (screenshots) |
| Server logic | Targeted server tests; typecheck; functional validation of the changed endpoint/service |
| Sensitive (accounting, schema, security) | Targeted tests including negative/tenant/permission cases; isolated temporary database for functional validation; migration run on a fresh database where a migration exists; self-review of the diff |

Rules:

- Use existing CI (`.github/workflows/ci.yml`: typecheck, migrations, tests, build) and the `eqfal-verify` skill. Do not weaken, skip, or disable a test to get green.
- Use isolated temporary databases when a database is needed (`tools/verify/with-temp-postgres.js`; the server and backup suites refuse any database that this runner, or the GitHub-hosted CI job, did not create, whatever its name). Never point validation at shared, Staging, or Production data.
- After a failure, rerun only what failed; rerun the full suite only if more than a fifth fails or it is required.
- Report unavailable checks honestly (for example PostgreSQL tests where no temporary PostgreSQL can be started are "not verified here").
- Self-review the actual diff for scope, security, tenant isolation, permissions, audit behavior, and accounting integrity before delivery.

## 5. Independent Review, Replit, and UAT

These are risk-driven options, not universal stages.

- **Independent review (Codex or human)**: use when the change is sensitive and complex, when self-review leaves doubt, or when the Owner asks. A review result does not replace the Owner's decisions.
- **Replit runtime validation**: use when acceptance depends on behavior only observable on the Owner's runtime (for example migrations against real PostgreSQL). Performed manually by the Owner in Replit Shell.
- **Owner UAT**: use when acceptance criteria require business-level confirmation. Provide a concrete checklist (where to go, what to click, what to enter, expected result, edge cases).

**SHA traceability** whenever runtime validation is performed: `GitHub PR HEAD SHA == SHA validated in Replit`. If it differs or cannot be proven, the validation is not accepted.

## 6. GitHub Delivery

- Dedicated branch, one PR per task; PR body states scope, verification results, and unverified items.
- Verify on GitHub (PR exists, head SHA, files, CI) before reporting delivery.
- Push, PR-creation, or PR-update failure is a handoff failure, not a code failure: do not redo the work; diagnose and retry delivery.
- Merge and deployment belong only to the Owner. CI passing or a clean review is not merge approval.

## 7. Failure and Stop Rules

Recover automatically when the failure is caused by the current task, inside the authorized scope, and crosses no sensitive boundary (fixtures, imports, types, lint, test expectations directly tied to the change).

Stop and report to the Owner when:

- active governance materially conflicts;
- the baseline or repository cannot be verified;
- a sensitive task has no explicit approval;
- continuing requires scope expansion or a new sensitive area;
- SHA traceability is required but cannot be proven;
- the action involves Production, Staging, deployment, credentials, new cost, destructive real-data action, force push/history rewrite, or merge.

## 8. Cost and Context Discipline

- One task at a time.
- Minimum context; no repository-wide scans without a task-specific reason.
- Targeted tests first; broad suites through CI.
- Concise reports; do not repeat history already in `PROJECT_STATE.md` / `SESSION_HANDOFF.md`.
- No new paid service, API, credit, plan, or infrastructure without explicit Owner approval.

## 9. Closeout

After the Owner merges, verify the new `GitHub/main` HEAD and record only independently verified facts in the state files. Do not start the next task automatically.
