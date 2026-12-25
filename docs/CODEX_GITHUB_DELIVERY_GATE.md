# EQFAL — Codex Repository Access & GitHub Delivery Gates

Status: Active project guidance, subordinate to `AGENTS.md`. Updated by EQFAL-GOVERNANCE-001: Codex is an optional reviewer or an Owner-assigned engine, never a mandatory stage; this file adds no approval gates.

This document separates two concerns that must not be confused:

1. **Repository Access / Execution Preflight** — a basic sanity check before any engine (Claude Code or Codex) edits code; no separate approval stage.
2. **GitHub Delivery / PR Handoff** — occurs after Coding and is not a condition for Coding success.

This file is subordinate to `AGENTS.md`, `docs/WORKFLOW_GOVERNANCE.md`, and `DEVELOPMENT_WORKFLOW.md`.

If a material conflict exists with higher-priority active governance: STOP and report it to the Project Owner.

## 1. Repository Access / Execution Preflight

Before an engine (Claude Code or Codex Cloud) performs Product Coding, establish with evidence:

1. repository is exactly `Sydiha/eqfal`;
2. requested base/branch is correct;
3. approved baseline `HEAD SHA` is correct and recorded;
4. expected repository files can be read;
5. the required execution/test environment is usable for the task's basic validation.

A UI saying “connected” is not enough if repository identity or baseline cannot be verified.

If this preflight fails:

**STOP. Do not start Product Coding. Do not consume Codex Credit in random implementation retries.**

The availability of Create PR / Update PR is intentionally **not** part of this preflight.

## 2. Codex Cloud Role

Codex Cloud is a bounded Coding Engine only.

It may be used when the Owner assigns a task to it or when an independent review is justified by risk. Sensitive tasks (`AGENTS.md` §4) still need Owner approval of a concise plan first; low-risk tasks do not.

No autonomous task selection, unattended multi-agent workflow, or automatic merge is permitted.

## 3. Required Coding Task Contract

The Codex task must include at least:
- goal;
- approved baseline/SHA;
- expected files or scope;
- constraints;
- what must not be changed;
- required tests;
- acceptance criteria / success definition.

Codex must not expand scope or add unrelated refactors/dependency upgrades.

## 4. Codex Credit Conservation

Codex Credit is a project resource that must be conserved.

Rules:
- EQFAL performs diagnosis, inspection, planning, and task decomposition itself where reasonably possible;
- no unnecessary Codex exploration;
- no ambiguous Coding prompt;
- prefer one complete run where safe;
- do not rerun Coding because push, Create PR, Update PR, or other handoff failed;
- do not resend the same prompt before diagnosing the failure cause;
- a bounded correction inside the already authorized scope and risk boundary does not need new approval; diagnose the failure first and avoid blind retry loops;
- no unrelated refactor or side improvement;
- if multiple Codex rounds or materially high Credit use is reasonably expected, inform the Owner before Codex execution;
- no paid Credit/capacity increase without explicit Owner Approval.

## 5. GitHub Delivery / PR Handoff

After Coding, the preferred delivery path is:

`Codex result/commit → GitHub branch/commit → PR → CI`

Successful Coding does **not** depend on Codex itself successfully creating or updating a PR.

If the engine implemented the change successfully but push / Create PR / Update PR fails:

1. do not rerun the Coding task;
2. do not recreate valid work merely to repair handoff;
3. identify whether an implementation commit/result exists and whether any part is already durable on GitHub;
4. diagnose the handoff failure separately from code correctness;
5. preserve valid durable state;
6. use the lowest-cost compliant GitHub handoff path; manual handoff does not require new Owner Approval when it only transports the same already-authorized implementation without changing code or scope, such as creating a branch, pushing the approved commit/result, creating a PR, updating the same PR with the same approved implementation, or adding non-implementation PR metadata;
7. if handoff requires code/implementation changes, a new Codex run, scope change, dependency addition, or behavior change, obtain Owner approval first if it crosses a sensitive boundary;
8. report to the Owner when Owner action or a material decision is otherwise needed.

Never state that a branch, commit, PR, or PR update exists until GitHub is independently verified.

## 6. GitHub Source-of-Truth Rule

`GitHub/main` is the Source of Truth for merged code and durable repository state.

GitHub PRs/branches/commits are delivery evidence only when independently readable from GitHub.

Session-local Codex state is not durable GitHub evidence.

## 7. SHA Delivery Chain

For practical validation, keep a clear chain where applicable:

`identifiable Codex result/commit → GitHub PR HEAD SHA → Replit validated SHA`

Whenever Replit runtime validation is performed, prove:

`GitHub PR HEAD SHA == Replit validated SHA`

If SHAs differ or cannot be proven: do not accept the runtime validation.

## 8. Replit Boundary

Replit is Runtime / Practical Validation only.

It is not:
- Source of Truth;
- Product coding environment for an independent version;
- GitHub branch/PR rescue path;
- alternate durable delivery mechanism.

## 9. Delivery Acceptance

A task is not accepted merely because Codex reports success.

Acceptance evidence includes, as applicable:
- actual implementation result/diff;
- approved scope compliance;
- GitHub branch/PR state if handoff has occurred;
- exact PR HEAD SHA;
- appropriate tests/CI on the intended SHA;
- Replit same-SHA validation, when relevant to risk and acceptance;
- Owner UAT, when relevant to acceptance;
- explicit Owner merge decision before merge (always).
