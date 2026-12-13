/**
 * What goes out with a value: the device's word on its quality, a state's name, and text as a value of its own,
 * through each publish mode. Every message is decoded strictly against the contract.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Metric } from "effect"
import { TestClock } from "effect/testing"
import { decodeContractMessage, makeMemoryPublisher, pointReadFailures, runDevice } from "../src/index.ts"
import type { AnyPoint, DeviceContext, Driver, PointValue, Reading } from "../src/index.ts"

type Step = Omit<Reading, "pointId" | "timestamp">

/** A driver for one point that reads the scripted steps, one per cycle (the last one again after that). */
const scriptedDriver = (point: AnyPoint, steps: ReadonlyArray<Step>): Driver => {
  let cycle = 0
  return {
    deviceId: "plant",
    points: [point],
    readAll: Effect.sync(() => {
      const index = Math.min(cycle++, steps.length - 1)
      const step = steps[index] ?? { value: 0 }
      return [{ pointId: point.id, timestamp: index * 1000, ...step }]
    }),
    write: () => Effect.void
  }
}

/** Runs the point for `seconds`, and returns its value messages, and those of them off the contract. */
const publish = Effect.fnUntraced(function* (
  point: AnyPoint,
  steps: ReadonlyArray<Step>,
  options: { readonly seconds?: number; readonly history?: DeviceContext["history"] } = {}
) {
  const { messages, layer } = yield* makeMemoryPublisher
  const fiber = yield* runDevice(
    {
      site: "s",
      building: "b",
      pollIntervalMs: 1000,
      ...(options.history === undefined ? {} : { history: options.history })
    },
    scriptedDriver(point, steps)
  ).pipe(Effect.provide(layer), Effect.forkChild)
  yield* TestClock.adjust(`${(options.seconds ?? steps.length) * 1000 - 500} millis`)
  yield* Fiber.interrupt(fiber)
  const values = messages.filter((message) => !message.topic.endsWith("$meta"))
  // Checked by each test with `onContract`: an expectation belongs in a test.
  return {
    values: values.map((message): unknown => JSON.parse(message.payload)),
    offContract: values.filter((message) => !Exit.isSuccess(decodeContractMessage("value", message.payload)))
  }
})

const temperature: AnyPoint = { id: "supply-temp", name: "Supply temperature", unit: "unit:DEG_C", writable: false }
const mode: AnyPoint = { id: "mode", name: "Mode", writable: false }

