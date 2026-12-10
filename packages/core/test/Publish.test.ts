import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import {
  addReading,
  closeWindow,
  covPointIds,
  DriverError,
  interruptWindow,
  makeMemoryPublisher,
  openWindow,
  parseConfig,
  readIntervalMs,
  deviceReadIntervalMs,
  publishOf,
  runDevice,
  takesChangeOfValue,
  windowEnd
} from "../src/index.ts"
import type { AnyPoint, DeviceContext, Driver, Publish } from "../src/index.ts"

describe("publish modes, the pure part", () => {
  it("takes the point's mode, then its deadband as change mode, then the device's, then every read", () => {
    const device: Publish = { mode: "aggregate", intervalMs: 60_000 }
    expect(publishOf(device, { publish: { mode: "sample" } })).toEqual({ mode: "sample" })
    expect(publishOf(device, { deadband: 0.5 })).toEqual({ mode: "change", deadband: 0.5 })
    expect(publishOf(device, {})).toEqual(device)
    expect(publishOf(undefined, {})).toEqual({ mode: "sample" })
  })

  it("asks for change of value only for points that do not publish on a timer", () => {
    const minute: Publish = { mode: "aggregate", intervalMs: 60_000 }
    expect(takesChangeOfValue(undefined, {})).toBe(true)
    expect(takesChangeOfValue(undefined, { deadband: 0.2 })).toBe(true)
    expect(takesChangeOfValue(undefined, { publish: { mode: "sample", intervalMs: 60_000 } })).toBe(false)
    expect(takesChangeOfValue(minute, {})).toBe(false)
    expect(takesChangeOfValue(minute, { publish: { mode: "change" } })).toBe(true)
    const config = Effect.runSync(
      parseConfig(
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://broker" },
          devices: [
            {
              protocol: "bacnet-ip",
              id: "room",
              deviceInstance: 1001,
              pollIntervalMs: 10_000,
              points: [
                { id: "temperature", name: "T", objectType: "analog-input", instance: 1, publish: minute },
                { id: "heating", name: "H", objectType: "binary-input", instance: 1, publish: { mode: "change" } },
                { id: "status", name: "S", objectType: "binary-input", instance: 2 }
              ]
            }
          ]
        })
      )
    )
    const [room] = config.devices
    expect(room === undefined ? [] : covPointIds(room)).toEqual(["heating", "status"])
  })

  it("aligns windows to the clock", () => {
    expect(windowEnd(0, 900_000)).toBe(900_000)
    expect(windowEnd(899_999, 900_000)).toBe(900_000)
    expect(windowEnd(900_000, 900_000)).toBe(1_800_000)
  })

  it("weights the average by how long each value held", () => {
    // 10 for 1 s, then 40 for 3 s: the time-weighted average is 32.5, the plain average of the reads 25.
    let window = addReading(openWindow(0), 10, 0, 0)
    window = addReading(window, 40, 1000, 1000)
    const { message, next } = closeWindow(window, 4000, 4000, 4000, "unit:DEG_C")
    expect(message).toEqual({
      value: 32.5,
      min: 10,
      max: 40,
      avg: 32.5,
      last: 40,
      count: 2,
      from: 0,
      to: 4000,
      ts: 4000,
      unit: "unit:DEG_C"
    })
    // The value that held at the close carries into the next window.
    expect(closeWindow(next, 8000, 8000, 4000, undefined).message).toMatchObject({
      value: 40,
      min: 40,
      max: 40,
      count: 0
    })
  })

  it("marks the first window partial when the gateway started inside it", () => {
    const window = addReading(openWindow(0), 5, 0, 2500)
    expect(closeWindow(window, 1500, 4000, 4000, undefined).message).toMatchObject({ from: 2500, partial: true })
  })

  it("gives a boolean's share of time true as avg, and its last value as value", () => {
    let window = addReading(openWindow(0), true, 0, 0)
    window = addReading(window, false, 1000, 1000)
    const { message } = closeWindow(window, 4000, 4000, 4000, undefined)
    expect(message).toEqual({ value: false, avg: 0.25, last: false, count: 2, from: 0, to: 4000, ts: 4000 })
  })

  it("does not average an outage as if the last value held", () => {
    const window = interruptWindow(addReading(openWindow(0), 10, 0, 0), 1000)
    // 10 held for 1 s before the device stopped answering; nothing is known after that.
    const { message, next } = closeWindow(window, 4000, 4000, 4000, undefined)
    expect(message).toMatchObject({ avg: 10, count: 1 })
    expect(closeWindow(next, 8000, 8000, 4000, undefined).message).toBeUndefined()
  })

  it("keeps a window whole when the device comes back inside it", () => {
    let window = interruptWindow(addReading(openWindow(0, 10), 10, 0, 0), 1000)
    window = addReading(window, 20, 3000, 3000)
    // 10 for 1 s, an outage, then 20 for 1 s.
    expect(closeWindow(window, 4000, 4000, 4000, undefined).message).toMatchObject({ avg: 15, from: 0, count: 2 })
  })
})

