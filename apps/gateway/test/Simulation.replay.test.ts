/**
 * A seed replays its run value for value: everything accepted, received, written and logged, in the same order. A
 * failure of the nightly run is only worth its seed if the seed brings it back.
 *
 * The second run competes with work that keeps Node's thread pool busy. Any real asynchronous call left in the
 * simulation (a file opened, a stat) then takes longer while virtual time runs on, and the two runs differ. That is
 * how the same seed gave different runs on a busy machine until the simulation's files became synchronous (`Files.ts`).
 */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { pbkdf2 } from "node:crypto"
import { simulate } from "./sim/Simulation.ts"

/**
 * Keep every thread of the pool (four by default) busy, with as many jobs again waiting, until the scope closes. A job
 * takes about a tenth of a second: with short ones, a call left on the pool was late only now and then.
 */
const busyThreadPool = Effect.acquireRelease(
  Effect.sync(() => {
    const state = { busy: true }
    const work = () => {
      if (state.busy) pbkdf2("password", "salt", 200_000, 64, "sha512", work)
    }
    for (let job = 0; job < 8; job++) work()
    return state
  }),
  (state) => Effect.sync(() => void (state.busy = false))
)

it.effect(
  "a seed replays the same run on a busy machine",
  () =>
    Effect.gen(function* () {
      // Many faults in little time, restarts and full disks among them: each start opens the outbox's file again.
      const options = { seed: 3, hours: 1, meanFaultGapMinutes: 2, meanCommandGapMinutes: 3 }
      // A clock of its own per run: the test's own would start the second one two hours in.
      const run = simulate(options).pipe(Effect.provide(TestClock.layer()))
      const first = yield* run
      const again = yield* busyThreadPool.pipe(Effect.andThen(run), Effect.scoped)
      expect(first.faults.map((fault) => fault.kind)).toEqual(
        expect.arrayContaining(["gateway-restart", "gateway-kill", "disk-full"])
      )
      expect(first.accepted.length).toBeGreaterThan(0)
      const { config: _config, ...trace } = first
      expect(again).toMatchObject(trace)
    }),
  { timeout: 120_000 }
)