describe("runDevice with quality and text", () => {
  it.effect("publishes what the device says is off about a value, and nothing when nothing is", () =>
    Effect.gen(function* () {
      const { values, offContract } = yield* publish(temperature, [
        { value: 21 },
        { value: 21, quality: ["fault"] },
        { value: 21, quality: ["overridden", "out-of-service"] },
        // A driver that read the flags and found none set says so with an empty list: the same as none.
        { value: 21, quality: [] }
      ])
      expect(offContract).toEqual([])
      expect(values).toEqual([
        { value: 21, unit: "unit:DEG_C", ts: 0 },
        { value: 21, quality: ["fault"], unit: "unit:DEG_C", ts: 1000 },
        { value: 21, quality: ["overridden", "out-of-service"], unit: "unit:DEG_C", ts: 2000 },
        { value: 21, unit: "unit:DEG_C", ts: 3000 }
      ])
    })
  )

  it.effect("publishes a value inside its deadband again when it turns faulty, and when it recovers", () =>
    Effect.gen(function* () {
      const { values, offContract } = yield* publish({ ...temperature, deadband: 1 }, [
        { value: 21 },
        { value: 21.2 },
        { value: 21.2, quality: ["fault"] },
        { value: 21.3, quality: ["fault"] },
        { value: 21.3 },
        { value: 21.4 }
      ])
      // 21.2 and 21.4 are inside the deadband; the fault coming and going is the change.
      expect(offContract).toEqual([])
      expect(values).toEqual([
        { value: 21, unit: "unit:DEG_C", ts: 0 },
        { value: 21.2, quality: ["fault"], unit: "unit:DEG_C", ts: 2000 },
        { value: 21.3, unit: "unit:DEG_C", ts: 4000 }
      ])
    })
  )

  it.effect("publishes a state with its name, and again on change once the name is known", () =>
    Effect.gen(function* () {
      const { values, offContract } = yield* publish({ ...mode, publish: { mode: "change" } }, [
        // The first read comes before the driver has the state names.
        { value: 2 },
        { value: 2, text: "Auto" },
        { value: 2, text: "Auto" },
        { value: 3, text: "Heating" }
      ])
      expect(offContract).toEqual([])
      expect(values).toEqual([
        { value: 2, ts: 0 },
        { value: 2, text: "Auto", ts: 1000 },
        { value: 3, text: "Heating", ts: 3000 }
      ])
    })
  )

  it.effect("publishes text as it is: unscaled, on any change, and into the history", () =>
    Effect.gen(function* () {
      const recorded: Array<PointValue> = []
      const message: AnyPoint = {
        id: "message",
        name: "Message",
        writable: false,
        // Scaling and a deadband are for numbers; text ignores the first and changes or does not.
        scaling: { factor: 10, offset: 0 },
        deadband: 5
      }
      const { values, offContract } = yield* publish(
        message,
        [{ value: "Filter due" }, { value: "Filter due" }, { value: "" }, { value: "Service", text: "ignored" }],
        { history: { record: (_device, _point, value) => recorded.push(value) } }
      )
      expect(offContract).toEqual([])
      expect(values).toEqual([
        { value: "Filter due", ts: 0 },
        { value: "", ts: 2000 },
        { value: "Service", ts: 3000 }
      ])
      expect(recorded).toEqual(["Filter due", "Filter due", "", "Service"])
    })
  )

  it.effect("says in a window's aggregate which flags its values carried, and carries a held one over", () =>
    Effect.gen(function* () {
      const { values, offContract } = yield* publish(
        { ...temperature, publish: { mode: "aggregate", intervalMs: 5000 } },
        [
          { value: 20 },
          { value: 20 },
          { value: 22, quality: ["fault"] },
          { value: 22, quality: ["overridden"] },
          { value: 22, quality: ["out-of-service"] },
          // Read on the tick that closes the first window, so it is that window's last read, and still in effect
          // when the second one opens.
          { value: 22, quality: ["out-of-service"] },
          // From 6 s on nothing is off any more.
          { value: 22 }
        ],
        { seconds: 16 }
      )
      expect(offContract).toEqual([])
      expect(values).toMatchObject([
        { to: 5000, count: 6, quality: ["fault", "overridden", "out-of-service"] },
        // The value held at the close was out of service until the read at 6 s replaced it.
        { to: 10_000, count: 5, quality: ["out-of-service"] },
        { to: 15_000, count: 5 }
      ])
      expect(values[2]).not.toHaveProperty("quality")
    })
  )

  it.effect("does not aggregate text: counted, and nothing published for the point", () =>
    Effect.gen(function* () {
      const failures = Metric.value(
        Metric.withAttributes(pointReadFailures, { device: "plant", reason: "not_aggregated" })
      )
      const { values, offContract } = yield* publish(
        { ...mode, publish: { mode: "aggregate", intervalMs: 5000 } },
        [{ value: "Auto" }],
        { seconds: 11 }
      )
      expect(offContract).toEqual([])
      expect(values).toEqual([])
      expect((yield* failures).count).toBe(11)
    })
  )

  it.effect("ends what a window holds when the driver says a read is not a value", () =>
    Effect.gen(function* () {
      const { values, offContract } = yield* publish(
        { ...temperature, publish: { mode: "aggregate", intervalMs: 5000 } },
        [{ value: 100 }, { value: 100 }, { value: 100 }, { value: Number.NaN, unusable: "beyond 2^53" }],
        { seconds: 16 }
      )
      expect(offContract).toEqual([])
      // Only the window with reads in it: the later ones do not report 100 as held while the device says otherwise.
      expect(values).toMatchObject([{ to: 5000, count: 3, last: 100 }])
    })
  )
})