const withDevicePublish = (publish: unknown, pollIntervalMs = 5000) =>
  JSON.stringify({
    site: "s",
    building: "b",
    mqtt: { url: "mqtt://localhost:1883" },
    devices: [
      {
        protocol: "simulator",
        id: "sim",
        pollIntervalMs,
        publish,
        points: [{ id: "t", name: "T", waveform: "sine", min: 0, max: 1 }]
      }
    ]
  })

describe("publish modes in the config", () => {
  it.effect("takes the three modes", () =>
    Effect.gen(function* () {
      for (const publish of [
        { mode: "sample" },
        { mode: "sample", intervalMs: 60_000 },
        { mode: "aggregate", intervalMs: 900_000 },
        { mode: "change", deadband: 0.5, maxSilenceMs: 3_600_000 }
      ]) {
        const config = yield* parseConfig(withDevicePublish(publish))
        expect(config.devices[0]?.publish).toEqual(publish)
      }
    })
  )

  it.effect("refuses a window that does not line up with the clock, or is shorter than the polling", () =>
    Effect.gen(function* () {
      const uneven = yield* Effect.flip(parseConfig(withDevicePublish({ mode: "aggregate", intervalMs: 7000 })))
      expect(uneven.message).toContain("must divide a day evenly")
      const tooFast = yield* Effect.flip(
        parseConfig(withDevicePublish({ mode: "aggregate", intervalMs: 5000 }, 10_000))
      )
      expect(tooFast.message).toContain("is shorter than the device's pollIntervalMs (10000)")
      expect(tooFast.message).toContain(`at ["devices"][0]["publish"]["intervalMs"]`)
      const missing = yield* Effect.flip(parseConfig(withDevicePublish({ mode: "aggregate" })))
      expect(missing.message).toContain("intervalMs")
    })
  )

  it.effect("refuses a point with both a deadband and a publish mode", () =>
    Effect.gen(function* () {
      const config = JSON.parse(withDevicePublish({ mode: "sample" }))
      config.devices[0].points[0] = { ...config.devices[0].points[0], deadband: 1, publish: { mode: "change" } }
      const error = yield* Effect.flip(parseConfig(JSON.stringify(config)))
      expect(error.message).toContain(`["deadband"]`)
    })
  )
})

const plain: AnyPoint = { id: "t", name: "T", writable: false }

/** A driver that reads `values` in turn (the last one again after that), stamped with the clock. */
const reading = (values: ReadonlyArray<number | "fail">): Driver => {
  let i = 0
  return {
    deviceId: "dev",
    points: [plain],
    readAll: Effect.gen(function* () {
      const value = values[Math.min(i++, values.length - 1)] ?? 0
      if (value === "fail") return yield* new DriverError({ device: "dev", reason: "timeout", message: "no reply" })
      const timestamp = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
      return [{ pointId: plain.id, value, timestamp }]
    }),
    write: () => Effect.void
  }
}

