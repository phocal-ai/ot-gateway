/**
 * `ot-gateway discover modbus`: ranges and unit ids as typed, then a scan on an in-memory network of simulated
 * devices (one that answers on any unit id, a Modbus gateway with meters behind it, one without holding register
 * 0, a port with nothing behind it, a silent one, one that is not Modbus), read-only and at the rate asked, and the
 * draft points list it writes, which import reads.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, type MemoryNetwork } from "@ot-gateway/core"
import {
  answerRead,
  appendChunks,
  decodeRequest,
  DeviceIdObject,
  encodeDeviceIdResponse,
  encodeRegisterResponse,
  FunctionCode,
  makeRegisterBank,
  makeSimulatorControl,
  type SimulatedUnits,
  serveModbus,
  takeFrame
} from "@ot-gateway/modbus"
import { type Duration, Effect, Fiber, FileSystem, Result } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { runCli } from "../src/Cli.ts"
import {
  foundUnits,
  formatScan,
  scanNext,
  type ModbusScanRequest,
  modbusDraftPointsList,
  nothingFound,
  parseRange,
  parseUnitIds,
  scanJson,
  scanModbus,
  scanCommand,
  scanToPointsList,
  unitIdsText
} from "../src/ModbusDiscover.ts"
import { modbusRoomPointsList } from "../src/ModbusDemoRoom.ts"
import { type Profile, resolveProfile } from "../src/Profile.ts"
import { makeModbusRoomBank } from "../src/SimulateModbus.ts"
import { suggestedModbusRange } from "../src/Init.ts"
import { devicesFromPointsList } from "../src/PointsList.ts"

const hosts = (text: string, port?: number) =>
  Result.map(parseRange(text, port), (targets) => targets.map((target) => `${target.host}:${target.port}`))

describe("parseRange", () => {
  it("reads an address, a network, first and last, and several with commas", () => {
    expect(hosts("192.168.1.20")).toEqual(Result.succeed(["192.168.1.20:502"]))
    expect(hosts("192.168.1.20:5020")).toEqual(Result.succeed(["192.168.1.20:5020"]))
    expect(hosts("192.168.1.20", 5020)).toEqual(Result.succeed(["192.168.1.20:5020"]))
    expect(hosts("192.168.1.10-12")).toEqual(
      Result.succeed(["192.168.1.10:502", "192.168.1.11:502", "192.168.1.12:502"])
    )
    expect(hosts("10.0.0.254-10.0.1.1")).toEqual(
      Result.succeed(["10.0.0.254:502", "10.0.0.255:502", "10.0.1.0:502", "10.0.1.1:502"])
    )
    expect(hosts("192.168.1.20, 192.168.1.20 ,192.168.1.21")).toEqual(
      Result.succeed(["192.168.1.20:502", "192.168.1.21:502"])
    )
  })

  it("leaves out a network's own address and its broadcast", () => {
    const network = Result.getOrThrow(parseRange("192.168.1.77/24"))
    expect(network).toHaveLength(254)
    expect(network[0]?.host).toBe("192.168.1.1")
    expect(network.at(-1)?.host).toBe("192.168.1.254")
    expect(hosts("10.0.0.4/31")).toEqual(Result.succeed(["10.0.0.4:502", "10.0.0.5:502"]))
    expect(hosts("10.0.0.4/32")).toEqual(Result.succeed(["10.0.0.4:502"]))
  })

  it("refuses what is not a range, and more than a /22", () => {
    expect(Result.isFailure(parseRange("192.168.1.0/16"))).toBe(true)
    expect(Result.isFailure(parseRange("10.0.0.0-10.0.8.0"))).toBe(true)
    expect(Result.isFailure(parseRange("192.168.1.300"))).toBe(true)
    expect(Result.isFailure(parseRange("192.168.1.20-10"))).toBe(true)
    expect(Result.isFailure(parseRange("192.168.1.20-300"))).toBe(true)
    expect(Result.isFailure(parseRange(" , "))).toBe(true)
    expect(Result.isFailure(parseRange("a b"))).toBe(true)
    expect(Result.getOrThrow(parseRange("10.0.0.0/22"))).toHaveLength(1022)
  })
})

describe("the command to run next", () => {
  it("repeats the unit ids, the port and the rate asked", () => {
    expect(unitIdsText([1, 2, 3, 5, 7, 8, 247])).toBe("1-3,5,7,8,247")
    const report = { range: "10.0.0.0/24", askedPort: 5020, unitIds: [1, 2, 3], rate: 5 } as const
    expect(scanCommand(report, " --points-list m.csv")).toBe(
      "ot-gateway discover modbus 10.0.0.0/24 --port 5020 --unit-ids 1-3 --rate 5 --points-list m.csv"
    )
    expect(scanCommand({ range: "10.0.0.9", askedPort: 502, unitIds: "auto", rate: 20 }, "")).toBe(
      "ot-gateway discover modbus 10.0.0.9"
    )
  })
})

describe("parseUnitIds", () => {
  it("reads one, a list and a range, each once", () => {
    expect(parseUnitIds("1")).toEqual(Result.succeed([1]))
    expect(parseUnitIds("1,2,5,2")).toEqual(Result.succeed([1, 2, 5]))
    expect(Result.getOrThrow(parseUnitIds("1-247"))).toHaveLength(247)
    expect(Result.isFailure(parseUnitIds("256"))).toBe(true)
    expect(Result.isFailure(parseUnitIds("5-1"))).toBe(true)
    expect(Result.isFailure(parseUnitIds("1,,2"))).toBe(true)
    expect(Result.isFailure(parseUnitIds("x"))).toBe(true)
  })
})

/** A unit with holding register 0 at `value`. */
const holdingUnit = (value: number) => {
  const bank = makeRegisterBank()
  bank.holding.set(0, value)
  return bank
}

