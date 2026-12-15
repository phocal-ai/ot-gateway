#!/usr/bin/env bash
# Runs one pnpm command of the weekly field review (scripts/field-review-guard.sh lets
# nothing else run code) with the secrets out of reach: no Grafana or GitHub token in its
# environment, and on macOS, under sandbox-exec, no reading of the credential folders
# (gh, the Grafana MCP's env file, ssh, Claude Code's own, the keychains). The review's
# agent edits code and runs its tests, and it reads log lines that devices on a site can
# partly write, so a test it was talked into writing must not find a token to send away.
#
#   scripts/field-review-sandbox.sh pnpm <args>
#   scripts/field-review-sandbox.sh --self-test     the sandbox refuses a credential file and runs node
set -euo pipefail

denied_paths=(
  "$HOME/.config/gh"
  "$HOME/.config/grafana-mcp"
  "$HOME/.config/phocal"
  "$HOME/.ssh"
  "$HOME/.aws"
  "$HOME/.netrc"
  "$HOME/.claude"
  "$HOME/.claude.json"
  "$HOME/Library/Keychains"
)

profile() {
  local path rules=""
  for path in "${denied_paths[@]}"; do
    path=${path//\\/\\\\}
    path=${path//\"/\\\"}
    rules+="(deny file-read* file-write* (subpath \"$path\"))"
  done
  # Keychain items are reached through the security server, not as files.
  printf '(version 1)(allow default)%s(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))' "$rules"
}

confined() {
  local clean=(env -u GRAFANA_MCP_READ_TOKEN -u GRAFANA_MCP_URL -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN
    -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u TURBO_TOKEN -u OTEL_EXPORTER_OTLP_HEADERS)
  if [ "$(uname)" = Darwin ]; then
    "${clean[@]}" sandbox-exec -p "$(profile)" "$@"
  else
    # The review runs on a Mac; elsewhere only the environment is cleaned.
    "${clean[@]}" "$@"
  fi
}

case ${1:-} in
  pnpm) confined "$@" ;;
  --self-test)
    [ "$(uname)" = Darwin ] || {
      echo "field-review-sandbox: sandbox-exec is macOS only; here only the environment is cleaned" >&2
      exit 0
    }
    probe="$HOME/.config/grafana-mcp/env"
    [ -f "$probe" ] || probe="$HOME/.ssh"
    if confined cat "$probe" >/dev/null 2>&1 || confined ls "$probe" >/dev/null 2>&1; then
      echo "field-review-sandbox: the sandbox let $probe be read" >&2
      exit 1
    fi
    confined node -e 'process.exit(0)' || {
      echo "field-review-sandbox: node does not run in the sandbox" >&2
      exit 1
    }
    echo "✓ the sandbox refuses $probe and runs node"
    ;;
  *)
    echo "field-review-sandbox: runs pnpm only (scripts/field-review-sandbox.sh pnpm <args>)" >&2
    exit 2
    ;;
esac
