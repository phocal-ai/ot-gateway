#!/usr/bin/env bash
# The setup eval: an agent sets up a gateway from a user's request, through the MCP server
# and its setup guide, against the bench's simulated devices; grade.sh checks the folder it
# leaves. Each run costs model usage, so the workflow (setup-eval.yml) runs only by hand.
#
#   evals/setup/run.sh [--runs N] [--model M] [--minutes N] [task ...]
#
# Tasks are evals/setup/tasks/<task>.md (default: all). Results go to $EVAL_OUT (default
# evals/setup/results/<time>/, git-ignored): per run the agent's JSON result and the grade,
# and summary.md. Needs `claude` (or CLAUDE=... for another command) and jq.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
here="$root/evals/setup"
runs=1 model=claude-sonnet-5-5 minutes=20
tasks=()
while [ $# -gt 0 ]; do
  case $1 in
    --runs) runs=$2; shift 2 ;;
    --model) model=$2; shift 2 ;;
    --minutes) minutes=$2; shift 2 ;;
    -*) echo "run.sh: unknown flag $1" >&2; exit 2 ;;
    *) tasks+=("$1"); shift ;;
  esac
done
if [ ${#tasks[@]} -eq 0 ]; then
  for file in "$here"/tasks/*.md; do tasks+=("$(basename "$file" .md)"); done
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

# The bench: the test broker on 1883, the Modbus meter on 5020 and the BACnet heat pump on 47809. A fresh one
# for each run, so no retained message of an earlier run counts for the next.
bench=
start_bench() {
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
trap 'stop_leftovers; [ -z "$bench" ] || kill "$bench" 2>/dev/null || true; rm -rf "$work"' EXIT

for task in "${tasks[@]}"; do
  for run in $(seq "$runs"); do
    name="$task-$run"
    folder="$work/$name/site"
    mkdir -p "$folder"
    jq -n --arg main "$root/apps/gateway/src/main.ts" \
      '{ mcpServers: { "ot-gateway": { command: "node", args: [$main, "mcp"] } } }' >"$work/$name/mcp.json"
    prompt="$(cat "$here/tasks/$task.md")

---

How this request is run: you work alone, and nobody answers questions. Where the request leaves something open, take what the setup guide recommends and say so in your final message. \`ot-gateway\` is on the PATH. Run the gateway on this machine with \`ot-gateway run\`, not with Docker, and stop it again before you finish; install no service. You have $minutes minutes."
    echo "== $name" >&2
    start_bench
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
    jq -s --arg run "$name" --arg task "$task" --argjson status "$status" --argjson seconds "$seconds" '
      (.[0] // {}) as $r | (.[1] // {pass: false, checks: [{name: "grade", ok: false}]}) as $g
      | { run: $run, task: $task, pass: ($g.pass == true), failed: [$g.checks[]? | select(.ok | not) | .name],
          exit: $status, seconds: $seconds, turns: $r.num_turns, cost: $r.total_cost_usd,
          output_tokens: $r.usage.output_tokens,
          input_tokens: (($r.usage.input_tokens // 0) + ($r.usage.cache_read_input_tokens // 0) + ($r.usage.cache_creation_input_tokens // 0)) }' \
      <(jq -c . "$out/$name.result.json" 2>/dev/null || echo '{}') \
      <(jq -c . "$out/$name.grade.json" 2>/dev/null || echo 'null') >"$out/$name.run.json"
    cp "$folder/config/ot-gateway.json" "$out/$name.ot-gateway.json" 2>/dev/null || true
  done
done

jq -s . "$out"/*.run.json >"$out/summary.json"
jq -r --arg model "$model" '
  "Setup eval, \($model), \(length) run(s): \(map(select(.pass)) | length) passed\n",
  "| Run | Pass | Failed checks | Turns | Output tokens | Cost (USD) | Seconds |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  (.[] | "| \(.run) | \(if .pass then "yes" else "no" end) | \(.failed | join(", ")) | \(.turns) | \(.output_tokens) | \(.cost) | \(.seconds) |")' \
  "$out/summary.json" | tee "$out/summary.md"
