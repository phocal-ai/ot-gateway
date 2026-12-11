/**
 * R9.3: a test waits on a signal or on the TestClock, never on a real sleep. Some tests still sleep on a real
 * timer, so this check holds their number where it is and lets it only go down.
 *
 * It counts the `setTimeout(` calls in test files (`Effect.sleep` under the TestClock is virtual and not counted).
 * `test-sleeps.json` holds each file's count. The check fails when the total is above the baseline's, and names
 * the files that grew. It also fails when the counts differ from the baseline in any other way, so the baseline
 * goes down as each sleep goes: `pnpm rules --write` then writes the counts, unless their total is above the
 * baseline's. A sleep a test must have, such as a fake device that answers late on purpose, raises its file's
 * count in the baseline by hand, with the reason in the pull request.
 */
import { Schema } from "effect"
import { isCommentLine, isExcluded, isTestPath, isTypeScript, lines, type Repo, type Violation } from "../Repo.ts"

export const baselineFile = "tools/rules/test-sleeps.json"

const sleepCall = /(?<![.\w])setTimeout\s*\(/g

export const countSleeps = (repo: Repo): Record<string, number> => {
  const counts: Record<string, number> = {}
  for (const file of repo.files) {
    if (!isTypeScript(file) || !isTestPath(file) || isExcluded(file) || file.startsWith("tools/rules/")) continue
    const text = repo.read(file)
    if (text === undefined) continue
    let count = 0
    for (const [, line] of lines(text)) {
      if (!isCommentLine(line)) count += [...line.matchAll(sleepCall)].length
    }
    if (count > 0) counts[file] = count
  }
  return counts
}

const total = (counts: Readonly<Record<string, number>>): number =>
  Object.values(counts).reduce((sum, count) => sum + count, 0)

const decodeBaseline = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ files: Schema.Record(Schema.String, Schema.Number) }))
)

export const readBaseline = (repo: Repo): Record<string, number> => {
  const text = repo.read(baselineFile)
  return text === undefined ? {} : { ...decodeBaseline(text).files }
}

export const testSleeps = (repo: Repo): ReadonlyArray<Violation> => {
  const counts = countSleeps(repo)
  const baseline = readBaseline(repo)
  const violations: Array<Violation> = []
  if (total(counts) > total(baseline)) {
    for (const [file, count] of Object.entries(counts)) {
      const before = baseline[file] ?? 0
      if (count > before) {
        violations.push({
          rule: "R9.3",
          file,
          message: `${count} real sleeps (setTimeout) in this test, ${before} in the baseline: wait on a signal or the TestClock`
        })
      }
    }
    return violations
  }
  const files = new Set([...Object.keys(counts), ...Object.keys(baseline)])
  for (const file of files) {
    if ((counts[file] ?? 0) !== (baseline[file] ?? 0)) {
      violations.push({
        rule: "R9.3",
        file,
        message: `${counts[file] ?? 0} real sleeps here, ${baseline[file] ?? 0} in ${baselineFile}: run pnpm rules --write`
      })
    }
  }
  return violations
}

/** The new baseline, or undefined when the sleeps grew, which a write must not hide. The first write sets it. */
export const nextBaseline = (repo: Repo): string | undefined => {
  const counts = countSleeps(repo)
  if (repo.read(baselineFile) !== undefined && total(counts) > total(readBaseline(repo))) return undefined
  const sorted = Object.fromEntries(Object.entries(counts).toSorted(([a], [b]) => a.localeCompare(b)))
  return `${JSON.stringify({ total: total(counts), files: sorted }, null, 2)}\n`
}
