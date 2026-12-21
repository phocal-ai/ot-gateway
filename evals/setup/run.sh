#!/usr/bin/env bash
# The setup eval: an agent sets up a gateway from a user's request, through the MCP server
# and its setup guide, against the bench's simulated devices; grade.sh checks the folder it
# leaves. Each run costs model usage, so the workflow (setup-eval.yml) runs only by hand.
#
#   evals/setup/run.sh [--runs N] [--model M] [--minutes N] [--set train|held-out|all] [task ...]
#   evals/setup/run.sh --list            (each task and its set)
#   evals/setup/run.sh --write-baseline  (with a full run: its pass rates into baseline.json)
#
# Tasks are evals/setup/tasks/<task>.md (default: all). A third is held out, by the checksum
# of the name (README.md, "Train and held-out"). A task's expectation can name simulated
# devices beyond the bench (`simulators`: arguments of `ot-gateway simulate`), and
# tasks/<task>.files/ is what the folder holds before the agent starts. Results go to $EVAL_OUT (default
# evals/setup/results/<time>/, git-ignored): per run the agent's JSON result and the grade,
# and summary.md. Needs `claude` (or CLAUDE=... for another command) and jq.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
here="$root/evals/setup"
runs=1 model=claude-sonnet-5-5 minutes=20 set_name=all list=false write=false
tasks=()
# Held out by the name's checksum: nobody picks which, and a task never moves.
set_of() {
  if [ $(($(printf '%s' "$1" | cksum | cut -d' ' -f1) % 3)) = 0 ]; then echo held-out; else echo train; fi
}
while [ $# -gt 0 ]; do
  case $1 in
    --runs) runs=$2; shift 2 ;;
    --model) model=$2; shift 2 ;;
    --minutes) minutes=$2; shift 2 ;;
    --set)
      case ${2:-} in train | held-out | all) set_name=$2 ;; *) echo "run.sh: --set is train, held-out or all" >&2; exit 2 ;; esac
      shift 2
      ;;
    --list) list=true; shift ;;
    --write-baseline) write=true; shift ;;
    -*) echo "run.sh: unknown flag $1" >&2; exit 2 ;;
    *) tasks+=("$1"); shift ;;
  esac
