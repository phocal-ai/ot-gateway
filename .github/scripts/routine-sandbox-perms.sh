#!/usr/bin/env bash
# Sets the checkout's permissions for a routine's sandbox (.github/actions/routine-agent,
# step "Sandbox"). The checkout becomes writable for the sandbox user, except .git,
# .github and .claude: they hold git's state and the scripts and settings the runner
# user executes, so only the runner user may change them; so are CLAUDE.md and AGENTS.md,
# which Claude Code reads as instructions. The workspace root gets the
# sticky bit: it stays writable for the sandbox user (node_modules, caches), but only the
# owner of an entry in it may rename or delete that entry, so the sandbox user cannot move
# .git, .github or .claude aside and put its own in their place.
#
#   routine-sandbox-perms.sh <workspace>
#
# scripts/test-routines.sh tests it.
set -euo pipefail

workspace=${1:?usage: routine-sandbox-perms.sh <workspace>}

chmod -R a+rwX "$workspace"
chmod +t "$workspace"
for dir in .git .github .claude; do
  if [ -d "$workspace/$dir" ]; then
    chmod -R go-w "$workspace/$dir"
  fi
done
for file in CLAUDE.md AGENTS.md; do
  if [ -f "$workspace/$file" ]; then chmod go-w "$workspace/$file"; fi
done
