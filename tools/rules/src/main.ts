/**
 * The checks behind RULES.md, run by `pnpm rules` (and so by `pnpm check` and CI):
 *
 *   pnpm rules                 every check; exit 1 with each violation and its rule ID
 *   pnpm rules --write         write tools/rules/test-sleeps.json when the sleeps in tests went down, and the
 *                              TLA+ map's hashes and docs/verification.md's tables (after the model was read again)
 *   pnpm rules hash "<term>"   the line to add to tools/rules/public-terms.json for a brand or customer (R8.1)
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { checks } from "./index.ts"
import { diskRepo, type Violation } from "./Repo.ts"
import { hashTerm } from "./checks/PublicSurface.ts"
import { baselineFile, nextBaseline } from "./checks/TestSleeps.ts"
import { writeTlaModels } from "./checks/TlaModels.ts"

const root = join(import.meta.dirname, "..", "..", "..")
const args = process.argv.slice(2)

if (args[0] === "hash") {
  const term = args.slice(1).join(" ")
  if (term.trim() === "") {
    console.error('usage: pnpm rules hash "<term>"')
    process.exit(2)
  }
  console.log(hashTerm(term))
  process.exit(0)
}

const repo = diskRepo(root)

if (args.includes("--write")) {
  // The TLA+ hashes and tables first: a sleep baseline that cannot be written does not hold them back.
  try {
    for (const [file, text] of writeTlaModels(repo)) {
      writeFileSync(join(root, file), text)
      console.log(`wrote ${file}`)
    }
  } catch (error) {
    console.error(`the TLA+ map could not be written: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  const next = nextBaseline(repo)
  if (next === undefined) {
    console.error(`R9.3: the tests sleep more than ${baselineFile} allows, so it was not written`)
    process.exit(1)
  }
  writeFileSync(join(root, baselineFile), next)
  console.log(`wrote ${baselineFile}`)
}

let failed = 0
for (const [name, check] of checks) {
  let violations: ReadonlyArray<Violation>
  try {
    violations = check(repo)
  } catch (error) {
    // A file the check cannot read, such as a package.json it cannot decode: the check failed, not passed.
    console.error(`${name} could not run: ${error instanceof Error ? error.message : String(error)}`)
    failed += 1
    continue
  }
  for (const violation of violations) {
    const where = violation.line === undefined ? violation.file : `${violation.file}:${violation.line}`
    console.error(`${violation.rule} ${where}: ${violation.message} (${name})`)
  }
  failed += violations.length
}
if (failed > 0) {
  console.error(`\n${failed} rule violation${failed === 1 ? "" : "s"}. The rules are in RULES.md.`)
  process.exit(1)
}
console.log(`rules: ${checks.length} checks passed`)
