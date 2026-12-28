/** Upgrades, seed after seed, with kills, power cuts and a full disk (`sim/Upgrades.ts`). */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { emptyCounts, simulateUpgrades } from "./sim/Upgrades.ts"

/** The nightly run sets both, as for the config saves; a seed takes twice as long here, so half of them run. */
const first = Number(process.env["SMALL_SIM_FIRST"] ?? 1)
const seeds = Math.ceil(Number(process.env["SMALL_SIM_SEEDS"] ?? 80) / 2)

it.effect(
  `${seeds} seeds of upgrades keep every rule, and come across every fault`,
  () =>
    Effect.gen(function* () {
      const total = new Map(Object.entries(emptyCounts()))
      for (let seed = first; seed < first + seeds; seed++) {
        const run = yield* simulateUpgrades(seed)
        if (run.violations.length > 0) {
          expect.fail(`seed ${seed}: ${run.violations.join("; ")}\n${run.trace.slice(-400).join("\n")}`)
        }
        for (const [key, count] of Object.entries(run.counts)) total.set(key, (total.get(key) ?? 0) + count)
      }
      console.log(`upgrades, seeds ${first} to ${first + seeds - 1}: ${JSON.stringify(Object.fromEntries(total))}`)
      // A run that never got to one of these would pass for nothing.
      expect([...total].filter(([, count]) => count === 0)).toEqual([])
    }),
  { timeout: 1_800_000 }
)

it.effect("the same seed is the same run", () =>
  Effect.gen(function* () {
    const once = yield* simulateUpgrades(7)
    const again = yield* simulateUpgrades(7)
    expect(once.trace.length).toBeGreaterThan(30)
    expect(again.trace).toEqual(once.trace)
  })
)

// Ctrl-C a few milliseconds after the new release's values came: it stays, and it was seen working.
it.effect("keeps a release whose values came just before Ctrl-C (seed 217115)", () =>
  Effect.gen(function* () {
    expect((yield* simulateUpgrades(217_115)).violations).toEqual([])
  })
)
