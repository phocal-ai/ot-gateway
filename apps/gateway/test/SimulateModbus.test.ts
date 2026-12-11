/**
 * `ot-gateway simulate modbus`: the demo room over Modbus TCP on an in-memory network, as a gateway on another host
 * meets it: its points list imported, all five points read by the gateway's own driver, a written setpoint that
 * switches the heating and holds, the schedule, writes a device refuses, and what it says when it cannot listen.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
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
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import * as SocketServer from "effect/socket/SocketServer"
import { TestClock, TestConsole } from "effect/testing"
import { runCli } from "../src/Cli.ts"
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
  isContainerNetwork,
  listenFailure,
  makeModbusRoomBank,
  modbusRoomPointsList,
  modbusStartBanner,
  otherModbusPort,
  pointsListTarget,
  simulateModbus,
  type SimulateModbusOptions
} from "../src/SimulateModbus.ts"

const options: SimulateModbusOptions = { listen: "0.0.0.0", port: 502, unitId: 1 }
const lans = [{ name: "eth0", address: "192.168.1.20" }]
const place = { lans, containerNetwork: false }
const deviceHost = "10.0.2.1"
const aggregate = { mode: "aggregate", intervalMs: 60_000 }
const minute = { mode: "sample", intervalMs: 60_000 }

describe("modbusStartBanner", () => {
  it("prints the register map, this machine's address and the commands that find, read and import it", () => {
    const lines = modbusStartBanner(options, place).join("\n")
    expect(lines).toContain('Simulated Modbus TCP device "Demo room", unit 1, on TCP 0.0.0.0:502, 5 points')
    expect(lines).toContain("  input 0-1     Room temperature       °C, float32")
    expect(lines).toContain("  holding 0-1   Temperature setpoint   °C, float32, writable 5 to 35 (FC 16)")
    expect(lines).toContain("  discrete 0    Heating")
    expect(lines).toContain("  input 2-3     Heating power          kW")
    expect(lines).toContain("  input 4-5     Heating energy         kWh")
    expect(lines).toContain(
      "  It identifies itself (FC 43) as ot-gateway demo-room: discover modbus recognizes it by the library profile ot-gateway-demo-room"
    )
    expect(lines).toContain("This machine on its network:\n  192.168.1.20 (eth0)")
    expect(lines).toContain("npx ot-gateway discover modbus 192.168.1.20\n")
    expect(lines).toContain("npx ot-gateway probe 192.168.1.20 0 --table input ")
    expect(lines).toContain("npx ot-gateway discover modbus 192.168.1.20 --save all")
    expect(lines).toContain("npx ot-gateway simulate modbus --points-list 192.168.1.20 --output points.csv")
  })

  it("names the port and the unit id wherever they are not the defaults", () => {
    const lines = modbusStartBanner({ ...options, port: 1502, unitId: 7 }, place).join("\n")
    expect(lines).toContain("npx ot-gateway discover modbus 192.168.1.20:1502 --unit-ids 7")
    expect(lines).toContain("npx ot-gateway probe 192.168.1.20:1502 0 --table input --unit-id 7")
    expect(lines).toContain("--points-list 192.168.1.20:1502 --unit-id 7 --output points.csv")
    // A unit id named is not asked what it is, so its profile is named.
    expect(lines).toContain(
      "npx ot-gateway discover modbus 192.168.1.20:1502 --unit-ids 7 --profile ot-gateway-demo-room --save all"
    )
  })

  it("on a loopback address says it is found from this machine only", () => {
    const lines = modbusStartBanner({ ...options, listen: "127.0.0.1", port: 1502 }, place).join("\n")
    expect(lines).toContain("Find and read it from this machine")
    expect(lines).toContain("discover modbus 127.0.0.1:1502")
    expect(lines).not.toContain("192.168.1.20")
  })

  it("quotes a bracketed IPv6 endpoint, which zsh would glob", () => {
    const lines = modbusStartBanner(
      { ...options, port: 1502 },
      { lans: [{ name: "eth0", address: "fd00::5" }], containerNetwork: false }
    ).join("\n")
    expect(lines).toContain("npx ot-gateway discover modbus '[fd00::5]:1502'")
    expect(lines).toContain("npx ot-gateway probe '[fd00::5]:1502' 0")
  })

  it("in a container with its own network lists none of its addresses and names the host's instead", () => {
    const lines = modbusStartBanner(options, {
      lans: [{ name: "eth0", address: "172.17.0.2" }],
      containerNetwork: true
    }).join("\n")
    expect(lines).not.toContain("172.17.0.2")
    expect(lines).toContain("at the address of the machine Docker runs on, not the container's")
    expect(lines).toContain("npx ot-gateway discover modbus <this machine's address>\n")
    expect(lines).toContain("--points-list <this machine's address> --output points.csv")
  })

  it("takes a container for its own network by its hostname, the container's short id", () => {
    expect(isContainerNetwork(true, "3f9a1c0b7d2e")).toBe(true)
    // --network host: the container has the host's name.
    expect(isContainerNetwork(true, "raspberrypi")).toBe(false)
    expect(isContainerNetwork(false, "3f9a1c0b7d2e")).toBe(false)
  })
})

describe("modbusRoomPointsList", () => {
  it.effect("imports next to the BACnet room that discover saved as demo-room", () =>
    Effect.gen(function* () {
      const [device] = yield* devicesFromPointsList(modbusRoomPointsList("192.168.1.20", 502, 1), ["demo-room"])
      expect(device).toMatchObject({ protocol: "modbus-tcp", id: "demo-room-modbus" })
    })
  )

  it.effect("imports as the BACnet room's points: the same ids, units and publishing, nothing writable", () =>
    Effect.gen(function* () {
      const [device] = yield* devicesFromPointsList(modbusRoomPointsList("192.168.1.20", 5020, 1))
      expect(device).toMatchObject({
        protocol: "modbus-tcp",
        id: "demo-room-modbus",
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

describe("pointsListTarget", () => {
  it("takes the port from the address, from --port, or 502, and refuses two different ones", () => {
    expect(pointsListTarget("192.168.1.20:1502", undefined)).toEqual({
      _tag: "Target",
      host: "192.168.1.20",
      port: 1502
    })
    expect(pointsListTarget("192.168.1.20:1502", 1502)).toEqual({ _tag: "Target", host: "192.168.1.20", port: 1502 })
    expect(pointsListTarget("192.168.1.20", 1502)).toEqual({ _tag: "Target", host: "192.168.1.20", port: 1502 })
    expect(pointsListTarget("192.168.1.20", undefined)).toEqual({ _tag: "Target", host: "192.168.1.20", port: 502 })
    expect(pointsListTarget("[fd00::5]:1502", undefined)).toEqual({ _tag: "Target", host: "fd00::5", port: 1502 })
    expect(pointsListTarget("fd00::5", undefined)).toEqual({ _tag: "Target", host: "fd00::5", port: 502 })
    expect(pointsListTarget("192.168.1.20:1502", 502)._tag).toBe("Conflict")
    expect(pointsListTarget("points.csv", undefined)._tag).toBe("Invalid")
    expect(pointsListTarget("192.168.1.20:99999", undefined)._tag).toBe("Invalid")
  })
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
  yield* simulateModbus(options, listen, () => place).pipe(Effect.forkScoped)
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
  return { driver, read, client, imported, network }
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

  it.effect("lets a client that went silent go after 5 minutes", () =>
    Effect.gen(function* () {
      const { network, read } = yield* start()
      yield* read
      // The driver's connection (the raw client connects on its first request).
      expect(network.stats().openEnds.get(deviceHost)).toBe(1)
      yield* TestClock.adjust("4 minutes")
      expect(network.stats().openEnds.get(deviceHost)).toBe(1)
      yield* TestClock.adjust("2 minutes")
      expect(network.stats().openEnds.get(deviceHost) ?? 0).toBe(0)
      // A gateway that comes back connects again.
      expect((yield* read)["temperature-setpoint"]).toBe(START_SETPOINT)
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("says what to do when another program holds the port", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(simulateModbus(options, failingListen("EADDRINUSE"), () => place))
      expect(error._tag).toBe("SimulateError")
      expect(error.message).toContain("TCP port 502 is in use, probably by another simulator or a Modbus tool")
      expect(error.message).toContain(
        "--port 1502 (then probe <this machine>:1502, discover modbus <this machine>:1502)"
      )
      const again = yield* Effect.flip(
        simulateModbus({ ...options, port: 1502 }, failingListen("EADDRINUSE"), () => place)
      )
      expect(again.message).toContain("--port 1503")
      expect(otherModbusPort(5020)).toBe(1502)
      const demo = yield* Effect.flip(
        simulateModbus({ ...options, port: 5020 }, failingListen("EADDRINUSE"), () => place)
      )
      expect(demo.message).toContain("the demo's simulated meter")
    }).pipe(Effect.scoped)
  )
})

/** A listen refused as Node refuses it, with `code` on its cause. */
const refused = (code: string) =>
  new SocketServer.SocketServerError({
    reason: new SocketServer.SocketServerOpenError({ cause: Object.assign(new Error(code), { code }) })
  })

