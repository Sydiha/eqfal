#!/usr/bin/env bash
# Fast, read-only session banner. No installs, no network.
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
echo "EQFAL: branch $(git branch --show-current 2>/dev/null) @ $(git rev-parse --short HEAD 2>/dev/null)"
echo "Read PROJECT_STATE.md + SESSION_HANDOFF.md (skill: eqfal-context-sync); continue from 'Next Exact Step'."
[ -d node_modules ] || echo "node_modules absent: run 'npm ci' only if tests/build are needed."
exit 0
