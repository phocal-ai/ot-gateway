#!/usr/bin/env bash
# The weekly field review (.claude/skills/field-review/SKILL.md) on a Mac: Claude Code
# reads a week of the sites' telemetry through the read-only Grafana MCP, writes a
# private report to plans/field-review/ in this checkout and opens up to two pull
# requests against dev. It never merges and never touches a site.
#
#   scripts/field-review.sh install [--weekday 1] [--hour 7] [--dry-run]
#                                      a launchd agent that runs it every week (Monday 07:00
#                                      by default; a run missed while the Mac slept comes on wake)
#   scripts/field-review.sh run        one review now, in a fresh worktree of origin/dev
#   scripts/field-review.sh session [<recording>|<config>] [--minutes 45]
#                                      right after a field-test session: the run --debug recording
#                                      (the newest next to ./ot-gateway.json, or next to the config
#                                      named) and that session's telemetry, if the gateway sent any
#   scripts/field-review.sh status     the agent, the last run and the newest report
#   scripts/field-review.sh names      the site, building, device and gateway names Grafana lists
#                                      for the last 7 days: what the guard keeps out of public text
#   scripts/field-review.sh uninstall  remove the agent
#
# Needs: claude (signed in), gh (signed in), git, pnpm, Node, and the Grafana MCP binary
# and token of observability/README.md ("Querying from Claude"): GRAFANA_MCP_URL and
# GRAFANA_MCP_READ_TOKEN in ~/.config/grafana-mcp/env or the environment. A session review
# runs without them on the recording alone, and says so.
#
# The agent runs as FIELD_REVIEW_MODEL (sonnet unless set), is told its time limit and sees
# the minutes used after each tool call, and reports a broken task or environment with
# .github/scripts/routine-problem.sh into a problems file next to the report. The weekly
# window starts at the last review that finished (a bookmark outside the agent's reach),
# 7 days at least and 14 at most, which is what Grafana keeps.
set -euo pipefail

label=dev.ot-gateway.field-review
root=$(cd "$(dirname "$0")/.." && pwd)
plist="$HOME/Library/LaunchAgents/$label.plist"
log_dir="$HOME/Library/Logs"
[ "$(uname)" = Darwin ] || log_dir="${XDG_STATE_HOME:-$HOME/.local/state}"
log="$log_dir/ot-gateway-field-review.log"
reports="$root/plans/field-review"
# A fixed folder, so a run by hand and the scheduled one share the lock (launchd's TMPDIR can differ).
work_dir="$HOME/Library/Caches/ot-gateway-field-review"
[ "$(uname)" = Darwin ] || work_dir="${XDG_CACHE_HOME:-$HOME/.cache}/ot-gateway-field-review"
# What a run leaves for the next one, where no cache cleaner and no agent reaches it.
state_dir="$HOME/Library/Application Support/ot-gateway-field-review"
[ "$(uname)" = Darwin ] || state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/ot-gateway-field-review"
state_dir=${FIELD_REVIEW_STATE_DIR:-$state_dir}
model=${FIELD_REVIEW_MODEL:-sonnet}

die() {
  echo "field-review: $1" >&2
  if [ "${running:-false}" = true ] && [ "${notified:-false}" = false ]; then
    notified=true
    notify "$1"
  fi
  exit 1
}