describe("listenFailure", () => {
  it("names root only on Linux and below 1024", () => {
    const linux = listenFailure(options, refused("EACCES"), "linux")
    expect(linux).toContain("not allowed to listen on TCP port 502: ports below 1024 need root on Linux")
    expect(linux).toContain("--port 1502 (then probe <this machine>:1502, discover modbus <this machine>:1502)")
    expect(linux).toContain("-p 502:502")
    for (const [port, platform] of [
      [502, "darwin"],
      [2000, "linux"]
    ] as const) {
      const text = listenFailure({ ...options, port }, refused("EACCES"), platform)
      expect(text).toBe(
        `not allowed to listen on TCP port ${port} on this machine: run on another port with --port 1502 (then probe <this machine>:1502, discover modbus <this machine>:1502)`
      )
    }
  })
})

describe("simulate modbus --points-list", () => {
  it.effect(
    "writes the list itself with --output, the port from the address, and never over a file without --force",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const folder = yield* fs.makeTempDirectoryScoped()
        const file = join(folder, "points.csv")
        yield* runCli(["simulate", "modbus", "--points-list", "192.168.1.20:1502", "--output", file])
        const [device] = yield* devicesFromPointsList(yield* fs.readFileString(file))
        expect(device).toMatchObject({ protocol: "modbus-tcp", host: "192.168.1.20", port: 1502, unitId: 1 })
        expect((yield* TestConsole.logLines).map(String)).toContain(`✓ the demo room's points list in ${file}`)

        const exists = yield* Effect.flip(
          runCli(["simulate", "modbus", "--points-list", "192.168.1.30", "--output", file])
        )
        expect(exists).toMatchObject({ code: "output-exists" })
        yield* runCli([
          "simulate",
          "modbus",
          "--points-list",
          "192.168.1.30",
          "--unit-id",
          "3",
          "--output",
          file,
          "--force"
        ])
        const [again] = yield* devicesFromPointsList(yield* fs.readFileString(file))
        expect(again).toMatchObject({ host: "192.168.1.30", port: 502, unitId: 3 })

        const conflict = yield* Effect.flip(
          runCli(["simulate", "modbus", "--points-list", "192.168.1.20:1502", "--port", "502", "--output", file])
        )
        expect(conflict).toMatchObject({ _tag: "UsageMistake", code: "usage" })
      }).pipe(Effect.scoped, Effect.provide([TestConsole.layer, NodeServices.layer]))
  )
})
