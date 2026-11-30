#!/usr/bin/env bash
# Prints a release's notes: the body of its entry in CHANGELOG.md, the "## " heading that names the tag
# (`## v0.20.0 (2026-11-28)`, or one of several patch releases: `## v0.17.3, v0.17.2, v0.17.1 (…)`), up to the next
# "## " heading outside a code fence. The Release notes workflow publishes it as the tag's GitHub Release, which `ot-gateway upgrade`
# reads (and links) through GitHub's releases API. Exits 1, printing nothing, when the changelog has no entry.
#
#   scripts/release-notes.sh v0.20.0 [CHANGELOG.md]
set -euo pipefail

tag=${1:?usage: scripts/release-notes.sh vX.Y.Z [CHANGELOG.md]}
file=${2:-$(dirname "$0")/../CHANGELOG.md}

notes=$(awk -v tag="$tag" '
  /^```/ { fenced = !fenced }
  /^## / && !fenced {
    if (found) exit
    line = $0 " "
    n = split(substr(line, 4), words, /[ ,(]+/)
    for (i = 1; i <= n; i++) if (words[i] == tag) found = 1
    next
  }
  found { print }
' "$file")

# Without its blank lines at either end; empty means no entry.
notes=$(printf '%s\n' "$notes" | sed -e '/./,$!d' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')
if [ -z "$notes" ]; then
  echo "release-notes: CHANGELOG.md has no entry for $tag" >&2
  exit 1
fi
printf '%s\n' "$notes"
