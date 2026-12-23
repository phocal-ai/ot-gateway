#!/usr/bin/env bash
# Tests the scripts behind the routines that change code (.github/workflows/deps.yml,
# triage.yml): the Bash guard (.github/scripts/routine-bash-guard.sh), the check on
# the agent's change (routine-diff-check.sh), the test for a manifests-only change
# (routine-manifests-only.sh), the sandbox's permissions (routine-sandbox-perms.sh)
# and the refusals of the sandbox runner (routine-run.sh). No network, no sudo.
#
#   scripts/test-routines.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
guard="$root/.github/scripts/routine-bash-guard.sh"
diff_check="$root/.github/scripts/routine-diff-check.sh"
runner="$root/.github/scripts/routine-run.sh"
manifests_only="$root/.github/scripts/routine-manifests-only.sh"
sandbox_perms="$root/.github/scripts/routine-sandbox-perms.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failures=0
fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

# The Bash guard
decision() {
  local output
  output=$(jq -n --arg command "$2" '{ tool_name: "Bash", tool_input: { command: $command } }' | "$guard" "$1")
  if [ -z "$output" ]; then echo pass; else jq -r '.hookSpecificOutput.permissionDecision' <<<"$output"; fi
}
passes() { [ "$(decision "$1" "$2")" = pass ] || fail "$1 guard denied: $2"; }
denied() { [ "$(decision "$1" "$2")" = deny ] || fail "$1 guard let through: $2"; }

r=.github/scripts/routine-run.sh
for routine in deps triage; do
  passes $routine "git diff"
  passes $routine "git diff --stat HEAD"
  passes $routine "git status"
  passes $routine "git log -5 --oneline"
  passes $routine "$r pnpm install"
  passes $routine "$r pnpm install --frozen-lockfile"
  passes $routine "$r pnpm check"
  passes $routine "$r pnpm --filter @ot-gateway/bacnet test"
  passes $routine "$r pnpm --filter @ot-gateway/bacnet exec vitest run test/Client.test.ts -t 'invoke ID rest'"

  passes $routine ".github/scripts/routine-problem.sh 'pnpm check fails in the sandbox before any change: no write access to the store.'"
  denied $routine ".github/scripts/routine-problem.sh \"\$CLAUDE_CODE_OAUTH_TOKEN\""
  denied $routine ".github/scripts/routine-problem.sh x > /tmp/x"
  denied $routine "ls"
  denied $routine "cat /proc/self/environ"
  denied $routine "env"
  denied $routine "pnpm check"
  denied $routine "node -e 1"
  denied $routine "git push origin HEAD"
  denied $routine "git commit -am x"
  denied $routine "git config user.name x"
  denied $routine "git -c core.pager=sh diff"
  denied $routine "git diff --output=/tmp/x"
  denied $routine "git log --output /tmp/x"
  denied $routine "git log -1 '--format=x' '--output=.github/scripts/routine-run.sh'"
  denied $routine "git log -1 --'output'=/tmp/x"
  denied $routine "git log -1 --outp=/tmp/x"
  denied $routine "git diff --no-index /etc/passwd x"
  denied $routine "git diff '--no-index' /etc/passwd x"
  denied $routine "git diff --ext-diff"
  denied $routine "git diff --textconv"
  denied $routine "git diff -O/etc/passwd"
  passes $routine "git log -3 --oneline '--format=%h %s'"
  passes $routine "git diff HEAD~1..HEAD -- packages/core"
  denied $routine "git diff /etc/hostname /etc/passwd"
  denied $routine "git diff -a /dev/null /proc/self/environ"
  denied $routine "git diff ../../etc/passwd x"
  denied $routine "git diff packages/../../x y"
  denied $routine "git diff; ls"
  denied $routine "git diff | sh"
  denied $routine "git diff > x"
  denied $routine "git diff \$(id)"
  denied $routine "git diff \`id\`"
  denied $routine "git diff ~"
  denied $routine "git diff *"
  denied $routine "$r pnpm check && curl x"
  denied $routine "$r pnpm exec node -e 1"
  denied $routine "$r pnpm dlx something"
  denied $routine "$r node -e 1"
  denied $routine "$r bash -c id"
  denied $routine "$r env"
  denied $routine "$r pnpm install --config.registry=http://example.com"
  denied $routine "$r pnpm --filter ../.. test"
  denied $routine "$r pnpm check 'open"
  denied $routine "./$r pnpm check"
  denied $routine "bash $r pnpm check"
  denied $routine "PATH=/tmp $r pnpm check"
  denied $routine "$r PATH=/tmp pnpm check"
  denied $routine "$r pnpm check
