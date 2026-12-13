#!/usr/bin/env bash
# The control script of the verify-ot-gateway skill: one verification run of OT Gateway, driven like a user.
#
#   control.sh launch                 # broker, devices and gateway as three processes; waits until every device is ok
#   control.sh doctor                 # read-only: is this run's instance worth driving?
#   control.sh check [label]          # status, messages and events, as the CLI shows them, with their verdicts
#   control.sh page [label]           # the status page driven with Playwright: screenshots and ARIA snapshots
#   control.sh cli <args…>            # any ot-gateway command against this run's gateway, transcript kept
#   control.sh stop broker|devices    # a fault: stop one of this run's processes by its recorded PID
#   control.sh start broker|devices   # and start it again
#   control.sh journey broker-outage  # the broker goes away and comes back: outbox fills, drains, nothing lost
#   control.sh journey device-outage  # the devices go away and come back: reads fail, recover, COV resubscribes
#   control.sh cleanup                # stop this run's processes and remove its data; the evidence stays
#
# A run lives in .verify/<run-id>/ (gitignored): run.env (ports and PIDs), gateway.json, logs/, evidence/ and
# data/ (the buffer and history, removed by cleanup). .verify/current names the run the commands act on.
# Only processes this run started are ever stopped, by the PIDs in run.env, never by name.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../../../.." && pwd)
scripts=$repo/.claude/skills/verify-ot-gateway/scripts
verify=$repo/.verify
cd "$repo"

die() {
  echo "verify: $*" >&2
  exit 1
}
note() { echo "$(date +%FT%T) $*" | tee -a "$RUN_DIR/evidence/journal.log"; }

load_run() {
  [[ -f $verify/current ]] || die "no run: control.sh launch first"
  RUN_DIR=$(cat "$verify/current")
  [[ -f $RUN_DIR/run.env ]] || die "no run.env in $RUN_DIR"
  # shellcheck disable=SC1091
  source "$RUN_DIR/run.env"
  URL=http://127.0.0.1:$STATUS_PORT
}
# One key of run.env, rewritten in place, so a restarted process's new PID replaces the old one.
set_env() {
  local key=$1 value=$2
  grep -v "^$key=" "$RUN_DIR/run.env" >"$RUN_DIR/run.env.new" || true
  echo "$key=$value" >>"$RUN_DIR/run.env.new"
  mv "$RUN_DIR/run.env.new" "$RUN_DIR/run.env"
  printf -v "$key" '%s' "$value"
}
# Unix milliseconds (date +%s%3N is GNU only).
now_ms() { node -p 'Date.now()'; }
alive() { [[ -n ${1:-} ]] && kill -0 "$1" 2>/dev/null; }
stop_pid() {
  local pid=${1:-} signal=${2:-TERM}
  alive "$pid" || return 0
  kill "-$signal" "$pid" 2>/dev/null || return 0
  for _ in $(seq 40); do alive "$pid" || return 0; sleep 0.25; done
  kill -KILL "$pid" 2>/dev/null || true
}

start_part() {
  local part=$1
  node "$repo/apps/gateway/src/bench.ts" --only "$part" "$RUN_DIR/gateway.json" >>"$RUN_DIR/logs/$part.log" 2>&1 &
  case $part in
    broker) set_env BROKER_PID $! ;;
    devices) set_env DEVICES_PID $! ;;
  esac
}
stop_part() {
  case $1 in
    broker) stop_pid "${BROKER_PID:-}" && set_env BROKER_PID "" ;;
    devices) stop_pid "${DEVICES_PID:-}" && set_env DEVICES_PID "" ;;
  esac
}

# Wait until a condition of api.mjs holds for this run's /api/status; give up after $2 seconds.
wait_status() {
  local condition=$1 timeout=$2 what=$3
  local deadline=$(($(date +%s) + timeout))
  while (($(date +%s) < deadline)); do
    if node "$scripts/api.mjs" "$URL" wait "$condition" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  die "$what: not within $timeout s (logs in $RUN_DIR/logs)"
}

