/**
 * `ot-gateway simulate modbus`: the demo room over Modbus TCP on an in-memory network, as a gateway on another host
 * meets it: its points list imported, all five points read by the gateway's own driver, a written setpoint that
 * switches the heating and holds, the schedule, writes a device refuses, and what it says when it cannot listen.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, type ModbusDevice, parseConfig } from "@ot-gateway/core"
import {
  encodeValue,
  ExceptionCode,
  FunctionCode,
  makeModbusClient,
  makeModbusDriver,
  type WriteRequest
} from "@ot-gateway/modbus"
import { Effect, Fiber } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import * as SocketServer from "effect/socket/SocketServer"
import { TestClock, TestConsole } from "effect/testing"
import { devicesFromPointsList } from "../src/PointsList.ts"
import {
  HEATING_POWER_KW,
  HYSTERESIS,
  SETPOINT_PERIOD_MS,
  START,
  START_ENERGY_KWH,
  START_SETPOINT
} from "../src/Simulate.ts"
import {
  checkSetpointWrite,
  type Listen,
  makeModbusRoomBank,
  modbusRoomPointsList,
  modbusStartBanner,
  simulateModbus,
  type SimulateModbusOptions
} from "../src/SimulateModbus.ts"

const options: SimulateModbusOptions = { listen: "0.0.0.0", port: 502, unitId: 1 }
const lans = [{ name: "eth0", address: "192.168.1.20" }]
const deviceHost = "10.0.2.1"
const aggregate = { mode: "aggregate", intervalMs: 60_000 }
const minute = { mode: "sample", intervalMs: 60_000 }

describe("modbusStartBanner", () => {
  it("prints the register map, this machine's address and the commands that find, read and import it", () => {
    const lines = modbusStartBanner(options, lans).join("\n")
    expect(lines).toContain('Simulated Modbus TCP device "Demo room", unit 1, on TCP 0.0.0.0:502, 5 points')
    expect(lines).toContain("  input 0-1     Room temperature       °C, float32")
    expect(lines).toContain("  holding 0-1   Temperature setpoint   °C, float32, writable 5 to 35 (FC 16)")
    expect(lines).toContain("  discrete 0    Heating")
    expect(lines).toContain("  input 2-3     Heating power          kW")
    expect(lines).toContain("  input 4-5     Heating energy         kWh")
    expect(lines).toContain("This machine on its network:\n  192.168.1.20 (eth0)")
    expect(lines).toContain("npx ot-gateway discover modbus 192.168.1.20\n")
    expect(lines).toContain("npx ot-gateway probe 192.168.1.20 0 --table input ")
    expect(lines).toContain("npx ot-gateway simulate modbus --points-list 192.168.1.20 > points.csv")
  })

  it("names the port and the unit id wherever they are not the defaults", () => {
    const lines = modbusStartBanner({ ...options, port: 5020, unitId: 7 }, lans).join("\n")
    expect(lines).toContain("npx ot-gateway discover modbus 192.168.1.20:5020 --unit-ids 7")
    expect(lines).toContain("npx ot-gateway probe 192.168.1.20:5020 0 --table input --unit-id 7")
    expect(lines).toContain("--points-list 192.168.1.20 --port 5020 --unit-id 7 > points.csv")
  })

  it("on a loopback address says it is found from this machine only", () => {
    const lines = modbusStartBanner({ ...options, listen: "127.0.0.1", port: 5020 }, lans).join("\n")
    expect(lines).toContain("Find and read it from this machine")
    expect(lines).toContain("discover modbus 127.0.0.1:5020")
    expect(lines).not.toContain("192.168.1.20")
  })
})

describe("modbusRoomPointsList", () => {
  it.effect("imports as the BACnet room's points: the same ids, units and publishing, nothing writable", () =>
    Effect.gen(function* () {
      const [device] = yield* devicesFromPointsList(modbusRoomPointsList("192.168.1.20", 5020, 1))
      expect(device).toMatchObject({
        protocol: "modbus-tcp",
        id: "demo-room",
        host: "192.168.1.20",
        port: 5020,
        unitId: 1,
        pollIntervalMs: 10_000,
        points: [
          {
            id: "room-temperature",
            unit: "unit:DEG_C",
            publish: aggregate,
            table: "input",
            address: 0,
            dataType: "float32"
          },
          {
            id: "temperature-setpoint",
            unit: "unit:DEG_C",
            publish: { mode: "change" },
            table: "holding",
            address: 0,
            dataType: "float32"
          },
          { id: "heating", publish: { mode: "change" }, table: "discrete", address: 0, dataType: "bool" },
          { id: "heating-power", unit: "unit:KiloW", publish: aggregate, table: "input", address: 2 },
          { id: "heating-energy", unit: "unit:KiloW-HR", publish: minute, table: "input", address: 4 }
        ]
      })
      // Nothing is writable, as from discover.
      expect(JSON.stringify(device)).not.toContain("writable")
    })
  )
})

/** A write of `value` to the setpoint's two registers in one request. */
const fc16 = (value: number): WriteRequest => ({
  functionCode: FunctionCode.WriteMultipleRegisters,
  address: 0,
  values: encodeValue(value, "float32")
})

