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
#   scripts/field-review.sh status     the agent, the last run and the newest report
#   scripts/field-review.sh uninstall  remove the agent
#
# Needs: claude (signed in), gh (signed in), git, pnpm, Node, and the Grafana MCP binary
# and token of observability/README.md ("Querying from Claude"): GRAFANA_MCP_URL and
# GRAFANA_MCP_READ_TOKEN in ~/.config/grafana-mcp/env or the environment.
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
  newest=$(ls -1 "$reports"/*.md 2>/dev/null | tail -1 || true)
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

preflight() {
  local tool
  for tool in claude gh git pnpm node jq; do
    command -v "$tool" >/dev/null || die "$tool is not on PATH ($PATH)"
  done
  load_grafana_env
  [ -n "${GRAFANA_MCP_URL:-}" ] && [ -n "${GRAFANA_MCP_READ_TOKEN:-}" ] ||
    die "GRAFANA_MCP_URL and GRAFANA_MCP_READ_TOKEN are not set: put them in ~/.config/grafana-mcp/env (observability/README.md, \"Querying from Claude\")"
  check_mcp_binary "$root/.mcp.json.example"
  gh auth status >/dev/null 2>&1 || die "gh is not signed in: gh auth login"
}

check_mcp_binary() {
  local binary
  binary=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).mcpServers.grafana.command' "$1")
  binary=${binary//\$\{HOME\}/$HOME}
  [ -x "$binary" ] || die "the Grafana MCP server is not at $binary, where $1 expects it (observability/README.md, \"Querying from Claude\")"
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
  jq -cn --arg guard "$root/scripts/field-review-guard.sh" '{
    permissions: { blockReadsOutsideWorkingDirectories: true },
    hooks: { PreToolUse: [ { matcher: "Bash", hooks: [ { type: "command", command: ("\"" + $guard + "\""), timeout: 10 } ] } ] }
  }'
}

run() {
  echo "== field-review $(date '+%Y-%m-%d %H:%M %Z')"
  running=true
  preflight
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
  check_mcp_binary "$worktree/.mcp.json.example"
  (cd "$worktree" && pnpm install --frozen-lockfile --silent)

  local minutes=${FIELD_REVIEW_MINUTES:-90} out="$work_dir/output.txt" names="$reports/names.txt" status=0
  rm -f "$names"
  local tools="Read,Write,Edit,Glob,Grep,Bash,Skill,Agent,TodoWrite"
  local allowed=(
    mcp__grafana "Read(./**)" Glob Grep Skill Agent TodoWrite
    "Edit(./**)" "Write(./**)" "Read(/$reports/**)" "Write(/$reports/**)" "Edit(/$reports/**)"
    # Every shell command is allowed here and decided by the guard hook, which denies
    # everything but the forms it lists (a hook's deny wins over an allow rule).
    Bash
  )
  local denied=(
    "Read(./.git/**)" "Read(~/.config/**)" "Read(~/.ssh/**)" "Read(~/.claude/**)"
    "Edit(./.claude/**)" "Write(./.claude/**)" "Edit(./.mcp.json*)" "Write(./.mcp.json*)"
    "Edit(./scripts/field-review*)" "Write(./scripts/field-review*)" "Edit(./.git/**)" "Write(./.git/**)"
  )

  # The skill as the prompt: with only local settings (none in a fresh worktree), no
  # project or user hooks run outside the sandbox and no plugin loads.
  local prompt
  prompt="$(printf 'Follow these instructions, the field-review skill, with the window of the last 7 days.\n\n'; awk 'n >= 2 { print } /^---$/ { n++ }' "$worktree/.claude/skills/field-review/SKILL.md")"

  # The token stays in the environment: Claude Code expands ${GRAFANA_MCP_READ_TOKEN}
  # in the MCP config itself, so no file holds it. Git hooks are off for the agent's commits.
  # Its own process group (job control on for this one job), so the limit and the cleanup
  # stop claude and everything it started, which would otherwise keep the log pipe open.
  set -m
  (
    cd "$worktree" &&
      FIELD_REVIEW_REPORT_DIR="$reports" FIELD_REVIEW_NAMES="$names" \
        GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null \
        exec claude -p "$prompt" \
        --mcp-config "$worktree/.mcp.json.example" --strict-mcp-config \
        --setting-sources local --settings "$(settings_json)" \
        --permission-mode dontAsk --tools "$tools" \
        --allowedTools "${allowed[@]}" --disallowedTools "${denied[@]}" \
        --add-dir "$reports" --max-turns 300 --output-format text </dev/null
  ) > >(tee "$out") 2>&1 &
  claude_pid=$!
  set +m
  # The watchdog wakes every 5 s and ends with claude, so no sleep outlives the run.
  (
    waited=0
    while kill -0 "$claude_pid" 2>/dev/null; do
      if [ "$waited" -ge $((minutes * 60)) ]; then
        echo "field-review: stopped at the ${minutes}-minute limit (FIELD_REVIEW_MINUTES)"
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

  if grep -q '^FIELD_REVIEW_FAILED' "$out"; then
    notified=true
    notify "$(grep '^FIELD_REVIEW_FAILED' "$out" | head -1)"
    die "the review could not run: $(grep '^FIELD_REVIEW_FAILED' "$out" | head -1)"
  fi
  if [ "$status" -ne 0 ]; then
    notified=true
    notify "The review stopped (exit $status). Log: $log"
    die "claude exited with $status"
  fi
  notified=true
  notify "$(tail -3 "$out" | tr '\n' ' ')"
  echo "== field-review done"
}

case ${1:-} in
  install) shift && install "$@" ;;
  uninstall) uninstall ;;
  run) run ;;
  status) status ;;
  *)
    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