cmd_launch() {
  if [[ -f $verify/current ]]; then
    local previous
    previous=$(cat "$verify/current")
    if [[ -f $previous/run.env ]] && grep -qE '^(GATEWAY|BROKER|DEVICES)_PID=[0-9]' "$previous/run.env"; then
      die "run $previous may still be running: control.sh cleanup first"
    fi
  fi
  [[ -f $repo/apps/web/out/index.html ]] ||
    pnpm exec turbo run build --filter=@ot-gateway/web --output-logs=errors-only >/dev/null
  local id=${1:-$(date +%Y%m%dT%H%M%S)-$$}
  RUN_DIR=$verify/$id
  mkdir -p "$RUN_DIR/logs" "$RUN_DIR/evidence"
  echo "$RUN_DIR" >"$verify/current"
  {
    echo "RUN_ID=$id"
    echo "STARTED=$(date +%s)"
    echo "COMMIT=$(git rev-parse --short HEAD)"
    node "$scripts/config.mjs" "$repo/examples/gateway.json" "$RUN_DIR"
  } >"$RUN_DIR/run.env"
  # shellcheck disable=SC1091
  source "$RUN_DIR/run.env"
  URL=http://127.0.0.1:$STATUS_PORT
  start_part broker
  start_part devices
  node --max-semi-space-size=4 "$repo/apps/gateway/src/main.ts" "$RUN_DIR/gateway.json" >"$RUN_DIR/logs/gateway.log" 2>&1 &
  set_env GATEWAY_PID $!
  note "launch $id: broker $BROKER_PID, devices $DEVICES_PID, gateway $GATEWAY_PID, status page $URL"
  wait_status ready 90 "every device ok"
  note "ready: /api/status answers, the broker is connected and every device is ok"
  echo "$RUN_DIR"
}

cmd_doctor() {
  load_run
  local failed=0
  for part in GATEWAY BROKER DEVICES; do
    local key=${part}_PID
    if alive "${!key:-}"; then
      echo "ok    ${part,,} process ${!key}"
    else
      echo "FAIL  ${part,,} process not running (${!key:-no PID})"
      failed=1
    fi
  done
  node "$scripts/api.mjs" "$URL" doctor "$RUN_DIR" || failed=1
  return $failed
}

cmd_cli() {
  load_run
  local name
  name=$(printf '%s' "$*" | tr -c 'a-zA-Z0-9-' '-' | cut -c1-60)
  local file
  file=$RUN_DIR/evidence/cli-$(date +%H%M%S)-$name.txt
  local status=0
  {
    echo "\$ pnpm -s ot-gateway $* --url $URL"
    node --max-semi-space-size=4 "$repo/apps/gateway/src/main.ts" "$@" --url "$URL" 2>&1 || status=$?
    echo "[exit $status]"
  } | tee "$file"
  return $status
}

# check [label] [--caused broker,devices] [--since <unix-ms>]
cmd_check() {
  load_run
  local label=${1:-check}
  shift || true
  node "$scripts/check.mjs" "$URL" "$RUN_DIR" "$label" "$@"
}

# page [label] [--expect ok|broker-down]
cmd_page() {
  load_run
  local label=${1:-page}
  shift || true
  node "$scripts/page.mjs" "$URL" "$RUN_DIR/evidence/$label" "$@"
}

cmd_stop() {
  load_run
  [[ ${1:-} == broker || ${1:-} == devices ]] || die "stop broker|devices"
  note "fault: stop $1"
  # Every fault the run caused, for the checks that count since the start (check.mjs).
  [[ ,${CAUSED:-}, == *,$1,* ]] || set_env CAUSED "${CAUSED:+$CAUSED,}$1"
  stop_part "$1"
}
cmd_start() {
  load_run
  [[ ${1:-} == broker || ${1:-} == devices ]] || die "start broker|devices"
  start_part "$1"
  note "fault over: start $1"
}

