#!/usr/bin/env bash
# The pinned Brick and Project Haystack vocabularies, written as compact class and tag lists into
# apps/gateway/src/vocabulary/brick.json and haystack.json (scripts/vocabulary.ts says how and what). check and doctor warn on a Brick class or
# a Haystack tag that is not in them (apps/gateway/src/SemanticsCheck.ts).
#
#   scripts/vocabulary.sh
#
# To move to a newer version: change a pin below, run this, read the diff of the two files, and say in the
# CHANGELOG which classes or tags now warn.
set -euo pipefail
BRICK_VERSION=1.5.0
HAYSTACK_VERSION=4.0.0

repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -fsSL -o "$work/Brick.ttl" "https://github.com/BrickSchema/Brick/releases/download/v$BRICK_VERSION/Brick.ttl"
git clone --quiet --depth 1 --branch "v$HAYSTACK_VERSION" https://github.com/Project-Haystack/haystack-defs "$work/haystack-defs" 2> /dev/null

mkdir -p "$repo/apps/gateway/src/vocabulary"
BRICK_VERSION=$BRICK_VERSION HAYSTACK_VERSION=$HAYSTACK_VERSION \
  node "$repo/scripts/vocabulary.ts" "$work/Brick.ttl" "$work/haystack-defs" "$repo/apps/gateway/src/vocabulary"
pnpm --dir "$repo" exec oxfmt apps/gateway/src/vocabulary > /dev/null
