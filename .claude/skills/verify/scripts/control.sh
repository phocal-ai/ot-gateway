#!/usr/bin/env bash
# The control script of the verify skill: one verification run of OT Gateway, driven like a user.
#
#   control.sh launch                 # broker, devices and gateway as three processes; waits until every device is ok
#   control.sh doctor                 # read-only: is this run's instance worth driving?
#   control.sh check [label]          # status, messages and events, as the CLI shows them, with their verdicts
#   control.sh page [label]           # the status page driven with Playwright: screenshots and ARIA snapshots
#   control.sh cli <args…>            # any ot-gateway command against this run's gateway, transcript kept
#   control.sh cfg <args…>            # any ot-gateway command that takes a config, with this run's (write, config set…)
#   control.sh stop broker|devices    # a fault: stop one of this run's processes by its recorded PID
#   control.sh start broker|devices   # and start it again
#   control.sh journey broker-outage  # the broker goes away and comes back: outbox fills, drains, nothing lost
#   control.sh journey device-outage  # the devices go away and come back: reads fail, recover, COV resubscribes
#   control.sh journey command        # a guarded command: written, refused by the CLI, refused by the gateway
#   control.sh journey config-save    # Settings page saves, a conflict with config set, config undo, a rollback
#   control.sh cleanup                # stop this run's processes and remove its data; the evidence stays
#
# A run lives in .verify/<run-id>/ (gitignored): run.env (ports and PIDs), gateway.json, logs/, evidence/ and
# data/ (the buffer and history, removed by cleanup). .verify/current names the run the commands act on.
# Only processes this run started are ever stopped, by the PIDs in run.env, never by name.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../../../.." && pwd)
scripts=$repo/.claude/skills/verify/scripts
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
# ot-gateway itself, the way a run starts it: from the run's directory and without OT_GATEWAY_ENV_FILE, so the
# gateway and the CLI load no ot-gateway.env from the checkout (./ or config/) or the developer's shell, only what the
# run's gateway.json says. It execs, so call it in a subshell, `(gateway_node …) &`: the PID $! gives is the gateway's
# own (env and node exec in turn), which `ours` recognises by its command line.
gateway_node() {
  cd "$RUN_DIR" || exit 1
  exec env -u OT_GATEWAY_ENV_FILE node --max-semi-space-size=4 "$repo/apps/gateway/src/main.ts" "$@"
}
# A recorded PID counts only while it is still this run's process: its command line names this run's config.
# A PID the system gave to another process since (a crash, a reboot, a cleanup days later) is never signalled.
ours() {
  local pid=${1:-} command
  [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null || return 1
  if [[ -r /proc/$pid/cmdline ]]; then command=$(tr '\0' ' ' <"/proc/$pid/cmdline"); else command=$(ps -o command= -p "$pid" 2>/dev/null || true); fi
  [[ $command == *"$RUN_DIR/gateway.json"* ]]
}
alive() { ours "$@"; }
stop_pid() {
  local pid=${1:-} signal=${2:-TERM}
  ours "$pid" || return 0
  kill "-$signal" "$pid" 2>/dev/null || return 0
  for _ in $(seq 40); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.25; done
  kill -KILL "$pid" 2>/dev/null || true
  for _ in $(seq 20); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.25; done
}

start_part() {
  local part=$1 key
  key=$(printf '%s' "$part" | tr '[:lower:]' '[:upper:]')_PID
  if alive "${!key:-}"; then die "$part already runs as ${!key}: control.sh stop $part first"; fi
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
  # Always through turbo: a cache hit when the page's sources are unchanged, a rebuild after a pull that changed them,
  # so a run never serves a page older than the checkout.
  # Without telemetry, as CI builds it: a run sends nothing to Vercel or Next.js.
  NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 pnpm exec turbo run build --filter=@ot-gateway/web --output-logs=errors-only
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
  (gateway_node "$RUN_DIR/gateway.json" ${VERIFY_GATEWAY_ARGS:-}) >"$RUN_DIR/logs/gateway.log" 2>&1 &
  set_env GATEWAY_PID $!
  note "launch $id: broker $BROKER_PID, devices $DEVICES_PID, gateway $GATEWAY_PID, status page $URL"
  wait_status ready 90 "every device ok"
  set_env READY "$(date +%s)"
  note "ready: /api/status answers, the broker is connected and every device is ok"
  echo "$RUN_DIR"
}

cmd_doctor() {
  load_run
  local failed=0
  for part in gateway broker devices; do
    local key
    key=$(printf '%s' "$part" | tr '[:lower:]' '[:upper:]')_PID
    if alive "${!key:-}"; then
      echo "ok    $part process ${!key}"
    else
      echo "FAIL  $part process not running (${!key:-no PID})"
      failed=1
    fi
  done
  node "$scripts/api.mjs" "$URL" doctor "$RUN_DIR" || failed=1
  return $failed
}

# One ot-gateway command with the flags it is given last, its transcript kept in evidence/cli-<time>-<args>.txt.
run_cli() {
  local -a flags=()
  while [[ ${1:-} != -- ]]; do
    flags+=("$1")
    shift
  done
  shift
  local name file status=0
  name=$(printf '%s' "$*" | tr -c 'a-zA-Z0-9-' '-' | cut -c1-60)
  file=$RUN_DIR/evidence/cli-$(date +%H%M%S)-$name.txt
  echo "\$ pnpm -s ot-gateway $* ${flags[*]}" >"$file"
  (gateway_node "$@" "${flags[@]}") >>"$file" 2>&1 || status=$?
  echo "[exit $status]" >>"$file"
  cat "$file"
  return $status
}
cmd_cli() {
  load_run
  run_cli --url "$URL" -- "$@"
}
# For the commands that read or edit the config rather than ask the gateway: write, publish, config set|undo, read.
cmd_cfg() {
  load_run
  run_cli --config "$RUN_DIR/gateway.json" -- "$@"
}

# check [label] [--caused broker,devices,config] [--since <unix-ms>]
cmd_check() {
  load_run
  wait_first_minute
  local label=${1:-check}
  shift || true
  node "$scripts/check.mjs" "$URL" "$RUN_DIR" "$label" "$@"
}

# page [label] [--expect ok|broker-down]
cmd_page() {
  load_run
  local label=${1:-page}
  shift || true
  # Every response carries the security headers (apps/gateway/src/Status.ts SECURITY_HEADERS): the page and the API.
  # A missing header fails the drive (return 1), not the script: the broker-outage journey calls this with the broker
  # stopped and must still start it again.
  local path headers missing want
  for path in / /api/status; do
    headers=$(curl -sSI "$URL$path" | tr -d '\r' | tr '[:upper:]' '[:lower:]') || {
      echo "FAIL  page security headers: $URL$path did not answer"
      return 1
    }
    echo "$headers" >"$RUN_DIR/evidence/$label-headers${path//\//-}.txt"
    missing=""
    for want in "content-security-policy: frame-ancestors 'none'" "x-frame-options: deny" "x-content-type-options: nosniff" \
      "referrer-policy: no-referrer" "cross-origin-opener-policy: same-origin" "cross-origin-resource-policy: same-origin"; do
      [[ $headers == *"$want"* ]] || missing+=" ${want%%:*}"
    done
    if [[ -n $missing ]]; then
      echo "FAIL  page security headers: $path lacks$missing"
      return 1
    fi
    echo "ok    page security headers on $path"
  done
  node "$scripts/page.mjs" "$URL" "$RUN_DIR/evidence/$label" --config "$RUN_DIR/gateway.json" "$@"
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

# The aggregated points publish once a minute: a check before the first minute counts their topics as missing.
# Counted from ready, when the first reads came in: the first full minute after them holds a window with values.
wait_first_minute() {
  local wait=$((${READY:-$STARTED} + 65 - $(date +%s)))
  if ((wait > 0)); then
    echo "waiting $wait s for the first minute of values"
    sleep "$wait"
  fi
}

# The broker goes away for longer than a publish interval (values are sent once a minute), so values queue in the
# outbox; it comes back, the outbox drains, and every value the gateway queued reached the broker.
journey_broker_outage() {
  local outage=${VERIFY_OUTAGE_SECONDS:-75}
  node "$scripts/api.mjs" "$URL" wait ready || die "not ready before the journey: control.sh doctor"
  wait_first_minute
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
  # A failure here must not leave the broker down: the rest runs, and the journey fails at its end.
  # Exit 1 alone could also be an unreachable gateway: the transcript must name the broker.
  local failed=0 exit_code=0 transcript
  transcript=$(cmd_cli status --all) || exit_code=$?
  if ((exit_code == 1)) && grep -q "broker not connected" <<<"$transcript"; then
    note "ok status exits 1 while the broker is down: broker not connected"
  else
    note "FAIL status exited $exit_code while the broker is down, expected 1 with \"broker not connected\""
    failed=1
  fi
  cmd_page broker-outage-2-page-during --expect broker-down || failed=1
  note "outbox before the broker returns: $(node "$scripts/api.mjs" "$URL" get /api/status | node "$scripts/outbox.mjs" rows) row(s)"
  cmd_start broker
  wait_status drained 60 "the outbox drains"
  note "the broker is back and the outbox is empty"
  node "$scripts/api.mjs" "$URL" get /api/status >"$RUN_DIR/evidence/broker-outage-3-status-after.json"
  node "$scripts/outbox.mjs" broker-outage "$URL" "$RUN_DIR" "$down_at" || failed=1
  cmd_check broker-outage-4-after --caused broker || failed=1
  cmd_page broker-outage-6-page-after || failed=1
  ((failed == 0)) || die "broker-outage: a step failed (see above and $RUN_DIR/evidence)"
  note "broker-outage passed"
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
  # What a person reads: both named failing with their reason, the simulator (inside the gateway) still ok, exit 1.
  # The Modbus device's first error after the kill can be a closed connection; by the time the BACnet device fails too
  # (about 15 s later, after its retries) the reconnects have been refused, so its latest error is a refusal.
  local transcript
  transcript=$(cmd_cli status --all || true)
  [[ $transcript == *"[exit 1]"* ]] || die "status --all did not exit 1 with the devices down"
  grep -qE '^ +energy-meter-1 +failing .*connection refused' <<<"$transcript" || die "status: energy-meter-1 not failing with connection refused"
  grep -qE '^ +heat-pump-1 +failing .*no reply from device [0-9]+ at .* within 3 s' <<<"$transcript" || die "status: heat-pump-1 not failing with no reply within 3 s"
  grep -qE '^ +ahu-controller +failing ' <<<"$transcript" || die "status: ahu-controller not failing"
  grep -qE '^ +pv-inverter-1 +ok ' <<<"$transcript" || die "status: pv-inverter-1 (the simulator) not ok"
  note "status --all: energy-meter-1 connection refused, heat-pump-1 no reply within 3 s, ahu-controller failing, pv-inverter-1 ok, exit 1"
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
  note "device-outage passed"
}

# A line of the broker's log (every message it received, "topic payload") after line $1 that starts with $2.
broker_saw() {
  local after=$1 prefix=$2
  tail -n +$((after + 1)) "$RUN_DIR/logs/broker.log" | grep -F -- "$prefix" | head -n 1
}
# Wait up to $3 seconds for broker_saw; the line, or a failure.
wait_broker() {
  local after=$1 prefix=$2 timeout=$3 line deadline=$(($(date +%s) + $3))
  until line=$(broker_saw "$after" "$prefix") && [[ -n $line ]]; do
    (($(date +%s) < deadline)) || return 1
    sleep 0.5
  done
  echo "$line"
}

# A guarded command (the setpoint config.mjs makes writable, 15 to 25 °C) the way a consumer sends one: `write` waits
# for the result, a raw message on the $set topic is what any MQTT client sends. The guard refuses what is out of
# range or not writable before a device sees it; the device's value shows what reached it.
journey_command() {
  node "$scripts/api.mjs" "$URL" wait ready || die "not ready before the journey: control.sh doctor"
  local prefix setpoint flow failed=0 logged line
  # The topic prefix as packages/core/src/Topic.ts resolves it: the config's topicPrefix, or v1/{site}/{building}.
  prefix=$(node -p 'const c = require(process.argv[1]); (c.topicPrefix ?? "v1/{site}/{building}").replaceAll("{site}", c.site).replaceAll("{building}", c.building)' "$RUN_DIR/gateway.json")
  setpoint=$prefix/heat-pump-1/setpoint
  flow=$prefix/heat-pump-1/flow-temp
  # A value the device does not hold yet: the setpoint publishes on change, so writing the same one sends nothing.
  local value held
  held=$(cmd_cfg read heat-pump-1/setpoint | grep -oE "setpoint +[0-9.]+" | grep -oE "[0-9.]+$" || true)
  value=$((16 + RANDOM % 9)).5
  [[ $value == "$held" ]] && value=$((16 + (${value%.5} - 15) % 9)).5
  logged=$(wc -l <"$RUN_DIR/logs/broker.log")
  note "command: write heat-pump-1/setpoint $value"
  if cmd_cfg write heat-pump-1/setpoint "$value"; then :; else failed=1; fi
  if line=$(wait_broker "$logged" "$setpoint/\$set/result {\"status\":\"written\",\"value\":$value" 5); then
    echo "ok    the broker received the result: $line"
  else
    echo "FAIL  no written result for $value on $setpoint/\$set/result in logs/broker.log"
    failed=1
  fi
  if line=$(wait_broker "$logged" "$setpoint {\"value\":$value," 15); then
    echo "ok    the broker received the new value: $line"
  else
    echo "FAIL  the broker received no value $value on $setpoint within 15 s"
    failed=1
  fi
  cmd_cfg read heat-pump-1/setpoint | grep -qE "setpoint +$value " && echo "ok    the device holds $value (read)" ||
    { echo "FAIL  the device does not hold $value"; failed=1; }

  note "command: refused by the CLI (out of range, not writable)"
  if cmd_cfg write heat-pump-1/setpoint 30; then echo "FAIL  write 30 exited 0"; failed=1; else echo "ok    write 30 refused"; fi
  if cmd_cfg write heat-pump-1/flow-temp 30; then echo "FAIL  write flow-temp exited 0"; failed=1; else echo "ok    write flow-temp refused"; fi

  note "command: refused by the gateway's guard (raw messages on the \$set topics)"
  logged=$(wc -l <"$RUN_DIR/logs/broker.log")
  cmd_cfg publish "$setpoint/\$set" '{"value":30}' >/dev/null || failed=1
  cmd_cfg publish "$flow/\$set" '{"value":30}' >/dev/null || failed=1
  for expected in "$setpoint/\$set/result {\"status\":\"rejected\",\"reason\":\"out-of-range\"" \
    "$flow/\$set/result {\"status\":\"rejected\",\"reason\":\"not-writable\""; do
    if line=$(wait_broker "$logged" "$expected" 10); then
      echo "ok    the gateway refused: $line"
    else
      echo "FAIL  no result in logs/broker.log starting: $expected"
      failed=1
    fi
  done
  cmd_cfg read heat-pump-1/setpoint | grep -qE "setpoint +$value " && echo "ok    the device still holds $value" ||
    { echo "FAIL  the device no longer holds $value after the refused writes"; failed=1; }
  cmd_cli events --since 10m >/dev/null || true
  grep -A20 "^commands" "$(ls -t "$RUN_DIR"/evidence/cli-*-events-* | head -n 1)" >"$RUN_DIR/evidence/command-events.txt" || true
  grep -qE "heat-pump-1/setpoint +rejected: out-of-range" "$RUN_DIR/evidence/command-events.txt" &&
    grep -qE "heat-pump-1/flow-temp +rejected: not-writable" "$RUN_DIR/evidence/command-events.txt" &&
    echo "ok    events lists the commands (evidence/command-events.txt)" ||
    { echo "FAIL  events does not list the refused commands"; failed=1; }
  ((failed == 0)) || die "command: a step failed (see above and $RUN_DIR/evidence)"
  note "command passed"
}

# Config saves through both doors: the Settings page saves and applies; config set saves for a restart; a page save
# over a file it had not read is refused; config undo brings the .bak back; a save that cannot start rolls back.
journey_config_save() {
  node "$scripts/api.mjs" "$URL" wait ready || die "not ready before the journey: control.sh doctor"
  local failed=0 config=$RUN_DIR/gateway.json file runs from from_last
  from=$(now_ms)
  # The saves apply configs and one fails to: events the check after it allows (check.mjs --caused config).
  [[ ,${CAUSED:-}, == *,config,* ]] || set_env CAUSED "${CAUSED:+$CAUSED,}config"
  note "config-save: a save from the Settings page, then one over an edit by config set"
  node "$scripts/settings.mjs" "$URL" "$RUN_DIR/evidence/config-save" --config "$config" save conflict || failed=1
  runs=$(node "$scripts/api.mjs" "$URL" get /api/config | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const x of JSON.parse(s).sections)for(const e of x.entries)if(x.key==="gateway"&&e.key==="healthIntervalMs")console.log(e.value)})') || failed=1
  echo "      the gateway runs healthIntervalMs $runs; config set's 45000 waits for a restart"
  note "config-save: config undo"
  cmd_cfg config undo || failed=1
  file=$(node -p 'require(process.argv[1]).healthIntervalMs' "$config") || failed=1
  if [[ -n $runs && $file == "$runs" ]]; then
    echo "ok    config undo: the file holds healthIntervalMs $file again, what the gateway runs"
  else
    echo "FAIL  config undo: the file holds $file, the gateway runs $runs"
    failed=1
  fi
  note "config-save: the buffer's size, the history turned off, and the page's Undo"
  node "$scripts/settings.mjs" "$URL" "$RUN_DIR/evidence/config-save" --config "$config" blocks undo || failed=1
  note "config-save: a save the gateway cannot start (a port the BACnet device holds)"
  node "$scripts/settings.mjs" "$URL" "$RUN_DIR/evidence/config-save" --config "$config" --taken-port "$BACNET_DEVICE_PORT" rollback || failed=1
  # The rollback applies the previous config again, which starts the publish windows again too.
  from_last=$(now_ms)
  cmd_doctor >/dev/null && echo "ok    doctor: the gateway runs on, every device ok" || { echo "FAIL  doctor after the rollback"; failed=1; }
  # An applied config starts the devices' publish windows again: the aggregated values come a minute later.
  local wait=$((65 - ($(now_ms) - from_last) / 1000))
  ((wait > 0)) && echo "waiting $wait s for a minute of values after the saves" && sleep "$wait"
  cmd_check config-save-after --caused config --since "$from" || failed=1
  ((failed == 0)) || die "config-save: a step failed (see above and $RUN_DIR/evidence)"
  note "config-save passed"
}

