#!/usr/bin/env bash
# Tests the field eval's scripts (run.sh, new-case.sh) on the public cases and on copies
# of them. No network.
#
#   evals/field/test.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

# The committed cases are no worse than the committed baseline, and each has its verdicts.
"$root/evals/field/run.sh" --check >/dev/null || fail "the public cases are worse than baseline.json"
# The reference reads the public cases alone, whatever this machine keeps in plans/field-cases/.
mkdir -p "$work/none"
result=$(FIELD_CASES_DIR="$work/none" "$root/evals/field/run.sh" --json)
[ "$(jq '[.cases[] | select(.name == "healthy") | .findings] | add' <<<"$result")" = 0 ] || fail "the healthy case has findings"
[ "$(jq '[.cases[].unlabelled | length] | add' <<<"$result")" = 0 ] || fail "a public case has a finding without a verdict"

# Private cases are read from FIELD_CASES_DIR; one whose labels wait for a verdict is left out.
private="$work/private"
mkdir -p "$private"
cp -R "$root/evals/field/cases/devices-away" "$private/copy-of-devices-away"
with_private() { FIELD_CASES_DIR="$private" "$root/evals/field/run.sh" "$@"; }
[ "$(with_private --json | jq '.cases | length')" = "$(($(jq '.cases | length' <<<"$result") + 1))" ] || fail "a private case is not read"
labels="$private/copy-of-devices-away/labels.json"
jq '.todo = [{ kind: "log", subject: "x", title: "x" }]' "$labels" >"$labels.new" && mv "$labels.new" "$labels"
[ "$(with_private --json 2>/dev/null | jq '.cases | length')" = "$(jq '.cases | length' <<<"$result")" ] || fail "a case with a todo is graded"
# A label taken away leaves its finding without a verdict; one that expects what is not there is not found.
jq '.todo = [] | .noise = [] | .expected += [{ kind: "memory-growth", verdict: "gateway-bug" }]' "$labels" >"$labels.new" && mv "$labels.new" "$labels"
copy=$(with_private --json | jq '.cases[] | select(.name == "copy-of-devices-away")')
[ "$(jq '.unlabelled | length' <<<"$copy")" = 2 ] || fail "findings without a label are not listed: $(jq -c '.unlabelled' <<<"$copy")"
[ "$(jq -c '.notFound' <<<"$copy")" = '[{"kind":"memory-growth","subject":null}]' ] || fail "an expected finding that is missing is not listed"
# A label with a subject wins over one of the kind alone; a label twice, or under both lists, is refused.
jq '.expected = [{ kind: "cycles-failed", subject: "device-2", verdict: "site-action" }] | .noise = [{ kind: "cycles-failed" }]' "$labels" >"$labels.new" && mv "$labels.new" "$labels"
copy=$(with_private --json | jq '.cases[] | select(.name == "copy-of-devices-away")')
[ "$(jq -c '[(.found | length), (.noise | length)]' <<<"$copy")" = "[1,1]" ] || fail "a label with a subject does not win over one without: $(jq -c '[.found, .noise]' <<<"$copy")"
jq '.noise = [{ kind: "cycles-failed", subject: "device-2" }]' "$labels" >"$labels.new" && mv "$labels.new" "$labels"
if with_private --json >/dev/null 2>&1; then fail "a finding both expected and noise is graded"; fi
jq '.noise = [] | .expected += .expected' "$labels" >"$labels.new" && mv "$labels.new" "$labels"
if with_private --json >/dev/null 2>&1; then fail "a label twice is graded"; fi
echo 'not json' >"$labels"
if with_private --json >/dev/null 2>&1; then fail "labels that cannot be read are skipped"; fi
cp "$root/evals/field/cases/devices-away/labels.json" "$labels"
# A relative FIELD_CASES_DIR is read from where the caller stands.
(cd "$work" && FIELD_CASES_DIR=private "$root/evals/field/run.sh" --json >/dev/null) || fail "a relative FIELD_CASES_DIR is not read"
# --check and --write-baseline measure both sets.
for args in "--set train --check" "--set held-out --write-baseline"; do
  # shellcheck disable=SC2086
  if "$root/evals/field/run.sh" $args >/dev/null 2>&1; then fail "run.sh took $args"; fi
done

