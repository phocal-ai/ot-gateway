/** The BACnet/SC hub connection, seed after seed: hubs that fail, cables that are pulled (`sim/HubConnection.ts`). */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { emptyCounts, simulateHubConnection } from "./sim/HubConnection.ts"

/** The nightly run sets both, as for the config saves; a seed takes longer here, so a quarter of them runs. */
const first = Number(process.env["SMALL_SIM_FIRST"] ?? 1)
const seeds = Math.ceil(Number(process.env["SMALL_SIM_SEEDS"] ?? 80) / 4)

it.effect(
  `${seeds} seeds of the hub connection keep every rule, and come across every fault`,
  () =>
    Effect.gen(function* () {
      const total = new Map(Object.entries(emptyCounts()))
      for (let seed = first; seed < first + seeds; seed++) {
        const run = yield* simulateHubConnection(seed)
        if (run.violations.length > 0) {
          expect.fail(`seed ${seed}: ${run.violations.join("; ")}\n${run.trace.slice(-400).join("\n")}`)
        }
        for (const [key, count] of Object.entries(run.counts)) total.set(key, (total.get(key) ?? 0) + count)
      }
      console.log(
        `hub connection, seeds ${first} to ${first + seeds - 1}: ${JSON.stringify(Object.fromEntries(total))}`
      )
      // A run that never got to one of these would pass for nothing.
      expect([...total].filter(([, count]) => count === 0)).toEqual([])
    }),
  { timeout: 1_800_000 }
)

it.effect("the same seed is the same run", () =>
  Effect.gen(function* () {
    const once = yield* simulateHubConnection(7)
    const again = yield* simulateHubConnection(7)
    expect(once.trace.length).toBeGreaterThan(30)
    expect(again.trace).toEqual(once.trace)
  })
)

// The hub said Disconnect-Request, read nothing more and closed: the answer that it did not take held the gateway on it.
it.effect("leaves a hub that closes while it takes no answer (seed 213222)", () =>
  Effect.gen(function* () {
    expect((yield* simulateHubConnection(213_222)).violations).toEqual([])
  })
)

// The other node on the hub, which was to hear the gateway, connected anew at that moment.
it.effect("asks for no message to arrive at a node that connects anew (seed 222147)", () =>
  Effect.gen(function* () {
    expect((yield* simulateHubConnection(222_147)).violations).toEqual([])
  })
)

// A connection of 60 s to the millisecond, which the simulation took for one that ended at once.
it.effect("counts how long a connection lasted as the connector does (seed 231504)", () =>
  Effect.gen(function* () {
    expect((yield* simulateHubConnection(231_504)).violations).toEqual([])
  })
)