xml_escape() {
  local s=$1
  s=${s//&/'&amp;'}
  s=${s//</'&lt;'}
  s=${s//>/'&gt;'}
  printf '%s' "$s"
}

plist_text() {
  local weekday=$1 hour=$2
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml_escape "$root/scripts/field-review.sh")</string>
    <string>run</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Weekday</key>
    <integer>$weekday</integer>
    <key>Hour</key>
    <integer>$hour</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$PATH")</string>
  </dict>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$log")</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
EOF
}

install() {
  local weekday=1 hour=7 dry_run=false
  while [ $# -gt 0 ]; do
    case $1 in
      --weekday | --hour)
        [ $# -ge 2 ] || die "$1 needs a value"
        if [ "$1" = --weekday ]; then weekday=$2; else hour=$2; fi
        shift 2
        ;;
      --dry-run) dry_run=true && shift ;;
      *) die "install takes --weekday <0-6, 0 is Sunday>, --hour <0-23> and --dry-run, not $1" ;;
    esac
  done
  [[ $weekday =~ ^[0-6]$ ]] || die "--weekday is 0 to 6 (0 is Sunday), not $weekday"
  [[ $hour =~ ^([0-9]|1[0-9]|2[0-3])$ ]] || die "--hour is 0 to 23, not $hour"
  if $dry_run; then
    plist_text "$weekday" "$hour"
    return
  fi
  [ "$(uname)" = Darwin ] || die "install sets up a launchd agent, so it runs on a Mac; elsewhere, run 'scripts/field-review.sh run' from cron"
  preflight
  "$root/scripts/field-review-sandbox.sh" --self-test || die "the sandbox for the review's commands does not hold on this Mac; the review is not installed"
  mkdir -p "$(dirname "$plist")" "$log_dir"
  plist_text "$weekday" "$hour" >"$plist"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  local days=(Sunday Monday Tuesday Wednesday Thursday Friday Saturday)
  echo "✓ The field review runs every ${days[$weekday]} at $(printf %02d "$hour"):00 from $root."
  echo "  Reports: $reports"
  echo "  Log: $log"
  echo "  Next: scripts/field-review.sh run (one now), status, uninstall"
}

uninstall() {
  [ "$(uname)" = Darwin ] || die "uninstall removes the launchd agent of a Mac"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  rm -f "$plist"
  echo "✓ The weekly field review is off. Reports stay in $reports."
}

status() {
  if [ "$(uname)" = Darwin ] && [ -f "$plist" ]; then
    echo "agent    installed ($plist)"
    launchctl print "gui/$(id -u)/$label" 2>/dev/null | grep -E '^[[:space:]]*(state|last exit code|runs) =' | sed 's/^[[:space:]]*/         /' || echo "         not loaded: scripts/field-review.sh install"
  else
    echo "agent    not installed (scripts/field-review.sh install)"
  fi
  local newest
  newest=$(ls -1 "$reports"/[0-9]*.md 2>/dev/null | tail -1 || true)
  echo "report   ${newest:-none yet}"
  if [ -f "$log" ]; then
    echo "log      $log"
    { grep -E '^(field-review|==)' "$log" || true; } | tail -3 | sed 's/^/         /'
  fi
  return 0
}

load_grafana_env() {
  local env_file="$HOME/.config/grafana-mcp/env"
  if { [ -z "${GRAFANA_MCP_URL:-}" ] || [ -z "${GRAFANA_MCP_READ_TOKEN:-}" ]; } && [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  fi
}

# preflight [optional]: with "optional", a review without the Grafana MCP goes on (grafana=false).
preflight() {
  local tool
  for tool in claude gh git pnpm node jq; do
    command -v "$tool" >/dev/null || die "$tool is not on PATH ($PATH)"
  done
  load_grafana_env
  grafana=true
  if [ -z "${GRAFANA_MCP_URL:-}" ] || [ -z "${GRAFANA_MCP_READ_TOKEN:-}" ]; then
    [ "${1:-}" = optional ] ||
      die "GRAFANA_MCP_URL and GRAFANA_MCP_READ_TOKEN are not set: put them in ~/.config/grafana-mcp/env (observability/README.md, \"Querying from Claude\")"
    echo "field-review: no Grafana MCP token (~/.config/grafana-mcp/env): this review reads the recording alone"
    grafana=false
  fi
  if $grafana; then
    if [ "${1:-}" = optional ] && ! mcp_binary_present "$root/.mcp.json.example"; then
      echo "field-review: the Grafana MCP server is not installed: this review reads the recording alone"
      grafana=false
    else
      check_mcp_binary "$root/.mcp.json.example"
    fi
  fi
  gh auth status >/dev/null 2>&1 || die "gh is not signed in: gh auth login"
}

mcp_binary() {
  local binary
  binary=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).mcpServers.grafana.command' "$1")
  printf '%s' "${binary//\$\{HOME\}/$HOME}"
}

mcp_binary_present() { [ -x "$(mcp_binary "$1")" ]; }

check_mcp_binary() {
  mcp_binary_present "$1" || die "the Grafana MCP server is not at $(mcp_binary "$1"), where $1 expects it (observability/README.md, \"Querying from Claude\")"
}

notify() {
  [ "$(uname)" = Darwin ] || return 0
  local text=${1//\"/\'}
  text=${text//\\/}
  osascript -e "display notification \"$text\" with title \"OT Gateway field review\"" 2>/dev/null || true
}

# The lock holds the pid of the run that took it. A lock whose pid is gone, or is now
# another program, is stale: a run killed by a power cut or SIGKILL leaves one behind.
take_lock() {
  local pid
  if ! mkdir "$lock" 2>/dev/null; then
    pid=$(cat "$lock/pid" 2>/dev/null || true)
    if [[ $pid =~ ^[0-9]+$ ]] && ps -p "$pid" -o command= 2>/dev/null | grep -q 'field-review\.sh run'; then
      die "another field review is running (pid $pid)"
    fi
    if [ -z "$pid" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin -1 2>/dev/null)" ]; then
      die "another field review is starting"
    fi
    echo "field-review: taking over a stale lock (pid ${pid:-unknown} is not a field review)"
    rm -rf "$lock"
    mkdir "$lock" || die "could not take the lock $lock"
  fi
  echo "$$" >"$lock/pid"
}

cleanup() {
  local status=$?
  if [ -n "${claude_pid:-}" ]; then kill -TERM -- "-$claude_pid" 2>/dev/null || kill "$claude_pid" 2>/dev/null || true; fi
  if [ -n "${watchdog_pid:-}" ]; then kill "$watchdog_pid" 2>/dev/null || true; fi
  if [ -n "${worktree:-}" ]; then
    git -C "$root" worktree remove --force "$worktree" 2>/dev/null || true
    # Pushed branches live on GitHub; a later week may reuse the topic.
    git -C "$root" for-each-ref --format='%(refname:short) %(upstream)' refs/heads/field-review/ |
      while read -r branch upstream; do
        [ -z "$upstream" ] || git -C "$root" branch -D "$branch" >/dev/null 2>&1 || true
      done
  fi
  if [ "${locked:-false}" = true ]; then rm -rf "$lock"; fi
  if [ "$status" -ne 0 ] && [ "${notified:-false}" = false ]; then
    notify "The review did not finish (exit $status). Log: $log"
  fi
}

settings_json() {
  # The guard comes from this checkout, not the worktree the agent edits.
  jq -cn --arg guard "$root/scripts/field-review-guard.sh" --arg clock "$root/.github/scripts/routine-clock.sh" '{
    permissions: { blockReadsOutsideWorkingDirectories: true },
    hooks: {
      PreToolUse: [ { matcher: "Bash", hooks: [ { type: "command", command: ("\"" + $guard + "\""), timeout: 10 } ] } ],
      PostToolUse: [ { hooks: [ { type: "command", command: ("\"" + $clock + "\""), timeout: 5 } ] } ]
    }
  }'
}

# A fresh worktree of origin/dev (or FIELD_REVIEW_BRANCH), under the lock that keeps one review at a time.
prepare() {
  mkdir -p "$reports" "$work_dir"
  trap cleanup EXIT

  # One run at a time: a run that outlasts a week, or a run by hand during the weekly one.
  lock="$work_dir/lock"
  take_lock
  locked=true

  worktree="$work_dir/run-$(date +%Y%m%d-%H%M%S)"
  # FIELD_REVIEW_BRANCH tries a branch's skill and scripts before they reach dev.
  local branch=${FIELD_REVIEW_BRANCH:-dev}
  git -C "$root" fetch --quiet origin dev "$branch"
  git -C "$root" worktree add --quiet --detach "$worktree" "origin/$branch"
  [ -f "$worktree/.claude/skills/field-review/SKILL.md" ] || die "origin/$branch has no .claude/skills/field-review/SKILL.md"
  # Read before anything from the worktree runs.
  git_dir=$(git -C "$worktree" rev-parse --absolute-git-dir)
  if $grafana; then check_mcp_binary "$worktree/.mcp.json.example"; fi
  (cd "$worktree" && pnpm install --frozen-lockfile --silent)
}

# The end of every prompt: the run's limit and where a broken task or environment is reported
# (as .github/scripts/routine-prompt.sh does for the routines on GitHub; these reports stay
# on this machine).
prompt_tail() {
  cat <<TEXT

## Time

You have $1 minutes for this run. After each tool call you see how many are used. At $1 minutes the run is stopped and whatever is not yet in the report file is lost, so write the report as you go and keep time to finish it. Use the time the review needs: finishing early earns nothing, and a report that says what is left undone is better than none.

## When the task or this environment looks broken

When something here gets in your way and these instructions do not cover it (a file they name is missing, a command fails without saying why, the guard denies a command they ask for, they contradict the repository or themselves, a query they give no longer answers), run \`.github/scripts/routine-problem.sh '<what is broken, in one or two sentences>'\`, without an apostrophe inside the quotes. A person reads these reports after the run. Nobody answers during it: carry on with the review where you can.
TEXT
}

# The site, building, device and gateway names Grafana holds for the window (a desk's
# gateways apart, whose demo names are ordinary words in the code), one per line, into the
# file named: the guard reads them from a file the agent cannot write. Fails
# (and writes nothing) when Grafana does not answer, with 1; the agent's own list is then all
# there is. With 2 when Grafana answered and no gateway outside a desk reported in the window:
# there is no name yet, which is not a Grafana that cannot be asked.
grafana_names() {
  local file=$1 days=$2 label values url=${GRAFANA_MCP_URL%/} tmp="$1.tmp"
  : >"$tmp"
  for label in site building device instance; do
    # The token on stdin, not on curl's command line, which every user of the machine can read.
    values=$(printf 'Authorization: Bearer %s\n' "$GRAFANA_MCP_READ_TOKEN" | curl -fsS --max-time 20 -G \
      -H @- \
      --data-urlencode 'match[]=ot_gateway_poll_cycles_total{deployment_environment!~"dev|devloop|development|local|test|ci"}' \
      --data-urlencode "start=$(($(date +%s) - days * 86400))" --data-urlencode "end=$(date +%s)" \
      "$url/api/datasources/proxy/uid/grafanacloud-prom/api/v1/label/$label/values" 2>/dev/null) || {
      rm -f "$tmp"
      return 1
    }
    jq -er '.data[]' <<<"$values" >>"$tmp" 2>/dev/null || [ "$(jq -r '.status // empty' <<<"$values" 2>/dev/null)" = success ] || {
      rm -f "$tmp"
      return 1
    }
  done
  [ -s "$tmp" ] || {
    rm -f "$tmp"
    return 2
  }
  mv "$tmp" "$file"
}

# The weekly window in days: since the last review that finished (the bookmark), 7 at least
# and 14 at most. Prints "<days> <days since the bookmark, or - without one>".
weekly_window() {
  local bookmark since="-" days=7 now
  now=$(date +%s)
  bookmark=$(cat "$state_dir/bookmark" 2>/dev/null || true)
  if [[ $bookmark =~ ^[0-9]+$ ]] && [ "$bookmark" -le "$now" ]; then
    # Whole days, rounded up, so no hour goes unread; a weekly run up to a quarter of an
    # hour late still reads 7 days, not 8.
    since=$(((now - bookmark + 86400 - 900) / 86400))
    days=$since
    [ "$days" -ge 7 ] || days=7
    [ "$days" -le 14 ] || days=14
  fi
  echo "$days $since"
}

# What became of the pull requests earlier reviews and the CI triage opened, into the file
# named, for the agent to read before it proposes a fix. Without gh's answer, a file that says so.
ledger() {
  "$root/scripts/agent-ledger.sh" --loop field-review --loop triage --days 90 >"$1" 2>/dev/null ||
    echo "The ledger of earlier pull requests could not be read in this run." >"$1"
}

# review <prompt> <minutes> <names file> <key names file or ""> <problems file> [<folder the agent may read>...]:
# Claude Code with the skill as its prompt, in the worktree, until it ends or the limit; then
# the notification.
review() {
  local prompt=$1 minutes=$2 names=$3 key_names=$4 problems=$5
  shift 5
  rm -f "$problems"
  prompt+=$(prompt_tail "$minutes")
  local out="$work_dir/output.txt" status=0
  local tools="Read,Write,Edit,Glob,Grep,Bash,Skill,Agent,TodoWrite"
  local allowed=(
    "Read(./**)" Glob Grep Skill Agent TodoWrite
    "Edit(./**)" "Write(./**)" "Read(/$reports/**)" "Write(/$reports/**)" "Edit(/$reports/**)"
    # Every shell command is allowed here and decided by the guard hook, which denies
    # everything but the forms it lists (a hook's deny wins over an allow rule).
    Bash
  )
  local denied=(
    "Read(./.git/**)" "Read(~/.config/**)" "Read(~/.ssh/**)" "Read(~/.claude/**)"
    "Edit(./.claude/**)" "Write(./.claude/**)" "Edit(./.mcp.json*)" "Write(./.mcp.json*)"
    "Edit(./scripts/field-review*)" "Write(./scripts/field-review*)" "Edit(./.git/**)" "Write(./.git/**)"
    # The rules that judge a change, and the routines' scripts, change in a person's pull request.
    "Edit(./.github/**)" "Write(./.github/**)" "Edit(./tools/rules/**)" "Write(./tools/rules/**)"
    "Edit(./REVIEW.md)" "Write(./REVIEW.md)" "Edit(./RULES.md)" "Write(./RULES.md)"
    "Edit(./CLAUDE.md)" "Write(./CLAUDE.md)" "Edit(./AGENTS.md)" "Write(./AGENTS.md)"
    "Edit(./size-budget.json)" "Write(./size-budget.json)"
  )
  local dirs=(--add-dir "$reports") folder
  for folder in "$@"; do
    allowed+=("Read(/$folder/**)")
    dirs+=(--add-dir "$folder")
  done
  # Without Grafana, no MCP server at all: --strict-mcp-config without a config loads none.
  local mcp=(--strict-mcp-config)
  if $grafana; then
    allowed=(mcp__grafana "${allowed[@]}")
    mcp=(--mcp-config "$worktree/.mcp.json.example" --strict-mcp-config)
  fi

  # The token stays in the environment: Claude Code expands ${GRAFANA_MCP_READ_TOKEN}
  # in the MCP config itself, so no file holds it. Git hooks are off for the agent's commits.
  # Its own process group (job control on for this one job), so the limit and the cleanup
  # stop claude and everything it started, which would otherwise keep the log pipe open.
  # git gets the folder of this worktree by name and no setting that starts a program: what is
  # in the worktree is the agent's and its tests' to write.
  # With only local settings (none in a fresh worktree), no project or user hooks run
  # outside the sandbox and no plugin loads.
  set -m
  (
    cd "$worktree" &&
      FIELD_REVIEW_REPORT_DIR="$reports" FIELD_REVIEW_NAMES="$names" FIELD_REVIEW_KEY_NAMES="$key_names" \
        ROUTINE_STARTED="$(date +%s)" ROUTINE_MINUTES="$minutes" ROUTINE_PROBLEMS="$problems" \
        GIT_DIR="$git_dir" GIT_WORK_TREE="$worktree" \
        GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null \
        GIT_CONFIG_KEY_1=core.fsmonitor GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=core.pager GIT_CONFIG_VALUE_2=cat \
        exec claude -p "$prompt" --model "$model" \
        "${mcp[@]}" \
        --setting-sources local --settings "$(settings_json)" \
        --permission-mode dontAsk --tools "$tools" \
        --allowedTools "${allowed[@]}" --disallowedTools "${denied[@]}" \
        "${dirs[@]}" --max-turns 300 --output-format text </dev/null
  ) > >(tee "$out") 2>&1 &
  claude_pid=$!
  set +m
  # The watchdog wakes every 5 s and ends with claude, so no sleep outlives the run.
  (
    waited=0
    while kill -0 "$claude_pid" 2>/dev/null; do
      if [ "$waited" -ge $((minutes * 60)) ]; then
        echo "field-review: stopped at the ${minutes}-minute limit"
        kill -TERM -- "-$claude_pid" 2>/dev/null || kill "$claude_pid" 2>/dev/null
        exit 0
      fi
      sleep 5
      waited=$((waited + 5))
    done
  ) &
  watchdog_pid=$!
  wait "$claude_pid" || status=$?
  # Whatever it started and left behind goes with it.
  kill -TERM -- "-$claude_pid" 2>/dev/null || true
  claude_pid=""
  kill "$watchdog_pid" 2>/dev/null || true
  watchdog_pid=""
  sleep 1

  local reported=""
  if [ -s "$problems" ]; then
    reported=" $(grep -c '^- ' "$problems" || true) problem report(s): $problems"
    echo "field-review:$reported"
  fi
  if grep -q '^FIELD_REVIEW_FAILED' "$out"; then
    notified=true
    notify "$(grep '^FIELD_REVIEW_FAILED' "$out" | head -1)"
    die "the review could not run: $(grep '^FIELD_REVIEW_FAILED' "$out" | head -1)"
  fi
  if [ "$status" -ne 0 ]; then
    notified=true
    notify "The review stopped (exit $status). Log: $log$reported"
    die "claude exited with $status"
  fi
  notified=true
  notify "$(tail -3 "$out" | tr '\n' ' ')$reported"
}

# The skill's instructions, without its front matter.
skill_body() {
  awk 'n >= 2 { print } /^---$/ { n++ }' "$worktree/.claude/skills/field-review/SKILL.md"
}

run() {
  local days since started
  read -r days since <<<"$(weekly_window)"
  if [ "${FIELD_REVIEW_DRY_RUN:-}" = 1 ]; then
    echo "window    $days days"
    echo "since     $since"
    echo "model     $model"
    return
  fi
  echo "== field-review $(date '+%Y-%m-%d %H:%M %Z'): the last $days days, as $model"
  running=true
  started=$(date +%s)
  preflight
  prepare
  local names="$reports/names.txt" key_names="$work_dir/grafana-names.txt"
  rm -f "$names" "$key_names"
  local listed=0
  grafana_names "$key_names" "$days" || listed=$?
  if [ "$listed" -eq 2 ]; then
    echo "field-review: Grafana lists no gateway outside a desk in the last $days days; the guard has the agent's own list alone"
    key_names=""
  elif [ "$listed" -ne 0 ]; then
    echo "field-review: could not list the sites' names from Grafana; the guard has the agent's own list alone"
    key_names=""
  fi
  ledger "$reports/ledger.md"
  local previous window
  previous=$(find "$reports" -maxdepth 1 -name '[0-9]*.md' 2>/dev/null | sort | tail -1)
  window="the last $days days (\$W is ${days}d, and the window before it is offset ${days}d)"
  [ "$since" = - ] || [ "$since" -le 14 ] ||
    window+=". The last review that finished was $since days ago and Grafana keeps 14: say in the report's first line that the days before the window were never reviewed"
  local prompt
  prompt="$(
    printf 'Follow these instructions, the field-review skill, with the window of %s.\n' "$window"
    [ -z "$previous" ] || printf 'The report before this one, to read first for what it said to look at again: %s\n' "$previous"
    printf 'What became of the pull requests earlier reviews opened (section 8): %s\n' "$reports/ledger.md"
    printf '\n'
    skill_body
  )"
  review "$prompt" "${FIELD_REVIEW_MINUTES:-90}" "$names" "$key_names" "$reports/problems-$(date +%Y-%m-%d).md"
  # Only a review that finished moves the bookmark, so a failed week is read again.
  mkdir -p "$state_dir"
  echo "$started" >"$state_dir/bookmark"
  echo "== field-review done"
}

# The recording a session review reads, as an absolute path: the folder named (a shared copy
# names its recording), the newest in debug/ next to the config named, or the newest in ./debug.
recording_of() {
  local target=${1:-.} parent newest
  if [ -d "$target" ] && [ -f "$target/manifest.json" ]; then
    (cd "$target" && pwd) | sed -E 's/-shared(\.not-ready)?$//'
    return
  fi
  if [ -f "$target" ]; then parent="$(dirname "$target")/debug"; else parent="$target/debug"; fi
  [ -d "$parent" ] || die "no debug recording at $target: name a recording's folder, or the config whose debug/ holds them"
  newest=$(find "$parent" -mindepth 1 -maxdepth 1 -type d | sed 's|.*/||' | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}(-[0-9]+)?$' | sort -V | tail -1 || true)
  [ -n "$newest" ] || die "no debug recording in $parent yet: ot-gateway run --debug first"
  (cd "$parent/$newest" && pwd)
}

# session_arguments <args...>: sets session_target and session_minutes, or dies.
session_arguments() {
  session_target=""
  session_minutes=${FIELD_REVIEW_MINUTES:-45}
  while [ $# -gt 0 ]; do
    case $1 in
      --minutes)
        [ $# -ge 2 ] && [[ $2 =~ ^[1-9][0-9]{0,3}$ ]] || die "--minutes takes a whole number of minutes"
        session_minutes=$2
        shift 2
        ;;
      -*) die "session takes a recording or a config, and --minutes <n>, not $1" ;;
      *)
        [ -z "$session_target" ] || die "session takes one recording or config, not $session_target and $1"
        session_target=$1
        shift
        ;;
    esac
  done
}

session() {
  session_arguments "$@"
  local recording
  recording=$(recording_of "$session_target")
  [ -f "$recording/manifest.json" ] || die "$recording is not a debug recording: it has no manifest.json"
  if [ "${FIELD_REVIEW_DRY_RUN:-}" = 1 ]; then
    echo "recording $recording"
    echo "minutes   $session_minutes"
    return
  fi
  echo "== field-review session $(date '+%Y-%m-%d %H:%M %Z'): $recording"
  running=true
  preflight optional
  prepare

  local dir
  dir="$reports/sessions/$(basename "$recording")"
  mkdir -p "$dir"
  local cli=(pnpm --silent --dir "$worktree" ot-gateway)

  # The shared copy is what the agent reads and what may go into a test; the export also
  # writes the key back to the site's names (export-map.json) into the recording.
  # A copy that still holds a name is kept as <recording>-shared.not-ready, never under the shared name.
  local shared="$recording-shared"
  if [ ! -f "$shared/manifest.json" ] && [ -f "$shared.not-ready/manifest.json" ]; then shared="$shared.not-ready"; fi
  if [ ! -f "$shared/manifest.json" ]; then
    if ! "${cli[@]}" debug export "$recording" >"$dir/export.txt" 2>&1; then
      [ -f "$shared.not-ready/manifest.json" ] && shared="$shared.not-ready"
      echo "field-review: debug export left names in $shared ($dir/export.txt); the guard still refuses to publish them"
    fi
  fi
  [ -f "$shared/manifest.json" ] || die "debug export made no shared copy of $recording ($dir/export.txt)"
  "${cli[@]}" debug analyze "$shared" --json >"$dir/analysis.json" 2>"$dir/analysis.err" ||
    die "debug analyze could not read $shared ($dir/analysis.err)"

  # The site's names and addresses, from the key: the guard refuses a branch, commit, push or
  # pull request (and the files and lines a commit adds) that holds one. Everything but the
  # points' ids, which are often plain words (power, setpoint) that code uses too; their names
  # and descriptions stay in. The file is outside what the agent may write; what Grafana
  # shows, the agent adds to names.txt next to the report.
  local key_names="$work_dir/key-names.txt" names="$dir/names.txt"
  rm -f "$names"
  [ -f "$recording/export-map.json" ] ||
    die "no export-map.json in $recording to list the site's names from: ot-gateway debug export $recording"
  jq -r '(.names // {} | to_entries[] | select(.key | test("^point-") | not) | .value), (.addresses // {} | to_entries[] | .value)' \
    "$recording/export-map.json" >"$key_names"
  [ -s "$key_names" ] || die "the export-map.json of $recording names nothing: ot-gateway debug export $recording again"

  ledger "$reports/ledger.md"
  local started ended source
  started=$(jq -r '.startedAt // empty' "$recording/manifest.json")
  ended=$(jq -r '.endedAt // empty' "$recording/manifest.json")
  if $grafana; then source="the Grafana MCP is there"; else source="not available: work from the recording alone, and say so in the report"; fi
  local prompt
  prompt="$(
    printf 'Follow these instructions, the field-review skill, in session mode (its section "Session mode"):\n\n'
    printf -- '- the session: from %s to %s, the window of every query\n' "${started:-the recording start}" "${ended:-now}"
    printf -- '- the analysis of the recording (debug analyze --json of its shared copy): %s\n' "$dir/analysis.json"
    printf -- '- the shared copy of the recording, for evidence: %s\n' "$shared"
    printf -- '- the report: %s\n' "$dir/report.md"
    printf -- '- what became of the pull requests earlier reviews opened (section 8): %s\n' "$reports/ledger.md"
    printf -- '- Grafana: %s\n\n' "$source"
    skill_body
  )"
  review "$prompt" "$session_minutes" "$names" "$key_names" "$dir/problems.md" "$shared"
  echo "== field-review session done: $dir/report.md"
}

case ${1:-} in
  install) shift && install "$@" ;;
  uninstall) uninstall ;;
  run) run ;;
  session) shift && session "$@" ;;
  status) status ;;
  names)
    load_grafana_env
    [ -n "${GRAFANA_MCP_URL:-}" ] && [ -n "${GRAFANA_MCP_READ_TOKEN:-}" ] || die "GRAFANA_MCP_URL and GRAFANA_MCP_READ_TOKEN are not set (~/.config/grafana-mcp/env)"
    mkdir -p "$work_dir"
    listed=0
    grafana_names "$work_dir/names-check.txt" 7 || listed=$?
    if [ "$listed" -eq 2 ]; then
      # Grafana can be asked, which is what this checks: there is only nothing to list yet.
      echo "field-review: Grafana answered, and no gateway outside a desk (the dev, local, test and ci environments) reported in the last 7 days: no names to keep out yet" >&2
      exit 0
    fi
    [ "$listed" -eq 0 ] || die "Grafana did not list the names: the weekly review would rely on the agent's own list"
    cat "$work_dir/names-check.txt"
    rm -f "$work_dir/names-check.txt"
    ;;
  *)
    sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
