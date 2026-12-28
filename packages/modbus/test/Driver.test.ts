/**
 * The client and driver over real TCP, against the in-memory simulator.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it } from "@effect/vitest"
import {
  driverConnects,
  driverRequests,
  makeMemoryPublisher,
  pointReadFailures,
  runDevice,
  withMetricAttributes
} from "@ot-gateway/core"
import type { ModbusDevice, ModbusPoint } from "@ot-gateway/core"
import { Effect, Metric } from "effect"
import type * as SocketServer from "effect/socket/SocketServer"
import {
  appendChunks,
  decodeRequest,
  encodeRegisterResponse,
  FunctionCode,
  makeModbusClient,
  makeModbusDriver,
  makeRegisterBank,
  makeSimulatorControl,
  serveModbus,
  setPointValue,
  takeFrame
} from "../src/index.ts"

const point = (
  id: string,
  table: ModbusPoint["table"],
  address: number,
  dataType: ModbusPoint["dataType"]
): ModbusPoint => ({
  id,
  name: id,
  writable: false,
  table,
  address,
  dataType,
  byteOrder: "ABCD"
})

const supplyTemp = point("supply-temp", "holding", 100, "float32")
const setpoint = point("setpoint", "holding", 102, "int16")
const energy = point("energy", "input", 0, "uint32")
const alarm = point("alarm", "coil", 0, "bool")
const door = point("door", "discrete", 5, "bool")
const points = [supplyTemp, setpoint, energy, alarm, door]

const portOf = (server: SocketServer.SocketServer["Service"]) =>
  server.address._tag === "UnixPathAddress" ? 0 : server.address.port

/** A simulator with every test point set, listening on a free port. */
const startSimulator = Effect.gen(function* () {
  const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
  const bank = makeRegisterBank()
  const control = makeSimulatorControl()
  setPointValue(bank, supplyTemp, 21.5)
  setPointValue(bank, setpoint, -5)
  setPointValue(bank, energy, 123_456)
  setPointValue(bank, alarm, true)
  setPointValue(bank, door, false)
  yield* serveModbus(server, bank, control).pipe(Effect.forkScoped)
  return { port: portOf(server), bank, control }
})

const deviceOn = (port: number, devicePoints: ReadonlyArray<ModbusPoint> = points): ModbusDevice => ({
  protocol: "modbus-tcp",
  id: "test-meter",
  host: "127.0.0.1",
  port,
  unitId: 1,
  pollIntervalMs: 1000,
  requestGapMs: 0,
  maxRegistersPerRead: 125,
  maxBitsPerRead: 2000,
  points: devicePoints
})

/** Counter value for this test's device. */
const countOf = (metric: Metric.Counter<number>, device: string, outcome: string) =>
  Metric.value(Metric.withAttributes(metric, { device, outcome })).pipe(Effect.map((state) => state.count))

