#!/usr/bin/env bash
# PostToolUse hook for the unattended agents (health.yml, the routine-agent action): after
# each tool call, the time used so far against the run's limit, so the agent can pace its
# work. ROUTINE_STARTED (Unix seconds) and ROUTINE_MINUTES come from the step that starts
# Claude Code, which also stops it at that limit (`timeout`). Prints nothing without them.
set -euo pipefail

cat >/dev/null
started=${ROUTINE_STARTED:-}
minutes=${ROUTINE_MINUTES:-}
[[ $started =~ ^[0-9]+$ && $minutes =~ ^[0-9]+$ ]] || exit 0
used=$((($(date +%s) - started) / 60))
jq -n --arg text "Time: $used of $minutes minutes used." \
  '{ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: $text } }'
