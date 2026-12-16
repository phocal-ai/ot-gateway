#!/usr/bin/env bash
# The field eval: how well `ot-gateway debug analyze` reads a recording, against what a
# person said about it (evals/field/README.md). Graded by this script, never by a model.
#
#   evals/field/run.sh [--set train|held-out|all] [--json] [--check] [--write-baseline]
#
# Cases: evals/field/cases/* (public) and, when it is there, plans/field-cases/* or
# $FIELD_CASES_DIR/* (private: a building's). --check and --write-baseline read the
# public ones only and compare with or write evals/field/baseline.json: a change that
# finds less of what a person expected, or says more that a person called noise, fails.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
die() {
  echo "field eval: $1" >&2
  exit 2
}

set_name=all json=false check=false write=false
while [ $# -gt 0 ]; do
  case $1 in
    --set)
      [ $# -ge 2 ] || die "--set needs train, held-out or all"
      case $2 in train | held-out | all) set_name=$2 ;; *) die "--set is train, held-out or all, not $2" ;; esac
      shift 2
      ;;
    --json) json=true && shift ;;
    --check) check=true && shift ;;
    --write-baseline) write=true && shift ;;
    *) die "takes --set <train|held-out|all>, --json, --check and --write-baseline, not $1" ;;
  esac
done

# A third of the cases is held out, by the name's checksum: nobody picks which, and a
# case never moves. What changes the analyzer is tried on train; held-out says whether
# it got better at recordings or at these recordings.
set_of() {
  if [ $(($(printf '%s' "$1" | cksum | cut -d' ' -f1) % 3)) = 0 ]; then echo held-out; else echo train; fi
}

dirs=("$root/evals/field/cases")
if ! $check && ! $write; then
  private=${FIELD_CASES_DIR:-$root/plans/field-cases}
  [ ! -d "$private" ] || dirs+=("$private")
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
: >"$work/cases.ndjson"
for dir in "${dirs[@]}"; do
  for case_dir in "$dir"/*/; do
    [ -f "$case_dir/labels.json" ] || continue
    name=$(basename "$case_dir")
    in_set=$(set_of "$name")
    [ "$set_name" = all ] || [ "$set_name" = "$in_set" ] || continue
    if [ "$(jq '.todo // [] | length' "$case_dir/labels.json")" != 0 ]; then
      echo "field eval: $name is left out: $(jq '.todo | length' "$case_dir/labels.json") finding(s) in its labels.json wait for a verdict" >&2
      continue
    fi
    analysis=$(cd "$root" && node apps/gateway/src/main.ts debug analyze "$case_dir/recording" --json) ||
      die "debug analyze could not read $case_dir/recording"
    # A label matches a finding of its kind, and of its subject when it names one.
    jq -c --arg name "$name" --arg set "$in_set" --argjson labels "$(cat "$case_dir/labels.json")" '
      def matches($label): .kind == $label.kind and (($label.subject // null) == null or .subject == $label.subject);
      [.findings[] | select(.severity != "info")] as $findings
      | ($labels.expected // []) as $expected | ($labels.noise // []) as $noise
      | {
          name: $name, set: $set, source: ($labels.source // "building"),
          found: [$expected[] | . as $label | select(any($findings[]; matches($label))) | { kind, subject }],
          notFound: [$expected[] | . as $label | select(any($findings[]; matches($label)) | not) | { kind, subject }],
          missed: [($labels.missed // [])[] | .what],
          noise: [$findings[] | select(. as $f | any($noise[]; . as $label | $f | matches($label))) | { kind, subject }],
          unlabelled: [$findings[] | select(. as $f | any(($expected + $noise)[]; . as $label | $f | matches($label)) | not) | { kind, subject, title }],
          findings: ($findings | length)
        }' <<<"$analysis" >>"$work/cases.ndjson"
  done
done

# Recall: of what a person expected or missed, the share the analysis found. Noise: of the
# findings it gave (warnings and problems), the share a person called noise.
jq -s '
  def score: {
    cases: length,
    expected: (map((.found | length) + (.notFound | length) + (.missed | length)) | add // 0),
    found: (map(.found | length) | add // 0),
    findings: (map(.findings) | add // 0),
    noise: (map(.noise | length) | add // 0),
    unlabelled: (map(.unlabelled | length) | add // 0)
  } | . + {
    recall: (if .expected == 0 then null else (.found / .expected * 100 | round) end),
    noiseShare: (if .findings == 0 then null else (.noise / .findings * 100 | round) end)
  };
  { sets: { train: (map(select(.set == "train")) | score), "held-out": (map(select(.set == "held-out")) | score) }, cases: . }
' "$work/cases.ndjson" >"$work/result.json"

baseline="$root/evals/field/baseline.json"
if $write; then
  jq '{ note: "Written by evals/field/run.sh --write-baseline from the public cases; --check fails below these.", sets: (.sets | map_values({ cases, recall, noiseShare })) }' "$work/result.json" >"$baseline"
  echo "✓ $baseline"
fi

if $json; then
  cat "$work/result.json"
else
  jq -r '
    def pct: if . == null then "-" else "\(.) %" end;
    "| Set | Cases | Found of expected | Recall | Noise of findings | Noise share | Without a verdict |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    (.sets | to_entries[] | "| \(.key) | \(.value.cases) | \(.value.found) of \(.value.expected) | \(.value.recall | pct) | \(.value.noise) of \(.value.findings) | \(.value.noiseShare | pct) | \(.value.unlabelled) |"),
    "",
    (.cases[] | "\(.name) (\(.set), \(.source)): found \(.found | length) of \((.found | length) + (.notFound | length) + (.missed | length)), \(.noise | length) noise"
      + (if (.notFound | length) > 0 then "\n  not found: " + (.notFound | map("\(.kind) \(.subject // "")") | join("; ")) else "" end)
      + (if (.missed | length) > 0 then "\n  no finding says: " + (.missed | join("; ")) else "" end)
      + (if (.unlabelled | length) > 0 then "\n  without a verdict: " + (.unlabelled | map(.title) | join("; ")) else "" end))
  ' "$work/result.json"
fi

if $check; then
  [ -f "$baseline" ] || die "no $baseline: evals/field/run.sh --write-baseline"
  jq -e --argjson base "$(cat "$baseline")" '
    [.sets | to_entries[] | .key as $set | .value as $now | $base.sets[$set] as $was
      | select($was != null and (
          ($was.recall != null and ($now.recall // -1) < $was.recall) or
          ($was.noiseShare != null and ($now.noiseShare // 0) > $was.noiseShare)))
      | "\($set): recall \($now.recall) % (baseline \($was.recall) %), noise \($now.noiseShare) % (baseline \($was.noiseShare) %)"]
    | if length == 0 then true else (.[] | "field eval: worse than the baseline: \(.)" | halt_error(1)) end' "$work/result.json" >/dev/null
  echo "✓ field eval: no worse than the baseline"
fi