describe("Modbus driver over TCP", () => {
  it.live("reads every table, one request per block", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startSimulator
      const driver = yield* makeModbusDriver(deviceOn(port))
      const readings = yield* driver.readAll

      const values = Object.fromEntries(readings.map((r) => [r.pointId, r.value]))
      expect(values).toEqual({ "supply-temp": 21.5, setpoint: -5, energy: 123_456, alarm: true, door: false })
      // supply-temp and setpoint share one holding block.
      expect(control.requests).toBe(4)
      expect(yield* countOf(driverRequests, "read-all", "ok")).toBe(4)
      expect(yield* countOf(driverConnects, "read-all", "ok")).toBe(1)
    }).pipe(withMetricAttributes({ device: "read-all" }))
  )

  it.live("reads only the blocks of the points named, with their neighbours in a block", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startSimulator
      const driver = yield* makeModbusDriver(deviceOn(port))
      const readings = yield* driver.readPoints?.(new Set(["setpoint", "alarm"])) ?? Effect.succeed([])

      // setpoint's holding block brings supply-temp; the energy and door blocks are not asked for.
      expect(readings.map((r) => r.pointId).toSorted()).toEqual(["alarm", "setpoint", "supply-temp"])
      expect(control.requests).toBe(2)
    })
  )

  it.live("reads values sent in other byte orders, 64-bit ones included", () =>
    Effect.gen(function* () {
      const { port, bank } = yield* startSimulator
      // Registers as such devices send them, set by hand rather than through the codec under test.
      const swappedFloat = { ...point("swapped", "holding", 200, "float32"), byteOrder: "CDAB" as const }
      const littleCounter = { ...point("counter", "holding", 210, "uint64"), byteOrder: "DCBA" as const }
      const swappedBytes = { ...point("bytes", "holding", 220, "int16"), byteOrder: "BADC" as const }
      for (const [address, register] of [
        [200, 0x0000],
        [201, 0x41ac],
        [210, 0x0706],
        [211, 0x0504],
        [212, 0x0302],
        [213, 0x0100],
        [220, 0xfeff]
      ] as const) {
        bank.holding.set(address, register)
      }
      const driver = yield* makeModbusDriver(deviceOn(port, [swappedFloat, littleCounter, swappedBytes]))
      const values = Object.fromEntries((yield* driver.readAll).map((reading) => [reading.pointId, reading.value]))
      expect(values).toEqual({ swapped: 21.5, counter: 0x0001_0203_0405_0607, bytes: -2 })
    })
  )

  it.live("leaves out a 64-bit integer a number cannot hold exactly, and reads the points beside it", () =>
    Effect.gen(function* () {
      const { port, bank } = yield* startSimulator
      const counter = point("counter", "holding", 400, "uint64")
      const beside = point("beside", "holding", 404, "uint16")
      // 2^53 + 1, which a number would publish as 2^53: wrong in its last digit, with nothing to show it.
      for (const [address, register] of [
        [400, 0x0020],
        [401, 0x0000],
        [402, 0x0000],
        [403, 0x0001],
        [404, 7]
      ] as const) {
        bank.holding.set(address, register)
      }
      const driver = yield* makeModbusDriver(deviceOn(port, [counter, beside]))
      // A left-out value is still a reading, so the pipeline ends what the point's window holds: NaN, with the reason.
      const valuesOf = Effect.map(driver.readAll, (readings) =>
        Object.fromEntries(
          readings.map((reading) => [reading.pointId, reading.unusable === undefined ? reading.value : "unusable"])
        )
      )
      const failures = Metric.value(Metric.withAttributes(pointReadFailures, { reason: "not_exact" }))
      const before = (yield* failures).count
      expect(yield* valuesOf).toEqual({ counter: "unusable", beside: 7 })
      const left = (yield* driver.readAll).find((reading) => reading.pointId === "counter")
      expect(left?.value).toBeNaN()
      expect(left?.unusable).toContain("9007199254740993 (uint64, byte order")
      expect((yield* failures).count - before).toBe(2)
      // The largest whole number a float64 holds with both its neighbours is a reading again.
      for (const [address, register] of [
        [400, 0x001f],
        [401, 0xffff],
        [402, 0xffff],
        [403, 0xffff]
      ] as const) {
        bank.holding.set(address, register)
      }
      expect(yield* valuesOf).toEqual({ counter: Number.MAX_SAFE_INTEGER, beside: 7 })
    })
  )

  it.live("publishes a float32 holding 6.73 as 6.73, scaled or not", () =>
    Effect.gen(function* () {
      const { port, bank } = yield* startSimulator
      const power = point("active-power", "holding", 300, "float32")
      const scaled = { ...point("scaled-power", "holding", 302, "float32"), scaling: { factor: 0.1, offset: 0 } }
      setPointValue(bank, power, 6.73)
      setPointValue(bank, scaled, 6.73)
      const driver = yield* makeModbusDriver(deviceOn(port, [power, scaled]))
      const { messages, layer } = yield* makeMemoryPublisher
      yield* runDevice({ site: "s", building: "b", pollIntervalMs: 60_000 }, driver).pipe(
        Effect.provide(layer),
        Effect.forkScoped
      )
      const payloadOf = (topic: string) => messages.find((message) => message.topic === topic)?.payload
      yield* Effect.sleep("10 millis").pipe(
        Effect.repeat({ until: () => payloadOf("v1/s/b/test-meter/scaled-power") !== undefined }),
        Effect.timeout("5 seconds")
      )
      expect(payloadOf("v1/s/b/test-meter/active-power")).toMatch(/^\{"value":6\.73,"ts":\d+\}$/)
      expect(payloadOf("v1/s/b/test-meter/scaled-power")).toMatch(/^\{"value":0\.673,"ts":\d+\}$/)
    })
  )

  it.live("leaves the device's request gap between requests, and reads bits of a status register", () =>
    Effect.gen(function* () {
      const { port, bank, control } = yield* startSimulator
      const overheat = { ...point("overheat", "input", 30, "bool"), bit: 3 }
      const running = { ...point("running", "input", 30, "bool"), bit: 0 }
      setPointValue(bank, overheat, true)
      setPointValue(bank, running, false)
      // Three tables, three requests: two gaps of 150 ms between them.
      const device = { ...deviceOn(port, [setpoint, overheat, running, door]), requestGapMs: 150 }
      const driver = yield* makeModbusDriver(device)
      const started = Date.now()
      const values = Object.fromEntries((yield* driver.readAll).map((reading) => [reading.pointId, reading.value]))
      const elapsed = Date.now() - started
      expect(values).toEqual({ setpoint: -5, overheat: true, running: false, door: false })
      expect(control.requests).toBe(3)
      expect(elapsed).toBeGreaterThanOrEqual(300)
      // The simulator keeps the other bits of the register when one is set.
      expect(bank.input.get(30)).toBe(0b1000)
    })
  )

  it.live("keeps the other blocks when the device refuses one", () =>
    Effect.gen(function* () {
      const { port } = yield* startSimulator
      const unmapped = point("unmapped", "holding", 500, "uint16")
      const driver = yield* makeModbusDriver(deviceOn(port, [supplyTemp, unmapped, alarm]))
      const readings = yield* driver.readAll

      expect(readings.map((r) => r.pointId)).toEqual(["supply-temp", "alarm"])
      expect(yield* countOf(driverRequests, "refused-one", "exception")).toBe(1)
    }).pipe(withMetricAttributes({ device: "refused-one" }))
  )

  it.live("fails with a protocol error when every block is refused", () =>
    Effect.gen(function* () {
      const { port } = yield* startSimulator
      const driver = yield* makeModbusDriver(deviceOn(port, [point("nowhere", "input", 900, "uint16")]))
      const error = yield* Effect.flip(driver.readAll)

      expect(error).toMatchObject({ _tag: "DriverError", reason: "protocol" })
      expect(error.message).toContain("illegal_data_address")
    })
  )

  it.live("does not fail the device when only the blocks due at a tick are refused", () =>
    Effect.gen(function* () {
      const { port } = yield* startSimulator
      const driver = yield* makeModbusDriver(deviceOn(port, [point("nowhere", "input", 900, "uint16"), supplyTemp]))
      const readings = yield* driver.readPoints?.(new Set(["nowhere"])) ?? Effect.succeed([])
      expect(readings).toEqual([])
    })
  )

  it.live("times out on a silent device, then reconnects once it answers again", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startSimulator
      const driver = yield* makeModbusDriver(deviceOn(port, [setpoint]), { requestTimeout: "150 millis" })

      control.silent = true
      const error = yield* Effect.flip(driver.readAll)
      expect(error).toMatchObject({ _tag: "DriverError", reason: "timeout" })

      control.silent = false
      const readings = yield* driver.readAll
      expect(readings.map((r) => r.value)).toEqual([-5])
      // Each of the read's three attempts dropped its connection, so the second read dialed again.
      expect(yield* countOf(driverConnects, "silent", "ok")).toBe(4)
      expect(yield* countOf(driverRequests, "silent", "timeout")).toBe(3)
    }).pipe(withMetricAttributes({ device: "silent" }))
  )

  it.live("reports a connection error when nothing listens", () =>
    Effect.gen(function* () {
      // Bind a port, then release it, so the address is valid but closed.
      const port = yield* Effect.scoped(Effect.map(NodeSocketServer.make({ host: "127.0.0.1", port: 0 }), portOf))
      const driver = yield* makeModbusDriver(deviceOn(port, [setpoint]))
      const error = yield* Effect.flip(driver.readAll)

      expect(error).toMatchObject({ _tag: "DriverError", reason: "connection" })
      expect(yield* countOf(driverConnects, "closed-port", "failed")).toBe(1)
    }).pipe(withMetricAttributes({ device: "closed-port" }))
  )
})

