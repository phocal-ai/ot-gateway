import { describe, expect, it } from "@effect/vitest"
import { delayToNextTick, nextTick } from "../src/Tick.ts"

const at = (iso: string) => Date.parse(iso)

describe("nextTick", () => {
  it("lands on the full minute for a minute, on :00, :05, :10 for 5 s", () => {
    expect(nextTick(at("2026-12-02T08:49:54.123Z"), 60_000)).toBe(at("2026-12-02T08:50:00Z"))
    expect(nextTick(at("2026-12-02T08:49:54.123Z"), 5_000)).toBe(at("2026-12-02T08:49:55Z"))
    expect(nextTick(at("2026-12-02T08:49:55Z"), 5_000)).toBe(at("2026-12-02T08:50:00Z"))
    expect(nextTick(at("2026-12-02T08:49:54Z"), 900_000)).toBe(at("2026-12-02T09:00:00Z"))
    expect(nextTick(at("2026-12-02T08:49:54.050Z"), 100)).toBe(at("2026-12-02T08:49:54.100Z"))
  })

  it("starts again at midnight for an interval that does not divide a day", () => {
    expect(nextTick(at("2026-12-02T00:00:00Z"), 7_000)).toBe(at("2026-12-02T00:00:07Z"))
    // 86400 / 7 leaves 2 s: the day's last tick is cut short so the next day starts at 00:00:00 again.
    expect(nextTick(at("2026-12-02T23:59:59Z"), 7_000)).toBe(at("2026-12-03T00:00:00Z"))
  })
})

describe("delayToNextTick", () => {
  it("waits for the next tick", () => {
    // A cycle that started on the tick at 08:49:00 and took 10 ms.
    expect(delayToNextTick(at("2026-12-02T08:49:00.010Z"), 60_000, 10)).toBe(59_990)
    // The first read, at start: the next tick is far enough away.
    expect(delayToNextTick(at("2026-12-02T08:49:20Z"), 60_000, 0)).toBe(40_000)
  })

  it("skips a tick less than half an interval after the last read", () => {
    // A first read at :59.9 does not read again at :00.0, but at the next full minute.
    expect(delayToNextTick(at("2026-12-02T08:49:59.900Z"), 60_000, 0)).toBe(60_100)
    // A wait that ended 2 ms early does not read twice around the tick.
    expect(delayToNextTick(at("2026-12-02T08:49:59.998Z"), 60_000, 5)).toBe(60_002)
  })

  it("skips the ticks a slow cycle ran past instead of catching up", () => {
    expect(delayToNextTick(at("2026-12-02T08:50:12Z"), 5_000, 12_000)).toBe(3_000)
  })
})