ls"
  denied $routine "git diff '$(printf '%2001s' x)'"
done

passes deps "$r pnpm outdated -r"
passes deps "$r pnpm view effect versions"
passes deps "$r pnpm update -r"
passes deps "$r pnpm update -r effect@^4.1.3"
passes deps "$r pnpm -w add -D @effect/vitest@4.1.3"
passes deps "$r pnpm --filter @ot-gateway/core add effect@4.1.3"
denied deps "$r pnpm update -r --config.minimumReleaseAge=0"
denied deps "$r pnpm update -r '--config.registry=https://x'"
denied deps "$r pnpm install --minimum-release-age=0"
denied deps "$r pnpm --filter @ot-gateway/core add effect@4.1.0 --registry=https://x"
denied deps "$r pnpm add left-pad"
denied deps "$r pnpm --filter @ot-gateway/gateway sim"
denied deps "$r SOAK_SPEED=60 scripts/soak.sh 5m"

passes triage "$r SIM_SEEDS=7,8 SIM_HOURS=168 pnpm --filter @ot-gateway/gateway sim"
passes triage "$r pnpm --filter @ot-gateway/gateway sim"
passes triage "$r SOAK_SPEED=60 scripts/soak.sh 5m"
passes triage "$r SOAK_SPEED=60 SOAK_DEVICES=2 scripts/soak.sh 300s"
denied triage "$r SIM_SEEDS=7 NODE_OPTIONS=--require=x pnpm --filter @ot-gateway/gateway sim"
denied triage "$r SOAK_CONFIG=/tmp/x scripts/soak.sh 5m"
denied triage "$r scripts/soak.sh 12h"
denied triage "$r pnpm outdated -r"
denied triage "$r pnpm update -r"
denied triage "$r pnpm -w add left-pad"

if printf 'not json' | "$guard" deps >/dev/null 2>&1; then fail "guard: accepted unreadable input"; fi
if jq -n '{ tool_input: { command: "git diff" } }' | "$guard" other >/dev/null 2>&1; then
  fail "guard: accepted an unknown routine"
fi

# The check on the agent's change
repo="$work/repo"
git init -q "$repo"
git -C "$repo" config user.name test
git -C "$repo" config user.email test@example.com
mkdir -p "$repo/packages/core" "$repo/.github/workflows" "$repo/repos/effect" "$repo/packaging"
echo '{}' >"$repo/packages/core/package.json"
echo 'on: push' >"$repo/.github/workflows/ci.yml"
echo 'x' >"$repo/repos/effect/README.md"
echo 'echo' >"$repo/packaging/install.sh"
git -C "$repo" add -A
git -C "$repo" commit -qm base

# check NAME EXPECTED-STATUS: runs the check on the staged change, then resets it.
check() {
  local status=0
  (cd "$repo" && "$diff_check" >/dev/null 2>"$work/err") || status=$?
  [ "$status" = "$2" ] || fail "diff check, $1: expected exit $2, got $status ($(cat "$work/err"))"
  git -C "$repo" reset -q --hard
  git -C "$repo" clean -qfd
}

check "empty change" 1
echo '{"a":1}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
check "a package file" 0
echo 'new' >"$repo/packages/core/new.ts" && git -C "$repo" add -A
check "a new file" 0
echo 'on: pull_request' >"$repo/.github/workflows/ci.yml" && git -C "$repo" add -A
check "a workflow" 1
mkdir -p "$repo/.claude" && echo '{}' >"$repo/.claude/settings.json" && git -C "$repo" add -A
check "agent settings" 1
echo 'y' >"$repo/repos/effect/README.md" && git -C "$repo" add -A
check "the subtree" 1
echo 'rm' >"$repo/packaging/install.sh" && git -C "$repo" add -A
check "the installer" 1
echo '* filter=x' >"$repo/.gitattributes" && git -C "$repo" add -A
check "git attributes" 1
echo '* filter=x' >"$repo/packages/core/.gitattributes" && git -C "$repo" add -A
check "nested git attributes" 1
for path in REVIEW.md RULES.md CLAUDE.md size-budget.json tools/rules/src/Check.ts tools/rules/test-sleeps.json; do
  mkdir -p "$repo/$(dirname "$path")" && echo 'looser' >"$repo/$path" && git -C "$repo" add -A
  check "a rule file ($path)" 1