describe("checkSetpointWrite", () => {
  const bank = makeModbusRoomBank()
  it("takes a finite setpoint from 5 to 35 °C, and nothing else", () => {
    expect(checkSetpointWrite(bank, fc16(24))).toEqual({ _tag: "Accepted", setpoint: 24 })
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e30, 40, 4.9, -20]) {
      expect(checkSetpointWrite(bank, fc16(value))._tag).toBe("Refused")
    }
  })

  it("judges one register (FC 06) as the float it leaves with the other half", () => {
    // 21 °C is 0x41A8 0000: a new high word 0x41C0 leaves 24 °C, 0x7FC0 leaves NaN, a low word 0x8000 21.0625 °C.
    expect(
      checkSetpointWrite(bank, { functionCode: FunctionCode.WriteSingleRegister, address: 0, value: 0x41c0 })
    ).toEqual({ _tag: "Accepted", setpoint: 24 })
    expect(
      checkSetpointWrite(bank, { functionCode: FunctionCode.WriteSingleRegister, address: 0, value: 0x7fc0 })._tag
    ).toBe("Refused")
    expect(
      checkSetpointWrite(bank, { functionCode: FunctionCode.WriteSingleRegister, address: 1, value: 0x8000 })
    ).toEqual({ _tag: "Accepted", setpoint: 21.0625 })
    expect(checkSetpointWrite(bank, { functionCode: FunctionCode.WriteSingleRegister, address: 9, value: 1 })).toEqual({
      _tag: "Other"
    })
  })
})

/** The device on an in-memory network, and the gateway's driver for it, from its own points list. */
const start = Effect.fnUntraced(function* () {
  const network = makeMemoryNetwork()
  const listen: Listen = (host, port) => network.listen(host === "0.0.0.0" ? deviceHost : host, port)
  yield* simulateModbus(options, listen, () => lans).pipe(Effect.forkScoped)
  // The device listens once its fiber ran; that is the room's first second too.
  yield* TestClock.adjust("1 second")
  // The list as import writes it into a config, read back with the config's defaults (ABCD among them).
  const [listed] = yield* devicesFromPointsList(modbusRoomPointsList(deviceHost, 502, 1))
  const config = yield* parseConfig(
    JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://x" }, devices: [listed] })
  )
  const [imported] = config.devices
  if (imported?.protocol !== "modbus-tcp") return yield* Effect.die(new Error("not a Modbus device"))
  const device: ModbusDevice = {
    ...imported,
    points: imported.points.map((point) =>
      point.id === "temperature-setpoint" ? { ...point, writable: true, limits: { min: 0, max: 50 } } : point
    )
  }
  const gateway = network.host("10.0.0.1")
  const driver = yield* makeModbusDriver(device, { network: gateway })
  const read = Effect.map(driver.readAll, (readings) =>
    Object.fromEntries(readings.map((reading) => [reading.pointId, reading.value]))
  )
  const client = yield* makeModbusClient(
    yield* gateway.tcp({ host: deviceHost, port: 502, openTimeout: "3 seconds" }),
    { unitId: 1, requestGap: 0 }
  )
  return { driver, read, client, imported }
})

