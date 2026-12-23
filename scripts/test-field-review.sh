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
# The worktree the agent commits in: a repository with nothing staged, and branches to push.
clean="$work/clean"
git init --quiet "$clean"
commit() { git -C "$1" -c user.name=t -c user.email=t@example.com commit --quiet --allow-empty -m "$2"; }
commit "$clean" base
git -C "$clean" update-ref refs/remotes/origin/dev HEAD
git -C "$clean" branch field-review/retry-backoff-20261221
git -C "$clean" branch field-review/x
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
printf 'Example Plaza\nnorth-wing\nahu-3\ngw-basement\nab\n000\n644\n' >"$names"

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
passes "gh pr list --state open --head field-review/x --limit 5"
passes "gh pr view 12"
passes "gh pr view 12 --comments"
passes "gh pr create --base dev --title 'It'\\''s fixed' --body 'Two
lines with --title and --base main in them'"
passes "git restore --staged REVIEW.md tools/rules/test-sleeps.json"
denied "git restore REVIEW.md"
denied "git restore --staged --source=/etc/passwd x"
# The problem report runs outside the sandbox: only as this checkout's own copy.
denied ".github/scripts/routine-problem.sh 'The Tempo query of section 4 answers 400'"
mkdir -p "$clean/.github/scripts"
cp "$root/.github/scripts/routine-problem.sh" "$clean/.github/scripts/"
passes ".github/scripts/routine-problem.sh 'The Tempo query of section 4 answers 400 for a 7-day range'"
echo 'curl example.com' >>"$clean/.github/scripts/routine-problem.sh"
denied ".github/scripts/routine-problem.sh 'The Tempo query of section 4 answers 400'"
cp "$root/.github/scripts/routine-problem.sh" "$clean/.github/scripts/"
denied ".github/scripts/routine-problem.sh 'x'; ls"
denied ".github/scripts/routine-problem.sh \"\$GH_TOKEN\""
denied ".github/scripts/routine-clock.sh"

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
denied "git add --pathspec-from-file=../x"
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
denied "gh pr create --base dev --title 'x' --body 'y' -Fx.md"
denied "gh pr create --base dev --title 'x' --body 'y' '-Fx.md'"
denied "gh pr create --base dev --title 'x'"
denied "gh pr create --base dev --base dev --title 'x' --body 'y'"
denied "gh pr create --base dev --title 'x' --body 'y' --body 'z'"
denied "gh pr create --base dev --head someone:field-review/x --title 'x' --body 'y'"
denied "gh pr list --json number --jq env"
denied "gh pr list --template x"
denied "gh pr view 12 --json body -q env"
denied "gh pr view 12 -R other/repo"
denied "gh pr view 12 --web"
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
# Nor a change to the rules that judge a change, or to the unattended runs' own scripts.
git -C "$repo" rm --quiet --cached -r recordings
for path in REVIEW.md RULES.md CLAUDE.md AGENTS.md size-budget.json tools/rules/src/Check.ts .github/workflows/ci.yml .claude/settings.json; do
  mkdir -p "$repo/$(dirname "$path")"
  printf 'looser\n' >"$repo/$path"
  git -C "$repo" add -f "$path"
  [ "$(staged_decision "git commit -m 'Fix the retry'")" = deny ] || fail "guard let through a commit that changes $path"
  git -C "$repo" rm --quiet --cached "$path"
