import { describe, expect, it } from "@effect/vitest"
import type { Reading } from "../src/Driver.ts"
import { makePushLimit, PUSH_BURST, type PushLimit } from "../src/PushLimit.ts"

const allDue = (limit: PushLimit, nowMs: number) => {
  const due: Array<Reading> = []
  for (let next = limit.takeDue(nowMs); next !== undefined; next = limit.takeDue(nowMs)) due.push(next)
  return due
}

const reading = (value: number, pointId = "p"): Reading => ({ pointId, value, timestamp: value })

describe("makePushLimit", () => {
  it("lets a burst through, then one value a second, the newest", () => {
    const limit = makePushLimit()
    const passed: Array<Reading["value"]> = []
    for (let value = 0; value < 50; value++) {
      const now = limit.admit(reading(value), 0)
      if (now !== undefined) passed.push(now.value)
    }
    expect(passed).toEqual(Array.from({ length: PUSH_BURST }, (_, index) => index))
    expect([limit.holding(), allDue(limit, 999), limit.takeMerged()]).toEqual([true, [], 50 - PUSH_BURST - 1])
    expect(allDue(limit, 1_000).map((due) => due.value)).toEqual([49])
    expect([limit.holding(), allDue(limit, 5_000), limit.takeMerged()]).toEqual([false, [], 0])
  })

  it("never lets a value pass one that is held", () => {
    const limit = makePushLimit()
    for (let value = 0; value <= PUSH_BURST; value++) limit.admit(reading(value), 0)
    // A token is there by now, but the held value has not been handled: the newer one takes its place.
    expect(limit.admit(reading(99), 1_500)).toBeUndefined()
    expect(allDue(limit, 1_500).map((due) => due.value)).toEqual([99])
  })

  it("limits each point on its own, and a point that pushes slowly not at all", () => {
    const limit = makePushLimit()
    for (let value = 0; value < 100; value++) limit.admit(reading(value), 0)
    expect(limit.admit(reading(1, "other"), 0)?.value).toBe(1)
    for (let second = 0; second < 100; second++) {
      expect(limit.admit(reading(second, "slow"), second * 1_000)?.value).toBe(second)
    }
  })

  it("handles a storm at one value a second for as long as it lasts", () => {
    const limit = makePushLimit()
    let handled = 0
    for (let ms = 0; ms < 60_000; ms += 5) {
      if (limit.admit(reading(ms), ms) !== undefined) handled++
      if (ms % 250 === 0) handled += allDue(limit, ms).length
    }
    expect(handled).toBeLessThanOrEqual(PUSH_BURST + 60)
    expect(handled).toBeGreaterThanOrEqual(PUSH_BURST + 50)
  })
})
