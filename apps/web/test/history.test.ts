/** Drawing a history: where lines break, and the ticks on both axes. */
import { describe, expect, it } from "@effect/vitest"
import {
  historyFrom,
  bucketSpan,
  bucketTime,
  chartGaps,
  failuresOf,
  gapAt,
  gapSentence,
  gatewayTime,
  heldUntil,
  lineValue,
  nearest,
  segments,
  switchTimes,
  timeLabel,
  timeTicks,
  valueTicks
} from "../src/lib/history"

const bucket = (t: number, avg = 1) => ({ t, min: avg, max: avg, avg, count: 1 })

describe("segments", () => {
  it("keeps consecutive buckets in one run", () => {
    expect(segments([bucket(0), bucket(10), bucket(20)], 10)).toHaveLength(1)
  })

  it("breaks the line where buckets are missing for more than two steps", () => {
    const runs = segments([bucket(0), bucket(10), bucket(50), bucket(60)], 10)
    expect(runs.map((run) => run.map((b) => b.t))).toEqual([
      [0, 10],
      [50, 60]
    ])
  })

  it("has no runs without buckets", () => {
    expect(segments([], 10)).toEqual([])
  })
})

describe("valueTicks", () => {
  it("steps by 1, 2 or 5 times a power of ten and covers the range", () => {
    expect(valueTicks(18.3, 23.9)).toEqual([18, 20, 22, 24])
    expect(valueTicks(0, 100)).toEqual([0, 50, 100])
    expect(valueTicks(-3, 7)).toEqual([-5, 0, 5, 10])
  })

  it("does not produce floating-point noise", () => {
    for (const tick of valueTicks(0.1, 0.7)) expect(String(tick).length).toBeLessThan(6)
  })

  it("pads a flat line so it has an axis", () => {
    const ticks = valueTicks(21, 21)
    expect(ticks[0]).toBeLessThan(21)
    expect(ticks.at(-1)).toBeGreaterThan(21)
  })

  it("ends for a range with no reads in it, whose min and max are ±Infinity", () => {
    expect(valueTicks(Math.min(), Math.max())).toEqual([0, 1])
    expect(valueTicks(Number.NaN, 1)).toEqual([0, 1])
  })

  it("ends for a range too wide or too narrow to step through", () => {
    expect(valueTicks(-1.7e308, 1.7e308)).toEqual([0, 1])
    expect(valueTicks(0, 5e-324)).toEqual([0, 1])
    expect(valueTicks(1e16, 1e16 + 2)).toEqual([1e16, 1e16 + 2])
    expect(valueTicks(1e12, 1e12 + 3)).toEqual([1e12, 1e12 + 1, 1e12 + 2, 1e12 + 3])
  })
})

describe("timeTicks", () => {
  it("puts about five ticks on round times inside the range", () => {
    const from = Date.UTC(2026, 10, 5, 10, 7)
    const to = from + 3_600_000
    const { ticks, step } = timeTicks(from, to)
    expect(step).toBe(900_000)
    expect(ticks.length).toBeGreaterThanOrEqual(4)
    for (const tick of ticks) {
      expect(tick).toBeGreaterThanOrEqual(from)
      expect(tick).toBeLessThanOrEqual(to)
    }
  })
})

describe("timeLabel and bucketTime", () => {
  it("use the 24-hour clock like the rest of the page", () => {
    const afternoon = new Date(2026, 10, 5, 14, 5, 24).getTime()
    expect(timeLabel(afternoon, 900_000)).toBe("14:05")
    expect(bucketTime(afternoon, 15_000)).toMatch(/14:05:24$/)
    expect(bucketTime(afternoon, 60_000)).toMatch(/14:05$/)
    expect(timeLabel(new Date(2026, 10, 5, 0, 30).getTime(), 900_000)).toBe("00:30")
  })

  it("give a bucket's hover its whole span, so the time under the pointer is inside it", () => {
    const start = new Date(2026, 10, 5, 14, 4, 45).getTime()
    expect(bucketSpan(start, 15_000)).toMatch(/14:04:45–14:05:00$/)
    expect(bucketSpan(new Date(2026, 10, 5, 14, 4).getTime(), 60_000)).toMatch(/14:04–14:05$/)
  })
})

