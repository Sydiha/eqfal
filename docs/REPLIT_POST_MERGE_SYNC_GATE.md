# EQFAL — Post-Merge Replit Sync (Risk-Based)

## Status

This is an active EQFAL operating rule approved by the Project Owner on 2026-09-16.

It is subordinate to `AGENTS.md` (EQFAL-GOVERNANCE-001). It applies when a merged change is runtime- or migration-relevant, or when the Owner asks for Replit validation; it is not a universal stage for every task. Sync is performed manually by the Owner in Replit Shell.

## Permanent Rule

When a merged change is runtime- or migration-relevant (or the Owner requests it), synchronize `GitHub/main` to Replit and verify before declaring that phase/task operationally closed. Documentation, governance, or test-only changes do not require it. A new task is not blocked by an unsynchronized Replit unless it depends on runtime validation.

The required closeout chain is:

`OWNER MERGE DECISION → MERGE TO GITHUB/MAIN → REPLIT POST-MERGE SYNC → RUNTIME/HEALTH VERIFICATION → TASK/PHASE CLOSEOUT → NEXT TASK`

## Required Evidence

Before closing the task/phase, EQFAL must verify and report:

1. the current authoritative `GitHub/main` SHA after merge;
2. Replit local `main` SHA;
3. Replit `origin/main` SHA;
4. proof that the Replit local `main` and `origin/main` match the authoritative `GitHub/main` SHA;
5. clean/expected Git state with no unresolved divergence affecting the synchronized state;
6. basic runtime validation appropriate to the change, at minimum the frontend Preview and backend/API health when those services are expected to run.

If a migration or runtime-relevant change requires an additional safe validation step, perform that validation before closeout under the normal governance constraints.

## Failure Rule

If Replit cannot be synchronized to the merged `GitHub/main` SHA, or runtime verification fails:

- **do not close the phase/task as runtime-verified**;
- **do not rely on runtime validation for dependent tasks**;
- diagnose the synchronization/runtime issue as a bounded tooling/validation problem;
- do not change Product scope merely to force synchronization;
- do not use Replit as the Source of Truth or as a substitute for GitHub history.

## Boundaries

- `GitHub/main` remains the Source of Truth.
- Replit remains Runtime / Practical Validation only.
- This rule does not authorize Production publishing.
- This rule does not authorize Replit Agent coding.
- This rule does not bypass Owner approval for sensitive changes, CI, or the Owner's exclusive merge decision.
- Synchronization should transport the already merged authoritative state only; it must not introduce independent Product changes.

## Operational Note

Pre-merge Replit same-SHA validation (`AGENTS.md` §5) applies when relevant to risk and acceptance. This document describes the post-merge synchronization and runtime verification to use in those cases.
