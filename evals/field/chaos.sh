#!/usr/bin/env bash
# The chaos loop: break the bench in ways this script chose, record each round with
# run --debug, and hold `ot-gateway debug analyze` to what was done. The script knows
# what it broke, so no person labels anything:
#
# - a round where nothing was broken has no finding;
# - every fault shows in the findings it must show in (expected, below);
# - nothing else is said: a finding that is neither expected nor known noise is new, and
#   is either a bug the fault brought out or a line the analysis should not print.
#
#   evals/field/chaos.sh [--rounds N] [--seed N] [--keep <folder>]
#   evals/field/chaos.sh --labels [devices] [broker]   (the labels a round with these faults gets)
#   evals/field/chaos.sh --grade <folder>              (the rules on rounds kept before)
#
# A seed gives the same rounds again (which faults, how long, in which order). Exit 1 when
# a rule above breaks, with the seed and the round to run again; --keep leaves each round
# as a case (recording and labels) for evals/field/run.sh, FIELD_CASES_DIR=<folder>.
# A round takes two to three minutes of real time. Uses the verify bench
# (.claude/skills/verify/scripts/control.sh), so no other verify run at the same time.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
control="$root/.claude/skills/verify/scripts/control.sh"
die() {
  echo "chaos: $1" >&2
  exit 2
}

rounds=4 seed=$(date +%s) keep="" grade="" labels=false
while [ $# -gt 0 ]; do
  case $1 in
    --labels) labels=true && shift && break ;;
    --grade) [ -d "${2:-}" ] || die "--grade needs a folder of rounds" && grade=$2 && shift 2 ;;
    --rounds) [[ ${2:-} =~ ^[1-9][0-9]?$ ]] || die "--rounds is 1 to 99" && rounds=$2 && shift 2 ;;
    --seed) [[ ${2:-} =~ ^[0-9]+$ ]] || die "--seed is a number" && seed=$2 && shift 2 ;;
    --keep) [ -n "${2:-}" ] || die "--keep needs a folder" && keep=$2 && shift 2 ;;
    *) die "takes --rounds <n>, --seed <n> and --keep <folder>, not $1" ;;
  esac
done

# What each fault must show as, and what it is known to show as beside that. A label
# with a kind alone takes every finding of that kind, whatever device it names.
labels_of() {
  local expected='[]' noise='[]' fault
  for fault in "$@"; do
    case $fault in
      devices)
        expected=$(jq -c '. + [
          { kind: "requests-failed" }, { kind: "cycles-failed" },
          { kind: "log", subject: "WARN BACnet device stopped answering" },
          { kind: "log", subject: "WARN device read failed" }]' <<<"$expected")
        noise=$(jq -c '. + [{ kind: "requests-slow" }, { kind: "requests-resent" }]' <<<"$noise")
        ;;
      broker)
        expected=$(jq -c '. + [
          { kind: "log", subject: "WARN MQTT connection lost" },
          { kind: "log", subject: "WARN MQTT connect failed, retrying" }]' <<<"$expected")
        noise=$(jq -c '. + [{ kind: "log", subject: "WARN health publish failed" }]' <<<"$noise")
        ;;
    esac
  done
  jq -n --argjson expected "$expected" --argjson noise "$noise" --arg what "chaos: ${*:-nothing broken}" \
    '{ format: 1, source: "simulator", what: $what, expected: ($expected | unique), noise: ($noise | unique), missed: [], todo: [] }'
}

if $labels; then
  for fault in "$@"; do [ "$fault" = devices ] || [ "$fault" = broker ] || die "a fault is devices or broker, not $fault"; done
  labels_of "$@"
  exit 0
fi

work=$(mktemp -d)
launched=false
finish() {
  ! $launched || "$control" cleanup >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap finish EXIT
# Graded as the field eval grades a person's cases, on these rounds alone.
grade_rounds() {
  local cases=$1 expect=$2 again=$3 result broken graded
  mkdir -p "$work/none"
  result=$(FIELD_PUBLIC_DIR="$cases" FIELD_CASES_DIR="$work/none" "$root/evals/field/run.sh" --json)
  jq -r '
    .cases[] | select((.notFound | length) > 0 or (.unlabelled | length) > 0)
    | "✗ \(.name):"
      + (if (.notFound | length) > 0 then "\n    the fault does not show as: " + (.notFound | map("\(.kind) \(.subject // "")") | join("; ")) else "" end)
      + (if (.unlabelled | length) > 0 then "\n    said, and neither expected nor known noise: " + (.unlabelled | map("\(.kind): \(.title)") | join("; ")) else "" end)' <<<"$result" >&2
  broken=$(jq '[.cases[] | select((.notFound | length) > 0 or (.unlabelled | length) > 0)] | length' <<<"$result")
  graded=$(jq '.cases | length' <<<"$result")
  [ -z "$expect" ] || [ "$graded" = "$expect" ] || die "$graded of $expect rounds were graded"
  if [ "$broken" != 0 ]; then
    echo "chaos: $broken of $graded round(s) broke a rule$again" >&2
    exit 1
  fi
  echo "✓ chaos: $graded round(s), every fault shows and nothing else is said"
}
if [ -n "$grade" ]; then
  grade_rounds "$(cd "$grade" && pwd)" "" ""
  exit 0
fi

cases=${keep:-$work/cases}
mkdir -p "$cases"
cases=$(cd "$cases" && pwd)

RANDOM=$seed
between() { echo $(($1 + RANDOM % ($2 - $1 + 1))); }
scenarios=("" "devices" "broker" "devices broker" "broker devices")
echo "chaos: seed $seed, $rounds round(s)"
for round in $(seq "$rounds"); do
  # The first round of every run breaks nothing: the rule that needs no fault to be told.
  if [ "$round" = 1 ]; then faults=""; else faults=${scenarios[$((1 + RANDOM % 4))]}; fi
  id="chaos-$seed-$round"
  plan=""
  VERIFY_GATEWAY_ARGS=--debug "$control" launch "$id" >/dev/null
  launched=true
  sleep "$(between 20 35)"
  for fault in $faults; do
    away=$(between 30 60)
    plan="$plan $fault away ${away}s,"
    "$control" stop "$fault" >/dev/null
    sleep "$away"
    "$control" start "$fault" >/dev/null
    # Long enough to reconnect, rediscover and read again before the next fault or the end.
    sleep "$(between 35 50)"
  done
  [ -n "$faults" ] || sleep 30
  "$control" cleanup >/dev/null
  launched=false
  recording=$(find "$root/.verify/$id/debug" -mindepth 1 -maxdepth 1 -type d ! -name '*-shared' | sort | tail -n 1)
  [ -n "$recording" ] || die "round $round left no recording in .verify/$id/debug"
  mkdir -p "$cases/round-$round"
  cp -R "$recording" "$cases/round-$round/recording"
  rm -rf "$root/.verify/$id"
  # shellcheck disable=SC2086 # the faults are words
  labels_of $faults >"$cases/round-$round/labels.json"
  echo "  round $round:${plan:- nothing broken}"
done

grade_rounds "$cases" "$rounds" "; again with: evals/field/chaos.sh --seed $seed --rounds $rounds"
