#!/usr/bin/env bash
# Posts what an unattended agent reported with routine-problem.sh as one comment on the
# open issue labelled `routine-problems`, which it opens when there is none, so reports
# from every run and routine land in one place a person reads. Nothing to post, nothing
# done. Needs GH_TOKEN with issues: write and GITHUB_REPOSITORY. Refuses a file holding
# the value of a credential in its environment (the workflow passes the job's secrets),
# and breaks every @mention so a report notifies nobody.
#
#   routine-problems-post.sh <routine> <file> <run url>
set -euo pipefail

routine=$1 file=$2 run_url=$3
readonly label="routine-problems"
readonly private_vars="CLAUDE_CODE_OAUTH_TOKEN GRAFANA_MCP_READ_TOKEN GRAFANA_MCP_URL GH_TOKEN"
[ -s "$file" ] || exit 0
repo=${GITHUB_REPOSITORY:?}
for name in $private_vars; do
  value=${!name:-}
  if [ -n "$value" ] && grep -qF -- "$value" "$file"; then
    echo "::error::The problem reports hold the value of $name; they are not posted."
    exit 1
  fi
done

count=$(grep -c '^- ' "$file" || true)
body=$(printf 'The %s run %s reported %s problem(s) with its task or environment:\n\n%s\n' \
  "$routine" "$run_url" "$count" "$(sed 's/@/@\xe2\x80\x8b/g' "$file")")

number=$(gh api "repos/$repo/issues?labels=$label&state=open&per_page=1" -q '.[0].number // empty')
if [ -z "$number" ]; then
  gh api "repos/$repo/labels" -f name="$label" -f color=d4c5f9 \
    -f description="Unattended agents report a broken task or environment" >/dev/null 2>&1 || true
  number=$(gh api "repos/$repo/issues" -f title="Problems the unattended agents reported" \
    -f body="The health, deps and triage agents report here what got in their way: a missing file, a command that failed without saying why, a denied command the prompt asks for, a prompt that contradicts the repository (.github/scripts/routine-problem.sh). Fix the cause, then close this issue; the next report opens a new one." \
    -f "labels[]=$label" -q '.number')
  # Another routine may have opened one at the same moment: keep the oldest, close ours.
  oldest=$(gh api "repos/$repo/issues?labels=$label&state=open&sort=created&direction=asc&per_page=1" -q '.[0].number')
  if [ -n "$oldest" ] && [ "$oldest" != "$number" ]; then
    gh api -X PATCH "repos/$repo/issues/$number" -f state=closed -f state_reason=not_planned >/dev/null
    number=$oldest
  fi
fi
gh api "repos/$repo/issues/$number/comments" -f body="$body" >/dev/null
echo "::warning::The $routine agent reported $count problem(s): #$number"