/** Runs the device from `startMs` to `untilMs` of test time and returns what went out on the value topic. */
const run = (ctx: Partial<DeviceContext>, driver: Driver, untilMs: number, startMs = 0) =>
  Effect.gen(function* () {
    const { messages, layer } = yield* makeMemoryPublisher
    yield* TestClock.adjust(startMs)
    const fiber = yield* runDevice({ site: "s", building: "b", pollIntervalMs: 1000, ...ctx }, driver).pipe(
      Effect.provide(layer),
      Effect.forkChild
    )
    yield* TestClock.adjust(untilMs - startMs)
    yield* Fiber.interrupt(fiber)
    return {
      meta: messages.filter((m) => m.topic.endsWith("$meta")).map((m) => JSON.parse(m.payload)),
      values: messages.filter((m) => !m.topic.endsWith("$meta")).map((m) => JSON.parse(m.payload))
    }
  })

describe("runDevice publish modes", () => {
  it.effect("sends every read by default, unchanged values too, and says so on $meta", () =>
    Effect.gen(function* () {
      const { meta, values } = yield* run({}, reading([7]), 2000)
      expect(values.map((v) => [v.value, v.ts])).toEqual([
        [7, 0],
        [7, 1000],
        [7, 2000]
      ])
      expect(meta[0]).toMatchObject({ publish: { mode: "sample" } })
    })
  )

  it.effect("sends the latest value once per interval in sample mode", () =>
    Effect.gen(function* () {
      const { values } = yield* run(
        { publish: { mode: "sample", intervalMs: 5000 } },
        reading([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
        10_500,
        500
      )
      // Reads at 0.5 s, then on the clock at 1 s, 2 s …: the window closing at 5 s waits for the read at 5 s (6),
      // the one at 10 s for the read at 10 s (11).
      expect(values.map((v) => [v.value, v.ts])).toEqual([
        [6, 5000],
        [11, 10000]
      ])
    })
  )

  it.effect("reads on the clock and sends a meter reading taken on the full minute", () =>
    Effect.gen(function* () {
      const counter = Array.from({ length: 30 }, (_, i) => 1000 + i)
      const reads: Array<number> = []
      const base = reading(counter)
      const driver: Driver = {
        ...base,
        readAll: base.readAll.pipe(Effect.tap((r) => Effect.sync(() => reads.push(r[0]?.timestamp ?? -1))))
      }
      const { values } = yield* run(
        { pollIntervalMs: 5000, publish: { mode: "sample", intervalMs: 60_000 } },
        driver,
        120_000,
        2000
      )
      // Started at 2 s: read at once, then at 5 s, 10 s … on the clock.
      expect(reads.slice(0, 4)).toEqual([2000, 5000, 10_000, 15_000])
      // The reading at 60 s is the 13th (1012), at 120 s the 25th (1024): each minute's value is read on the minute.
      expect(values.map((v) => [v.value, v.ts])).toEqual([
        [1012, 60_000],
        [1024, 120_000]
      ])
    })
  )

  it.effect("does not hold a window longer than half of it for a slow read on its tick", () =>
    Effect.gen(function* () {
      let calls = 0
      const base = reading([1, 2, 3])
      // Every read after the first takes 8 s.
      const driver: Driver = {
        ...base,
        readAll: Effect.suspend(() => (calls++ === 0 ? base.readAll : Effect.andThen(Effect.sleep(8000), base.readAll)))
      }
      const { values } = yield* run(
        { pollIntervalMs: 10_000, publish: { mode: "sample", intervalMs: 10_000 } },
        driver,
        26_000
      )
      // The window closing at 10 s waits until 15 s and sends the read from 0 s; the read started at 10 s, done at
      // 18 s, goes out with the window at 20 s.
      expect(values.map((v) => [v.value, v.ts])).toEqual([
        [1, 0],
        [2, 18_000]
      ])
    })
  )

  it.effect("sends a clock-aligned aggregate per window in aggregate mode", () =>
    Effect.gen(function* () {
      const { values } = yield* run(
        { publish: { mode: "aggregate", intervalMs: 4000 } },
        reading([1, 2, 3, 4, 5, 6, 7, 8, 9]),
        8000,
        500
      )
      expect(values).toEqual([
        // Started at 0.5 s inside [0, 4 s), then read on the clock: 1 for half a second, 2, 3 and 4 for a second
        // each, and 5, read on the closing tick at 4 s, as the window's last value.
        {
          // 9.5 / 3.5 at 15 significant digits: an average keeps its digits, not its binary noise.
          value: 2.71428571428571,
          min: 1,
          max: 5,
          avg: 2.71428571428571,
          last: 5,
          count: 5,
          from: 500,
          to: 4000,
          ts: 4000,
          partial: true
        },
        // 5 held from 4 s to 5 s, then 6 to 8 at 5, 6 and 7 s, and 9 on the closing tick at 8 s.
        { value: 6.5, min: 5, max: 9, avg: 6.5, last: 9, count: 4, from: 4000, to: 8000, ts: 8000 }
      ])
    })
  )

  it.effect("sends nothing for a window in which the device did not answer", () =>
    Effect.gen(function* () {
      const { values } = yield* run(
        { publish: { mode: "aggregate", intervalMs: 60_000 } },
        reading([10, "fail"]),
        180_000,
        500
      )
      expect(values).toHaveLength(1)
      expect(values[0]).toMatchObject({ avg: 10, count: 1, to: 60_000, partial: true })
    })
  )

  it.effect("sends on change, and again after maxSilenceMs without one", () =>
    Effect.gen(function* () {
      const { values } = yield* run(
        { publish: { mode: "change", maxSilenceMs: 3000 } },
        reading([7, 7, 8, 8, 8, 8, 8, 8]),
        7000
      )
      expect(values.map((v) => [v.value, v.ts])).toEqual([
        [7, 0],
        [8, 2000],
        [8, 5000]
      ])
    })
  )
})

describe("readIntervalMs", () => {
  it("reads a point sent as its value once a minute only on the minute, every other point on every tick", () => {
    expect(readIntervalMs({ mode: "sample", intervalMs: 60_000 }, 10_000)).toBe(60_000)
    expect(readIntervalMs({ mode: "sample", intervalMs: 900_000 }, 10_000)).toBe(900_000)
    expect(readIntervalMs({ mode: "sample" }, 10_000)).toBe(10_000)
    expect(readIntervalMs({ mode: "aggregate", intervalMs: 60_000 }, 10_000)).toBe(10_000)
    expect(readIntervalMs({ mode: "change" }, 10_000)).toBe(10_000)
    // Not a whole number of reads: its window closes between ticks, so every tick.
    expect(readIntervalMs({ mode: "sample", intervalMs: 60_000 }, 7_000)).toBe(7_000)
  })
})

/** The first device of a config with one simulated device whose points are sent once per each interval. */
const meter = (publishes: ReadonlyArray<number>) =>
  parseConfig(
    JSON.stringify({
      site: "s",
      building: "b",
      mqtt: { url: "mqtt://localhost:1883" },
      devices: [
        {
          protocol: "simulator",
          id: "meter",
          pollIntervalMs: 10_000,
          points: publishes.map((intervalMs, index) => ({
            id: `p-${index}`,
            name: "P",
            waveform: "sine",
            min: 0,
            max: 1,
            publish: { mode: "sample", intervalMs }
          }))
        }
      ]
    })
  ).pipe(Effect.map((config) => config.devices[0]))

describe("deviceReadIntervalMs", () => {
  it.effect("reads a device of meters only as often as their windows close", () =>
    Effect.gen(function* () {
      const one = yield* meter([60_000, 900_000])
      expect(one === undefined ? undefined : deviceReadIntervalMs(one)).toBe(60_000)
      const odd = yield* meter([120_000, 180_000])
      expect(odd === undefined ? undefined : deviceReadIntervalMs(odd)).toBe(60_000)
      const mixed = yield* meter([60_000, 10_000])
      expect(mixed === undefined ? undefined : deviceReadIntervalMs(mixed)).toBe(10_000)
    })
  )
})
