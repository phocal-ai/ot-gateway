#!/usr/bin/env bash
# Tells whether the agent's staged change is a dependency update and nothing else
# (.github/workflows/deps.yml). The deps job merges its update on its own only then;
# any other change waits for a person. It runs after routine-diff-check.sh.
#
#   routine-manifests-only.sh
#
# Prints `true` when every staged path is an existing package.json (at any depth) or
# pnpm-lock.yaml, and the change to them is a version change only:
# - in a package.json, nothing changes but the values under dependencies,
#   devDependencies, peerDependencies and optionalDependencies, and packageManager's
#   pnpm version, and every such value is a version range, workspace:* or an npm: alias
#   with a version (no file:, link:, git or URL source);
# - in the lockfile, every resolution is a registry one ({integrity: ...}).
# Otherwise it prints `false`, with the reasons on stderr: scripts, pnpm settings,
# overrides, pnpm-workspace.yaml, a new package and other files wait for a person,
# because CI and every `pnpm install` run what they say. Exits 0 in both cases, 1 when
# the staged change is empty. Paths under repos/ never count as manifests.
# scripts/test-routines.sh tests it.
set -euo pipefail

names=$(git diff --cached --name-only --no-renames)
if [ -z "$names" ]; then
  echo "routine-manifests-only: the change is empty" >&2
  exit 1
fi

answer=true
no() {
  echo "routine-manifests-only: $*" >&2
  answer=false
}

# What may change in a package.json, and what a dependency value may be.
deps='["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]'
rest="del(.[$deps[]], .packageManager)"
version='[~^]?[0-9][0-9A-Za-z.+-]*'
spec="^(workspace:\\*|$version|npm:@?[a-z0-9._-]+(/[a-z0-9._-]+)?@$version)\$"

while IFS= read -r path; do
  case $path in
    repos/*) no "$path is under repos/" ;;
    package.json | */package.json)
      if ! git cat-file -e "HEAD:$path" 2>/dev/null || ! git cat-file -e ":$path" 2>/dev/null; then
        no "$path is added or removed"
        continue
      fi
      before=$(git show "HEAD:$path" | jq -cS "$rest") || { no "$path is not JSON"; continue; }
      after=$(git show ":$path" | jq -cS "$rest") || { no "$path is not JSON"; continue; }
      [ "$before" = "$after" ] || no "$path changes more than dependency versions"
      manager=$(git show ":$path" | jq -r '.packageManager // "pnpm@0.0.0"')
      [[ $manager =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+(\+sha[0-9]+\.[0-9a-f]+)?$ ]] || no "$path names packageManager $manager"
      bad=$(git show ":$path" | jq -r --arg spec "$spec" \
        "[.[$deps[]] | objects | to_entries[] | select(.value | type != \"string\" or (test(\$spec) | not)) | .key] | join(\", \")")
      [ -z "$bad" ] || no "$path takes $bad from a source other than the registry"
      ;;
    pnpm-lock.yaml)
      if git show ":$path" 2>/dev/null | grep -E '^ +resolution:' | grep -qvE '^ +resolution: \{integrity: [A-Za-z0-9+/=-]+\}$'; then
        no "$path resolves a package from a source other than the registry"
      fi
      ;;
    *) no "$path is not a manifest" ;;
  esac
done <<<"$names"
echo "$answer"
