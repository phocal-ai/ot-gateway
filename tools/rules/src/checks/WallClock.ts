/**
 * R3.1: the packages keep time through Effect. A Pi starts with a wrong clock and NTP steps it, backwards too, so
 * timers, timeouts, ordering and backoff use `monotonicMillis` or `Clock`, waits use `Effect.sleep` or `Schedule`,
 * and wall time comes from `Clock.currentTimeMillis`, where a test can move it. The CLI in `apps/gateway` prints
 * wall times and is not checked.
 */
import { isCommentLine, isTestPath, isTypeScript, lines, type Repo, type Violation } from "../Repo.ts"

const forbidden: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bDate\.now\s*\(/, "Date.now()"],
  [/\bnew Date\s*\(\s*\)/, "new Date()"],
  [/(?<!new\s+)(?<![.\w])Date\s*\(\s*\)/, "Date()"],
  [/\bperformance\.now\s*\(/, "performance.now()"],
  // A method of the same name on an object (`socket.setTimeout`) is not a timer; the global one is.
  [/(?:\bglobalThis\.|\btimers\.|(?<![.\w]))setTimeout\s*\(/, "setTimeout"],
  [/(?:\bglobalThis\.|\btimers\.|(?<![.\w]))setInterval\s*\(/, "setInterval"],
  [/"node:timers(?:\/promises)?"/, "node:timers"]
]

export const inScope = (path: string): boolean =>
  /^packages\/[^/]+\/src\//.test(path) && isTypeScript(path) && !isTestPath(path)

export const wallClock = (repo: Repo): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = []
  for (const file of repo.files.filter(inScope)) {
    const text = repo.read(file)
    if (text === undefined) continue
    for (const [line, content] of lines(text)) {
      if (isCommentLine(content)) continue
      for (const [pattern, name] of forbidden) {
        if (pattern.test(content)) {
          violations.push({
            rule: "R3.1",
            file,
            line,
            message: `${name} in a package: use monotonicMillis or Clock for time, Effect.sleep or Schedule to wait`
          })
        }
      }
    }
  }
  return violations
}
