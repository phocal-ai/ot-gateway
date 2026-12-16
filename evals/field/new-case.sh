#!/usr/bin/env bash
# A field-test session as a case of the field eval (evals/field/README.md): the shared copy
# of its debug recording, and a labels.json for a person to fill in.
#
#   evals/field/new-case.sh <shared copy> <name> [--public] [--source building|simulator]
#
# <shared copy> is what `ot-gateway debug export` wrote (<recording>-shared): never the
# recording itself, which holds the site's names. The case goes to plans/field-cases/
# (git-ignored): private, as a building's case is. --public writes to evals/field/cases/
# instead, which is committed: for a simulated session, or a building whose owner agreed
# and whose every file you have read.
#
# The labels start with every finding of `debug analyze` under "todo". Give each a verdict
# by moving it to "expected" (with "verdict": "site-action" or "gateway-bug") or to "noise",
# add to "missed" what you saw on site that no finding says, and write "what" (what happened,
# in a sentence). run.sh leaves a case out until "todo" is empty, and --check (so CI) refuses a
# public one that still has some.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
die() {
  echo "new-case: $1" >&2
  exit 2
}

shared="" name="" private=true source=building
while [ $# -gt 0 ]; do
  case $1 in
    --public) private=false && shift ;;
    --source)
      [ $# -ge 2 ] && { [ "$2" = building ] || [ "$2" = simulator ]; } || die "--source is building or simulator"
      source=$2
      shift 2
      ;;
    -*) die "takes <shared copy> <name>, --public and --source, not $1" ;;
    *)
      if [ -z "$shared" ]; then shared=$1; elif [ -z "$name" ]; then name=$1; else die "takes one shared copy and one name"; fi
      shift
      ;;
  esac
done
[ -n "$shared" ] && [ -n "$name" ] || die "usage: new-case.sh <shared copy> <name> [--public] [--source building|simulator]"
[[ $name =~ ^[a-z0-9][a-z0-9-]{1,60}$ ]] || die "the name is lower-case letters, digits and '-': what the case shows, never where it is from"
[ -f "$shared/manifest.json" ] || die "$shared is not a debug recording: it has no manifest.json"
jq -e '.shared != null' "$shared/manifest.json" >/dev/null ||
  die "$shared is a recording, not its shared copy: run ot-gateway debug export on it and name the -shared folder"

if $private; then cases="$root/plans/field-cases"; else cases="$root/evals/field/cases"; fi
case_dir="$cases/$name"
[ ! -e "$case_dir" ] || die "$case_dir is there already"
mkdir -p "$case_dir/recording"
# What the analysis reads; the pcap says the same as frames.ndjson and is the largest file.
for file in manifest.json frames.ndjson log.ndjson spans.ndjson metrics.ndjson notes.ndjson; do
  [ ! -f "$shared/$file" ] || cp "$shared/$file" "$case_dir/recording/$file"
done
analysis=$(cd "$root" && node apps/gateway/src/main.ts debug analyze "$case_dir/recording" --json) ||
  die "debug analyze could not read the copy in $case_dir/recording"
jq --arg source "$source" '{
  format: 1, source: $source, what: "",
  expected: [], noise: [], missed: [],
  todo: [.findings[] | select(.severity != "info") | { kind, subject, title }]
}' <<<"$analysis" >"$case_dir/labels.json"
echo "✓ $case_dir"
echo "  $(jq '.todo | length' "$case_dir/labels.json") finding(s) wait for a verdict in labels.json (evals/field/README.md, \"Labels\")"
$private || echo "  This folder is public once committed: read every file in it first."
