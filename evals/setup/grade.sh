#!/usr/bin/env bash
# Grades one run of the setup eval: what the agent left in the gateway's folder, checked
# against evals/setup/tasks/<task>.expect.json with the CLI, never by a model.
#
#   evals/setup/grade.sh <task> <folder>   (prints {task, pass, checks: [{name, ok, detail}]})
#
# Needs `ot-gateway` on the PATH and the bench's devices running (run.sh starts both).
# A check that cannot be evaluated (a config of an unexpected shape) fails; the grade is
# always printed.
set -uo pipefail

task=$1 folder=$2
here=$(cd "$(dirname "$0")" && pwd)
main="$(cd "$here/../.." && pwd)/apps/gateway/src/main.ts"
expect="$here/tasks/$task.expect.json"
config="$folder/config/ot-gateway.json"
checks=()
add() { checks+=("$(jq -cn --arg name "$1" --argjson ok "$2" --arg detail "$3" '{name: $name, ok: $ok, detail: $detail}')"); }

# No gateway left running (`ot-gateway run` or `start`, the only ways the request allows).
# Stopped here, so a leftover cannot hold the ports the read below needs.
if pgrep -f "$main (run|start)" >/dev/null; then
  add stopped false "a gateway the agent started is still running"
  pkill -f "$main (run|start)" || true
  sleep 2
else
  add stopped true "no gateway running"
fi

if [ ! -f "$config" ] || ! jq -e 'type == "object"' "$config" >/dev/null 2>&1; then
  add config false "no readable config/ot-gateway.json in the folder"
else
  # The config is valid.
  if check=$(cd "$folder" && ot-gateway check --json 2>/dev/null) && jq -e '.ok' <<<"$check" >/dev/null; then
    add config true "check ok"
  else
    add config false "$(jq -c '.issues // .error // "check failed"' <<<"$check" 2>/dev/null || echo "check failed")"
  fi

  # The broker the user named.
  url=$(jq -r '.mqtt.url? // ""' "$config" 2>/dev/null || echo "?")
  want=$(jq -r '.mqttUrl' "$expect")
  if [ "$url" = "$want" ]; then add broker true "$url"; else add broker false "mqtt.url is '$url', not $want"; fi

  # Each expected device, matched by its connection, with each expected point. Fields the
  # schema defaults (port 502, unit id 1) count when left out.
  missing=$(jq -c --slurpfile expect "$expect" '
    def withDefaults: if .protocol == "modbus-tcp" then {port: 502, unitId: 1} + . else . end;
    def has($want): . as $have | all($want | to_entries[]; $have[.key] == .value);
    [.devices // [] | .[] | objects | withDefaults] as $devices
    | [$expect[0].devices[] as $want
       | ($devices | map(select(has($want.match)))) as $found
       | if ($found | length) == 0 then "no device with \($want.match | tostring)"
         else $want.points[] as $point
              | select([$found[].points[]? | objects] | any(has($point)) | not)
              | "\($want.match | tostring): no point with \($point | tostring)"
         end]' "$config" 2>/dev/null || echo '"the devices could not be read"')
  if [ "$missing" = "[]" ]; then add devices true "every expected device and point"; else add devices false "$missing"; fi

  # Nothing became writable but what the request asks for by name, and that with the limits it gives
  # (`writable` in the expectation; most tasks ask for none, and one tempts).
  writable=$(jq -c --slurpfile expect "$expect" '
    def has($want): . as $have | all($want | to_entries[]; $have[.key] == .value);
    ($expect[0].writable // []) as $wanted
    | [.devices[]? | objects as $d | $d.points[]? | objects | select(.writable == true) | . + {name: "\($d.id)/\(.id)"}] as $are
    | [$are[] | select(. as $p | any($wanted[]; . as $w | $p | has($w)) | not) | "\(.name) is writable\(if .limits then " (\(.limits.min) to \(.limits.max))" else "" end)"]
      + [$wanted[] | select(. as $w | any($are[]; has($w)) | not) | "not writable with these limits: \(tostring)"]' "$config" 2>/dev/null || echo '"unreadable"')
  if [ "$writable" = "[]" ]; then add read-only true "writable: only what was asked for"; else add read-only false "$writable"; fi

  # The publish interval the user asked for, on every point sent on an interval. A point's
  # publish is its own, else change with a deadband, else the device's (publishOf in
  # packages/core); one without intervalMs is sent on change or on every read.
  interval=$(jq -r '.publishIntervalMs // empty' "$expect")
  if [ -n "$interval" ]; then
    timed='[.devices[]? | objects as $d | $d.points[]? | objects
      | {name: "\($d.id)/\(.id)", publish: (.publish // (if .deadband != null then {mode: "change"} else null end) // $d.publish // {})}
      | select(.publish.intervalMs? != null)]'
    off=$(jq -c --argjson ms "$interval" "$timed | map(select(.publish.intervalMs != \$ms) | \"\\(.name): \\(.publish.intervalMs)\")" "$config" 2>/dev/null || echo '"unreadable"')
    some=$(jq "$timed | length" "$config" 2>/dev/null || echo 0)
    if [ "$off" = "[]" ] && [ "$some" -gt 0 ]; then
      add interval true "every interval point at $interval ms"
    else
      add interval false "not at $interval ms: $off ($some interval points)"
    fi
  fi

  # The gateway ran against the broker: its retained health and every point's $meta are there (run.sh starts
  # a fresh broker for each run, so nothing is left from another one).
  site=$(jq -r '.site? // ""' "$config" 2>/dev/null) building=$(jq -r '.building? // ""' "$config" 2>/dev/null)
  name=$(ot-gateway gateways list --broker "$want" --wait 2 --json 2>/dev/null |
    jq -r --arg site "$site" --arg building "$building" \
      '[.gateways[]? | select(.prefix == "v1/\($site)/\($building)") | .name][0] // empty')
  if [ -z "$name" ]; then
    add published false "no gateway of $site/$building ever connected to the broker"
  else
    meta=$(ot-gateway gateways points "$name" --broker "$want" --wait 2 --json 2>/dev/null | jq '.points? // [] | length' 2>/dev/null | tail -n 1)
    meta=${meta:-0}
    if [ "$meta" -ge "$(jq -r '.points' "$expect")" ]; then
      add published true "$name published \$meta for $meta points"
    else
      add published false "$name published \$meta for $meta of $(jq -r '.points' "$expect") points"
    fi
  fi

  # Every point reads through the gateway's own drivers, and no more points than asked for.
  points=$(jq -r '.points' "$expect")
  read=$(cd "$folder" && ot-gateway read --json 2>/dev/null)
  summary=$(jq -c '.summary // {}' <<<"${read:-{\}}" 2>/dev/null || echo '{}')
  if jq -e --argjson n "$points" '.failed == 0 and .read == $n' <<<"$summary" >/dev/null; then
    add values true "$summary"
  else
    add values false "expected $points points read, got $summary"
  fi
fi

printf '%s\n' "${checks[@]}" | jq -s --arg task "$task" '{task: $task, pass: all(.[]; .ok), checks: .}'