const serve = (network: MemoryNetwork, ip: string, units: SimulatedUnits, port = 502) =>
  Effect.gen(function* () {
    const control = makeSimulatorControl()
    yield* serveModbus(yield* network.listen(ip, port), units, control).pipe(Effect.forkScoped)
    return control
  })

/** A site: a device on .10, a gateway with meters 2 and 7 on .11, one without holding 0 on .12, nothing on .13. */
const site = Effect.gen(function* () {
  const network = makeMemoryNetwork()
  const direct = yield* serve(network, "10.0.0.10", holdingUnit(42))
  const gateway = yield* serve(
    network,
    "10.0.0.11",
    new Map([
      [2, holdingUnit(2)],
      [7, holdingUnit(7)]
    ])
  )
  const inputOnly = makeRegisterBank()
  inputOnly.input.set(0, 9)
  const third = yield* serve(network, "10.0.0.12", inputOnly)
  return { network, controls: [direct, gateway, third] }
})

const request = (range: string, rest: Partial<ModbusScanRequest> = {}): ModbusScanRequest => ({
  range,
  targets: Result.getOrThrow(parseRange(range)),
  rate: 200,
  ...rest
})

/** The scan under the test clock, which it advances until the scan is done. */
const scanned = (network: MemoryNetwork, scan: ModbusScanRequest, connectTimeout: Duration.Input = "1 second") =>
  Effect.gen(function* () {
    const fiber = yield* scanModbus(scan, { network: network.host("10.0.0.1"), connectTimeout }).pipe(Effect.forkChild)
    for (let step = 0; step < 600 && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("100 millis")
    return yield* Fiber.join(fiber)
  })

describe("scanModbus", () => {
  it.effect("finds each device and its unit, a gateway's empty unit 1, and nothing where nothing listens", () =>
    Effect.gen(function* () {
      const { network, controls } = yield* site
      const report = yield* scanned(network, request("10.0.0.10-13"))
      expect(foundUnits(report)).toEqual([
        { host: "10.0.0.10", port: 502, unitId: 1, table: "holding", value: 42, name: "Modbus 10.0.0.10 unit 1" },
        {
          host: "10.0.0.12",
          port: 502,
          unitId: 1,
          exceptionCode: 2,
          table: "input",
          value: 9,
          name: "Modbus 10.0.0.12 unit 1"
        }
      ])
      const gateway = report.hosts.find((host) => host.host === "10.0.0.11")
      expect(gateway).toMatchObject({ gateway: true, units: [] })
      expect(report.hosts.map((host) => host.host)).toEqual(["10.0.0.10", "10.0.0.11", "10.0.0.12"])
      expect(report.scanned).toBe(4)
      // Read-only: reads, never a write.
      expect(controls.flatMap((control) => control.writes)).toEqual([])
      const text = formatScan(report)
      expect(text).toContain("2 Modbus units found on 4 addresses")
      expect(text).toContain("10.0.0.11:502")
      expect(text).toContain("--unit-ids 1-247")
      expect(text).toContain("next: ot-gateway discover modbus 10.0.0.10-13 --rate 200 --points-list modbus.csv")
    }).pipe(Effect.scoped)
  )

  it.effect("finds the meters behind a gateway on the unit ids named", () =>
    Effect.gen(function* () {
      const { network } = yield* site
      const report = yield* scanned(network, request("10.0.0.11", { unitIds: Result.getOrThrow(parseUnitIds("1-10")) }))
      expect(foundUnits(report).map((unit) => [unit.unitId, unit.value])).toEqual([
        [2, 2],
        [7, 7]
      ])
      expect(report.hosts[0]?.gateway).toBe(true)
      expect(scanJson(report).devices.map((device) => device.row)).toEqual([
        {
          device: "Modbus 10.0.0.11 unit 2",
          point: "Holding register 0",
          host: "10.0.0.11",
          port: "502",
          unit_id: "2",
          register: "0",
          table: "holding",
          type: "uint16"
        },
        expect.objectContaining({ device: "Modbus 10.0.0.11 unit 7", unit_id: "7" })
      ])
    }).pipe(Effect.scoped)
  )

  it.effect("keeps every unit of a device that answers alike on each, and says so", () =>
    Effect.gen(function* () {
      const { network } = yield* site
      const report = yield* scanned(network, request("10.0.0.10", { unitIds: [1, 2] }))
      expect(foundUnits(report).map((unit) => unit.unitId)).toEqual([1, 2])
      expect(report.hosts[0]?.anyUnitId).toBe(true)
      expect(formatScan(report)).toContain("every unit id asked answered alike")
    }).pipe(Effect.scoped)
  )

  it.effect("keeps the units found on a device that answers every unit id as its own", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const bank = holdingUnit(5)
      const server = yield* network.listen("10.0.0.50", 502)
      yield* server
        .run((socket) =>
          Effect.gen(function* () {
            const writer = yield* socket.writer
            const { pull } = yield* socket.reader
            let buffer: Uint8Array = new Uint8Array(0)
            while (true) {
              buffer = appendChunks(buffer, yield* pull)
              let split = takeFrame(buffer)
              while (split._tag === "Frame") {
                buffer = split.rest
                const decoded = yield* decodeRequest(split.frame)
                if (decoded._tag === "Read") yield* writer.write(answerRead(bank, { ...decoded.request, unitId: 1 }))
                split = takeFrame(buffer)
              }
            }
          }).pipe(Effect.scoped, Effect.ignore)
        )
        .pipe(Effect.forkScoped)
      const report = yield* scanned(network, request("10.0.0.50", { unitIds: [1, 2, 3] }))
      expect(report.notModbus).toEqual([])
      expect(foundUnits(report).map((unit) => unit.unitId)).toEqual([1])
      expect(report.hosts[0]?.silent).toEqual([2, 3])
    }).pipe(Effect.scoped)
  )

  it.effect("names a device that takes the connection and closes it, as one polled elsewhere does", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const control = yield* serve(network, "10.0.0.60", holdingUnit(1))
      control.maxConnections = 0
      const report = yield* scanned(network, request("10.0.0.60"))
      expect(report.hosts).toMatchObject([{ host: "10.0.0.60", dropped: true, units: [] }])
      const failure = nothingFound(report)
      expect(failure.message).toContain("1 address took a connection")
      expect(failure.hint).toContain("one connection at a time")
    }).pipe(Effect.scoped)
  )

  it.effect("tries 255 and 0 when unit 1 is silent, and names a port that is silent or not Modbus", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const quiet = yield* serve(network, "10.0.0.20", holdingUnit(1))
      quiet.silentUnits.add(1)
      const silent = yield* serve(network, "10.0.0.21", holdingUnit(1))
      silent.silent = true
      // Not Modbus: whatever it is answers with bytes that are no Modbus TCP frame.
      const other = yield* network.listen("10.0.0.22", 502)
      yield* other
        .run((socket) =>
          Effect.gen(function* () {
            const writer = yield* socket.writer
            const { pull } = yield* socket.reader
            while (true) {
              yield* pull
              yield* writer.write(new TextEncoder().encode("HTTP/1.1 400 Bad Request\r\n\r\n"))
            }
          }).pipe(Effect.scoped, Effect.ignore)
        )
        .pipe(Effect.forkScoped)
      const report = yield* scanned(network, request("10.0.0.20-22"))
      expect(foundUnits(report)).toEqual([
        { host: "10.0.0.20", port: 502, unitId: 255, table: "holding", value: 1, name: "Modbus 10.0.0.20 unit 255" }
      ])
      expect(report.hosts.find((host) => host.host === "10.0.0.21")).toMatchObject({ units: [], silent: [1, 255, 0] })
      expect(report.notModbus.map((each) => each.host)).toEqual(["10.0.0.22"])
      expect(formatScan(report)).toContain("not as Modbus TCP")
    }).pipe(Effect.scoped)
  )

  it.effect("ends at the connect timeout on an address that drops what is sent to it", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* serve(network, "10.0.0.30", holdingUnit(1))
      network.partition("10.0.0.30", true)
      const report = yield* scanned(network, request("10.0.0.30-31"), "500 millis")
      expect(report.hosts).toEqual([])
      const failure = nothingFound(report)
      expect(failure.code).toBe("none-found")
      expect(failure.message).toContain("nothing took a connection on port 502")
    }).pipe(Effect.scoped)
  )

  it.effect("asks at most `rate` requests a second", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const control = yield* serve(network, "10.0.0.40", holdingUnit(1))
      const scan = request("10.0.0.40", { unitIds: [1, 2, 3, 4, 5, 6], rate: 2 })
      const fiber = yield* scanModbus(scan, { network: network.host("10.0.0.1") }).pipe(Effect.forkChild)
      yield* TestClock.adjust("1100 millis")
      expect(control.requests).toBeLessThanOrEqual(2)
      yield* TestClock.adjust("11 seconds")
      const report = yield* Fiber.join(fiber)
      // Each unit's holding register 0, then once what the one device behind all six says it is.
      expect(control.requests).toBe(7)
      expect(report.rate).toBe(2)
    }).pipe(Effect.scoped)
  )
})