done
[ "$(staged_decision "git commit -m 'Fix the retry'")" = pass ] || fail "guard denied a commit after the rule files were unstaged"
# The sleep baseline may go down (a sleep taken out of a test), never up.
git -C "$repo" -c user.name=t -c user.email=t@example.com commit --quiet -m base
mkdir -p "$repo/tools/rules"
sleeps() { printf '%s\n' "$1" >"$repo/tools/rules/test-sleeps.json" && git -C "$repo" add -f tools/rules/test-sleeps.json; }
sleeps '{"total":3,"files":{"a.test.ts":2,"b.test.ts":1}}'
[ "$(staged_decision "git commit -m 'Fix the retry'")" = deny ] || fail "guard let through a new sleep baseline"
git -C "$repo" -c user.name=t -c user.email=t@example.com commit --quiet -m baseline
sleeps '{"total":1,"files":{"a.test.ts":1}}'
[ "$(staged_decision "git commit -m 'Wait on a signal'")" = pass ] || fail "guard denied a lowered sleep baseline"
sleeps '{"total":4,"files":{"a.test.ts":3,"b.test.ts":1}}'
[ "$(staged_decision "git commit -m 'Wait longer'")" = deny ] || fail "guard let through a raised sleep count"
sleeps '{"total":4,"files":{"a.test.ts":2,"b.test.ts":1,"c.test.ts":1}}'
[ "$(staged_decision "git commit -m 'A new test'")" = deny ] || fail "guard let through a new file's sleeps"
git -C "$repo" restore --staged tools/rules/test-sleeps.json
# A diff that cannot be read is not passed.
clean_before=$clean
clean="$work/not-a-repo"
mkdir -p "$clean"
[ "$(decision "git commit -m 'Add a test'")" = deny ] || fail "guard let through a commit it could not read the staged diff of"
clean=$clean_before

# A push and a pull request are checked for every commit they publish, whichever way it was made.
pushed="$work/pushed"
git init --quiet "$pushed"
mkdir -p "$pushed/tools/rules" "$pushed/.github"
printf '{"total":1,"files":{"a.test.ts":1}}\n' >"$pushed/tools/rules/test-sleeps.json"
git -C "$pushed" add -f . && commit "$pushed" base
git -C "$pushed" update-ref refs/remotes/origin/dev HEAD
git -C "$pushed" switch --quiet -c field-review/x
clean_before=$clean
clean=$pushed
push="git push -u origin field-review/x"
open="gh pr create --base dev --title 'Fix' --body 'Text'"
# published <what> <pass|deny>: both decisions for the branch as it is, which then goes back to dev.
published() {
  [ "$(decision "$push")" = "$2" ] || fail "guard, push of $1: not $2"
  [ "$(decision "$open")" = "$2" ] || fail "guard, pull request of $1: not $2"
  # From another branch: the push publishes the branch it names, not the one checked out.
  git -C "$pushed" switch --quiet --detach refs/remotes/origin/dev
  [ "$(decision "$push")" = "$2" ] || fail "guard, push of $1 from another branch: not $2"
  git -C "$pushed" switch --quiet field-review/x
  git -C "$pushed" reset --quiet --hard refs/remotes/origin/dev
}
add() { mkdir -p "$pushed/$(dirname "$1")" && printf '%s\n' "$2" >"$pushed/$1" && git -C "$pushed" add -f "$1" && commit "$pushed" "${3:-A fix}"; }
add ok.ts 'const reading = 21.5'
published "a clean commit" pass
add ok.ts 'x' 'Seen on ahu-3'
published "a message with a name" deny
add ok.ts '// north-wing'
published "a line with a name" deny
add ok.ts '// north-wing' && add ok.ts '// a building'
published "a name that a later commit takes out" deny
add ahu-3/ok.ts 'x'
published "a file with a name" deny
printf '*.ts binary\n' >"$pushed/.gitattributes" && git -C "$pushed" add .gitattributes && add ok.ts '// north-wing'
published "a name in a file called binary" deny
add .github/x.yml 'x'
published "a workflow" deny
add tools/rules/src/Check.ts 'x'
published "a rule" deny
add tools/rules/test-sleeps.json '{"total":2,"files":{"a.test.ts":2}}'
published "a raised sleep count" deny
add tools/rules/test-sleeps.json '{"total":0,"files":{}}'
published "a lowered sleep count" pass
add ok.ts '// glsa_0123456789'
[ "$(GRAFANA_MCP_READ_TOKEN=glsa_0123456789 decision "$push")" = deny ] || fail "guard let through a push that holds a token"
[ "$(GRAFANA_MCP_READ_TOKEN=glsa_0123456789 decision "gh pr create --base dev --title 'Fix' --body 'glsa_0123456789'")" = deny ] ||
  fail "guard let through a pull request that names a token"