# --check refuses what would read as a pass: a case without labels, one with an open todo,
# labels of the wrong shape, fewer cases than the baseline, and a name that is a case twice.
public="$work/public"
mkdir -p "$public"
cp -R "$root/evals/field/cases/healthy" "$public/healthy"
jq '.sets.train.cases = 1 | .sets.train.recall = null | .sets.train.noiseShare = null | .sets["held-out"].cases = 0' "$root/evals/field/baseline.json" >"$work/baseline.json"
checked() { FIELD_PUBLIC_DIR="$public" FIELD_BASELINE="$work/baseline.json" "$root/evals/field/run.sh" --check >/dev/null 2>&1; }
refused() {
  if checked; then fail "--check passed with $1"; fi
  cp "$root/evals/field/cases/healthy/labels.json" "$public/healthy/labels.json"
}
checked || fail "--check fails on a copy of a public case"
jq '.todo = [{ kind: "log", subject: "x", title: "x" }]' "$public/healthy/labels.json" >"$work/l.json" && cp "$work/l.json" "$public/healthy/labels.json"
refused "an open todo"
jq '.expected = {}' "$public/healthy/labels.json" >"$work/l.json" && cp "$work/l.json" "$public/healthy/labels.json"
refused "labels of the wrong shape"
rm "$public/healthy/labels.json"
refused "a case without labels"
jq '.sets.train.cases = 2' "$work/baseline.json" >"$work/b.json" && cp "$work/b.json" "$work/baseline.json"
refused "fewer cases than the baseline"
mkdir -p "$work/twice" && cp -R "$root/evals/field/cases/healthy" "$work/twice/healthy"
if FIELD_CASES_DIR="$work/twice" "$root/evals/field/run.sh" --json >/dev/null 2>&1; then fail "a case twice is graded twice"; fi
if "$root/evals/field/run.sh" --check --write-baseline >/dev/null 2>&1; then fail "run.sh took --check with --write-baseline"; fi

# The split is by name, the same every time.
[ "$(with_private --set train --json | jq '.cases | length')" -le "$(with_private --json | jq '.cases | length')" ] || fail "--set train reads more than all"
[ "$(($(with_private --set train --json | jq '.cases | length') + $(with_private --set held-out --json | jq '.cases | length')))" = "$(with_private --json | jq '.cases | length')" ] || fail "train and held-out are not all cases"

# new-case takes a shared copy only, and a name that is a plain word.
recording="$root/evals/field/cases/healthy/recording"
for args in "$work/nowhere a-name" "$recording Bad_Name" "$recording"; do
  # shellcheck disable=SC2086
  if "$root/evals/field/new-case.sh" $args >/dev/null 2>&1; then fail "new-case took: $args"; fi
done
mkdir -p "$work/raw" && jq 'del(.shared)' "$recording/manifest.json" >"$work/raw/manifest.json"
if "$root/evals/field/new-case.sh" "$work/raw" a-name >/dev/null 2>&1; then fail "new-case took a recording that is not a shared copy"; fi
if "$root/evals/field/new-case.sh" "$recording" healthy --public >/dev/null 2>&1; then fail "new-case overwrote a case"; fi

# The chaos loop's rules on recordings whose fault is known: the labels of the fault pass, the
# labels of a round where nothing was broken do not, and a quiet recording passes those.
chaos="$root/evals/field/chaos.sh"
# The recorded cases are shared copies, where the bench's devices are device-2 and device-3.
# They were recorded before the bench had ahu-controller, so its label is left out of them.
chaos_labels() {
  "$chaos" --labels "$@" | sed -e 's/energy-meter-1/device-2/' -e 's/heat-pump-1/device-3/' |
    jq '.expected |= map(select(.subject != "ahu-controller"))'
}
rounds="$work/rounds"
mkdir -p "$rounds/devices" "$rounds/broker" "$rounds/quiet"
cp -R "$root/evals/field/cases/devices-away/recording" "$rounds/devices/recording"
cp -R "$root/evals/field/cases/broker-away/recording" "$rounds/broker/recording"
cp -R "$root/evals/field/cases/healthy/recording" "$rounds/quiet/recording"
chaos_labels devices >"$rounds/devices/labels.json"
chaos_labels broker >"$rounds/broker/labels.json"
chaos_labels >"$rounds/quiet/labels.json"
"$chaos" --grade "$rounds" >/dev/null 2>&1 || fail "chaos: a fault's own labels do not pass its recording"
chaos_labels >"$rounds/devices/labels.json"
if "$chaos" --grade "$rounds" >/dev/null 2>&1; then fail "chaos: an outage passes as a round where nothing was broken"; fi
chaos_labels devices >"$rounds/devices/labels.json"
chaos_labels devices >"$rounds/quiet/labels.json"
if "$chaos" --grade "$rounds" >/dev/null 2>&1; then fail "chaos: a fault that does not show passes"; fi
mkdir -p "$work/no-rounds"
if "$chaos" --grade "$work/no-rounds" >/dev/null 2>&1; then fail "chaos: no round at all passes"; fi
if "$chaos" --labels router >/dev/null 2>&1; then fail "chaos took a fault it does not know"; fi

for args in "--set nope" "--nope"; do
  # shellcheck disable=SC2086
  if "$root/evals/field/run.sh" $args >/dev/null 2>&1; then fail "run.sh took $args"; fi
done

if [ "$failures" -gt 0 ]; then
  echo "$failures failed" >&2
  exit 1
fi
echo "✓ field eval"