describe("Modbus client stream handling", () => {
  it.live("reassembles a response sent byte by byte and skips a stale one", () =>
    Effect.gen(function* () {
      // A misbehaving server: answers a stale transaction first, then the real
      // response one byte per write.
      const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
      const handler = Effect.fnUntraced(
        function* (socket: Parameters<Parameters<typeof server.run>[0]>[0]) {
          const writer = yield* socket.writer
          const { pull } = yield* socket.reader
          let buffer: Uint8Array = new Uint8Array(0)
          while (true) {
            buffer = appendChunks(buffer, yield* pull)
            const split = takeFrame(buffer)
            if (split._tag !== "Frame") continue
            buffer = split.rest
            const decoded = yield* decodeRequest(split.frame)
            if (decoded._tag !== "Read") return
            const { request } = decoded
            yield* writer.write(
              encodeRegisterResponse({ ...request, transactionId: request.transactionId - 1 }, [0xdead])
            )
            for (const byte of encodeRegisterResponse(request, [0x1234])) {
              yield* writer.write(Uint8Array.of(byte))
              yield* Effect.sleep("1 millis")
            }
          }
        },
        Effect.scoped,
        Effect.catchTags({ SocketError: () => Effect.void, ModbusFrameError: () => Effect.void })
      )
      yield* server.run(handler).pipe(Effect.forkScoped)

      const socket = yield* NodeSocket.makeNet({ host: "127.0.0.1", port: portOf(server) })
      const client = yield* makeModbusClient(socket, { unitId: 1 })
      expect(yield* client.readRegisters(FunctionCode.ReadHoldingRegisters, 0, 1)).toEqual([0x1234])
      expect(yield* client.readRegisters(FunctionCode.ReadHoldingRegisters, 0, 1)).toEqual([0x1234])
    })
  )
})
