#!/usr/bin/env bash
# Runs one pnpm command of the weekly field review (scripts/field-review-guard.sh lets
# nothing else run code) with everything but the checkout out of reach. The review's agent
# edits code and runs its tests, and it reads log lines that devices on a site can partly
# write, so a test it was talked into writing must find no token, send nothing away and
# change nothing that runs outside of here.
#
# The environment holds no Grafana, GitHub or Claude token, no ssh agent and no git folder.
# On macOS it runs under sandbox-exec as well:
# - It writes only the worktree and the temporary folders (Turborepo's cache is in the
#   worktree; pnpm installs nothing in here, so its store is read-only); in the worktree not .git, .github, .claude and the field review's own scripts, which run
#   outside the sandbox.
# - Of the home folder it reads only the worktree, its git folder, Node and pnpm.
# - It reaches this machine's loopback and no other address, no socket outside the worktree
#   and the temporary folders, no keychain and no other app.
#
#   scripts/field-review-sandbox.sh pnpm <args>
#   scripts/field-review-sandbox.sh --self-test     tries each of these and runs node
#
# On another system only the environment is cleaned: the review itself runs on a Mac.
# scripts/test-field-review.sh tests it; CI runs the self-test on macOS.
set -euo pipefail

worktree=$(cd "$(dirname "$0")/.." && pwd -P)

# The folder a program was installed in: two up from the file its name leads to (…/bin/node).
installed() {
  local file
  file=$(command -v "$1") || return 0
  # node resolves the links itself; macOS had no readlink -f for long.
  file=$(node -p 'require("node:fs").realpathSync(process.argv[1])' "$file" 2>/dev/null) || return 0
  dirname "$(dirname "$file")"
}

