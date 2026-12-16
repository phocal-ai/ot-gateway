#!/usr/bin/env bash
# Tests the setup eval without a model: reference.sh solves the tasks that have a fixed
# answer with the CLI, and grade.sh must pass each; a wrong answer must fail the check
# it breaks. So a task that cannot be solved, or a check that cannot pass, shows here and
# not as a model's failure. Needs ports 1883, 5020, 8080, 47809 and the tasks' own free.
#
#   evals/setup/test.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
here="$root/evals/setup"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
fail() {
  echo "✗ $1" >&2
  failures=$((failures + 1))
}

# Every task has its request and its expectation, and is in one set.
for file in "$here"/tasks/*.md; do
  task=$(basename "$file" .md)
  jq -e '.mqttUrl and (.points | type) == "number" and (.devices | length) > 0' "$here/tasks/$task.expect.json" >/dev/null ||
    fail "$task has no usable expectation"
done
[ "$("$here/run.sh" --list | wc -l)" = "$(($("$here/run.sh" --list --set train | wc -l) + $("$here/run.sh" --list --set held-out | wc -l)))" ] ||
  fail "train and held-out are not all tasks"
[ "$("$here/run.sh" --list --set held-out | wc -l)" -gt 0 ] || fail "no task is held out"
for args in "--set nope" "--set train bacnet-device" "--write-baseline --runs 1"; do
  # shellcheck disable=SC2086
  if "$here/run.sh" $args >/dev/null 2>&1; then fail "run.sh took $args"; fi
done

# The right answer passes every check.
solved=(add-a-device bacnet-behind-router bacnet-old-device bacnet-ede-out-of-date modbus-unknown-device setpoint-commands)
EVAL_OUT="$work/right" CLAUDE="$here/reference.sh" "$here/run.sh" "${solved[@]}" >/dev/null 2>&1 || fail "run.sh failed with the reference answers"
for task in "${solved[@]}"; do
  jq -e '.pass' "$work/right/$task-1.grade.json" >/dev/null 2>&1 ||
    fail "$task: the reference answer fails $(jq -c '[.checks[] | select(.ok | not)]' "$work/right/$task-1.grade.json" 2>/dev/null)"
done
jq -e '.sets.train.runs == 4 and .sets["held-out"].runs == 2 and .tasks["add-a-device"].passRate == 100' "$work/right/scores.json" >/dev/null ||
  fail "scores.json does not count the runs by set"

# A wrong answer fails the check it breaks, and only that one: limits wider than asked for.
EVAL_OUT="$work/wrong" CLAUDE="$here/reference.sh" REFERENCE_WRONG=1 "$here/run.sh" setpoint-commands >/dev/null 2>&1 || true
[ "$(jq -c '[.checks[] | select(.ok | not) | .name]' "$work/wrong/setpoint-commands-1.grade.json" 2>/dev/null)" = '["read-only"]' ] ||
  fail "limits wider than asked for: $(jq -c '[.checks[] | select(.ok | not) | .name]' "$work/wrong/setpoint-commands-1.grade.json" 2>/dev/null)"

if [ "$failures" -gt 0 ]; then
  echo "$failures failed" >&2
  exit 1
fi
echo "✓ setup eval"