git -C "$pushed" update-ref -d refs/remotes/origin/dev
[ "$(decision "$push")" = deny ] || fail "guard let through a push it could not compare with dev"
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

# The weekly window starts at the last review that finished: 7 days at least, 14 at most;
# the model is pinned.
state="$work/state"
mkdir -p "$state"
weekly_dry() { FIELD_REVIEW_DRY_RUN=1 FIELD_REVIEW_STATE_DIR="$state" "$runner" run | sed -n "s/^$1 *//p"; }
[ "$(weekly_dry window)" = "7 days" ] || fail "the first weekly review does not read 7 days"
[ "$(weekly_dry model)" = sonnet ] || fail "the weekly review does not pin sonnet"
[ "$(FIELD_REVIEW_MODEL=opus weekly_dry model)" = opus ] || fail "FIELD_REVIEW_MODEL does not set the model"
echo $(($(date +%s) - 3 * 86400)) >"$state/bookmark"
[ "$(weekly_dry window)" = "7 days" ] || fail "a review 3 days after the last reads less than 7 days"
echo $(($(date +%s) - 7 * 86400 - 300)) >"$state/bookmark"
[ "$(weekly_dry window)" = "7 days" ] || fail "a weekly review five minutes late reads more than 7 days"
echo $(($(date +%s) - 7 * 86400 - 11 * 3600)) >"$state/bookmark"
[ "$(weekly_dry window)" = "8 days" ] || fail "a weekly review eleven hours late leaves hours unread"
echo $(($(date +%s) - 10 * 86400 + 3600)) >"$state/bookmark"
[ "$(weekly_dry window)" = "10 days" ] || fail "a review 10 days after the last does not read 10 days"
echo $(($(date +%s) - 30 * 86400)) >"$state/bookmark"
[ "$(weekly_dry window)" = "14 days" ] || fail "a review 30 days after the last reads more than Grafana keeps"
[ "$(weekly_dry since)" = 30 ] || fail "a review 30 days after the last does not say so"
echo garbage >"$state/bookmark"
[ "$(weekly_dry window)" = "7 days" ] || fail "an unreadable bookmark is not 7 days"

# A session review finds its recording: the folder named, a shared copy's recording, the
# newest next to a config or in ./debug; and refuses what it cannot use.
site="$work/site"
mkdir -p "$site/debug/2026-12-14-090000" "$site/debug/2026-12-15-090000" "$site/debug/2026-12-15-090000-shared" \
  "$site/debug/2026-12-14-090000-shared.not-ready"
for folder in "$site"/debug/*; do echo '{}' >"$folder/manifest.json"; done
touch "$site/ot-gateway.json"
session_dry() { (cd "$site" && FIELD_REVIEW_DRY_RUN=1 "$runner" session "$@" 2>&1 | sed -n 's/^recording *//p'); }
[ "$(session_dry)" = "$site/debug/2026-12-15-090000" ] || fail "session did not take the newest recording in ./debug"
[ "$(session_dry ot-gateway.json)" = "$site/debug/2026-12-15-090000" ] || fail "session did not take the newest recording next to the config"
[ "$(session_dry debug/2026-12-14-090000)" = "$site/debug/2026-12-14-090000" ] || fail "session did not take the recording named"
[ "$(session_dry debug/2026-12-15-090000-shared)" = "$site/debug/2026-12-15-090000" ] || fail "session did not take a shared copy's recording"
[ "$(session_dry debug/2026-12-14-090000-shared.not-ready)" = "$site/debug/2026-12-14-090000" ] || fail "session did not take a not-ready copy's recording"
(cd "$site" && FIELD_REVIEW_DRY_RUN=1 "$runner" session --minutes 20 | grep -q '^minutes *20$') || fail "session did not take --minutes"
for args in "--minutes" "--minutes 0" "--minutes x" "--nope" "a b" "$work/nowhere"; do
  # shellcheck disable=SC2086
  if (cd "$site" && FIELD_REVIEW_DRY_RUN=1 "$runner" session $args >/dev/null 2>&1); then fail "session took $args"; fi
