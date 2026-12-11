#!/usr/bin/env bash
# What ships, measured (RULES.md R10.4): the bundle that the npm package and the image run (scripts/bundle.sh),
# in bytes and gzipped, and how long `--version` takes to start from it (the median of five; on a Pi 4 it is
# about three times this).
#
#   scripts/size.sh measure [<checkout>]          # JSON for this checkout, or another one (a pull request's base)
#   scripts/size.sh report <base.json> <head.json>   # the change as Markdown; exit 1 over size-budget.json
#
# CI's size job measures a pull request against its base and writes the report to the run's summary. Only the
# ceilings in size-budget.json fail it: a change that grows the bundle says in its pull request what it buys.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)

measure() {
  local checkout=${1:-$repo}
  # Global, not local: the EXIT trap runs after the function has returned.
  work=$(mktemp -d)
  trap 'rm -rf "${work:-}"' EXIT
  "$checkout/scripts/bundle.sh" "$work/main.mjs"
  local bytes gzipped
  bytes=$(wc -c < "$work/main.mjs" | tr -d ' ')
  gzipped=$(gzip -9c "$work/main.mjs" | wc -c | tr -d ' ')
  node "$work/main.mjs" --version > /dev/null # warm the file cache
  local startup
  startup=$(node -e '
    const { execFileSync } = require("node:child_process")
    const runs = []
    for (let i = 0; i < 5; i++) {
      const started = process.hrtime.bigint()
      execFileSync(process.execPath, [process.argv[1], "--version"], { stdio: "ignore" })
      runs.push(Number(process.hrtime.bigint() - started) / 1e6)
    }
    runs.sort((a, b) => a - b)
    console.log(Math.round(runs[2]))
  ' "$work/main.mjs")
  printf '{ "bundleBytes": %s, "bundleGzipBytes": %s, "startupMs": %s }\n' "$bytes" "$gzipped" "$startup"
}

report() {
  node -e '
    const fs = require("node:fs")
    const [base, head, budget] = process.argv.slice(1).map((file) => JSON.parse(fs.readFileSync(file, "utf8")))
    const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`
    const change = (from, to, format) => {
      const delta = to - from
      const percent = from === 0 ? "" : ` (${delta >= 0 ? "+" : ""}${((100 * delta) / from).toFixed(1)}%)`
      return `${delta >= 0 ? "+" : "-"}${format(Math.abs(delta))}${percent}`
    }
    const rows = [
      ["Bundle", kb, "bundleBytes"],
      ["Bundle, gzipped", kb, "bundleGzipBytes"],
      ["Start (--version, this runner)", (ms) => `${ms} ms`, "startupMs"]
    ]
    console.log("| What | Base | This change | Change | Ceiling |")
    console.log("| --- | --- | --- | --- | --- |")
    const over = []
    for (const [label, format, key] of rows) {
      const ceiling = budget[key]
      if (ceiling !== undefined && head[key] > ceiling) over.push(`${label}: ${format(head[key])} is over the ceiling of ${format(ceiling)}`)
      console.log(`| ${label} | ${format(base[key])} | ${format(head[key])} | ${change(base[key], head[key], format)} | ${ceiling === undefined ? "" : format(ceiling)} |`)
    }
    if (over.length > 0) {
      console.log(`\n**Over budget.** ${over.join("; ")}. Make it smaller, or raise the ceiling in size-budget.json in a pull request that says what the size buys.`)
      process.exit(1)
    }
  ' "$1" "$2" "$repo/size-budget.json"
}

case "${1:-}" in
  measure) measure "${2:-}" ;;
  report) report "${2:?base.json}" "${3:?head.json}" ;;
  *) echo "usage: scripts/size.sh measure [<checkout>] | report <base.json> <head.json>" >&2; exit 2 ;;
esac
