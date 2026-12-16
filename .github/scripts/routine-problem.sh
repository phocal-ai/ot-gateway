#!/usr/bin/env bash
# The unattended agents' way to report a broken task or environment (health.yml, deps.yml,
# triage.yml): a file the prompt names is missing, a command fails without saying why, a
# guard denies a command the prompt asks for, the prompt contradicts the repository.
#
#   routine-problem.sh <what is broken, in one or two sentences>
#
# Appends the text to $ROUTINE_PROBLEMS, which the workflow posts after the run as a
# comment on the open `routine-problems` issue (routine-problems-post.sh). At most 10
# reports of 1,000 characters a run. Text holding the value of a credential from the
# job's environment is refused; values are compared, never printed. The answer is the
# same every time, since nobody reads it during the run. scripts/test-routines.sh tests it.
set -euo pipefail

readonly max_reports=10 max_chars=1000
readonly private_vars="CLAUDE_CODE_OAUTH_TOKEN GRAFANA_MCP_READ_TOKEN GRAFANA_MCP_URL GH_TOKEN"

refuse() {
  echo "routine-problem: $*" >&2
  exit 2
}

file=${ROUTINE_PROBLEMS:-}
[ -n "$file" ] || refuse "ROUTINE_PROBLEMS is not set; the workflow sets it."
text="$*"
[ -n "${text//[[:space:]]/}" ] || refuse "Say what is broken: routine-problem.sh 'text'."
[ "${#text}" -le "$max_chars" ] || refuse "Keep a report under $max_chars characters."
for name in $private_vars; do
  value=${!name:-}
  if [ -n "$value" ] && [[ $text == *"$value"* ]]; then
    refuse "The text holds the value of $name; leave secrets out, nothing was recorded."
  fi
done
# The Health run knows its sites' names (health-gh.sh); these reports are posted in public.
if [ -n "${RUNNER_TEMP:-}" ] && [ -f "$RUNNER_TEMP/health-gh-names" ]; then
  printf '%s' "$text" >"$RUNNER_TEMP/problem-text"
  "$(dirname "$0")/health-gh.sh" names-check "$RUNNER_TEMP/problem-text" ||
    refuse "The text names a site, building or device; say it without the name, nothing was recorded."
fi
count=0
[ -f "$file" ] && count=$(grep -c '^- ' "$file" || true)
[ "$count" -lt "$max_reports" ] || refuse "This run has $max_reports reports already; put the rest in your final report."

# One line per report, so the post can count them.
text=${text//$'\r'/ }
printf -- '- %s\n' "${text//$'\n'/ }" >>"$file"
echo "Recorded. A person reads these reports after the run; nobody answers during it. Carry on with the task if you can."
