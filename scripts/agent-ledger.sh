#!/usr/bin/env bash
# What became of the work the unattended agents opened: the pull requests of the CI triage
# (fix/ci-triage-*), the field review (field-review/*) and the dependency update
# (deps/weekly-*), and the issues labelled health, ci-failure and routine-problems. Per
# loop: how many were opened, merged, closed without a merge or are still open, the merge
# rate and the days they took; per item: its fate, its commits (more than one is a round
# of fixes after review) and, for one closed without a merge, what a maintainer said.
#
# An agent that opens pull requests reads this before it opens the next one, so a fix that
# was turned down is not proposed again, and a person reads it to see which loop earns
# more trust (CONTRIBUTING.md, "Routines").
#
#   scripts/agent-ledger.sh [--loop triage|field-review|deps|health|ci-failure|routine-problems]...
#                           [--days 90] [--json] [--repo owner/name]
#
# Needs gh (signed in, or GH_TOKEN) and jq. Reads only. Comments are quoted only from the
# repository's owner, members and collaborators, since anyone can comment on a public
# pull request and an agent reads this; a quote is one line of at most 300 characters.
# Pull requests from forks are left out for the same reason: their titles are a stranger's.
# scripts/test-agent-ledger.sh tests it against a stub gh.
set -euo pipefail

die() {
  echo "agent-ledger: $1" >&2
  exit 2
}

days=90 json=false repo=${GITHUB_REPOSITORY:-phocal-ai/ot-gateway}
loops=()
while [ $# -gt 0 ]; do
  case $1 in
    --loop)
      [ $# -ge 2 ] || die "--loop needs a name"
      case $2 in
        triage | field-review | deps | health | ci-failure | routine-problems) loops+=("$2") ;;
        *) die "--loop is triage, field-review, deps, health, ci-failure or routine-problems, not $2" ;;
      esac
      shift 2
      ;;
    --days)
      [ $# -ge 2 ] && [[ $2 =~ ^[1-9][0-9]{0,3}$ ]] || die "--days takes a whole number of days"
      days=$2
      shift 2
      ;;
    --repo)
      [ $# -ge 2 ] && [[ $2 =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "--repo takes owner/name"
      repo=$2
      shift 2
      ;;
    --json) json=true && shift ;;
    *) die "takes --loop <name>, --days <n>, --json and --repo <owner/name>, not $1" ;;
  esac
done
[ "${#loops[@]}" -gt 0 ] || loops=(triage field-review deps health ci-failure routine-problems)
for tool in gh jq; do command -v "$tool" >/dev/null || die "$tool is not on PATH"; done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
since=$(jq -rn --argjson days "$days" 'now - $days * 86400 | todate')

wanted() {
  local loop
  for loop in "${loops[@]}"; do [ "$loop" = "$1" ] && return 0; done
  return 1
}

# The head-branch prefix of a pull-request loop.
prefix_of() {
  case $1 in
    triage) echo "fix/ci-triage-" ;;
    field-review) echo "field-review/" ;;
    deps) echo "deps/weekly-" ;;
  esac
}

