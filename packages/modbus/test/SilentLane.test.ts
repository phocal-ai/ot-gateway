/** Units on one line, some of them off, under the test clock: 50 ms for an answer, 2 s for none. */
import { describe, expect, it } from "@effect/vitest"
import { monotonicMillis } from "@ot-gateway/core"
import { Effect, Semaphore } from "effect"
import { TestClock } from "effect/testing"
import { makeSilentLane } from "../src/SilentLane.ts"

/** Polls each unit at its interval, once per read, and notes when each was answered or not. */
const line = Effect.fnUntraced(function* (
  units: ReadonlyArray<{ readonly unitId: number; readonly intervalMs: number }>,
  off: ReadonlySet<number>
) {
  const link = yield* Semaphore.make(1)
  const lane = makeSilentLane(1, () => 2000)
  const asked = new Map<number, Array<number>>(units.map(({ unitId }) => [unitId, []]))
  const seen = { silentMillis: 0 }
  const send = (unitId: number) =>
    Effect.gen(function* () {
      asked.get(unitId)?.push(yield* monotonicMillis)
      if (off.has(unitId)) {
        yield* Effect.sleep("2 seconds")
        seen.silentMillis += 2000
        lane.unanswered(unitId)
        return yield* Effect.fail("silent")
      }
      yield* Effect.sleep("50 millis")
      lane.answered(unitId)
    }).pipe(Semaphore.withPermit(link))
  yield* Effect.forEach(
    units,
    ({ unitId, intervalMs }) =>
      Effect.gen(function* () {
        while (true) {
          const read = send(unitId)
          yield* Effect.ignore(lane.takes(unitId) ? lane.inLane(unitId, read, () => "no turn") : read)
          const now = yield* monotonicMillis
          yield* Effect.sleep(intervalMs - (now % intervalMs))
        }
      }),
    { concurrency: "unbounded", discard: true }
  ).pipe(Effect.forkScoped)
  return { asked: (unitId: number) => asked.get(unitId) ?? [], seen, send }
})

const every = (intervalMs: number, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => ({ unitId: from + index, intervalMs }))

describe("units that do not answer", () => {
  it.effect("take a fifth of the line together, and the others are read at every poll", () =>
    Effect.gen(function* () {
      const { asked, seen } = yield* line(every(5000, 1, 20), new Set([1, 2, 3, 4, 5, 6]))
      yield* TestClock.adjust("2 minutes")
      const before = { silent: seen.silentMillis, healthy: asked(20).length }
      yield* TestClock.adjust("10 minutes")
      expect((seen.silentMillis - before.silent) / 600_000).toBeLessThan(0.21)
      expect(asked(20).length - before.healthy).toBe(120)
      for (const { unitId } of every(5000, 1, 6)) expect(asked(unitId).length).toBeGreaterThanOrEqual(10)
    }).pipe(Effect.scoped)
  )

  it.effect("are each read at their first poll after they come back, however seldom that is", () =>
    Effect.gen(function* () {
      const off = new Set([1, 2, 3])
      const units = [
        { unitId: 1, intervalMs: 1000 },
        { unitId: 2, intervalMs: 900_000 },
        { unitId: 3, intervalMs: 3_600_000 },
        ...every(5000, 4, 6)
      ]
      const { asked } = yield* line(units, off)
      yield* TestClock.adjust("121 minutes")
      off.delete(2)
      off.delete(3)
      yield* TestClock.adjust("60 minutes")
      // Unit 1 stays off and is asked at every turn there is; the others wait for one turn at most.
      expect(asked(2).find((at) => at > 7_260_000)).toBeLessThan(8_100_000 + 11_000)
      expect(asked(3).find((at) => at > 7_260_000)).toBeLessThan(10_800_000 + 11_000)
    }).pipe(Effect.scoped)
  )

  it.effect("are not kept waiting by writes to one of them, and come back one right after another", () =>
    Effect.gen(function* () {
      const off = new Set(every(5000, 1, 8).map(({ unitId }) => unitId))
      const { asked, send } = yield* line(every(5000, 1, 10), off)
      yield* Effect.forever(Effect.andThen(Effect.ignore(send(1)), Effect.sleep("3 seconds"))).pipe(Effect.forkScoped)
      yield* TestClock.adjust("5 minutes")
      for (const unitId of [2, 3, 4, 5, 6, 7, 8]) off.delete(unitId)
      const back = yield* monotonicMillis
      yield* TestClock.adjust("40 seconds")
      for (const unitId of [2, 3, 4, 5, 6, 7, 8]) {
        expect(asked(unitId).filter((at) => at >= back).length).toBeGreaterThanOrEqual(3)
      }
    }).pipe(Effect.scoped)
  )
})
