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
# The tests point FIELD_PUBLIC_DIR and FIELD_BASELINE at copies.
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

! $check || ! $write || die "--check compares with the baseline and --write-baseline replaces it: one of them"
if $check || $write; then
  [ "$set_name" = all ] || die "--check and --write-baseline read both sets; leave --set out"
fi

dirs=("${FIELD_PUBLIC_DIR:-$root/evals/field/cases}")
if ! $check && ! $write; then
  private=${FIELD_CASES_DIR:-$root/plans/field-cases}
  # An absolute path: the analysis runs from the repository root.
  [ ! -d "$private" ] || dirs+=("$(cd "$private" && pwd)")
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
: >"$work/cases.ndjson"
seen=""
for dir in "${dirs[@]}"; do
  for case_dir in "$dir"/*/; do
    [ -d "$case_dir" ] || continue
    name=$(basename "$case_dir")
    # A name is one case: twice, it would be graded twice.
    case " $seen " in *" $name "*) die "$name is a case twice (public and private)" ;; esac
    seen="$seen $name"
    if [ ! -f "$case_dir/labels.json" ]; then
      # A gap in a measured set must not read as a pass.
      ! $check || die "$name has no labels.json"
      continue
    fi
    jq -e '
      def labels: . == null or (type == "array" and all(.[]; type == "object" and (.kind | type) == "string"));
      type == "object" and (.expected | labels) and (.noise | labels)
        and (.todo == null or (.todo | type) == "array") and (.missed == null or (.missed | type) == "array")
    ' "$case_dir/labels.json" >/dev/null 2>&1 || die "$name: labels.json cannot be read (expected and noise are lists of {kind, subject})"
    # No label twice, and none both expected and noise: either would count a finding twice.
    jq -e '
      def key: [.kind, (.subject // null)];
      ((.expected // []) | map(key)) as $e | ((.noise // []) | map(key)) as $n
      | ($e | length) == ($e | unique | length) and ($n | length) == ($n | unique | length) and (($e - ($e - $n)) | length) == 0
    ' "$case_dir/labels.json" >/dev/null || die "$name: labels.json has a label twice, or one under both expected and noise"
    in_set=$(set_of "$name")
    [ "$set_name" = all ] || [ "$set_name" = "$in_set" ] || continue
    if [ "$(jq '.todo // [] | length' "$case_dir/labels.json")" != 0 ]; then
      ! $check || die "$name has findings without a verdict (todo in its labels.json)"
      echo "field eval: $name is left out: $(jq '.todo | length' "$case_dir/labels.json") finding(s) in its labels.json wait for a verdict" >&2
      continue
    fi
    analysis=$(cd "$root" && node apps/gateway/src/main.ts debug analyze "$case_dir/recording" --json) ||
      die "debug analyze could not read $case_dir/recording"
    # A label matches a finding of its kind, and of its subject when it names one. A finding
    # belongs to the label that names its subject before one that names only its kind, so it
    # is expected or noise, never both.
    jq -c --arg name "$name" --arg set "$in_set" --argjson labels "$(cat "$case_dir/labels.json")" '
      def exact($label): .kind == $label.kind and ($label.subject // null) != null and .subject == $label.subject;
      def loose($label): .kind == $label.kind and ($label.subject // null) == null;
      ($labels.expected // []) as $expected | ($labels.noise // []) as $noise
      | [.findings[] | select(.severity != "info") | . as $f
          | . + { verdict: (
              if any($expected[]; . as $l | $f | exact($l)) then "expected"
              elif any($noise[]; . as $l | $f | exact($l)) then "noise"
              elif any($expected[]; . as $l | $f | loose($l)) then "expected"
              elif any($noise[]; . as $l | $f | loose($l)) then "noise"
              else "none" end) }] as $findings
      | def found($label): any($findings[]; .verdict == "expected" and (exact($label) or loose($label)));
        {
          name: $name, set: $set, source: ($labels.source // "building"),
          found: [$expected[] | select(found(.)) | { kind, subject }],
          notFound: [$expected[] | select(found(.) | not) | { kind, subject }],
          missed: [($labels.missed // [])[] | .what],
          noise: [$findings[] | select(.verdict == "noise") | { kind, subject }],
          unlabelled: [$findings[] | select(.verdict == "none") | { kind, subject, title }],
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

baseline=${FIELD_BASELINE:-$root/evals/field/baseline.json}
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
          $now.cases < $was.cases or
          ($was.recall != null and ($now.recall // -1) < $was.recall) or
          ($was.noiseShare != null and ($now.noiseShare // 0) > $was.noiseShare)))
      | "\($set): \($now.cases) cases (baseline \($was.cases)), recall \($now.recall) % (baseline \($was.recall) %), noise \($now.noiseShare) % (baseline \($was.noiseShare) %)"]
    | if length == 0 then true else (map("field eval: worse than the baseline: \(.)\n") | join("") | halt_error(1)) end' "$work/result.json" >/dev/null
  echo "✓ field eval: no worse than the baseline"
fi
