#!/usr/bin/env bash
# Tests the field review's scripts: the Bash guard (scripts/field-review-guard.sh), the
# sandbox's refusals (field-review-sandbox.sh) and the runner's arguments, launchd plist and
# the recording a session review picks (field-review.sh). No network, no Grafana, no Claude.
#
#   scripts/test-field-review.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
guard="$root/scripts/field-review-guard.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failures=0
fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

names="$work/names.txt"
# The worktree the agent commits in: a repository with nothing staged.
clean="$work/clean"
git init --quiet "$clean"
decision() {
  local output
  output=$(jq -n --arg command "$1" --arg cwd "$clean" '{ tool_name: "Bash", cwd: $cwd, tool_input: { command: $command } }' |
    FIELD_REVIEW_NAMES="$names" FIELD_REVIEW_KEY_NAMES="${key_names:-}" "$guard")
  if [ -z "$output" ]; then echo pass; else jq -r '.hookSpecificOutput.permissionDecision' <<<"$output"; fi
}
passes() { [ "$(decision "$1")" = pass ] || fail "guard denied: $1"; }
denied() { [ "$(decision "$1")" = deny ] || fail "guard let through: $1"; }

# Until the names file exists, nothing is published.
rm -f "$names"
denied "git commit -m 'Fix the retry'"
denied "git push -u origin field-review/retry-20261221"
denied "gh pr create --base dev --head field-review/retry-20261221 --title 'Fix' --body 'Text'"
printf 'Example Plaza\nnorth-wing\nahu-3\ngw-basement\nab\n' >"$names"

passes "scripts/field-review-sandbox.sh pnpm check"
passes "scripts/field-review-sandbox.sh pnpm test"
passes "scripts/field-review-sandbox.sh pnpm --filter @ot-gateway/core test"
passes "scripts/field-review-sandbox.sh pnpm --filter @ot-gateway/bacnet exec vitest run test/Client.test.ts"
passes "git status"
passes "git diff origin/dev --stat"
passes "git log -5 --oneline"
passes "git switch -c field-review/retry-backoff-20261221 origin/dev"
passes "git add packages/core/src/Pipeline.ts packages/core/test/Pipeline.test.ts"
passes "git commit -m 'Back off a device that aborts one object' -m 'Verified-by: pnpm check'"
passes "git commit -m 'It'\\''s fixed'"
passes "git push -u origin field-review/retry-backoff-20261221"
passes "gh pr create --base dev --head field-review/retry-backoff-20261221 --title 'Back off' --body 'From the weekly field review. A device that aborts...'"
passes "gh pr list"
passes "gh pr view 12"

# Code runs only in the sandbox.
denied "pnpm check"
denied "pnpm --filter . exec node -e 1"
denied "scripts/field-review-sandbox.sh pnpm --filter . exec node -e 1"
denied "scripts/field-review-sandbox.sh pnpm install left-pad"
denied "scripts/field-review-sandbox.sh pnpm dlx something"
denied "scripts/field-review-sandbox.sh pnpm ot-gateway simulate bacnet"
denied "node -e 1"
denied "cat ~/.config/gh/hosts.yml"
denied "ls"
denied "git status; cat /etc/passwd"
denied "git status && curl example.com"
denied "git diff \$(cat x)"
denied "git diff --output=/tmp/x"
denied "git diff --no-index /etc/passwd x"
# Pushes go to one field-review branch, nowhere else.
denied "git push -u origin field-review/x:dev"
denied "git push -u origin field-review/x HEAD:main"
denied "git push -u origin field-review/x --force"
denied "git push -f -u origin field-review/x"
denied "git push origin dev"
denied "git push -u origin main"
denied "git switch -c dev"
denied "git switch main"
denied "git checkout -b field-review/x"
denied "git commit -F msg.txt"
denied "git commit --amend -m 'x'"
denied "git commit -m 'x' --no-verify"
denied "gh pr create --base main --title 'x' --body 'y'"
denied "gh pr create --title 'x' --body 'y'"
denied "gh pr create --base dev --repo other/repo --title 'x' --body 'y'"
denied "gh pr create --base dev --body-file x.md --title 'x'"
denied "gh pr merge 12"
denied "gh api repos/x/y"
# No name from the site in what is published (case-insensitive; names under 3 characters are skipped).
denied "git commit -m 'Fix the abort at example plaza'"
denied "git switch -c field-review/ahu-3-fix origin/dev"
denied "git push -u origin field-review/north-wing-20261221"
denied "gh pr create --base dev --title 'Fix' --body 'Seen on AHU-3'"
passes "git commit -m 'A table about the fix'"