# rule <allow|deny operations> <filter> <path> ...: one rule for the paths, quoted for the profile.
rule() {
  local operations=$1 filter=$2 path filters=""
  shift 2
  for path in "$@"; do
    [ -n "$path" ] || continue
    path=${path//\\/\\\\}
    path=${path//\"/\\\"}
    filters+=" ($filter \"$path\")"
  done
  [ -z "$filters" ] || printf '(%s%s)\n' "$operations" "$filters"
}

# The last rule that fits decides.
profile() {
  local home git_dir temporary toolchain
  home=$(cd "$HOME" && pwd -P)
  git_dir=$(cd "$worktree" && cd "$(git rev-parse --git-common-dir)" && pwd -P)
  temporary=(/private/tmp /private/var/tmp /private/var/folders)
  toolchain=("$(installed node)" "$(installed pnpm)" "${PNPM_HOME:-}" "$home/Library/pnpm" "$home/.local/share/pnpm"
    "$home/.cache/node/corepack")

  printf '(version 1)\n(allow default)\n'

  printf '(deny file-write*)\n'
  rule "allow file-write*" subpath "$worktree" "${temporary[@]}"
  printf '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "/dev/fd"))\n'
  # A folder that holds one of these may not be moved aside either.
  rule "deny file-write*" subpath "$git_dir" "$worktree/.git" "$worktree/.github" "$worktree/.claude" \
    "$worktree/scripts/field-review.sh" "$worktree/scripts/field-review-guard.sh" "$worktree/scripts/field-review-sandbox.sh"
  rule "deny file-write*" literal "$worktree" "$worktree/scripts"

  # Names and dates may be looked up (every program does for the folders above its own), contents not.
  rule "deny file-read*" subpath "$home"
  rule "allow file-read-metadata" subpath "$home"
  rule "allow file-read*" subpath "$worktree" "$git_dir" "${toolchain[@]}"
  rule "deny file-read* file-write*" subpath "$home/.config" "$home/.ssh" "$home/.aws" "$home/.netrc" "$home/.npmrc" \
    "$home/.claude" "$home/.claude.json" "$home/Library/Keychains"

  printf '(deny network*)\n'
  printf '(allow network-bind)\n(allow network-inbound)\n'
  printf '(allow network-outbound (remote ip "localhost:*"))\n'
  rule "allow network-outbound" subpath "$worktree" "${temporary[@]}"
  # Where launchd puts the sockets of the ssh agent and others.
  printf '(deny network-outbound (regex #"^/private/tmp/com\\.apple\\.launchd\\."))\n'

  # Keychain items are reached through the security server, not as files; other apps through Apple events, the launch
  # services and launchd, and what they start is not in this sandbox.
  printf '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc")'
  printf ' (global-name "com.apple.coreservices.launchservicesd") (global-name-regex #"^com\\.apple\\.lsd\\."))\n'
  printf '(deny appleevent-send)\n(deny job-creation)\n'
}

confined() {
  local clean=(env -u GRAFANA_MCP_READ_TOKEN -u GRAFANA_MCP_URL -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN
    -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u TURBO_TOKEN -u OTEL_EXPORTER_OTLP_HEADERS
    -u SSH_AUTH_SOCK -u GIT_DIR -u GIT_WORK_TREE
    # ~/.npmrc can hold a registry token and is out of reach: without this pnpm stops at it.
    npm_config_userconfig=/dev/null
    # So is the person's git config, and git stops at one it may not read.
    GIT_CONFIG_GLOBAL=/dev/null
    # Turborepo would share the main checkout's cache with a worktree, and read its login from the home folder.
    TURBO_CACHE_DIR="$worktree/node_modules/.cache/turbo" TURBO_CONFIG_DIR_PATH="$worktree/node_modules/.cache/turbo-config"
    VERCEL_CONFIG_DIR_PATH="$worktree/node_modules/.cache/turbo-config")
  if [ "$(uname)" = Darwin ]; then
    local rules
    # A profile that could not be written is no sandbox.
    rules=$(profile)
    "${clean[@]}" sandbox-exec -p "$rules" "$@"
  else
    "${clean[@]}" "$@"
  fi
}

self_test() {
  local probe folder listener failed=0
  confined node -e 'process.exit(0)' || {
    echo "field-review-sandbox: node does not run in the sandbox" >&2
    return 1
  }
  confined pnpm --version >/dev/null || {
    echo "field-review-sandbox: pnpm does not run in the sandbox" >&2
    return 1
  }
  # refuses <what> <command>: the command must fail in the sandbox.
  refuses() {
    local what=$1
    shift
    if confined "$@" >/dev/null 2>&1; then
      echo "field-review-sandbox: the sandbox let $what" >&2
      failed=1
    fi
  }
  allows() {
    local what=$1 said
    shift
    said=$(confined "$@" 2>&1) || {
      echo "field-review-sandbox: the sandbox did not let $what: $said" >&2
      failed=1
    }
  }
  # Files of this test's own, one readable outside the sandbox, so that a refusal is the sandbox's.
  probe=$(mktemp "$HOME/.ot-gateway-sandbox-test.XXXXXX")
  folder=$(git -C "$worktree" rev-parse --absolute-git-dir)
  echo secret >"$probe"
  refuses "a file in the home folder be read" cat "$probe"
  refuses "a file in the home folder be written" sh -c 'echo x >"$1"' sh "$probe"
  refuses "the home folder be listed" ls "$HOME"
  refuses "the review's own scripts be written" sh -c 'echo "# x" >>"$1"' sh "$worktree/scripts/field-review-sandbox.sh"
  refuses "the scripts folder be moved" mv "$worktree/scripts" "$worktree/scripts-moved"
  refuses ".github be written" touch "$worktree/.github/.sandbox-test"
  refuses "the git folder be written" touch "$folder/sandbox-test"
  refuses "another address be reached" node -e 'require("node:net").connect(443, "1.1.1.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))'
  allows "the worktree be written" sh -c 'echo x >"$1" && echo x >"$2"' sh "$worktree/.sandbox-test" "$worktree/scripts/.sandbox-test"
  allows "a temporary file be written" sh -c 'file=$(mktemp) && rm "$file"'
  allows "git read the worktree" git -C "$worktree" status
  listener='const net = require("node:net"); const server = net.createServer((s) => s.end()).listen(0, "127.0.0.1", () => net.connect(server.address().port, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1)))'
  allows "a local port be reached" node -e "$listener"
  rm -f "$probe" "$folder/sandbox-test" "$worktree/.sandbox-test" "$worktree/.github/.sandbox-test" "$worktree/scripts/.sandbox-test"
  [ "$failed" = 0 ] || return 1
  echo "✓ the sandbox keeps the home folder, the review's own files and the network out of reach, and runs node and pnpm"
}

case ${1:-} in
  pnpm) confined "$@" ;;
  --self-test)
    [ "$(uname)" = Darwin ] || {
      echo "field-review-sandbox: sandbox-exec is macOS only; here only the environment is cleaned" >&2
      exit 0
    }
    self_test
    ;;
  *)
    echo "field-review-sandbox: runs pnpm only (scripts/field-review-sandbox.sh pnpm <args>)" >&2
    exit 2
    ;;
esac
