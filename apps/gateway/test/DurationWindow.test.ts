/** How long something took over the last five minutes: the median to about a tenth, the slowest, and what it forgets. */
import { describe, expect, it } from "@effect/vitest"
import { makeDurationWindow } from "../src/DurationWindow.ts"

const minute = (count: number) => count * 60_000

describe("duration window", () => {
  it("has the median, not pulled up by one slow answer, and the slowest", () => {
    const window = makeDurationWindow()
    expect(window.recent(0)).toBeUndefined()
    for (let index = 0; index < 19; index++) window.record(30, minute(1) + index)
    window.record(9_000, minute(1) + 20)
    const recent = window.recent(minute(1) + 30)
    expect(recent).toMatchObject({ maxMs: 9_000, count: 20 })
    expect(Math.abs((recent?.medianMs ?? 0) - 30)).toBeLessThanOrEqual(3)
  })

  it("is right to about a tenth over the whole range, and never above the slowest", () => {
    for (const milliseconds of [0, 1, 2, 3, 7, 12, 99, 1_000, 9_999, 123_456]) {
      const window = makeDurationWindow()
      window.record(milliseconds, 0)
      const { medianMs = -1, maxMs } = window.recent(0) ?? {}
      expect(maxMs).toBe(milliseconds)
      expect(medianMs).toBeLessThanOrEqual(milliseconds)
      expect(medianMs).toBeGreaterThanOrEqual(milliseconds * 0.89 - 0.5)
    }
    // Longer than the last step: counted, and the slowest is exact.
    const window = makeDurationWindow()
    window.record(3_600_000, 0)
    expect(window.recent(0)).toMatchObject({ maxMs: 3_600_000, count: 1 })
  })

  it("forgets a minute after five, also when nothing came since", () => {
    const window = makeDurationWindow()
    window.record(500, minute(10))
    window.record(10, minute(13))
    expect(window.recent(minute(14) + 59_999)).toMatchObject({ maxMs: 500, count: 2 })
    expect(window.recent(minute(15))).toEqual({ medianMs: 10, maxMs: 10, count: 1 })
    expect(window.recent(minute(18))).toBeUndefined()
    // The slot is used again without what it held.
    window.record(20, minute(20))
    expect(window.recent(minute(20))).toMatchObject({ maxMs: 20, count: 1 })
  })
})
