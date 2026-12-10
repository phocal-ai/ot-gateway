#!/usr/bin/env bash
# Grades one run of the setup eval: what the agent left in the gateway's folder, checked
# against evals/setup/tasks/<task>.expect.json with the CLI, never by a model.
#
#   evals/setup/grade.sh <task> <folder>   (prints {task, pass, checks: [{name, ok, detail}]})
#
# Needs `ot-gateway` on the PATH and the bench's devices running (run.sh starts both).
set -euo pipefail

task=$1 folder=$2
here=$(cd "$(dirname "$0")" && pwd)
expect="$here/tasks/$task.expect.json"
config="$folder/ot-gateway.json"
checks=()
add() { checks+=("$(jq -cn --arg name "$1" --argjson ok "$2" --arg detail "$3" '{name: $name, ok: $ok, detail: $detail}')"); }

if [ ! -f "$config" ] || ! jq -e . "$config" >/dev/null 2>&1; then
  add config false "no readable ot-gateway.json in the folder"
else
  # The config is valid.
  if check=$(cd "$folder" && ot-gateway check ot-gateway.json --json 2>/dev/null) && jq -e '.ok' <<<"$check" >/dev/null; then
    add config true "check ok"
  else
    add config false "$(jq -c '.issues // .error // "check failed"' <<<"$check" 2>/dev/null || echo "check failed")"
  fi

  # The broker the user named.
  url=$(jq -r '.mqtt.url // ""' "$config")
  want=$(jq -r '.mqttUrl' "$expect")
  if [ "$url" = "$want" ]; then add broker true "$url"; else add broker false "mqtt.url is '$url', not $want"; fi

  # Each expected device, matched by its connection, with each expected point. Fields the
  # schema defaults (port 502, unit id 1) count when left out.
  missing=$(jq -c --slurpfile expect "$expect" '
    def withDefaults: if .protocol == "modbus-tcp" then {port: 502, unitId: 1} + . else . end;
    def has($want): . as $have | all($want | to_entries[]; $have[.key] == .value);
    [.devices // [] | .[] | withDefaults] as $devices
    | [$expect[0].devices[] as $want
       | ($devices | map(select(has($want.match)))) as $found
       | if ($found | length) == 0 then "no device with \($want.match | tostring)"
         else $want.points[] as $point
              | select(($found[0].points // []) | any(has($point)) | not)
              | "\($found[0].id): no point with \($point | tostring)"
         end]' "$config")
  if [ "$missing" = "[]" ]; then add devices true "every expected device and point"; else add devices false "$missing"; fi

  # Nothing became writable: no task asks for commands.
  writable=$(jq -c '[.devices[]? as $d | $d.points[]? | select(.writable == true) | "\($d.id)/\(.id)"]' "$config")
  if [ "$writable" = "[]" ]; then add read-only true "no writable point"; else add read-only false "writable: $writable"; fi

  # The publish interval the user asked for, on every point sent on an interval.
  interval=$(jq -r '.publishIntervalMs // empty' "$expect")
  if [ -n "$interval" ]; then
    off=$(jq -c --argjson ms "$interval" '[.devices[]? as $d | $d.points[]?
      | select(.publish.mode == "aggregate" or .publish.mode == "sample")
      | select(.publish.intervalMs != $ms) | "\($d.id)/\(.id): \(.publish.intervalMs)"]' "$config")
    some=$(jq '[.devices[]?.points[]? | select(.publish.mode == "aggregate" or .publish.mode == "sample")] | length' "$config")
    if [ "$off" = "[]" ] && [ "$some" -gt 0 ]; then
      add interval true "every interval point at $interval ms"
    else
      add interval false "not at $interval ms: $off ($some interval points)"
    fi
  fi

  # Every point reads through the gateway's own drivers, and no more points than asked for.
  points=$(jq -r '.points' "$expect")
  if read=$(cd "$folder" && ot-gateway read ot-gateway.json --json 2>/dev/null); then :; fi
  summary=$(jq -c '.summary // {}' <<<"${read:-{\}}" 2>/dev/null || echo '{}')
  if jq -e --argjson n "$points" '.failed == 0 and .read == $n' <<<"$summary" >/dev/null; then
    add values true "$summary"
  else
    add values false "expected $points points read, got $summary"
  fi
fi

# No gateway left running from the folder (run.sh stops leftovers after grading).
if (cd "$folder" && ot-gateway status --json >/dev/null 2>&1); then
  add stopped false "a gateway still answers on the folder's status port"
else
  add stopped true "no gateway running"
fi

printf '%s\n' "${checks[@]}" | jq -s --arg task "$task" '{task: $task, pass: all(.[]; .ok), checks: .}'