# What a maintainer said last on a closed item, as one line.
readonly jq_why='
  [.[] | select(.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) | .body // ""]
  | last // ""
  | gsub("\r"; "") | (split("\n---\n")[0] // "") | gsub("\\s+"; " ") | sub("^ "; "") | .[0:300] | sub(" $"; "")'

# Every pull request created in the window, newest first, until a page is older.
: >"$work/pulls.ndjson"
page=1
while :; do
  gh api "repos/$repo/pulls?state=all&sort=created&direction=desc&per_page=100&page=$page" >"$work/page.json"
  [ "$(jq 'length' "$work/page.json")" -gt 0 ] || break
  jq -c --arg since "$since" '.[] | select(.created_at >= $since)' "$work/page.json" >>"$work/pulls.ndjson"
  [ "$(jq --arg since "$since" '[.[] | select(.created_at < $since)] | length' "$work/page.json")" = 0 ] || break
  page=$((page + 1))
  [ "$page" -le 50 ] || break
done

: >"$work/items.ndjson"
for loop in triage field-review deps; do
  wanted "$loop" || continue
  prefix=$(prefix_of "$loop")
  # From this repository's own branches only: a fork can name its branch anything, and its
  # title would reach the agents that read this.
  jq -r --arg prefix "$prefix" --arg repo "$repo" \
    'select((.head.ref | startswith($prefix)) and .head.repo.full_name == $repo) | .number' "$work/pulls.ndjson" |
    while read -r number; do
      gh api "repos/$repo/pulls/$number" >"$work/pull.json"
      why=""
      if [ "$(jq -r '.state == "closed" and .merged_at == null' "$work/pull.json")" = true ]; then
        why=$(gh api "repos/$repo/issues/$number/comments?per_page=100" | jq -r "$jq_why")
      fi
      # A merged pull request of this repository whose body says "Reverts #N" (as GitHub's
      # revert button writes it) undoes it; an open or outside one claims nothing.
      reverted=$(jq -s --argjson number "$number" --arg repo "$repo" \
        '[.[] | select(.merged_at != null and .head.repo.full_name == $repo and ((.body // "") | test("Reverts [^ ]*#\($number)\\b")))] | length > 0' \
        "$work/pulls.ndjson")
      jq -c --arg loop "$loop" --arg why "$why" --argjson reverted "$reverted" '{
        loop: $loop, kind: "pull request", number, title, url: .html_url,
        fate: (if .merged_at != null then "merged" elif .state == "closed" then "closed" else "open" end),
        opened: .created_at[0:10],
        days: (((.merged_at // .closed_at // (now | todate)) | fromdateiso8601) - (.created_at | fromdateiso8601) | . / 86400 * 10 | round / 10),
        commits, reverted: $reverted, why: $why
      }' "$work/pull.json" >>"$work/items.ndjson"
    done
done

for loop in health ci-failure routine-problems; do
  wanted "$loop" || continue
  page=1
  while :; do
    gh api "repos/$repo/issues?state=all&labels=$loop&since=$since&sort=created&direction=desc&per_page=100&page=$page" >"$work/page.json"
    [ "$(jq 'length' "$work/page.json")" -gt 0 ] || break
    jq -c --arg loop "$loop" --arg since "$since" '.[] | select(.pull_request == null and .created_at >= $since) | {
      loop: $loop, kind: "issue", number, title, url: .html_url,
      fate: (if .state == "open" then "open" elif .state_reason == "not_planned" then "closed" else "resolved" end),
      opened: .created_at[0:10],
      days: (((.closed_at // (now | todate)) | fromdateiso8601) - (.created_at | fromdateiso8601) | . / 86400 * 10 | round / 10),
      commits: null, reverted: false, why: ""
    }' "$work/page.json" >>"$work/items.ndjson"
    page=$((page + 1))
    [ "$page" -le 20 ] || break
  done
done

# Per loop: the counts, the share that was merged (or resolved) of those that ended, and
# the median days an ended item took.
readonly jq_summary='
  def median: sort | if length == 0 then null elif length % 2 == 1 then .[(length - 1) / 2] else (.[length / 2 - 1] + .[length / 2]) / 2 end;
  group_by(.loop) | map({
    loop: .[0].loop,
    opened: length,
    merged: (map(select(.fate == "merged" or .fate == "resolved")) | length),
    closed: (map(select(.fate == "closed")) | length),
    open: (map(select(.fate == "open")) | length),
    reverted: (map(select(.reverted)) | length),
    days: (map(select(.fate != "open") | .days) | median)
  } | . + { rate: (if .merged + .closed == 0 then null else (.merged / (.merged + .closed) * 100 | round) end) })'

jq -s --arg since "$since" --argjson days "$days" --arg repo "$repo" "{
  repository: \$repo, days: \$days, since: \$since[0:10],
  loops: ($jq_summary),
  items: (sort_by(.loop, -.number))
}" "$work/items.ndjson" >"$work/ledger.json"

if $json; then
  cat "$work/ledger.json"
  exit 0
fi

jq -r '
  def cell: if . == null then "-" else tostring end;
  "# What became of the agents'"'"' work, last \(.days) days (since \(.since))",
  "",
  (if (.loops | length) == 0 then "Nothing was opened in this time." else
    "| Loop | Opened | Merged or resolved | Closed without | Open | Reverted | Merge rate | Median days |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    (.loops[] | "| \(.loop) | \(.opened) | \(.merged) | \(.closed) | \(.open) | \(.reverted) | \(if .rate == null then "-" else "\(.rate) %" end) | \(.days | cell) |")
  end),
  (.loops[] as $loop |
    "", "## \($loop.loop)", "",
    (.items[] | select(.loop == $loop.loop) |
      "- #\(.number) \(.fate)\(if .reverted then ", then reverted" else "" end) after \(.days) d\(if .commits != null and .commits > 1 then ", \(.commits) commits" else "" end): \(.title)"
      + (if .why != "" then "\n  - A maintainer: \(.why)" else "" end)))
' "$work/ledger.json"
