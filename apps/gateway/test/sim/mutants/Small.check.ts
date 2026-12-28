/** One planted bug (`../mutants.config.ts`) against the small simulation it names: some seed must find it. */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

const bug = process.env["MUTANT_BUG"] ?? ""
const breaks = process.env["MUTANT_BREAKS"] ?? ""

const simulations = {
  "config-saves": async () => (await import("../ConfigSaves.ts")).simulateConfigSaves,
  upgrades: async () => (await import("../Upgrades.ts")).simulateUpgrades,
  "hub-connection": async () => (await import("../HubConnection.ts")).simulateHubConnection
}
const named = process.env["MUTANT_SIMULATION"]
if (named !== "config-saves" && named !== "upgrades" && named !== "hub-connection") {
  throw new Error(`no simulation "${named}"`)
}
/** Only the one that is asked for: a bug may keep another from loading. */
const simulate = await simulations[named]()

/**
 * The code as it is passes these too: `ConfigSaves.test.ts`, `Upgrades.test.ts` and `HubConnection.test.ts`,
 * with the nightly job's SMALL_SIM_SEEDS.
 */
const SEEDS = 1_000

it.effect(
  `finds it: ${bug}`,
  () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      for (let seed = 1; seed <= SEEDS; seed++) {
        const { violations } = yield* simulate(seed)
        seen.push(...violations.map((violation) => `seed ${seed}: ${violation}`))
        if (violations.some((violation) => violation.includes(breaks))) {
          return console.log(`found by seed ${seed}: ${violations.join("; ").slice(0, 300)}`)
        }
      }
      return expect.fail(`no seed broke "${breaks}"; what they broke: ${seen.join("; ").slice(0, 1000) || "nothing"}`)
    }),
  { timeout: 900_000 }
)
