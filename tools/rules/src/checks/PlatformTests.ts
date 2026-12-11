/**
 * R9.6: code with a platform branch is tested on each platform. A source file that reads the platform
 * (`process.platform`, `os.platform()`), names `"darwin"` or `"win32"`, or lists the machine's network interfaces is listed in `platform-tests.json` with the tests
 * that cover it, and CI's macos job runs those tests on macOS when a pull request changes them.
 */
import { Schema } from "effect"
import { isCommentLine, isTestPath, isTypeScript, lines, type Repo, type Violation } from "../Repo.ts"

export const platformTestsFile = "tools/rules/platform-tests.json"

const platformBranch =
  /\bprocess\.platform\b|\bos\.platform\s*\(|"(darwin|win32)"|\bnetworkInterfaces\b|import\s*\{[^}]*\bplatform\b[^}]*\}\s*from\s*"node:os"/

const decodePlatformTests = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ files: Schema.Record(Schema.String, Schema.Array(Schema.String)) }))
)

export const platformTests = (repo: Repo): ReadonlyArray<Violation> => {
  const text = repo.read(platformTestsFile)
  const listed = text === undefined ? {} : decodePlatformTests(text).files
  const violations: Array<Violation> = []
  const sources = repo.files.filter(
    (path) => /^(packages\/[^/]+|apps\/gateway)\/src\//.test(path) && isTypeScript(path) && !isTestPath(path)
  )
  for (const file of sources) {
    const source = repo.read(file)
    if (source === undefined) continue
    const branch = lines(source).find(([, line]) => !isCommentLine(line) && platformBranch.test(line))
    if (branch !== undefined && (listed[file]?.length ?? 0) === 0) {
      violations.push({
        rule: "R9.6",
        file,
        line: branch[0],
        message: `a platform branch: list this file and its tests in ${platformTestsFile}, so CI runs them on macOS`
      })
    }
  }
  for (const [file, tests] of Object.entries(listed)) {
    for (const test of [file, ...tests]) {
      if (repo.read(test) === undefined) {
        violations.push({ rule: "R9.6", file: platformTestsFile, message: `lists ${test}, which does not exist` })
      }
    }
  }
  return violations
}