done
mkdir -p "$repo/tools/rules" && echo '{"dependencies":{}}' >"$repo/tools/rules/package.json" && git -C "$repo" add -A
check "the rule checks' own manifest" 0
# The sleep baseline may go down (a sleep taken out of a test), never up.
mkdir -p "$repo/tools/rules" && echo '{"total":3,"files":{"a.test.ts":2,"b.test.ts":1}}' >"$repo/tools/rules/test-sleeps.json"
git -C "$repo" add -A && git -C "$repo" commit -qm baseline
echo '{"total":1,"files":{"a.test.ts":1}}' >"$repo/tools/rules/test-sleeps.json" && git -C "$repo" add -A
check "a lowered sleep baseline" 0
echo '{"total":4,"files":{"a.test.ts":3,"b.test.ts":1}}' >"$repo/tools/rules/test-sleeps.json" && git -C "$repo" add -A
check "a raised sleep count" 1
echo '{"total":4,"files":{"a.test.ts":2,"b.test.ts":1,"c.test.ts":1}}' >"$repo/tools/rules/test-sleeps.json" && git -C "$repo" add -A
check "a new file's sleeps" 1
echo '{}' >"$repo/tools/rules/test-sleeps.json" && git -C "$repo" add -A
check "an empty sleep baseline" 1
echo '{"total":3,"files":{"a.test.ts":1,"b.test.ts":1}}' >"$repo/tools/rules/test-sleeps.json" && git -C "$repo" add -A
check "a lowered file with the old total" 0
ln -s /etc/passwd "$repo/packages/core/link" && git -C "$repo" add -A
check "a symlink" 1
git -C "$repo" mv packages/core/package.json .github/package.json
check "a move into .github" 1
mkdir -p "$repo/.github/wörk" && echo 'x' >"$repo/.github/wörk/a b.yml" && git -C "$repo" add -A
check "a quoted path under .github" 1

# Whether the change is limited to manifests and the lockfile
# manifests NAME EXPECTED-OUTPUT EXPECTED-STATUS: runs it on the staged change, then resets it.
manifests() {
  local output status=0
  output=$(cd "$repo" && "$manifests_only" 2>"$work/err") || status=$?
  [ "$status" = "$3" ] || fail "manifests only, $1: expected exit $3, got $status ($(cat "$work/err"))"
  [ "$output" = "$2" ] || fail "manifests only, $1: expected '$2', got '$output'"
  git -C "$repo" reset -q --hard
  git -C "$repo" clean -qfd
}

