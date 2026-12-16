#!/usr/bin/env bash
# Checks the agent's change before a routine commits it (.github/workflows/deps.yml,
# triage.yml). It runs in the writing job, on the staged diff, after `git apply`.
#
#   routine-diff-check.sh
#
# Refuses (exit 1, with the reason) when the staged change:
# - is empty;
# - touches .github/, .claude/, repos/, packaging/install.sh, .gitattributes or
#   .gitmodules: workflows, agent settings, the reference subtrees, the root
#   installer and git's own behaviour stay human-reviewed changes (the deps job pulls
#   repos/effect itself, before it applies the patch, so that pull is not in here);
# - touches REVIEW.md, RULES.md, CLAUDE.md, size-budget.json or tools/rules/: the rules
#   that judge a change are not changed by the agent they judge. Two files there are
#   not rules: tools/rules/package.json, which a dependency update changes, and
#   tools/rules/test-sleeps.json when the change only lowers its counts, which a fix
#   that takes a sleep out of a test must do (pnpm rules --write);
# - adds a symlink or a submodule;
# - changes more than 400 files or 20 MB.
# scripts/test-routines.sh tests it.
set -euo pipefail

refuse() {
  echo "routine-diff-check: $*" >&2
  exit 1
}

# only_lowers_sleeps <repo dir>: the staged tools/rules/test-sleeps.json ({ total, files }) only lowers counts
# or drops files against HEAD, which is what removing a sleep from a test does (R9.3).
only_lowers_sleeps() {
  local old new
  old=$(git -C "$1" show HEAD:tools/rules/test-sleeps.json 2>/dev/null) || return 1
  new=$(git -C "$1" show :tools/rules/test-sleeps.json 2>/dev/null) || return 1
  jq -en --argjson old "$old" --argjson new "$new" \
    '($new | type == "object") and ($new.total | type == "number") and $new.total <= $old.total and ($new.files | type == "object")
      and all($new.files | to_entries[]; (.value | type == "number") and .value >= 0 and .value <= ($old.files[.key] // 0))' >/dev/null 2>&1
}

names=$(git diff --cached --name-only --no-renames)
[ -n "$names" ] || refuse "the change is empty"

# The paths NUL-separated and unquoted: a path with a special character is printed in
# quotes otherwise ("\".github/..."), which no pattern below would match.
while IFS= read -r -d '' path; do
  case $path in
    .github/* | .claude/* | repos/* | packaging/install.sh | .gitattributes | */.gitattributes | .gitmodules)
      refuse "the change touches $path, which a routine may not change"
      ;;
    tools/rules/package.json) ;;
    tools/rules/test-sleeps.json)
      only_lowers_sleeps . || refuse "the change raises a count in $path: a sleep a test must have is a person's decision"
      ;;
    REVIEW.md | RULES.md | CLAUDE.md | size-budget.json | tools/rules/*)
      refuse "the change touches $path: the rules that judge a change are changed by a person"
      ;;
  esac
done < <(git diff --cached --name-only --no-renames -z)

# Modes on the new side: 120000 is a symlink, 160000 a submodule.
if git diff --cached --raw --no-renames | awk '{ print $2 }' | grep -qE '^(120000|160000)$'; then
  refuse "the change adds a symlink or a submodule"
fi

count=$(wc -l <<<"$names")
[ "$count" -le 400 ] || refuse "the change touches $count files (at most 400)"

bytes=$(git diff --cached --binary | wc -c)
[ "$bytes" -le 20000000 ] || refuse "the change is $bytes bytes (at most 20 MB)"
echo "routine-diff-check: $count file(s), $bytes bytes"