describe("switchTimes", () => {
  it("lists an on/off point's switches newest first, each with how long it held", () => {
    const to = 1_000_000
    const changes = [
      { t: 100_000, value: 0 },
      { t: 400_000, value: 1 },
      { t: 430_000, value: 0 },
      { t: 900_000, value: 1 }
    ]
    expect(switchTimes(changes, to)).toEqual([
      { at: 900_000, on: true, forMs: 100_000, current: true },
      { at: 430_000, on: false, forMs: 470_000, current: false },
      { at: 400_000, on: true, forMs: 30_000, current: false }
    ])
  })

  it("does not count the first read in the range as a switch", () => {
    expect(switchTimes([{ t: 100, value: 1 }], 1000)).toEqual([])
    expect(switchTimes([], 1000)).toEqual([])
  })
})

describe("historyFrom", () => {
  const to = 10_000_000
  const from = to - 3_600_000
  const step = 15_000
  const series = (times: ReadonlyArray<number>) => ({ from, to, stepMs: step, buckets: times.map((t) => bucket(t)) })

  it("starts where the gateway started when its history begins there", () => {
    const startedAt = to - 600_000
    expect(historyFrom(series([startedAt, startedAt + step]), startedAt)).toBe(startedAt)
  })

  it("begins at the gateway's start however recent, as the chart draws the whole range and marks the rest", () => {
    const startedAt = to - 30_000
    expect(historyFrom(series([startedAt]), startedAt)).toBe(startedAt)
    // A first bucket that starts on its edge a little before the start.
    expect(historyFrom(series([startedAt - 5_000]), startedAt)).toBe(startedAt - 5_000)
  })

  it("keeps the whole range when older history leaves a gap where the gateway was off", () => {
    const startedAt = to - 600_000
    expect(historyFrom(series([from, startedAt]), startedAt)).toBe(from)
  })

  it("keeps the whole range for a gateway that started before it, or without reads", () => {
    expect(historyFrom(series([to - 600_000]), from - 1)).toBe(from)
    expect(historyFrom(series([]), to - 600_000)).toBe(from)
    expect(historyFrom(series([to - 600_000]), undefined)).toBe(from)
  })
})

describe("nearest", () => {
  it("finds the bucket closest to a time", () => {
    expect(nearest([bucket(0), bucket(10), bucket(20)], 14)?.t).toBe(10)
    expect(nearest([], 14)).toBeUndefined()
  })
})

describe("gatewayTime", () => {
  it("is the gateway's last time, moved on by the monotonic time since it arrived", () => {
    // The browser's own clock (a day off here) plays no part.
    expect(gatewayTime({ now: 1_000_000, at: 500 }, 500)).toBe(1_000_000)
    expect(gatewayTime({ now: 1_000_000, at: 500 }, 2_500)).toBe(1_002_000)
  })
})

const event = (id: number, at: number, type: "device-failing" | "device-recovered", device = "energy-meter-1") =>
  type === "device-failing"
    ? ({ id, at, type, device, reason: "timeout", error: "" } as const)
    : ({ id, at, type, device, downMs: 0 } as const)

const clock = (hours: number, minutes: number) => new Date(2026, 10, 11, hours, minutes).getTime()

describe("failuresOf", () => {
  it("pairs each failure with the next recovery of the same device, the last one open while it fails", () => {
    const events = [
      event(1, 100, "device-failing"),
      event(2, 150, "device-failing", "heat-pump-1"),
      event(3, 200, "device-recovered"),
      event(4, 300, "device-failing")
    ]
    expect(failuresOf(events, "energy-meter-1")).toEqual([{ from: 100, to: 200 }, { from: 300 }])
    expect(failuresOf(events, "heat-pump-1")).toEqual([{ from: 150 }])
    expect(failuresOf(events, "boiler")).toEqual([])
  })
})

