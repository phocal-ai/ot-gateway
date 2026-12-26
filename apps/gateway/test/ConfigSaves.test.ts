/** Config saves, seed after seed, with kills, power cuts and a full disk (`sim/ConfigSaves.ts`). */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { emptyCounts, simulateConfigSaves } from "./sim/ConfigSaves.ts"

/** The nightly run sets both: thousands of seeds, from another first one each night. */
const first = Number(process.env["SMALL_SIM_FIRST"] ?? 1)
const seeds = Number(process.env["SMALL_SIM_SEEDS"] ?? 60)

it.effect(
  `${seeds} seeds of config saves keep every rule, and come across every fault`,
  () =>
    Effect.gen(function* () {
      const total = new Map(Object.entries(emptyCounts()))
      for (let seed = first; seed < first + seeds; seed++) {
        const run = yield* simulateConfigSaves(seed)
        if (run.violations.length > 0) {
          expect.fail(`seed ${seed}: ${run.violations.join("; ")}\n${run.trace.slice(-400).join("\n")}`)
        }
        for (const [key, count] of Object.entries(run.counts)) total.set(key, (total.get(key) ?? 0) + count)
      }
      console.log(`config saves, seeds ${first} to ${first + seeds - 1}: ${JSON.stringify(Object.fromEntries(total))}`)
      // A run that never got to one of these would pass for nothing.
      expect([...total].filter(([, count]) => count === 0)).toEqual([])
    }),
  { timeout: 1_800_000 }
)

it.effect("the same seed is the same run", () =>
  Effect.gen(function* () {
    const once = yield* simulateConfigSaves(7)
    const again = yield* simulateConfigSaves(7)
    expect(once.trace.length).toBeGreaterThan(30)
    expect(again.trace).toEqual(once.trace)
  })
)
