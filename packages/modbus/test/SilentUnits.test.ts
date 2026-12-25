import { describe, expect, it } from "@effect/vitest"
import { makeSilentUnits } from "../src/SilentUnits.ts"

/**
 * A line polled every `intervalMs` for `seconds`: each unit in turn, 50 ms for one that answers and 2 s for one that is off.
 * How long the units that are off held it, and when each was asked.
 */
const poll = (units: number, off: (unitId: number, now: number) => boolean, seconds: number, intervalMs = 5000) => {
  const silent = makeSilentUnits<string>()
  const asked = new Map<number, Array<number>>()
  let now = 0
  let held = 0
  for (let tick = 0; tick < seconds * 1000; tick += intervalMs) {
    now = Math.max(now, tick)
    for (let unitId = 1; unitId <= units; unitId++) {
      if (silent.held(unitId, now) !== undefined) continue
      asked.set(unitId, [...(asked.get(unitId) ?? []), now])
      if (off(unitId, now)) {
        now += 2000
        held += 2000
        silent.unanswered(unitId, now, 2000, "no reply")
      } else {
        now += 50
        silent.answered(unitId, now)
      }
    }
  }
  return { share: held / now, asked: (unitId: number) => asked.get(unitId) ?? [] }
}

describe("units that do not answer", () => {
  it("take about a fifth of the line together, however many they are, and each is asked again", () => {
    for (const dead of [1, 3, 10]) {
      const line = poll(20, (unitId) => unitId <= dead, 3600)
      expect(line.share).toBeLessThan(0.22)
      const times = Array.from({ length: dead }, (_, index) => line.asked(index + 1).length)
      expect(Math.min(...times)).toBeGreaterThan(300 / dead)
      expect(Math.max(...times)).toBeLessThan(400 / dead + 5)
    }
  })

  it("are each asked again on a line that is polled seldom", () => {
    const line = poll(20, (unitId) => unitId <= 10, 7200, 60_000)
    for (let unitId = 1; unitId <= 10; unitId++) expect(line.asked(unitId).length).toBeGreaterThan(60)
  })

  it("are asked again right after another one came back", () => {
    const back = 600_000
    const line = poll(20, (unitId, now) => unitId <= 10 && now < back, 1200)
    for (let unitId = 1; unitId <= 10; unitId++) {
      // The first is found at its turn, within 10 s here, and the others on the poll after it.
      expect(line.asked(unitId).find((at) => at >= back)).toBeLessThan(back + 20_000)
      expect(line.asked(unitId).filter((at) => at >= back + 20_000).length).toBeGreaterThan(110)
    }
  })

  it("are not held back when a request or two was lost, nor when no unit answers", () => {
    const silent = makeSilentUnits<string>()
    silent.answered(1, 0)
    silent.answered(2, 0)
    silent.unanswered(1, 2000, 2000, "no reply")
    silent.unanswered(1, 4000, 2000, "no reply")
    expect(silent.held(1, 4001)).toBeUndefined()
    silent.unanswered(1, 6000, 2000, "no reply")
    expect(silent.held(1, 6001)).toBe("no reply")
    expect(silent.held(2, 6001)).toBeUndefined()
    silent.unanswered(2, 8000, 2000, "no reply")
    expect(silent.held(1, 8001)).toBeUndefined()
  })
})