describe("chartGaps", () => {
  const step = 10_000
  const series = (buckets: ReadonlyArray<number>, from = 0, to = 300_000) => ({
    device: "energy-meter-1",
    point: "power",
    from,
    to,
    stepMs: step,
    resolution: "read" as const,
    buckets: buckets.map((t) => bucket(t))
  })
  const every = (from: number, to: number) =>
    Array.from({ length: (to - from) / step }, (_, index) => from + index * step)

  it("finds where the line breaks and names a device failure that overlaps it", () => {
    const gaps = chartGaps(series([...every(0, 100_000), ...every(220_000, 300_000)]), 0, {
      failures: [{ from: 105_000, to: 215_000 }]
    })
    expect(gaps).toEqual([{ from: 100_000, to: 220_000, cause: { kind: "device-failing" } }])
  })

  it("leaves a gap without a known cause unexplained, and ignores a single missing bucket, as the line does", () => {
    const gaps = chartGaps(series([...every(0, 100_000), ...every(110_000, 200_000), ...every(250_000, 300_000)]), 0)
    expect(gaps).toEqual([{ from: 200_000, to: 250_000 }])
  })

  it("runs a gap to the end of the range while the device still fails", () => {
    const gaps = chartGaps(series(every(0, 200_000)), 0, { failures: [{ from: 205_000 }] })
    expect(gaps).toEqual([{ from: 200_000, to: 300_000, cause: { kind: "device-failing" } }])
  })

  it("splits a gap at the gateway's start when older history is on the axis, claiming only the restart", () => {
    const gaps = chartGaps(series([...every(0, 50_000), ...every(200_000, 300_000)]), 0, {
      startedAt: 120_000,
      failures: [{ from: 125_000, to: 195_000 }]
    })
    expect(gaps).toEqual([
      { from: 50_000, to: 120_000, cause: { kind: "gateway-restart", at: 120_000 } },
      { from: 120_000, to: 200_000, cause: { kind: "device-failing" } }
    ])
  })

  it("gives a gap that ends where the gateway restarted the restart, not a whole span of not running", () => {
    // The device stopped answering at 100 s in the previous run; the gateway restarted at 220 s and read at once.
    const exact = {
      ...series([]),
      buckets: [
        ...every(0, 100_000).map((t) => ({ ...bucket(t), first: t + 1_000, last: t + 1_000 })),
        ...every(220_000, 300_000).map((t) => ({ ...bucket(t), first: t + 500, last: t + 500 }))
      ]
    }
    expect(chartGaps(exact, 0, { startedAt: 220_200 })).toEqual([
      { from: 91_000, to: 220_500, cause: { kind: "gateway-restart", at: 220_200 } }
    ])
    // Without read times, the next bucket starts a little before the start: still the restart.
    expect(chartGaps(series([...every(0, 100_000), ...every(220_000, 300_000)]), 0, { startedAt: 224_000 })).toEqual([
      { from: 100_000, to: 220_000, cause: { kind: "gateway-restart", at: 224_000 } }
    ])
  })

  it("gives no cause to a gap inside an older run: the page has no events from it", () => {
    const gaps = chartGaps(series([...every(0, 50_000), ...every(100_000, 150_000), ...every(250_000, 300_000)]), 0, {
      startedAt: 250_000
    })
    expect(gaps).toEqual([
      { from: 50_000, to: 100_000 },
      { from: 150_000, to: 250_000, cause: { kind: "gateway-restart", at: 250_000 } }
    ])
  })

  it("adds no gateway-not-running band when the axis starts at the gateway's start (its note says so)", () => {
    const answer = series(every(200_000, 300_000), 0, 300_000)
    // A gateway that started at 150 s, its device answering from 200 s: the axis starts at the start.
    const from = 150_000
    expect(chartGaps(answer, from, { startedAt: 150_000 })).toEqual([{ from: 150_000, to: 200_000 }])
    const soon = series(every(160_000, 300_000), 0, 300_000)
    expect(chartGaps(soon, from, { startedAt: 150_000 })).toEqual([])
  })

  it("runs a gap from the last read before it to the first read after it when the buckets say when they came", () => {
    const exact = {
      ...series([]),
      buckets: [
        ...every(0, 100_000).map((t) => ({ ...bucket(t), first: t + 1_000, last: t + 6_000 })),
        ...every(220_000, 300_000).map((t) => ({ ...bucket(t), first: t + 3_000, last: t + 8_000 }))
      ]
    }
    expect(chartGaps(exact, 0, { failures: [{ from: 97_000, to: 223_000 }] })).toEqual([
      { from: 96_000, to: 223_000, cause: { kind: "device-failing" } }
    ])
  })

  it("falls back to the bucket edges on a side whose bucket does not say when its read came", () => {
    const mixed = {
      ...series([]),
      buckets: [...every(0, 100_000).map((t) => bucket(t)), { ...bucket(220_000), first: 224_500, last: 224_500 }]
    }
    expect(chartGaps(mixed, 0)).toEqual([
      { from: 100_000, to: 224_500 },
      { from: 224_500, to: 300_000 }
    ])
  })

  it("finds a stretch between buckets that both have reads, as ot-gateway history does", () => {
    // 6-minute buckets over a day: the meter down from 19:41:20 to 19:42:53 leaves both buckets with reads.
    const wide = 360_000
    const down = 2 * wide - 160_000
    const back = 2 * wide + 13_000
    const day = {
      device: "energy-meter-1",
      point: "power",
      from: 0,
      to: 5 * wide,
      stepMs: wide,
      resolution: "minute" as const,
      buckets: [0, wide, 2 * wide, 3 * wide, 4 * wide].map((t) => ({
        ...bucket(t),
        first: t === 2 * wide ? back : t,
        last: t === wide ? down : t + wide - 5_000
      }))
    }
    expect(chartGaps(day, 0)).toEqual([])
    expect(
      chartGaps(day, 0, { readGapMs: 30_000, failures: [{ from: down + 15_000, to: back, lastReadAt: down }] })
    ).toEqual([{ from: down, to: back, cause: { kind: "device-failing" } }])
    expect(chartGaps(day, 0, { readGapMs: 30_000 })).toEqual([{ from: down, to: back }])
    // A point on change of value kept still between two changes, unless its device failed then.
    expect(chartGaps(day, 0, { readGapMs: 30_000, cov: true })).toEqual([])
    // Reads closer than the threshold are no gap.
    expect(chartGaps(day, 0, { readGapMs: 200_000 })).toEqual([])
  })

  it("has no gaps without buckets (the chart says there are no reads)", () => {
    expect(chartGaps(series([]), 0)).toEqual([])
  })

  it("finds the gap under the pointer", () => {
    const gaps = [{ from: 100, to: 200 }]
    expect(gapAt(gaps, 150)).toEqual({ from: 100, to: 200 })
    expect(gapAt(gaps, 200)).toBeUndefined()
  })
})