describe("the draft points list", () => {
  it.effect("is a list import reads, and appending it again adds nothing", () =>
    Effect.gen(function* () {
      const { network } = yield* site
      const report = yield* scanned(network, request("10.0.0.10-12"))
      const devices = yield* devicesFromPointsList(modbusDraftPointsList(foundUnits(report)))
      expect(devices.map((device) => [device.id, device.points.map((point) => point.id)])).toEqual([
        ["modbus-10-0-0-10-unit-1", ["holding-register-0"]],
        ["modbus-10-0-0-12-unit-1", ["input-register-0"]]
      ])
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/modbus.csv`
      const first = yield* scanToPointsList(report, path, { noConfig: true })
      expect(first.written).toMatchObject({ added: 2, appended: false, next: `ot-gateway init . --points ${path}` })
      const refused = yield* Effect.flip(scanToPointsList(report, path))
      expect(refused).toMatchObject({ _tag: "ModbusDiscoverError", code: "points-list-exists" })
      const again = yield* scanToPointsList(report, path, { append: true })
      expect(again.written).toMatchObject({ added: 0, skipped: 2, appended: true })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("discover modbus on the command line", () => {
  it.effect("says what a range takes, as JSON with a code and a hint", () =>
    Effect.gen(function* () {
      yield* Effect.flip(runCli(["discover", "modbus", "192.168.1.0/16", "--json"]))
      const printed = JSON.parse((yield* TestConsole.logLines).join("\n"))
      expect(printed).toMatchObject({ ok: false, code: "usage", range: "192.168.1.0/16" })
      expect(printed.error).toContain("more than 1024")
      expect(printed.hint).toContain("192.168.1.0/24")
    }).pipe(Effect.provide([NodeServices.layer, TestConsole.layer]))
  )

  it.effect("refuses --append without --points-list and a unit id past 255", () =>
    Effect.gen(function* () {
      const append = yield* Effect.flip(runCli(["discover", "modbus", "10.0.0.1", "--append"]))
      expect(append.message).toContain("--append")
      const ids = yield* Effect.flip(runCli(["discover", "modbus", "10.0.0.1", "--unit-ids", "300"]))
      expect(ids.message).toContain("unit ids are 0 to 255")
    }).pipe(Effect.provide([NodeServices.layer, TestConsole.layer]))
  )
})

describe("init's Modbus scan", () => {
  it("suggests the /24 of this machine's first LAN", () => {
    expect(suggestedModbusRange([{ address: "10.20.3.17" }])).toBe("10.20.3.0/24")
    expect(suggestedModbusRange([])).toBe("192.168.1.0/24")
  })
})

/**
 * A device that answers holding register 0 on every unit id, and Read Device Identification as `identity` says: an
 * answer with these objects, or none. It counts the identification requests it gets.
 */
const rawDevice = (network: MemoryNetwork, ip: string, identity: ReadonlyArray<readonly [number, string]> | "silent") =>
  Effect.gen(function* () {
    const asked = { identification: 0 }
    const server = yield* network.listen(ip, 502)
    yield* server
      .run((socket) =>
        Effect.gen(function* () {
          const writer = yield* socket.writer
          const { pull } = yield* socket.reader
          let buffer: Uint8Array = new Uint8Array(0)
          while (true) {
            buffer = appendChunks(buffer, yield* pull)
            let split = takeFrame(buffer)
            while (split._tag === "Frame") {
              buffer = split.rest
              const decoded = yield* decodeRequest(split.frame)
              if (decoded._tag === "Read" && decoded.request.functionCode === FunctionCode.ReadHoldingRegisters) {
                yield* writer.write(encodeRegisterResponse(decoded.request, [7]))
              } else if (decoded._tag === "DeviceId") {
                asked.identification++
                if (identity !== "silent") {
                  yield* writer.write(
                    encodeDeviceIdResponse(decoded.transactionId, decoded.unitId, decoded.readDeviceIdCode, identity)
                  )
                }
              }
              split = takeFrame(buffer)
            }
          }
        }).pipe(Effect.scoped, Effect.ignore)
      )
      .pipe(Effect.forkScoped)
    return asked
  })

/** A unit with holding register 0 that says it is `vendor` `product`. */
const identifiedUnit = (vendor: string, product: string) => ({
  ...holdingUnit(3),
  identification: [
    [DeviceIdObject.VendorName, vendor],
    [DeviceIdObject.ProductCode, product]
  ] as const
})

/** A library of one: the demo room's profile, as profiles/ holds it. */
const library = resolveProfile("ot-gateway-demo-room", { relativeTo: "." }).pipe(
  Effect.map((profile) => [profile]),
  Effect.provide(NodeServices.layer)
)

/** A site's own register map, as an integrator's table gives it: no identification, never recognized. */
const siteProfile: Profile = {
  format: "ot-gateway device profile",
  version: 1,
  id: "bms-controller",
  vendor: "Site",
  model: "BMS controller",
  protocol: "modbus-tcp",
  source: { document: "Integrator's register table" },
  verified: false,
  points: [
    {
      name: "Supply temperature",
      register: 10,
      table: "holding",
      type: "int16",
      scale: 0.1,
      unit: "°C",
      publish: "aggregate"
    },
    { name: "Pump running", register: 3, table: "coil", type: "bool", publish: "change" }
  ]
}

describe("units recognized by a profile", () => {
  it.effect(
    "recognizes the demo room by what it says it is, and drafts its profile's points as simulate modbus lists them",
    () =>
      Effect.gen(function* () {
        const network = makeMemoryNetwork()
        const controls = [
          yield* serve(network, "10.0.0.20", makeModbusRoomBank()),
          yield* serve(network, "10.0.0.21", holdingUnit(42))
        ]
        const report = yield* scanned(network, request("10.0.0.20-21", { profiles: yield* library }))
        const [room, other] = foundUnits(report)
        expect(room?.identity).toEqual({ vendorName: "ot-gateway", productCode: "demo-room", revision: "1" })
        expect(room?.profile).toMatchObject({ recognized: true, profile: { id: "ot-gateway-demo-room" } })
        expect(room?.name).toBe("Demo room Modbus")
        expect(other?.profile).toBeUndefined()
        expect(controls.flatMap((control) => control.writes)).toEqual([])
        const text = formatScan(report)
        expect(text).toContain(
          "unit 1    recognized as ot-gateway Demo room Modbus (ot-gateway-demo-room), 5 points drafted"
        )
        expect(text).toContain("--save all saves the unit with a profile into the config")
        expect(text).toContain("The others need a register map: --profile <id>")
        expect(text).toContain("next: ot-gateway discover modbus 10.0.0.20-21 --rate 200 --save all")
        const devices = yield* devicesFromPointsList(modbusDraftPointsList(foundUnits(report)))
        expect(devices.map((device) => [device.id, device.points.length])).toEqual([
          ["demo-room-modbus", 5],
          ["modbus-10-0-0-21-unit-1", 1]
        ])
        // The same device, points and publishing as simulate modbus --points-list gives.
        const [listed] = yield* devicesFromPointsList(modbusRoomPointsList("10.0.0.20", 502, 1))
        expect(devices[0]).toEqual(listed)
        // The JSON names the profile; row is null, so a reader of row alone takes no one-point room.
        const [first, second] = scanJson(report).devices
        expect(first).toMatchObject({
          id: "demo-room-modbus",
          profile: "ot-gateway-demo-room",
          recognized: true,
          name: "Demo room Modbus"
        })
        expect(first?.row).toBeNull()
        expect(first?.rows).toHaveLength(5)
        expect(second).toMatchObject({ id: "modbus-10-0-0-21-unit-1", profile: null, identity: null })
        expect(scanJson(report).nextTool).toContain("discover_save with protocol modbus")
      }).pipe(Effect.scoped)
  )

  it.effect(
    "names every device of one model by its address and unit id when it finds several, whatever the order",
    () =>
      Effect.gen(function* () {
        const network = makeMemoryNetwork()
        yield* serve(network, "10.0.0.20", makeModbusRoomBank())
        yield* serve(network, "10.0.0.20", makeModbusRoomBank(), 1502)
        yield* serve(network, "10.0.0.22", makeModbusRoomBank())
        const profiles = yield* library
        const names = (range: string) =>
          scanned(network, request(range, { profiles })).pipe(
            Effect.map((report) => foundUnits(report).map((unit) => unit.name))
          )
        const expected = [
          "Demo room Modbus 10.0.0.20 unit 1",
          "Demo room Modbus 10.0.0.20:1502 unit 1",
          "Demo room Modbus 10.0.0.22 unit 1"
        ]
        expect(yield* names("10.0.0.20,10.0.0.20:1502,10.0.0.22")).toEqual(expected)
        expect(yield* names("10.0.0.22,10.0.0.20:1502,10.0.0.20")).toEqual(expected.toReversed())
      }).pipe(Effect.scoped)
  )

  it.effect(
    "recognizes only an exact vendor and product, letter case aside, and keeps what an unknown model says",
    () =>
      Effect.gen(function* () {
        const network = makeMemoryNetwork()
        yield* serve(network, "10.0.0.30", identifiedUnit("OT-Gateway ", "DEMO-ROOM"))
        yield* serve(network, "10.0.0.31", identifiedUnit("ot-gateway", "demo-room-2"))
        yield* serve(network, "10.0.0.32", holdingUnit(1))
        const report = yield* scanned(network, request("10.0.0.30-32", { profiles: yield* library }))
        expect(foundUnits(report).map((unit) => [unit.host, unit.profile?.profile.id])).toEqual([
          ["10.0.0.30", "ot-gateway-demo-room"],
          ["10.0.0.31", undefined],
          ["10.0.0.32", undefined]
        ])
        expect(formatScan(report)).toContain("says it is ot-gateway demo-room-2, which no library profile names")
      }).pipe(Effect.scoped)
  )

  it.effect("gives --profile to every unit the library does not recognize, and drafts a site's map as it is", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* serve(network, "10.0.0.40", makeModbusRoomBank())
      yield* serve(network, "10.0.0.41", holdingUnit(5))
      const report = yield* scanned(
        network,
        request("10.0.0.40-41", { profiles: yield* library, profile: siteProfile })
      )
      const [room, controller] = foundUnits(report)
      expect(room?.profile).toMatchObject({ recognized: true, profile: { id: "ot-gateway-demo-room" } })
      expect(controller?.profile).toMatchObject({ recognized: false, profile: { id: "bms-controller" } })
      expect(controller?.name).toBe("BMS controller")
      expect(formatScan(report)).toContain("--profile: Site BMS controller (bms-controller), 2 points drafted")
      // The command to run next keeps --profile, so it saves what the scan showed.
      const withName = yield* scanned(
        network,
        request("10.0.0.41", { profiles: yield* library, profile: siteProfile, profileName: "./bms.json" })
      )
      expect(scanNext(withName)).toBe("ot-gateway discover modbus 10.0.0.41 --rate 200 --profile ./bms.json --save all")
      const [, device] = yield* devicesFromPointsList(modbusDraftPointsList(foundUnits(report)))
      expect(device).toMatchObject({ id: "bms-controller", host: "10.0.0.41" })
      expect(device?.points).toEqual([
        expect.objectContaining({
          id: "supply-temperature",
          address: 10,
          table: "holding",
          dataType: "int16",
          scaling: { factor: 0.1 }
        }),
        expect.objectContaining({ id: "pump-running", address: 3, table: "coil", dataType: "bool" })
      ])
      expect(JSON.stringify(device?.points)).not.toContain('writable":true')
    }).pipe(Effect.scoped)
  )

  it.effect("is asked of units named by their ids after the last unit id, and recognizes each", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      // A Modbus gateway with the demo room at unit 7, a meter that says nothing of itself at 3, nothing at 5.
      yield* serveModbus(
        yield* network.listen("10.0.0.75", 502),
        new Map([
          [3, holdingUnit(3)],
          [7, makeModbusRoomBank()]
        ]),
        makeSimulatorControl()
      ).pipe(Effect.forkScoped)
      const report = yield* scanned(network, request("10.0.0.75", { unitIds: [3, 5, 7], profiles: yield* library }))
      expect(
        foundUnits(report).map((unit) => [unit.unitId, unit.identity?.productCode, unit.profile?.profile.id])
      ).toEqual([
        [3, undefined, undefined],
        [7, "demo-room", "ot-gateway-demo-room"]
      ])
      expect(report.hosts[0]?.timedOut).toBe(false)
      // One device that answers every unit id is asked once, and every unit kept says what it said.
      const asked = yield* rawDevice(network, "10.0.0.76", [
        [DeviceIdObject.VendorName, "ot-gateway"],
        [DeviceIdObject.ProductCode, "demo-room"]
      ])
      const alike = yield* scanned(network, request("10.0.0.76", { unitIds: [1, 2, 3] }))
      expect(asked.identification).toBe(1)
      expect(alike.hosts[0]?.anyUnitId).toBe(true)
      expect(foundUnits(alike).map((unit) => unit.identity?.productCode)).toEqual([
        "demo-room",
        "demo-room",
        "demo-room"
      ])
    }).pipe(Effect.scoped)
  )

  it.effect(
    "stops asking at the first unit that gives no answer, and never asks behind a gateway unasked: all 30 meters still found",
    () =>
      Effect.gen(function* () {
        const network = makeMemoryNetwork()
        // Every unit answers its holding register and never the identification, as meters on a serial bus may not.
        const asked = yield* rawDevice(network, "10.0.0.70", "silent")
        const report = yield* scanned(
          network,
          request("10.0.0.70", { unitIds: Result.getOrThrow(parseUnitIds("1-30")) })
        )
        expect(foundUnits(report).map((unit) => unit.unitId)).toEqual(
          Array.from({ length: 30 }, (_, index) => index + 1)
        )
        expect(asked.identification).toBe(1)
        expect(report.hosts[0]?.timedOut).toBe(false)
        // A Modbus gateway that answers unit 1 with 0B is not asked either.
        const gateway = makeSimulatorControl()
        yield* serveModbus(yield* network.listen("10.0.0.71", 502), new Map([[2, makeModbusRoomBank()]]), gateway).pipe(
          Effect.forkScoped
        )
        const behind = yield* scanned(network, request("10.0.0.71"))
        expect(behind.hosts[0]).toMatchObject({ gateway: true, units: [] })
      }).pipe(Effect.scoped)
  )

  it.effect("keeps a unit found when the address runs out of time during the identification", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const asked = yield* rawDevice(network, "10.0.0.80", "silent")
      const fiber = yield* scanModbus(request("10.0.0.80"), {
        network: network.host("10.0.0.1"),
        requestTimeout: "5 seconds",
        hostTimeout: "1 second"
      }).pipe(Effect.forkChild)
      yield* TestClock.adjust("2 seconds")
      const report = yield* Fiber.join(fiber)
      expect(asked.identification).toBe(1)
      expect(report.hosts[0]).toMatchObject({ timedOut: true })
      expect(foundUnits(report)).toEqual([
        { host: "10.0.0.80", port: 502, unitId: 1, table: "holding", value: 7, name: "Modbus 10.0.0.80 unit 1" }
      ])
    }).pipe(Effect.scoped)
  )

  it.effect("says nothing of a unit that answers the identification without a vendor or product, and goes on", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* rawDevice(network, "10.0.0.40", [[DeviceIdObject.VendorName, "Acme"]])
      yield* rawDevice(network, "10.0.0.41", [
        [DeviceIdObject.VendorName, " "],
        [DeviceIdObject.ProductCode, "X"]
      ])
      yield* rawDevice(network, "10.0.0.42", "silent")
      yield* serve(network, "10.0.0.43", makeModbusRoomBank())
      const report = yield* scanned(network, request("10.0.0.40-43", { profiles: yield* library }))
      expect(
        foundUnits(report).map((unit) => [unit.host, unit.identity?.productCode, unit.profile?.profile.id])
      ).toEqual([
        ["10.0.0.40", undefined, undefined],
        ["10.0.0.41", undefined, undefined],
        ["10.0.0.42", undefined, undefined],
        ["10.0.0.43", "demo-room", "ot-gateway-demo-room"]
      ])
      expect(report.hosts.map((host) => host.timedOut)).toEqual([false, false, false, false])
    }).pipe(Effect.scoped)
  )
})