# The broker goes away for longer than a publish interval (values are sent once a minute), so values queue in the
# outbox; it comes back, the outbox drains, and every value the gateway queued reached the broker.
journey_broker_outage() {
  local outage=${VERIFY_OUTAGE_SECONDS:-75}
  node "$scripts/api.mjs" "$URL" wait ready || die "not ready before the journey: control.sh doctor"
  cmd_check broker-outage-0-before
  node "$scripts/api.mjs" "$URL" get /api/status >"$RUN_DIR/evidence/broker-outage-1-status-before.json"
  # Taken before the stop: the gateway notices the broker going while stop_pid still waits for it to exit.
  local down_at
  down_at=$(now_ms)
  cmd_stop broker
  wait_status broker-down 30 "the gateway reports the broker gone"
  note "the gateway reports the broker disconnected"
  wait_status buffered $((outage + 30)) "values wait in the outbox"
  local remaining=$((outage - ($(now_ms) - down_at) / 1000))
  ((remaining > 0)) && sleep "$remaining"
  node "$scripts/api.mjs" "$URL" get /api/status >"$RUN_DIR/evidence/broker-outage-2-status-during.json"
  cmd_cli status --all >/dev/null || true
  cmd_page broker-outage-2-page-during --expect broker-down
  note "outbox before the broker returns: $(node "$scripts/api.mjs" "$URL" get /api/status | node "$scripts/outbox.mjs" rows) row(s)"
  cmd_start broker
  wait_status drained 60 "the outbox drains"
  note "the broker is back and the outbox is empty"
  node "$scripts/api.mjs" "$URL" get /api/status >"$RUN_DIR/evidence/broker-outage-3-status-after.json"
  node "$scripts/outbox.mjs" broker-outage "$URL" "$RUN_DIR" "$down_at"
  cmd_check broker-outage-4-after --caused broker
  cmd_page broker-outage-6-page-after
}

# The Modbus and BACnet devices go away: their reads fail, the gateway says so; they come back: reads recover and
# the gateway subscribes to COV again on the restarted BACnet device (the bench logs the subscriptions it holds).
journey_device_outage() {
  local outage=${VERIFY_OUTAGE_SECONDS:-40}
  node "$scripts/api.mjs" "$URL" wait ready || die "not ready before the journey: control.sh doctor"
  local from
  from=$(now_ms)
  cmd_stop devices
  wait_status devices-failing $((outage + 30)) "the gateway reports the devices failing"
  note "the gateway reports the Modbus and BACnet devices failing"
  cmd_cli status --all >/dev/null || true
  local logged
  logged=$(wc -l <"$RUN_DIR/logs/devices.log")
  cmd_start devices
  wait_status ready 60 "every device ok again"
  note "every device is ok again"
  local deadline=$(($(date +%s) + 30))
  # Only what the restarted process logged: it starts with no subscription, so "(was 0)" is a new one.
  until tail -n +$((logged + 1)) "$RUN_DIR/logs/devices.log" | grep -qE "COV subscription\(s\) held \(was 0\)"; do
    (($(date +%s) < deadline)) || die "the restarted BACnet device holds no COV subscription after 30 s (logs/devices.log)"
    sleep 1
  done
  note "COV resubscribed: $(grep -E 'COV subscription' "$RUN_DIR/logs/devices.log" | tail -n 1)"
  grep -E "COV subscription|simulator for" "$RUN_DIR/logs/devices.log" >"$RUN_DIR/evidence/device-outage-cov.txt"
  cmd_check device-outage-after --caused devices --since "$from"
}

cmd_journey() {
  load_run
  case ${1:-} in
    broker-outage) journey_broker_outage ;;
    device-outage) journey_device_outage ;;
    *) die "journey broker-outage|device-outage" ;;
  esac
}

cmd_cleanup() {
  load_run
  stop_pid "${GATEWAY_PID:-}" INT
  set_env GATEWAY_PID ""
  stop_part devices
  stop_part broker
  rm -rf "$RUN_DIR/data"
  local left=""
  for port in $MQTT_PORT $MODBUS_PORT $STATUS_PORT; do
    if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then left="$left $port"; fi
  done
  [[ -z $left ]] || die "something still listens on this run's port(s):$left"
  echo "cleaned up; evidence kept in $RUN_DIR/evidence"
}

command=${1:-}
shift || true
case $command in
  launch | doctor | check | page | cli | stop | start | journey | cleanup) "cmd_$command" "$@" ;;
  *)
    sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