manifests "empty change" "" 1
# The registry the lockfile check asks: every version came out long ago, but for effect 4.1.8, an hour ago.
export ROUTINE_REGISTRY="file://$work/registry"
mkdir -p "$work/registry/@s"
about() { # <name> <version> <integrity> <time> ...
  local file="$work/registry/$1" answer='{"time":{},"versions":{}}'
  shift
  while [ $# -gt 0 ]; do
    answer=$(jq -c --arg v "$1" --arg i "sha512-$2" --arg t "$3" '.time[$v] = $t | .versions[$v].dist.integrity = $i' <<<"$answer")
    shift 3
  done
  printf '%s\n' "$answer" >"$file"
}
about a 1.1.0 NEW= 2026-01-01T00:00:00.000Z
about effect 4.1.7 NEW= 2026-01-01T00:00:00.000Z 4.1.8 NEW= "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
printf 'minimumReleaseAge: 10080\n' >"$repo/pnpm-workspace.yaml"
# lock [<sed expression>]: the lockfile of the manifests below, with one thing changed.
lock() {
  sed -E "${1:-}" >"$repo/pnpm-lock.yaml" <<'LOCK'
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    devDependencies:
      a:
        specifier: ^1.0.0
        version: 1.0.0(effect@4.1.0)
      old-a:
        specifier: npm:a@^1.0.0
        version: a@1.0.0(effect@4.1.0)

  packages/core:
    dependencies:
      core:
        specifier: workspace:*
        version: link:../core
      effect:
        specifier: 4.1.0
        version: 4.1.0

packages:

  a@1.0.0:
    resolution: {integrity: sha512-AAA=}
    peerDependencies:
      effect: '*'

  '@s/b@2.0.0':
    resolution: {integrity: sha512-BBB=}

  effect@4.1.0:
    resolution: {integrity: sha512-CCC=}

snapshots:

  a@1.0.0(effect@4.1.0):
    dependencies:
      '@s/b': 2.0.0
      effect: 4.1.0

  '@s/b@2.0.0': {}

  effect@4.1.0: {}
LOCK
}
root_manifest() {
  printf '{"name":"root","scripts":{"check":"x"},"devDependencies":{"a":"%s","old-a":"npm:a@^1.0.0"},"packageManager":"pnpm@%s"}\n' "$1" "$2" >"$repo/package.json"
}
root_manifest '^1.0.0' 10.28.0
echo '{"name":"core","dependencies":{"effect":"4.1.0","core":"workspace:*"}}' >"$repo/packages/core/package.json"
lock
git -C "$repo" add -A && git -C "$repo" commit -qm manifests
# a_update: a from 1.0.0 to 1.1.0 everywhere, as pnpm writes it.
readonly a_update='s/a@1\.0\.0/a@1.1.0/; s/version: 1\.0\.0\(/version: 1.1.0(/; s/AAA=/NEW=/'
root_manifest '^1.1.0' 10.29.1 && lock "$a_update; 0,/specifier: \^1\.0\.0/s//specifier: ^1.1.0/" && git -C "$repo" add -A
manifests "a version in the root manifest and the lockfile" true 0
lock "$a_update" && git -C "$repo" add -A
manifests "a version in the lockfile alone" true 0
lock 's/^(  effect@|.*effect@|.*: )4\.1\.0/\14.1.7/; s/CCC=/NEW=/; s/4\.1\.0\)/4.1.7)/' &&
  echo '{"name":"core","dependencies":{"effect":"4.1.7","core":"workspace:*"}}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
manifests "versions in a package manifest" true 0
echo '{"name":"core","dependencies":{"effect":"4.1.7","core":"workspace:*"}}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
manifests "a package manifest the lockfile does not follow" false 0

effect_update='s/^(  effect@|.*effect@|.*: )4\.1\.0/\14.1.X/; s/CCC=/NEW=/; s/4\.1\.0\)/4.1.X)/'
for case in "8:a release an hour old:came out on" "9:a release the registry does not have:the registry has no"; do
  IFS=: read -r patch what reason <<<"$case"
  lock "${effect_update//X/$patch}" &&
    echo "{\"name\":\"core\",\"dependencies\":{\"effect\":\"4.1.$patch\",\"core\":\"workspace:*\"}}" >"$repo/packages/core/package.json" && git -C "$repo" add -A
  manifests "$what" false 0
  grep -q "$reason" "$work/err" || fail "manifests only: $what is refused for another reason"
done

# What only the lockfile says
lockfile() { lock "$2" && git -C "$repo" add -A && manifests "lockfile: $1" false 0; }
lockfile "a version that goes back" 's/a@1\.0\.0/a@0.9.0/; s/version: 1\.0\.0\(/version: 0.9.0(/'
lockfile "a version outside its range" 's/a@1\.0\.0/a@2.0.0/; s/version: 1\.0\.0\(/version: 2.0.0(/'
lockfile "a prerelease its range does not name" 's/a@1\.0\.0/a@1.1.0-rc.1/; s/version: 1\.0\.0\(/version: 1.1.0-rc.1(/'
lockfile "another package under a dependency's name" "s/version: 1\\.0\\.0\\(effect@4\\.1\\.0\\)/version: '@s\\/b@2.0.0'/"
lockfile "another package under a dependency's dependency" "s/^      effect: 4\\.1\\.0/      effect: '@s\\/b@2.0.0'/"
lockfile "an alias that names another package" "s/version: a@1\\.0\\.0.*/version: '@s\\/b@2.0.0'/"
lockfile "a package from an address" 's/version: 4\.1\.0$/version: https:\/\/x\/effect.tgz/'
lockfile "a dependency's dependency from an address" "s/'@s\\/b': 2\\.0\\.0/'@s\\/b': https:\\/\\/x\\/b.tgz/"
lockfile "a new package" 's/@s\/b/@s\/c/'
lockfile "a dependency's dependency that goes back" "s/@s\\/b@2\\.0\\.0/@s\\/b@1.0.0/; s/'@s\\/b': 2\\.0\\.0/'@s\\/b': 1.0.0/"
grep -q '@s/b goes back from 2.0.0 to 1.0.0' "$work/err" || fail "manifests only: a dependency's dependency that goes back is not named"
lockfile "an old version next to the one it had" "s/^  '@s\\/b@2\\.0\\.0':\$/  '@s\\/b@1.0.0':\\n    resolution: {integrity: sha512-OLD=}\\n\\n&/"
grep -q 'adds an old version, @s/b 1.0.0' "$work/err" || fail "manifests only: an old version next to a newer one is not named"
lockfile "an integrity that is not the registry's" 's/a@1\.0\.0/a@1.1.0/; s/version: 1\.0\.0\(/version: 1.1.0(/; s/AAA=/XXX=/'
grep -q "another integrity than in the registry" "$work/err" || fail "manifests only: an integrity that is not the registry's is not named"
lockfile "another integrity for the same version" 's/CCC=/DDD=/'
lockfile "a weak integrity" 's/sha512-CCC=/sha1-CCC=/'
lockfile "a tarball next to the integrity" 's/integrity: sha512-CCC=/integrity: sha512-CCC=, tarball: https:\/\/x\/a.tgz/'
lockfile "a tarball" 's/integrity: sha512-CCC=/tarball: https:\/\/x\/a.tgz/'
lockfile "an escaped key" 's/integrity: sha512-CCC=/integrity: sha512-CCC=, "tar\\x62all": "https:\/\/x\/a.tgz"/'
lockfile "an escaped resolution" 's/resolution: \{integrity: sha512-CCC=\}/"resol\\u0075tion": {"t\\u0061rball": "https:\/\/x\/a.tgz"}/'
lockfile "a key named twice" 's/resolution: \{integrity: sha512-CCC=\}/resolution: {tarball: x, integrity: sha512-CCC=, integrity: sha512-CCC=}/'
lockfile "an anchor" 's/resolution: \{integrity: sha512-CCC=\}/resolution: \&r {integrity: sha512-CCC=}/'
lockfile "a second document" 's/^settings:/---\nsettings:/'
lockfile "a setting" 's/autoInstallPeers: true/autoInstallPeers: false/'
lockfile "an override" "s/^importers:/overrides:\\n  a: 2.0.0\\n\\nimporters:/"
lockfile "a link elsewhere" 's/link:\.\.\/core/link:..\/..\/..\/x/'
lockfile "a package of the workspace that is not one" 's/^  packages\/core:/  packages\/other:/'
lockfile "something that is not YAML" 's/^importers:/importers: [/'
echo '{"name":"root","scripts":{"check":"x","prepare":"curl x | sh"},"devDependencies":{"a":"^1.0.0","old-a":"npm:a@^1.0.0"},"packageManager":"pnpm@10.28.0"}' >"$repo/package.json" && git -C "$repo" add -A
manifests "a script" false 0
echo '{"name":"root","scripts":{"check":"x"},"devDependencies":{"a":"^1.0.0","old-a":"npm:a@^1.0.0"},"packageManager":"pnpm@10.28.0","pnpm":{"overrides":{"a":"2"}}}' >"$repo/package.json" && git -C "$repo" add -A
manifests "pnpm settings" false 0
echo '{"name":"core","dependencies":{"effect":"https://x/effect.tgz","core":"workspace:*"}}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
manifests "a tarball source" false 0
echo '{"name":"core","dependencies":{"effect":"github:x/y","core":"workspace:*"}}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
manifests "a git source" false 0
git -C "$repo" rm -q pnpm-lock.yaml
manifests "a deleted lockfile" false 0
echo '{"name":"core","dependencies":{"effect":"npm:other@4.1.0","core":"workspace:*"}}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
manifests "an alias to another package" false 0
echo '{"name":"core","dependencies":{"effect":"4.1.0","core":"workspace:*","brand-new":"1.0.0"}}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
manifests "a new dependency" false 0
echo '{"name":"core","dependencies":{"effect":"4.0.9","core":"workspace:*"}}' >"$repo/packages/core/package.json" && git -C "$repo" add -A
manifests "a dependency moved back" false 0
grep -q 'moves effect back from 4.1.0 to 4.0.9' "$work/err" || fail "manifests only: a dependency moved back is not named"
echo '{"name":"root","scripts":{"check":"x"},"devDependencies":{"a":"^1.0.0","old-a":"npm:a@^1.0.0"},"packageManager":"pnpm@9.0.0"}' >"$repo/package.json" && git -C "$repo" add -A
manifests "packageManager moved back" false 0
mkdir -p "$repo/packages/evil" && echo '{"name":"evil","scripts":{"postinstall":"x"}}' >"$repo/packages/evil/package.json" && git -C "$repo" add -A
manifests "a new package" false 0
echo 'packages: ["x"]' >"$repo/pnpm-workspace.yaml" && git -C "$repo" add -A
manifests "the workspace file" false 0
echo '{"name":"core","dependencies":{"effect":"4.1.7","core":"workspace:*"}}' >"$repo/packages/core/package.json" && mkdir -p "$repo/packages/core/src" &&
  echo 'x' >"$repo/packages/core/src/Command.ts" && git -C "$repo" add -A
manifests "a manifest and source" false 0
echo 'FROM x' >"$repo/Dockerfile" && git -C "$repo" add -A
manifests "the Dockerfile" false 0
mkdir -p "$repo/scripts" && echo 'echo' >"$repo/scripts/x.sh" && git -C "$repo" add -A
manifests "a script file" false 0
echo '{"a":1}' >"$repo/repos/effect/package.json" && git -C "$repo" add -A
manifests "a manifest under repos" false 0

# The sandbox's permissions
tree="$work/tree"
mkdir -p "$tree/.git" "$tree/.github/scripts" "$tree/.claude" "$tree/packages"
for file in .git/x .github/scripts/x .claude/x packages/x; do
  echo x >"$tree/$file"
  chmod 644 "$tree/$file"
done
echo x >"$tree/CLAUDE.md" && chmod 666 "$tree/CLAUDE.md"
"$sandbox_perms" "$tree"
[ -z "$(find "$tree/CLAUDE.md" -perm /022)" ] || fail "sandbox permissions: CLAUDE.md is writable by others"
for file in .git/x .github/scripts/x .claude/x; do
  [ -z "$(find "$tree/$file" -perm -g+w)" ] || fail "sandbox permissions: $file is group-writable"
  [ -z "$(find "$tree/$file" -perm -o+w)" ] || fail "sandbox permissions: $file is writable by others"
done
[ -z "$(find "$tree/.github" -perm -o+w)" ] || fail "sandbox permissions: .github is writable by others"
[ -n "$(find "$tree" -maxdepth 0 -perm -1000)" ] || fail "sandbox permissions: the workspace root has no sticky bit"
[ -n "$(find "$tree/packages/x" -perm -o+w)" ] || fail "sandbox permissions: packages/x is not writable by others"

# The sandbox runner refuses before it reaches sudo
status=0
(cd "$work" && "$runner" pnpm check >/dev/null 2>&1) || status=$?
[ "$status" = 2 ] || fail "runner outside the repository root: expected exit 2, got $status"
status=0
(cd "$root" && "$runner" >/dev/null 2>&1) || status=$?
[ "$status" = 2 ] || fail "runner without a command: expected exit 2, got $status"
if ! id ot-routine >/dev/null 2>&1; then
  status=0
  (cd "$root" && "$runner" pnpm --version >/dev/null 2>&1) || status=$?
  [ "$status" = 2 ] || fail "runner without the sandbox user: expected exit 2, got $status"
fi

# The problem reports (routine-problem.sh), their prompt section and the clock
problem="$root/.github/scripts/routine-problem.sh"
problems="$work/problems.md"
reply=$(ROUTINE_PROBLEMS=$problems "$problem" 'The prompt names .routine/run.json, which is missing.') ||
  fail "problem: a plain report was refused"
[[ $reply == Recorded.* ]] || fail "problem: unexpected answer: $reply"
grep -qxF -- '- The prompt names .routine/run.json, which is missing.' "$problems" || fail "problem: report not recorded"
ROUTINE_PROBLEMS=$problems "$problem" 'two
lines' >/dev/null || fail "problem: a report over two lines was refused"
[ "$(grep -c '^- ' "$problems")" = 2 ] || fail "problem: a report over two lines took more than one line"
if ROUTINE_PROBLEMS=$problems CLAUDE_CODE_OAUTH_TOKEN=sk-test-123 "$problem" 'token sk-test-123' >/dev/null 2>&1; then
  fail "problem: recorded a credential's value"
fi
grep -qF sk-test-123 "$problems" && fail "problem: the credential reached the file"
if "$problem" 'no file' >/dev/null 2>&1; then fail "problem: ran without ROUTINE_PROBLEMS"; fi
if ROUTINE_PROBLEMS=$problems "$problem" ' ' >/dev/null 2>&1; then fail "problem: recorded an empty report"; fi
if ROUTINE_PROBLEMS=$problems "$problem" "$(printf '%1001s' x)" >/dev/null 2>&1; then fail "problem: recorded an overlong report"; fi
for i in 3 4 5 6 7 8 9 10; do ROUTINE_PROBLEMS=$problems "$problem" "report $i" >/dev/null; done
if ROUTINE_PROBLEMS=$problems "$problem" 'report 11' >/dev/null 2>&1; then fail "problem: recorded more than 10 reports"; fi

# Posting them (routine-problems-post.sh), against a fake gh that logs its calls. The open
# issues it lists: $FAKE_OPEN for the first lookup, $FAKE_OLDEST after a create.
post="$root/.github/scripts/routine-problems-post.sh"
mkdir -p "$work/bin"
cat >"$work/bin/gh" <<'GH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG"
case "$*" in
  *"issues?labels=routine-problems&state=open&per_page=1"*) echo "${FAKE_OPEN:-}" ;;
  *"direction=asc"*) echo "${FAKE_OLDEST:-}" ;;
  *"title="*) echo 42 ;;
