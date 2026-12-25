/** One planted bug in the config saves (`../mutants.config.ts`) against their simulation: some seed must find it. */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { simulateConfigSaves } from "../ConfigSaves.ts"

const bug = process.env["MUTANT_BUG"] ?? ""
const breaks = process.env["MUTANT_BREAKS"] ?? ""

/** The code as it is passes these too: `ConfigSaves.test.ts`, with the nightly job's SMALL_SIM_SEEDS. */
const SEEDS = 1_000

it.effect(
  `finds it: ${bug}`,
  () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      for (let seed = 1; seed <= SEEDS; seed++) {
        const { violations } = yield* simulateConfigSaves(seed)
        seen.push(...violations.map((violation) => `seed ${seed}: ${violation}`))
        if (violations.some((violation) => violation.includes(breaks))) {
          return console.log(`found by seed ${seed}: ${violations.join("; ").slice(0, 300)}`)
        }
      }
      return expect.fail(`no seed broke "${breaks}"; what they broke: ${seen.join("; ").slice(0, 1000) || "nothing"}`)
    }),
  { timeout: 900_000 }
)
