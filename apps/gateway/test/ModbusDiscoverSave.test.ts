/**
 * `discover modbus --save`: the scan's units drafted as devices, `all` taking the units with a profile (the demo room,
 * recognized by its library profile), a placeholder only by its id, a unit the config reads already left alone, and
 * the range a scan without one asks.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, type MemoryNetwork, parseConfig } from "@ot-gateway/core"
import { makeRegisterBank, makeSimulatorControl, serveModbus, type SimulatedUnits } from "@ot-gateway/modbus"
import { Effect, Fiber, Result } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { runCli } from "../src/Cli.ts"
import { mergeDevices } from "../src/DiscoverSave.ts"
import { type ModbusScanRequest, parseRange, scanModbus } from "../src/ModbusDiscover.ts"
import { defaultModbusRange, draftOverview, modbusDrafts, selectModbusDrafts } from "../src/ModbusDiscoverSave.ts"
import { resolveProfile } from "../src/Profile.ts"
import { makeModbusRoomBank } from "../src/SimulateModbus.ts"

const serve = (network: MemoryNetwork, ip: string, units: SimulatedUnits, port = 502) =>
  Effect.gen(function* () {
    const control = makeSimulatorControl()
    yield* serveModbus(yield* network.listen(ip, port), units, control).pipe(Effect.forkScoped)
    return control
  })

const holdingUnit = (value: number) => {
  const bank = makeRegisterBank()
  bank.holding.set(0, value)
  return bank
}

/** The scan of `range` under the test clock, which it advances until the scan is done. */
const scanned = (network: MemoryNetwork, range: string) =>
  Effect.gen(function* () {
    const profiles = [
      yield* resolveProfile("ot-gateway-demo-room", { relativeTo: "." }).pipe(Effect.provide(NodeServices.layer))
    ]
    const request: ModbusScanRequest = { range, targets: Result.getOrThrow(parseRange(range)), rate: 200, profiles }
    const fiber = yield* scanModbus(request, { network: network.host("10.0.0.1"), connectTimeout: "1 second" }).pipe(
      Effect.forkChild
    )
    for (let step = 0; step < 600 && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("100 millis")
    return yield* Fiber.join(fiber)
  })

const configText = (devices: ReadonlyArray<unknown> = []) =>
  JSON.stringify({ site: "home", building: "main", mqtt: { url: "mqtt://localhost:1883" }, devices })

/** A demo room on .20 and a meter with holding register 0 on .21. */
const roomAndMeter = Effect.gen(function* () {
  const network = makeMemoryNetwork()
  const controls = [
    yield* serve(network, "10.0.0.20", makeModbusRoomBank()),
    yield* serve(network, "10.0.0.21", holdingUnit(42))
  ]
  return { report: yield* scanned(network, "10.0.0.20-21"), controls }
})

describe("discover modbus --save", () => {
  it.effect("saves the demo room with all, leaves the placeholder out and names it, and writes to no device", () =>
    Effect.gen(function* () {
      const { report, controls } = yield* roomAndMeter
      const config = yield* parseConfig(configText())
      const drafts = yield* modbusDrafts(report, config)
      expect(drafts.map((draft) => [draft.device.id, draft.known, draft.device.points.length])).toEqual([
        ["demo-room-modbus", true, 5],
        ["modbus-10-0-0-21-unit-1", false, 1]
      ])
      const all = Result.getOrThrow(selectModbusDrafts(drafts, "all"))
      expect(all.picked.map((draft) => draft.device.id)).toEqual(["demo-room-modbus"])
      expect(all.leftOut.map((draft) => draft.device.id)).toEqual(["modbus-10-0-0-21-unit-1"])
      expect(all.unchanged).toEqual([])
      // The merge is the one BACnet's save uses, and the result is a config the gateway reads.
      const merged = mergeDevices(
        JSON.parse(configText()),
        all.picked.map((draft) => draft.device)
      )
      expect(merged.added).toEqual(["demo-room-modbus"])
      const saved = yield* parseConfig(merged.text)
      expect(saved.devices[0]).toMatchObject({ id: "demo-room-modbus", protocol: "modbus-tcp", host: "10.0.0.20" })
      expect(saved.devices[0]?.points.filter((point) => point.writable)).toEqual([])
      expect(controls.flatMap((control) => control.writes)).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect("saves with all one device of an address whose unit ids all answer alike, and the others by id", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      // One device that ignores the unit id, asked on three, with its register map named (--profile).
      yield* serve(network, "10.0.0.30", holdingUnit(7))
      const profile = yield* resolveProfile("ot-gateway-demo-room", { relativeTo: "." }).pipe(
        Effect.provide(NodeServices.layer)
      )
      const request: ModbusScanRequest = {
        range: "10.0.0.30",
        targets: Result.getOrThrow(parseRange("10.0.0.30")),
        unitIds: [1, 2, 3],
        rate: 200,
        profile
      }
      const fiber = yield* scanModbus(request, { network: network.host("10.0.0.1") }).pipe(Effect.forkChild)
      for (let step = 0; step < 600 && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("100 millis")
      const report = yield* Fiber.join(fiber)
      expect(report.hosts[0]?.anyUnitId).toBe(true)
      const drafts = yield* modbusDrafts(report, yield* parseConfig(configText()))
      expect(drafts.map((draft) => [draft.unit.unitId, draft.known, draft.alike])).toEqual([
        [1, true, false],
        [2, true, true],
        [3, true, true]
      ])
      const all = Result.getOrThrow(selectModbusDrafts(drafts, "all"))
      expect(all.picked.map((draft) => draft.unit.unitId)).toEqual([1])
      expect(all.leftOut.map((draft) => draft.unit.unitId)).toEqual([2, 3])
      // Meters behind a gateway can read alike too: named by id, each is saved.
      const named = Result.getOrThrow(selectModbusDrafts(drafts, drafts.map((draft) => draft.device.id).join(",")))
      expect(named.picked.map((draft) => draft.unit.unitId)).toEqual([1, 2, 3])
    }).pipe(Effect.scoped)
  )

  it.effect("saves a placeholder only by its id, and fails on an id the scan did not find", () =>
    Effect.gen(function* () {
      const { report } = yield* roomAndMeter
      const drafts = yield* modbusDrafts(report, yield* parseConfig(configText()))
      const named = Result.getOrThrow(selectModbusDrafts(drafts, "modbus-10-0-0-21-unit-1"))
      expect(named.picked.map((draft) => draft.device.id)).toEqual(["modbus-10-0-0-21-unit-1"])
      // Tied to its address, the id takes no other device that gives the same name.
      const at = (address: string) => selectModbusDrafts(drafts, `demo-room-modbus@${address}:502/1`)
      expect(Result.getOrThrow(at("10.0.0.20")).picked).toHaveLength(1)
      expect(Result.isFailure(at("10.0.0.21"))).toBe(true)
      const typo = selectModbusDrafts(drafts, "demo-rom-modbus")
      expect(Result.isFailure(typo) && typo.failure).toContain(
        "no unit found as demo-rom-modbus; found: demo-room-modbus (10.0.0.20:502 unit 1), modbus-10-0-0-21-unit-1 (10.0.0.21:502 unit 1)"
      )
      expect(Result.isFailure(selectModbusDrafts(drafts, " , "))).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect("leaves a unit the config reads already as it is, whatever its id there, and saves again as a no-op", () =>
    Effect.gen(function* () {
      const { report } = yield* roomAndMeter
      const config = yield* parseConfig(
        configText([
          {
            id: "living-room",
            protocol: "modbus-tcp",
            host: "10.0.0.20",
            points: [{ id: "t", name: "T", address: 0, table: "input", dataType: "float32" }]
          }
        ])
      )
      const drafts = yield* modbusDrafts(report, config)
      const all = Result.getOrThrow(selectModbusDrafts(drafts, "all"))
      expect(all.picked).toEqual([])
      expect(all.unchanged).toEqual(["living-room"])
      expect(Result.getOrThrow(selectModbusDrafts(drafts, "living-room")).unchanged).toEqual(["living-room"])
      const [room] = drafts
      expect(room && draftOverview(room, false)).toMatchObject({ id: "living-room", inConfig: true, points: 5 })
      // The same address on another port is another device: saved next to it, under the next free id.
      const otherPort = yield* parseConfig(
        configText([
          {
            id: "demo-room-modbus",
            protocol: "modbus-tcp",
            host: "10.0.0.20",
            port: 1502,
            points: [{ id: "t", name: "T", address: 0, table: "input", dataType: "float32" }]
          }
        ])
      )
      const again = Result.getOrThrow(selectModbusDrafts(yield* modbusDrafts(report, otherPort), "all"))
      expect(again.picked.map((draft) => draft.device.id)).toEqual(["demo-room-modbus"])
      const merged = mergeDevices(
        JSON.parse(JSON.stringify({ devices: otherPort.devices })),
        again.picked.map((draft) => draft.device)
      )
      expect(merged).toMatchObject({ added: ["demo-room-modbus-2"], extended: [] })
    }).pipe(Effect.scoped)
  )
})

describe("the range a scan without one asks", () => {
  it("is each LAN of this machine, whole up to a /22 and its /24 when larger, never a direct cable", () => {
    expect(
      defaultModbusRange([
        { address: "192.168.0.42", prefix: 24, kind: "lan" },
        { address: "10.1.2.3", prefix: 16, kind: "lan" },
        { address: "172.16.4.9", prefix: 22, kind: "lan" },
        { address: "169.254.10.1", prefix: 16, kind: "link-local" },
        { address: "192.168.0.43", prefix: 24, kind: "lan" }
      ])
    ).toBe("192.168.0.0/24,10.1.2.0/24,172.16.4.0/24")
    // Whole up to a /22 when the networks together fit in one scan.
    expect(defaultModbusRange([{ address: "172.16.4.9", prefix: 22, kind: "lan" }])).toBe("172.16.4.0/22")
    // Past one scan's 1,024 addresses even as /24s: the first networks only.
    const many = Array.from({ length: 6 }, (_, index) => ({
      address: `10.0.${index}.5`,
      prefix: 24,
      kind: "lan" as const
    }))
    expect(defaultModbusRange(many)).toBe("10.0.0.0/24,10.0.1.0/24,10.0.2.0/24,10.0.3.0/24")
    expect(defaultModbusRange([{ address: "169.254.10.1", prefix: 16, kind: "link-local" }])).toBeUndefined()
    // What it gives is a range the scan takes.
    expect(Result.getOrThrow(parseRange("192.168.0.0/24,172.16.4.0/23")).length).toBe(254 + 510)
  })
})

describe("discover modbus --save on the command line", () => {
  it.effect("refuses --dry-run without --save, and --save with --points-list", () =>
    Effect.gen(function* () {
      const dryRun = yield* Effect.flip(runCli(["discover", "modbus", "10.0.0.1", "--dry-run"]))
      expect(dryRun.message).toContain("--dry-run goes with --save")
      const both = yield* Effect.flip(
        runCli(["discover", "modbus", "10.0.0.1", "--save", "all", "--points-list", "x.csv"])
      )
      expect(both.message).toContain("--save saves into the config")
    }).pipe(Effect.provide([NodeServices.layer, TestConsole.layer]))
  )
})