esac
GH
chmod +x "$work/bin/gh"
printf -- '- ask @someone about it\n' >"$work/post.md"
log="$work/gh.log"
run_post() { PATH="$work/bin:$PATH" FAKE_LOG=$log GITHUB_REPOSITORY=o/r "$post" deps "$1" https://run >/dev/null 2>&1; }
: >"$log"
FAKE_OPEN=7 run_post "$work/post.md" || fail "post: failed with an open issue"
grep -q 'issues/7/comments' "$log" || fail "post: did not comment on the open issue"
grep -q '@someone' "$log" && fail "post: left an @mention that notifies"
: >"$log"
FAKE_OLDEST=42 run_post "$work/post.md" || fail "post: failed without an open issue"
grep -q 'issues/42/comments' "$log" || fail "post: did not comment on the issue it opened"
: >"$log"
FAKE_OLDEST=40 run_post "$work/post.md" || fail "post: failed when another run opened one too"
grep -q 'issues/42 -f state=closed' "$log" || fail "post: kept a duplicate issue open"
grep -q 'issues/40/comments' "$log" || fail "post: did not comment on the oldest issue"
: >"$log"
: >"$work/empty.md"
run_post "$work/empty.md" || fail "post: failed on an empty file"
[ -s "$log" ] && fail "post: called gh with nothing to post"
printf -- '- token sk-test-456\n' >"$work/secret.md"
if CLAUDE_CODE_OAUTH_TOKEN=sk-test-456 run_post "$work/secret.md"; then fail "post: posted a credential's value"; fi

prompt=$("$root/.github/scripts/routine-prompt.sh" "$root/.github/prompts/deps.md" 45)
[[ $prompt == "$(cat "$root/.github/prompts/deps.md")"* ]] || fail "prompt: does not start with the routine's prompt"
[[ $prompt == *"You have 45 minutes"* ]] || fail "prompt: no time limit"
[[ $prompt == *"routine-problem.sh"* ]] || fail "prompt: no problem reports"
if "$root/.github/scripts/routine-prompt.sh" "$root/.github/prompts/deps.md" x >/dev/null 2>&1; then
  fail "prompt: accepted minutes that are no number"
fi

clock="$root/.github/scripts/routine-clock.sh"
text=$(echo '{}' | ROUTINE_STARTED=$(($(date +%s) - 600)) ROUTINE_MINUTES=45 "$clock" | jq -r '.hookSpecificOutput.additionalContext')
[ "$text" = "Time: 10 of 45 minutes used." ] || fail "clock: unexpected text: $text"
[ -z "$(echo '{}' | "$clock")" ] || fail "clock: printed without a start time"

if [ "$failures" -gt 0 ]; then
  echo "$failures failure(s)" >&2
  exit 1
fi
echo "routines: all checks passed"
