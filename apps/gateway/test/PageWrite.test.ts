/**
 * The status page's test write: a value to a writable point goes through the command routing and the command
 * guard like a command from MQTT (written in the device's units, answered on `$set/result`, logged), and whatever
 * the guard refuses reaches no device.
 */
import { describe, expect, it } from "@effect/vitest"
import {
  type Device,
  type Driver,
  DriverError,
  makeCommandGuard,
  makeDriverRegistry,
  makeMemoryPublisher,
  parseConfig,
  Publisher,
  type WriteValue
} from "@ot-gateway/core"
import { Effect, Fiber, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import { makeCommandRouting } from "../src/Commands.ts"
import { makePageWrite } from "../src/PageWrite.ts"
import { makeTestGate } from "../src/SetupTools.ts"

const configText = (writable: boolean) =>
  JSON.stringify({
    site: "s",
    building: "b",
    mqtt: { url: "mqtt://broker" },
    devices: [
      {
        protocol: "modbus-tcp",
        id: "heat-pump-1",
        host: "10.0.1.1",
        points: [
          {
            id: "setpoint",
            name: "Setpoint",
            table: "holding",
            address: 100,
            dataType: "int16",
            scaling: { factor: 0.1 },
            ...(writable ? { writable: true, limits: { min: 15, max: 25 } } : {})
          },
          { id: "power", name: "Power", table: "input", address: 0, dataType: "float32" }
        ]
      }
    ]
  })

/** A driver that records writes, and fails or hangs when told to. */
const recordingDriver = (device: Device) => {
  const writes: Array<readonly [string, WriteValue]> = []
  const state: { fail: DriverError | undefined; hang: boolean } = { fail: undefined, hang: false }
  const driver: Driver = {
    deviceId: device.id,
    points: device.points,
    readAll: Effect.succeed([]),
    write: (pointId, value) =>
      Effect.suspend(() => {
        if (state.hang) return Effect.never
        if (state.fail !== undefined) return Effect.fail(state.fail)
        writes.push([pointId, value])
        return Effect.void
      })
  }
  return { driver, writes, state }
}

const setup = Effect.fnUntraced(function* (writable = true) {
  const config = yield* parseConfig(configText(writable))
  const [device] = config.devices
  if (device === undefined) return yield* Effect.die(new Error("device missing"))
  const drivers = makeDriverRegistry()
  const recorded = recordingDriver(device)
  yield* drivers.register(recorded.driver)
  const { messages, layer } = yield* makeMemoryPublisher
  const logs: Array<string> = []
  const logger = Logger.layer([
    Logger.make(({ message }) => {
      logs.push((Array.isArray(message) ? message : [message]).join(" "))
    })
  ])
  const guard = makeCommandGuard({ site: config.site, building: config.building, devices: config.devices, drivers })
  const routing = writable ? yield* makeCommandRouting(config, guard.handle) : undefined
  // A broker that takes no message, for the test that the page's answer does not wait for it.
  const hangs = { publish: false }
  const publisher = Layer.effect(
    Publisher,
    Effect.gen(function* () {
      const memory = yield* Publisher
      return {
        publish: (...args: Parameters<typeof memory.publish>) =>
          Effect.suspend(() => (hangs.publish ? Effect.never : memory.publish(...args)))
      }
    }).pipe(Effect.provide(layer))
  )
  const run =
    routing === undefined
      ? undefined
      : yield* routing.run.pipe(Effect.provide(publisher), Effect.provide(logger), Effect.forkScoped)
  // The routing's fiber takes its first step, so it runs when the first write comes.
  yield* Effect.yieldNow
  const { testWrite } = makePageWrite({ gate: yield* makeTestGate(), running: () => config, routing: () => routing })
  const write = (point: string, value: number | boolean) =>
    testWrite("heat-pump-1", point, value).pipe(Effect.provide(logger))
  return { write, ...recorded, messages, logs, run, hangs }
})

describe("the status page's test write", () => {
  it.effect("writes a value within the limits through the guard: device units, a result on the topic, a log line", () =>
    Effect.gen(function* () {
      const { write, writes, messages, logs } = yield* setup()
      const result = yield* write("setpoint", 21.5)
      expect(result).toEqual({
        target: "heat-pump-1/setpoint",
        topic: "v1/s/b/heat-pump-1/setpoint/$set",
        status: "written",
        value: 21.5,
        written: true
      })
      // The point's scaling undone, as for a command from MQTT.
      expect(writes).toEqual([["setpoint", 215]])
      // The result goes to the broker after the page has its answer.
      yield* TestClock.adjust("10 millis")
      expect(messages.map((message) => message.topic)).toEqual(["v1/s/b/heat-pump-1/setpoint/$set/result"])
      expect(logs).toContain("command from the status page")
      expect(logs).toContain("command written")
    }).pipe(Effect.scoped)
  )

  it.effect("writes nothing the guard refuses: outside the limits, a read-only point, an unknown one", () =>
    Effect.gen(function* () {
      const { write, writes } = yield* setup()
      const high = yield* write("setpoint", 40)
      expect([high.status, high.reason, high.written]).toEqual(["rejected", "out-of-range", false])
      const readOnly = yield* write("power", 1)
      expect([readOnly.status, readOnly.reason, readOnly.written]).toEqual(["rejected", "not-writable", false])
      const unknown = yield* write("nothing", 1)
      expect([unknown.status, unknown.reason, unknown.written]).toEqual(["rejected", "unknown-point", false])
      yield* TestClock.adjust("2 seconds")
      const wrong = yield* write("setpoint", true)
      expect([wrong.status, wrong.reason, wrong.written]).toEqual(["rejected", "wrong-type", false])
      expect(writes).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect("refuses without a guard to ask when no point of the config takes commands", () =>
    Effect.gen(function* () {
      const { write, writes } = yield* setup(false)
      const result = yield* write("setpoint", 21)
      expect([result.status, result.reason, result.written]).toEqual(["rejected", "not-writable", false])
      expect((yield* write("nothing", 21)).reason).toBe("unknown-point")
      expect(writes).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect("says when the device may have applied a write it did not answer, and when it did not see it", () =>
    Effect.gen(function* () {
      const { write, state } = yield* setup()
      state.hang = true
      const hanging = yield* Effect.forkChild(write("setpoint", 20))
      yield* TestClock.adjust("100 millis")
      yield* TestClock.adjust("11 seconds")
      const silent = yield* Fiber.join(hanging)
      expect([silent.status, silent.reason, silent.written]).toEqual(["failed", "timeout", "unknown"])
      state.hang = false
      state.fail = new DriverError({ device: "heat-pump-1", reason: "configuration", message: "no such register" })
      yield* TestClock.adjust("2 seconds")
      const refused = yield* write("setpoint", 20)
      expect([refused.status, refused.reason, refused.written]).toEqual(["failed", "configuration", false])
    }).pipe(Effect.scoped)
  )

  it.effect("does not send the same point a second value within a moment", () =>
    Effect.gen(function* () {
      const { write, writes } = yield* setup()
      yield* write("setpoint", 20)
      const again = yield* write("setpoint", 21).pipe(Effect.flip)
      expect(again._tag).toBe("TestBusy")
      expect(writes.length).toBe(1)
    }).pipe(Effect.scoped)
  )

  it.effect("answers as soon as the guard has decided, also while the broker takes no result", () =>
    Effect.gen(function* () {
      const { write, writes, hangs } = yield* setup()
      hangs.publish = true
      const result = yield* write("setpoint", 20)
      expect([result.status, result.written]).toEqual(["written", true])
      expect(writes).toEqual([["setpoint", 200]])
    }).pipe(Effect.scoped)
  )

  it.effect("says at once that nothing was written when the gateway applies another config", () =>
    Effect.gen(function* () {
      const { write, writes, run } = yield* setup()
      if (run !== undefined) yield* Fiber.interrupt(run)
      const result = yield* write("setpoint", 20)
      expect([result.status, result.reason, result.written]).toEqual(["rejected", "restarting", false])
      expect(writes).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect("says the device may have applied a write that was under way when the config was replaced", () =>
    Effect.gen(function* () {
      const { write, state, run } = yield* setup()
      state.hang = true
      const writing = yield* Effect.forkChild(write("setpoint", 20))
      // Until the device's worker has the command and waits for the driver.
      for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
      if (run !== undefined) yield* Fiber.interrupt(run)
      const result = yield* Fiber.join(writing)
      expect([result.status, result.reason, result.written]).toEqual(["failed", "restarting", "unknown"])
    }).pipe(Effect.scoped)
  )
})
