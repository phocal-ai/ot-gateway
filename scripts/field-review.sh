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
work_dir="${TMPDIR:-/tmp}/ot-gateway-field-review"

die() {
  echo "field-review: $1" >&2
  exit 1
}

xml_escape() {
  local s=$1
  s=${s//&/&amp;}
  s=${s//</&lt;}
  s=${s//>/&gt;}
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
      --weekday) weekday=${2:-} && shift 2 ;;
      --hour) hour=${2:-} && shift 2 ;;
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
    grep -E '^(field-review|==)' "$log" | tail -3 | sed 's/^/         /'
  fi
  return 0
}

load_grafana_env() {
  local env_file="$HOME/.config/grafana-mcp/env"
  if [ -z "${GRAFANA_MCP_URL:-}" ] && [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  fi
}

preflight() {
  local tool
  for tool in claude gh git pnpm node; do
    command -v "$tool" >/dev/null || die "$tool is not on PATH ($PATH)"
  done
  load_grafana_env
  [ -n "${GRAFANA_MCP_URL:-}" ] && [ -n "${GRAFANA_MCP_READ_TOKEN:-}" ] ||
    die "GRAFANA_MCP_URL and GRAFANA_MCP_READ_TOKEN are not set: put them in ~/.config/grafana-mcp/env (observability/README.md, \"Querying from Claude\")"
  local binary
  binary=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).mcpServers.grafana.command' "$root/.mcp.json.example")
  binary=${binary//\$\{HOME\}/$HOME}
  [ -x "$binary" ] || die "the Grafana MCP server is not at $binary (observability/README.md, \"Querying from Claude\")"
  gh auth status >/dev/null 2>&1 || die "gh is not signed in: gh auth login"
}

notify() {
  [ "$(uname)" = Darwin ] || return 0
  local text=${1//\"/\'}
  osascript -e "display notification \"$text\" with title \"OT Gateway field review\"" 2>/dev/null || true
}

run() {
  echo "== field-review $(date '+%Y-%m-%d %H:%M %Z')"
  preflight
  mkdir -p "$reports" "$work_dir"

  # One run at a time: a run that outlasts a week, or a run by hand during the weekly one.
  lock="$work_dir/lock"
  if ! mkdir "$lock" 2>/dev/null; then
    die "another field review is running (remove $lock if none is)"
  fi
  worktree="$work_dir/run-$(date +%Y%m%d-%H%M%S)"
  cleanup() {
    git -C "$root" worktree remove --force "$worktree" 2>/dev/null || true
    rmdir "$lock" 2>/dev/null || true
  }
  trap cleanup EXIT

  git -C "$root" fetch --quiet origin dev
  git -C "$root" worktree add --quiet --detach "$worktree" FETCH_HEAD
  (cd "$worktree" && pnpm install --frozen-lockfile --silent)

  # The token stays in the environment: Claude Code expands ${GRAFANA_MCP_READ_TOKEN}
  # in the MCP config itself, so no file holds it.
  local output status=0
  output=$(
    cd "$worktree" &&
      FIELD_REVIEW_REPORT_DIR="$reports" claude -p "/field-review" \
        --mcp-config "$worktree/.mcp.json.example" --strict-mcp-config \
        --add-dir "$reports" \
        --max-turns 300 \
        --allowedTools \
        "mcp__grafana" "Read" "Write" "Edit" "Glob" "Grep" "Skill" "Agent" "TodoWrite" \
        "Bash(pnpm install:*)" "Bash(pnpm check:*)" "Bash(pnpm test:*)" "Bash(pnpm typecheck:*)" \
        "Bash(pnpm lint:*)" "Bash(pnpm format:*)" "Bash(pnpm rules:*)" "Bash(pnpm --filter:*)" \
        "Bash(pnpm ot-gateway simulate:*)" "Bash(pnpm ot-gateway explain:*)" \
        "Bash(git status:*)" "Bash(git diff:*)" "Bash(git log:*)" "Bash(git show:*)" \
        "Bash(git switch -c field-review/:*)" "Bash(git add:*)" "Bash(git commit:*)" \
        "Bash(git push -u origin field-review/:*)" \
        "Bash(gh pr create:*)" "Bash(gh pr list:*)" "Bash(gh pr view:*)"
  ) || status=$?
  printf '%s\n' "$output"

  if [ "$status" -ne 0 ]; then
    notify "The review stopped (exit $status). Log: $log"
    die "claude exited with $status"
  fi
  notify "$(printf '%s\n' "$output" | tail -3 | tr '\n' ' ')"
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