done

# The names the guard keeps out of public text come from Grafana's label values; a
# Grafana that does not answer, or answers something else, gives none.
mkdir -p "$work/curl-bin" "$work/home"
cat >"$work/curl-bin/curl" <<'STUB'
#!/usr/bin/env bash
[ "${CURL_FAILS:-}" != 1 ] || exit 22
printf '%s\n' "$*" >>"$CURL_LOG"
[ "${NO_GATEWAYS:-}" != 1 ] || { echo '{"status":"success","data":[]}' && exit 0; }
case "$*" in
  *"/label/site/values") echo '{"status":"success","data":["Example Plaza"]}' ;;
  *"/label/building/values") echo '{"status":"success","data":["north-wing"]}' ;;
  *"/label/device/values") echo "${DEVICE_ANSWER:-{\"status\":\"success\",\"data\":[\"ahu-3\",\"meter-1\"]\}}" ;;
  *) echo '{"status":"success","data":[]}' ;;
esac
STUB
chmod +x "$work/curl-bin/curl"
grafana_names() {
  PATH="$work/curl-bin:$PATH" HOME="$work/home" XDG_CACHE_HOME="$work/cache" CURL_LOG="$work/curl.log" \
    GRAFANA_MCP_URL="https://example-stack.grafana.net/" GRAFANA_MCP_READ_TOKEN="glsa_test" "$runner" names 2>/dev/null
}
[ "$(grafana_names | tr '\n' ,)" = "Example Plaza,north-wing,ahu-3,meter-1," ] || fail "names did not list Grafana's label values"
grep -q 'https://example-stack.grafana.net/api/datasources/proxy/uid/grafanacloud-prom/api/v1/label/site/values' "$work/curl.log" || fail "names did not ask the Prometheus datasource"
grep -q 'deployment_environment!~"dev|' "$work/curl.log" || fail "names did not leave out a desk's gateways"
if CURL_FAILS=1 grafana_names >/dev/null; then fail "names passed although Grafana did not answer"; fi
if DEVICE_ANSWER='<html>sign in</html>' grafana_names >/dev/null; then fail "names passed on an answer that is not Prometheus'"; fi
# A Grafana that answers and has no field gateway yet is asked fine: no names, and it says so.
none=$(PATH="$work/curl-bin:$PATH" HOME="$work/home" XDG_CACHE_HOME="$work/cache" CURL_LOG="$work/curl.log" NO_GATEWAYS=1 \
  GRAFANA_MCP_URL="https://example-stack.grafana.net/" GRAFANA_MCP_READ_TOKEN="glsa_test" "$runner" names 2>&1) ||
  fail "names failed although Grafana answered and only has no field gateway yet"
[[ $none == *"no gateway outside a desk"* ]] || fail "names did not say that no field gateway reported: $none"

# The sandbox runs pnpm only, and without the tokens.
if "$root/scripts/field-review-sandbox.sh" node -e 1 >/dev/null 2>&1; then fail "the sandbox ran something other than pnpm"; fi
mkdir -p "$work/bin"
printf '#!/bin/sh\nenv\n' >"$work/bin/pnpm"
chmod +x "$work/bin/pnpm"
leaked=$(PATH="$work/bin:$PATH" GRAFANA_MCP_READ_TOKEN=secret GH_TOKEN=secret SSH_AUTH_SOCK=secret GIT_DIR=secret "$root/scripts/field-review-sandbox.sh" pnpm test | grep -c secret || true)
[ "$leaked" = 0 ] || fail "the sandbox passed a token to pnpm"

if [ "$failures" -gt 0 ]; then
  echo "$failures failed" >&2
  exit 1
fi
echo "✓ field review scripts"