describe("gapSentence", () => {
  it("says when there were no reads and why", () => {
    const gap = { from: clock(15, 58), to: clock(16, 0), cause: { kind: "device-failing" } as const }
    expect(gapSentence(gap, "energy-meter-1", clock(16, 10))).toBe("No reads 15:58–16:00: energy-meter-1 not answering")
    expect(
      gapSentence(
        { from: clock(9, 0), to: clock(9, 30), cause: { kind: "gateway-restart", at: clock(9, 30) } },
        "m",
        clock(16, 0)
      )
    ).toBe("No reads 09:00–09:30, until the gateway restarted at 09:30")
    expect(gapSentence({ from: clock(15, 0), to: clock(15, 5) }, "m", clock(16, 0))).toBe("No reads 15:00–15:05")
  })

  it("gives the exact edges of a gap from read times to the second when it is short", () => {
    const last = new Date(2026, 10, 11, 15, 58, 13).getTime()
    const first = new Date(2026, 10, 11, 15, 59, 41).getTime()
    expect(gapSentence({ from: last, to: first, cause: { kind: "device-failing" } }, "m", clock(16, 10))).toBe(
      "No reads 15:58:13–15:59:41: m not answering"
    )
  })

  it("gives the restart to the second for a short gap", () => {
    const from = new Date(2026, 10, 11, 18, 6, 22).getTime()
    const at = new Date(2026, 10, 11, 18, 7, 40).getTime()
    expect(gapSentence({ from, to: at, cause: { kind: "gateway-restart", at } }, "m", clock(18, 10))).toBe(
      "No reads 18:06:22–18:07:40, until the gateway restarted at 18:07:40"
    )
  })

  it("gives seconds for a gap under two minutes", () => {
    const from = new Date(2026, 10, 11, 16, 8, 20).getTime()
    expect(gapSentence({ from, to: from + 40_000 }, "m", clock(16, 10))).toBe("No reads 16:08:20–16:09:00")
  })

  it("says since when for a gap that lasts, and the weekday for another day", () => {
    expect(gapSentence({ from: clock(15, 58), to: clock(16, 10) }, "m", clock(16, 10))).toBe("No reads since 15:58")
    const yesterday = new Date(2026, 10, 10, 23, 0).getTime()
    expect(gapSentence({ from: yesterday, to: clock(1, 0) }, "m", clock(16, 0))).toBe("No reads Tue 23:00–01:00")
  })
})