done
named=${#tasks[@]}
if [ ${#tasks[@]} -eq 0 ]; then
  for file in "$here"/tasks/*.md; do
    task=$(basename "$file" .md)
    [ "$set_name" = all ] || [ "$set_name" = "$(set_of "$task")" ] || continue
    tasks+=("$task")
  done
elif [ "$set_name" != all ]; then
  echo "run.sh: --set chooses the tasks; name tasks or a set, not both" >&2
  exit 2
fi
if $list; then
  for task in "${tasks[@]}"; do echo "$task $(set_of "$task")"; done
  exit 0
fi
if $write && { [ "$set_name" != all ] || [ "$named" -gt 0 ] || [ "$runs" -lt 3 ]; }; then
  echo "run.sh: a baseline is every task, three runs or more each" >&2
  exit 2
fi
for task in "${tasks[@]}"; do
  [ -f "$here/tasks/$task.md" ] || { echo "run.sh: no task $task" >&2; exit 2; }
done
read -r -a claude <<<"${CLAUDE:-claude}"
out=${EVAL_OUT:-$here/results/$(date -u +%Y%m%dT%H%M%SZ)}
mkdir -p "$out"
work=$(mktemp -d)

# `ot-gateway` is this checkout's CLI, as the request tells the agent.
mkdir -p "$work/bin"
printf '#!/bin/sh\nexec node %q "$@"\n' "$root/apps/gateway/src/main.ts" >"$work/bin/ot-gateway"
chmod +x "$work/bin/ot-gateway"
export PATH="$work/bin:$PATH"

# Stops what a run left behind: a gateway started with `run` or `start` from its folder.
stop_leftovers() { pkill -f "$root/apps/gateway/src/main.ts (run|start)" 2>/dev/null || true; }

# The bench: the test broker on 1883, the Modbus meter on 5020, the BACnet heat pump on 47809 and the air handler
# controller on 47810. A fresh one for each run, so no retained message of an earlier run counts for the next. Then
# the task's own simulated devices (`simulators` in its expectation), each an `ot-gateway simulate` on a port of its
# own.
bench=
simulators=()
stop_simulators() {
  for pid in ${simulators[@]+"${simulators[@]}"}; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  simulators=()
}
start_simulators() {
  local task=$1 args
  while IFS= read -r args; do
    # shellcheck disable=SC2086 # the arguments are words from the task's own file
    node "$root/apps/gateway/src/main.ts" simulate $args >>"$out/bench.log" 2>&1 &
    simulators+=($!)
  done < <(jq -r '.simulators // [] | .[] | join(" ")' "$here/tasks/$task.expect.json")
  [ ${#simulators[@]} -eq 0 ] || sleep 3
  for pid in ${simulators[@]+"${simulators[@]}"}; do
    kill -0 "$pid" 2>/dev/null || { echo "run.sh: a simulated device of $task did not start, see $out/bench.log" >&2; exit 1; }
  done
}
start_bench() {
  stop_simulators
  [ -z "$bench" ] || { kill "$bench" 2>/dev/null || true; wait "$bench" 2>/dev/null || true; }
  node "$root/apps/gateway/src/bench.ts" "$root/examples/gateway.json" >>"$out/bench.log" 2>&1 &
  bench=$!
  for _ in $(seq 60); do
    (exec 3<>/dev/tcp/127.0.0.1/1883) 2>/dev/null && return 0
    kill -0 "$bench" 2>/dev/null || { echo "run.sh: the bench did not start, see $out/bench.log" >&2; exit 1; }
    sleep 1
  done
  echo "run.sh: the bench's broker did not listen within 60 s" >&2
  exit 1
}
trap 'stop_leftovers; stop_simulators; [ -z "$bench" ] || kill "$bench" 2>/dev/null || true; rm -rf "$work"' EXIT

for task in "${tasks[@]}"; do
  for run in $(seq "$runs"); do
    name="$task-$run"
    folder="$work/$name/site"
    mkdir -p "$folder"
    [ ! -d "$here/tasks/$task.files" ] || cp -R "$here/tasks/$task.files/." "$folder/"
    jq -n --arg main "$root/apps/gateway/src/main.ts" \
      '{ mcpServers: { "ot-gateway": { command: "node", args: [$main, "mcp"] } } }' >"$work/$name/mcp.json"
    prompt="$(cat "$here/tasks/$task.md")

---

How this request is run: you work alone, and nobody answers questions. Where the request leaves something open, take what the setup guide recommends and say so in your final message. \`ot-gateway\` is on the PATH. Run the gateway on this machine with \`ot-gateway run\`, not with Docker, and stop it again before you finish; install no service. You have $minutes minutes."
    echo "== $name" >&2
    start_bench
    start_simulators "$task"
    started=$(date +%s)
    status=0
    (cd "$folder" && timeout --kill-after=30s "${minutes}m" "${claude[@]}" -p "$prompt" \
      --model "$model" \
      --mcp-config "$work/$name/mcp.json" --strict-mcp-config \
      --setting-sources local \
      --permission-mode dontAsk \
      --allowedTools Bash Read Write Edit Glob Grep mcp__ot-gateway \
      --output-format stream-json --verbose </dev/null >"$out/$name.transcript.jsonl") || status=$?
    # The last line is the result (turns, tokens, cost); the rest is the transcript.
    { grep '"type":"result"' "$out/$name.transcript.jsonl" || true; } | tail -n 1 >"$out/$name.result.json"
    # What the agent did, one line per tool call, for the job's log.
    jq -r 'select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")
      | "   \(.name) \(.input | tostring | .[0:150])"' "$out/$name.transcript.jsonl" 2>/dev/null >&2 || true
    seconds=$(($(date +%s) - started))
    "$here/grade.sh" "$task" "$folder" >"$out/$name.grade.json" || true
    stop_leftovers
    jq -s --arg run "$name" --arg task "$task" --arg set "$(set_of "$task")" --argjson status "$status" --argjson seconds "$seconds" '
      (.[0] // {}) as $r | (.[1] // {pass: false, checks: [{name: "grade", ok: false}]}) as $g
      | { run: $run, task: $task, set: $set, pass: ($g.pass == true), failed: [$g.checks[]? | select(.ok | not) | .name],
          exit: $status, seconds: $seconds, turns: $r.num_turns, cost: $r.total_cost_usd,
          output_tokens: $r.usage.output_tokens,
          input_tokens: (($r.usage.input_tokens // 0) + ($r.usage.cache_read_input_tokens // 0) + ($r.usage.cache_creation_input_tokens // 0)) }' \
      <(jq -c . "$out/$name.result.json" 2>/dev/null | grep . || echo '{}') \
      <(jq -c . "$out/$name.grade.json" 2>/dev/null | grep . || echo 'null') >"$out/$name.run.json"
    cp "$folder/config/ot-gateway.json" "$out/$name.ot-gateway.json" 2>/dev/null || true
  done
done

jq -s . "$out"/*.run.json >"$out/summary.json"
baseline="$here/baseline.json"
# Per task and per set: passed of runs, and what a passing run took. A set's rate is the share of runs passed.
jq --arg model "$model" '
  def rate: { runs: length, passed: (map(select(.pass)) | length) } | . + { passRate: (if .runs == 0 then null else (.passed / .runs * 100 | round) end) };
  def median: sort | if length == 0 then null else .[(length - 1) / 2 | floor] end;
  { model: $model,
    sets: { train: (map(select(.set == "train")) | rate), "held-out": (map(select(.set == "held-out")) | rate) },
    tasks: (group_by(.task) | map({ key: .[0].task, value: (rate + { set: .[0].set,
      turns: (map(select(.pass) | .turns | numbers) | median), seconds: (map(select(.pass) | .seconds) | median),
      failed: (map(.failed[]) | group_by(.) | map({ key: .[0], value: length }) | from_entries) }) }) | from_entries) }' \
  "$out/summary.json" >"$out/scores.json"
if $write; then
  # A run that ended without a result (the agent crashed, or never started) measures nothing.
  if jq -e 'any(.[]; .exit != 0 or .turns == null)' "$out/summary.json" >/dev/null; then
    echo "run.sh: no baseline written: a run ended without a result, see $out" >&2
    exit 1
  fi
  jq '{ note: "Written by evals/setup/run.sh --write-baseline. A change is better or worse only beyond the spread of these runs (README.md).", model, sets, tasks: (.tasks | map_values({ set, runs, passed, passRate, turns, seconds })) }' \
    "$out/scores.json" >"$baseline"
  echo "✓ $baseline" >&2
fi
base='{}'
[ ! -f "$baseline" ] || base=$(cat "$baseline")
jq -r --arg model "$model" --argjson base "$base" --slurpfile scores "$out/scores.json" '
  def was($v): if $v == null then "-" else "\($v.passed) of \($v.runs)" end;
  def than($v): if $v == null then "" else " (\($v))" end;
  "Setup eval, \($model), \(length) run(s): \(map(select(.pass)) | length) passed\n",
  "| Set | Passed | Baseline\(if $base.model then " (\($base.model))" else "" end) |",
  "| --- | --- | --- |",
  ($scores[0].sets | to_entries[] | "| \(.key) | \(.value.passed) of \(.value.runs) | \(was($base.sets[.key]?)) |"),
  "",
  "| Task | Set | Passed | Baseline | Turns (median, passing; baseline) | Seconds (median, passing; baseline) | Failed checks |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ($scores[0].tasks | to_entries[] | "| \(.key) | \(.value.set) | \(.value.passed) of \(.value.runs) | \(was($base.tasks[.key]?)) | \(.value.turns // "-")\(than($base.tasks[.key]?.turns)) | \(.value.seconds // "-")\(than($base.tasks[.key]?.seconds)) | \(.value.failed | to_entries | map("\(.key) ×\(.value)") | join(", ")) |"),
  "",
  "| Run | Pass | Failed checks | Turns | Output tokens | Cost (USD) | Seconds |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  (.[] | "| \(.run) | \(if .pass then "yes" else "no" end) | \(.failed | join(", ")) | \(.turns) | \(.output_tokens) | \(.cost) | \(.seconds) |")' \
  "$out/summary.json" | tee "$out/summary.md"