/** A listen that fails as Node's does, with `code` on its cause. */
const failingListen =
  (code: string): Listen =>
  () =>
    Effect.fail(
      new SocketServer.SocketServerError({
        reason: new SocketServer.SocketServerOpenError({
          cause: Object.assign(new Error(`listen ${code} 0.0.0.0:502`), { code })
        })
      })
    )

/** A server that stops at once, as one whose socket broke. */
const stops: Listen = () =>
  Effect.succeed(
    SocketServer.SocketServer.of({
      address: NetAddress.inetAddressFromIpStringUnsafe("0.0.0.0", 502),
      run: () =>
        Effect.fail(
          new SocketServer.SocketServerError({
            reason: new SocketServer.SocketServerUnknownError({ cause: new Error("server closed") })
          })
        )
    })
  )

const lines = Effect.map(TestConsole.logLines, (logged) => logged.map(String))

describe("simulateModbus", () => {
  it.effect("is read by the gateway's driver: five points with their values and types", () =>
    Effect.gen(function* () {
      const { read, imported } = yield* start()
      expect(imported.points.map((point) => point.byteOrder)).toEqual(Array(5).fill("ABCD"))
      expect((yield* lines)[0]).toContain('Simulated Modbus TCP device "Demo room"')
      expect(yield* read).toEqual({
        "room-temperature": START.temperature + 0.01,
        "temperature-setpoint": START_SETPOINT,
        heating: true,
        "heating-power": HEATING_POWER_KW,
        // One second of 2 kW (0.56 Wh), shown to the Wh.
        "heating-energy": START_ENERGY_KWH + 0.001
      })
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("warms towards a written setpoint, switches the heating off there, and prints the write", () =>
    Effect.gen(function* () {
      const { driver, read } = yield* start()
      yield* driver.write("temperature-setpoint", 24)
      yield* TestClock.adjust("30 seconds")
      const warming = yield* read
      expect(warming["temperature-setpoint"]).toBe(24)
      expect(warming.heating).toBe(true)
      expect(warming["room-temperature"]).toBeCloseTo(19.81, 2)

      // 24.5 is reached 500 s after the start; then it cools, the heating off.
      yield* TestClock.adjust("480 seconds")
      const there = yield* read
      expect(there.heating).toBe(false)
      expect(there["heating-power"]).toBe(0)
      expect(Number(there["heating-energy"]) - START_ENERGY_KWH).toBeCloseTo((500 * HEATING_POWER_KW) / 3600, 2)
      expect(Number(there["room-temperature"])).toBeGreaterThan(24 - HYSTERESIS)

      const printed = yield* lines
      expect(printed).toContain("write: Temperature setpoint set to 24 °C (FC 16, holding 0-1)")
      expect(printed.some((line) => line.startsWith("heating off at 24."))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("moves its setpoint on its own every 7 minutes, and holds a written one for 15", () =>
    Effect.gen(function* () {
      const { driver, read } = yield* start()
      const setpoint = Effect.map(read, (values) => values["temperature-setpoint"])
      yield* TestClock.adjust(SETPOINT_PERIOD_MS - 2000)
      expect(yield* setpoint).toBe(START_SETPOINT)
      yield* TestClock.adjust("2 seconds")
      expect(yield* setpoint).toBe(22)
      expect(yield* lines).toContain("setpoint 22 °C (schedule)")

      yield* driver.write("temperature-setpoint", 24)
      yield* TestClock.adjust("14 minutes")
      expect(yield* setpoint).toBe(24)
      yield* TestClock.adjust("2 minutes")
      expect(yield* setpoint).toBe(21)
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("refuses a setpoint that is no number or out of range with illegal data value, and keeps the old one", () =>
    Effect.gen(function* () {
      const { client, read } = yield* start()
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 1e30, 40]) {
        const error = yield* Effect.flip(
          client.write({
            functionCode: FunctionCode.WriteMultipleRegisters,
            address: 0,
            values: encodeValue(value, "float32")
          })
        )
        expect(error).toMatchObject({ _tag: "ModbusException", exceptionCode: ExceptionCode.IllegalDataValue })
      }
      // Half a float: NaN's high word refused, 24 °C's taken.
      const half = yield* Effect.flip(
        client.write({ functionCode: FunctionCode.WriteSingleRegister, address: 0, value: 0x7fc0 })
      )
      expect(half).toMatchObject({ _tag: "ModbusException", exceptionCode: ExceptionCode.IllegalDataValue })
      // Not the setpoint's: an address the device does not have.
      const elsewhere = yield* Effect.flip(
        client.write({ functionCode: FunctionCode.WriteSingleRegister, address: 2, value: 1 })
      )
      expect(elsewhere).toMatchObject({ _tag: "ModbusException", exceptionCode: ExceptionCode.IllegalDataAddress })
      yield* TestClock.adjust("1 second")
      expect((yield* read)["temperature-setpoint"]).toBe(START_SETPOINT)

      yield* client.write({ functionCode: FunctionCode.WriteSingleRegister, address: 0, value: 0x41c0 })
      yield* TestClock.adjust("1 second")
      expect((yield* read)["temperature-setpoint"]).toBe(24)
      const printed = yield* lines
      expect(printed).toContain(
        "write refused: Temperature setpoint NaN is not from 5 to 35 °C (FC 16, holding 0-1; exception 03, illegal data value)"
      )
      expect(printed).toContain(
        "write refused: Temperature setpoint Infinity is not from 5 to 35 °C (FC 16, holding 0-1; exception 03, illegal data value)"
      )
      expect(printed.filter((line) => line.startsWith("write refused:"))).toHaveLength(5)
      expect(printed).toContain("write: Temperature setpoint set to 24 °C (FC 06, holding 0)")
      // A single register written holds like a whole setpoint: the schedule waits 15 minutes.
      yield* TestClock.adjust(SETPOINT_PERIOD_MS)
      expect((yield* read)["temperature-setpoint"]).toBe(24)
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("says what to do when another program holds the port", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(simulateModbus(options, failingListen("EADDRINUSE"), () => lans))
      expect(error._tag).toBe("SimulateError")
      expect(error.message).toContain("TCP port 502 is in use")
      expect(error.message).toContain(
        "--port 5020 (then probe <this machine>:5020, discover modbus <this machine>:5020)"
      )
      const again = yield* Effect.flip(
        simulateModbus({ ...options, port: 5020 }, failingListen("EADDRINUSE"), () => lans)
      )
      expect(again.message).toContain("--port 5021")
    }).pipe(Effect.scoped)
  )

  it.effect("says what to do when the port needs root", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(simulateModbus(options, failingListen("EACCES"), () => lans))
      expect(error.message).toContain("not allowed to listen on TCP port 502: ports below 1024 need root on Linux")
      expect(error.message).toContain(
        "--port 5020 (then probe <this machine>:5020, discover modbus <this machine>:5020)"
      )
      expect(error.message).toContain("-p 502:502")
    }).pipe(Effect.scoped)
  )

  it.effect("fails when its server stops, so Docker or systemd restarts it", () =>
    Effect.gen(function* () {
      const running = yield* simulateModbus(options, stops, () => lans).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(running)
      expect(error._tag).toBe("SimulateError")
      expect(error.message).toContain("stopped answering on TCP 0.0.0.0:502")
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )
})