describe("a point read on change of value", () => {
  const step = 10_000
  const covSeries = (buckets: ReadonlyArray<number>, to = 300_000) => ({
    device: "heat-pump-1",
    point: "supply-temp",
    from: 0,
    to,
    stepMs: step,
    resolution: "read" as const,
    buckets: buckets.map((t) => bucket(t))
  })

  it("has no gap where it kept still while its device answered, and its line goes on across it", () => {
    const series = covSeries([0, 10_000, 150_000, 160_000])
    const gaps = chartGaps(series, 0, { cov: true })
    expect(gaps).toEqual([])
    expect(segments(series.buckets, step, gaps)).toHaveLength(1)
    expect(heldUntil(series.buckets, gaps, series.to, true)).toBe(300_000)
    // The same stretch on a polled point is a gap that breaks the line.
    expect(chartGaps(series, 0)).toEqual([
      { from: 20_000, to: 150_000 },
      { from: 170_000, to: 300_000 }
    ])
    expect(heldUntil(series.buckets, chartGaps(series, 0), series.to, false)).toBeUndefined()
  })

  it("keeps only the failure's part of a quiet stretch, from the last good read to the recovery", () => {
    const series = covSeries([0, 10_000, 250_000])
    const failures = [{ from: 108_000, to: 200_000, lastReadAt: 100_000 }]
    const gaps = chartGaps(series, 0, { cov: true, failures })
    expect(gaps).toEqual([{ from: 100_000, to: 200_000, cause: { kind: "device-failing" } }])
    // The failure breaks the line; the quiet stretch after it, to the end, does not.
    expect(segments(series.buckets, step, gaps)).toHaveLength(2)
    const [before, after] = segments(series.buckets, step, gaps)
    // Its value holds up to the failure's last good read, and after the recovery to the end.
    expect(heldUntil(before ?? [], gaps, series.to, true)).toBe(100_000)
    expect(heldUntil(after ?? [], gaps, series.to, true)).toBe(300_000)
  })

  it("holds only up to its last good read while its device still fails", () => {
    const series = covSeries([0, 10_000])
    const gaps = chartGaps(series, 0, { cov: true, failures: [{ from: 200_000, lastReadAt: 190_000 }] })
    expect(gaps).toEqual([{ from: 190_000, to: 300_000, cause: { kind: "device-failing" } }])
    expect(heldUntil(series.buckets, gaps, series.to, true)).toBe(190_000)
  })

  it("takes the last good read from the failure or else its recovery", () => {
    const failing = { ...event(1, 100, "device-failing"), lastReadAt: 90 }
    const recovered = { ...event(2, 200, "device-recovered"), lastReadAt: 80 }
    expect(failuresOf([failing, recovered], "energy-meter-1")).toEqual([{ from: 100, to: 200, lastReadAt: 90 }])
    expect(failuresOf([event(1, 100, "device-failing"), recovered], "energy-meter-1")).toEqual([
      { from: 100, to: 200, lastReadAt: 80 }
    ])
  })
})

describe("lineValue", () => {
  const changed = { t: 0, min: 21, max: 23, avg: 22, count: 2, close: 23 }
  it("shows a point on change of value at its last read, not at an average it never had", () => {
    expect(lineValue(changed, true)).toBe(23)
  })
  it("shows a measurement at its average", () => {
    expect(lineValue(changed, false)).toBe(22)
  })
  it("falls back to the average for a bucket from a gateway that does not say its last read", () => {
    expect(lineValue(bucket(0, 22), true)).toBe(22)
  })
})