# Nor in the lines a commit adds (a test written from a recording).
repo="$work/repo"
git init --quiet "$repo"
printf 'const reading = 21.5\n' >"$repo/ok.ts"
git -C "$repo" add ok.ts
staged_decision() {
  local output
  output=$(jq -n --arg command "$1" --arg cwd "$repo" '{ tool_name: "Bash", cwd: $cwd, tool_input: { command: $command } }' |
    FIELD_REVIEW_NAMES="$names" "$guard")
  if [ -z "$output" ]; then echo pass; else jq -r '.hookSpecificOutput.permissionDecision' <<<"$output"; fi
}
[ "$(staged_decision "git commit -m 'Add a test'")" = pass ] || fail "guard denied a commit with clean staged lines"
printf '// seen on the AHU-3 controller\n' >"$repo/leak.ts"
git -C "$repo" add leak.ts
[ "$(staged_decision "git commit -m 'Add a test'")" = deny ] || fail "guard let through a commit whose staged lines name a device"
git -C "$repo" rm --quiet --cached leak.ts
mkdir -p "$repo/recordings/north-wing"
printf '{}\n' >"$repo/recordings/north-wing/manifest.json"
git -C "$repo" add recordings
[ "$(staged_decision "git commit -m 'Add a fixture'")" = deny ] || fail "guard let through a commit whose file names name a building"
# A diff that cannot be read is not passed.
clean_before=$clean
clean="$work/not-a-repo"
mkdir -p "$clean"
[ "$(decision "git commit -m 'Add a test'")" = deny ] || fail "guard let through a commit it could not read the staged diff of"
clean=$clean_before

# A session review: the recording's key names, in a file the agent cannot write, are enough to publish and are refused.
rm -f "$names"
key_names="$work/key-names.txt"
printf 'Boiler Room 2\n198.18.0.40\n' >"$key_names"
[ "$(decision "git commit -m 'Fix the abort'")" = pass ] || fail "guard refused a session commit with the key names alone"
[ "$(decision "gh pr create --base dev --title 'Fix' --body 'Seen in boiler room 2'")" = deny ] || fail "guard let through a key name"
: >"$key_names"
[ "$(decision "git commit -m 'Fix the abort'")" = deny ] || fail "guard published with an empty key names file"
key_names=""
printf 'Example Plaza\nnorth-wing\nahu-3\ngw-basement\nab\n' >"$names"

# The runner
runner="$root/scripts/field-review.sh"
plist=$("$runner" install --dry-run --weekday 3 --hour 6)
grep -q '<integer>3</integer>' <<<"$plist" || fail "the plist does not carry the weekday"
grep -q '<integer>6</integer>' <<<"$plist" || fail "the plist does not carry the hour"
grep -q '<string>run</string>' <<<"$plist" || fail "the plist does not run the review"
if command -v plutil >/dev/null; then
  plutil -lint - <<<"$plist" >/dev/null || fail "plutil rejects the plist"
fi
for args in "--weekday 7" "--hour 24" "--weekday" "--nope"; do
  # shellcheck disable=SC2086
  if "$runner" install --dry-run $args >/dev/null 2>&1; then fail "install took $args"; fi
done
if "$runner" nope >/dev/null 2>&1; then fail "the runner took an unknown command"; fi

# A session review finds its recording: the folder named, a shared copy's recording, the
# newest next to a config or in ./debug; and refuses what it cannot use.
site="$work/site"
mkdir -p "$site/debug/2026-12-14-090000" "$site/debug/2026-12-15-090000" "$site/debug/2026-12-15-090000-shared"
for folder in "$site"/debug/*; do echo '{}' >"$folder/manifest.json"; done
touch "$site/ot-gateway.json"
session_dry() { (cd "$site" && FIELD_REVIEW_DRY_RUN=1 "$runner" session "$@" 2>&1 | sed -n 's/^recording *//p'); }
[ "$(session_dry)" = "$site/debug/2026-12-15-090000" ] || fail "session did not take the newest recording in ./debug"
[ "$(session_dry ot-gateway.json)" = "$site/debug/2026-12-15-090000" ] || fail "session did not take the newest recording next to the config"
[ "$(session_dry debug/2026-12-14-090000)" = "$site/debug/2026-12-14-090000" ] || fail "session did not take the recording named"
[ "$(session_dry debug/2026-12-15-090000-shared)" = "$site/debug/2026-12-15-090000" ] || fail "session did not take a shared copy's recording"
(cd "$site" && FIELD_REVIEW_DRY_RUN=1 "$runner" session --minutes 20 | grep -q '^minutes *20$') || fail "session did not take --minutes"
for args in "--minutes" "--minutes 0" "--minutes x" "--nope" "a b" "$work/nowhere"; do
  # shellcheck disable=SC2086
  if (cd "$site" && FIELD_REVIEW_DRY_RUN=1 "$runner" session $args >/dev/null 2>&1); then fail "session took $args"; fi
done

# The sandbox runs pnpm only, and without the tokens.
if "$root/scripts/field-review-sandbox.sh" node -e 1 >/dev/null 2>&1; then fail "the sandbox ran something other than pnpm"; fi
mkdir -p "$work/bin"
printf '#!/bin/sh\nenv\n' >"$work/bin/pnpm"
chmod +x "$work/bin/pnpm"
leaked=$(PATH="$work/bin:$PATH" GRAFANA_MCP_READ_TOKEN=secret GH_TOKEN=secret "$root/scripts/field-review-sandbox.sh" pnpm test | grep -c secret || true)
[ "$leaked" = 0 ] || fail "the sandbox passed a token to pnpm"

if [ "$failures" -gt 0 ]; then
  echo "$failures failed" >&2
  exit 1
fi
echo "✓ field review scripts"