cmd_journey() {
  load_run
  case ${1:-} in
    broker-outage) journey_broker_outage ;;
    device-outage) journey_device_outage ;;
    command) journey_command ;;
    config-save) journey_config_save ;;
    *) die "journey broker-outage|device-outage|command|config-save" ;;
  esac
}

cmd_cleanup() {
  load_run
  local logged
  logged=$(wc -l <"$RUN_DIR/logs/devices.log" 2>/dev/null || echo 0)
  stop_pid "${GATEWAY_PID:-}" INT
  set_env GATEWAY_PID ""
  # A gateway that stops cancels its COV subscriptions (Cov.tla StopClears): the device logs 0 held within 3 s.
  if alive "${DEVICES_PID:-}"; then
    for _ in $(seq 12); do
      tail -n +$((logged + 1)) "$RUN_DIR/logs/devices.log" | grep -q "0 COV subscription(s) held" && break
      sleep 0.25
    done
    if tail -n +$((logged + 1)) "$RUN_DIR/logs/devices.log" | grep "0 COV subscription(s) held" >>"$RUN_DIR/evidence/cleanup-cov.txt"; then
      note "gateway stopped, COV cleared: $(tail -n 1 "$RUN_DIR/evidence/cleanup-cov.txt")"
    else
      note "gateway stopped; the device logged no cleared COV subscription within 3 s"
    fi
  fi
  stop_part devices
  stop_part broker
  rm -rf "$RUN_DIR/data"
  local left=""
  for port in $MQTT_PORT $MODBUS_PORT $STATUS_PORT; do
    for _ in 1 2 3 4; do
      (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null || continue 2
      sleep 0.5
    done
    left="$left $port"
  done
  [[ -z $left ]] || die "something still listens on this run's port(s):$left"
  echo "cleaned up; evidence kept in $RUN_DIR/evidence"
}

command=${1:-}
shift || true
case $command in
  launch | doctor | check | page | cli | cfg | stop | start | journey | cleanup) "cmd_$command" "$@" ;;
  *)
    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
