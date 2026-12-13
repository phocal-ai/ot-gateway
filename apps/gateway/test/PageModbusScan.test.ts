/**
 * The Modbus scan from the status page: the units that answer on a range, each with the device a save would add (the
 * demo room by its library profile, a meter as a placeholder), a unit the config reads already named, the bounds a
 * page's scan keeps, one scan at a time, and no write to any device.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { MAX_SCAN_ADDRESSES } from "@ot-gateway/api"
import { makeMemoryNetwork, type MemoryNetwork, parseConfig } from "@ot-gateway/core"
import { makeRegisterBank, makeSimulatorControl, serveModbus, type SimulatedUnits } from "@ot-gateway/modbus"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { lanInterfaces } from "../src/Networks.ts"
import { freeIds, makePageModbusScan, pageDefaultRange } from "../src/PageModbusScan.ts"
import { resolveProfile } from "../src/Profile.ts"
import { makeTestGate } from "../src/SetupTools.ts"
import { makeModbusRoomBank } from "../src/SimulateModbus.ts"

const serve = (network: MemoryNetwork, ip: string, units: SimulatedUnits) =>
  Effect.gen(function* () {
    const control = makeSimulatorControl()
    yield* serveModbus(yield* network.listen(ip, 502), units, control).pipe(Effect.forkScoped)
    return control
  })

const meter = () => {
  const bank = makeRegisterBank()
  bank.holding.set(0, 42)
  return bank
}

const configText = (devices: ReadonlyArray<unknown> = []) =>
  JSON.stringify({ site: "home", building: "main", mqtt: { url: "mqtt://localhost:1883" }, devices })

/** A demo room on .20 and a meter on .21, and the page's scan on that network. */
const setup = (devices: ReadonlyArray<unknown> = []) =>
  Effect.gen(function* () {
    const network = makeMemoryNetwork()
    const controls = [
      yield* serve(network, "10.0.0.20", makeModbusRoomBank()),
      yield* serve(network, "10.0.0.21", meter())
    ]
    const config = yield* parseConfig(configText(devices))
    const profile = yield* resolveProfile("ot-gateway-demo-room", { relativeTo: "." }).pipe(
      Effect.provide(NodeServices.layer)
    )
    const { discoverModbus } = makePageModbusScan({
      gate: yield* makeTestGate(),
      running: () => config,
      network: network.host("10.0.0.1"),
      profiles: Effect.succeed([profile])
    })
    return { discoverModbus, controls, config }
  })

/** `effect` under the test clock, which is advanced until it is done. */
const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect)
    for (let step = 0; step < 600 && fiber.pollUnsafe() === undefined; step++) yield* TestClock.adjust("100 millis")
    return yield* Fiber.join(fiber)
  })

describe("the status page's Modbus scan", () => {
  it.effect("lists the units that answer, each with the device to add, and writes to none", () =>
    Effect.gen(function* () {
      const { discoverModbus, controls } = yield* setup()
      const found = yield* run(discoverModbus("10.0.0.18-23", undefined))
      expect(found.asked).toBe("10.0.0.18-23")
      expect(found.addresses).toBe(6)
      expect(found.nothing).toBeUndefined()
      expect(found.units.map((unit) => [unit.host, unit.unitId, unit.known, unit.points, unit.profile])).toEqual([
        ["10.0.0.20", 1, true, 5, "ot-gateway-demo-room"],
        ["10.0.0.21", 1, false, 1, undefined]
      ])
      const [room, placeholder] = found.units
      // The draft is a config entry the gateway reads as it is, with nothing writable in it.
      const config = yield* parseConfig(configText([room?.device, placeholder?.device]))
      expect(config.devices.map((device) => device.id)).toEqual(["demo-room-modbus", "modbus-10-0-0-21-unit-1"])
      expect(JSON.stringify(found)).not.toContain("writable")
      expect(placeholder?.value).toBe(42)
      expect(controls.every((control) => control.writes.length === 0)).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect("does not ask an address the gateway reads already, and says so", () =>
    Effect.gen(function* () {
      const { discoverModbus, controls } = yield* setup([
        {
          id: "demo-room-modbus",
          protocol: "modbus-tcp",
          host: "10.0.0.21",
          points: [{ id: "p", name: "P", table: "holding", address: 0, dataType: "uint16" }]
        }
      ])
      const found = yield* run(discoverModbus("10.0.0.20-21", undefined))
      // The room's draft gets an id the config does not have.
      expect(found.units.map((unit) => [unit.host, unit.device?.["id"]])).toEqual([["10.0.0.20", "demo-room-modbus-2"]])
      expect(found.addresses).toBe(1)
      expect(found.notes).toEqual([
        "10.0.0.21:502 was not asked: this gateway reads it already (demo-room-modbus), and a second connection could disturb that. Add another unit behind it with Add Modbus device."
      ])
      expect(controls[1]?.accepted).toBe(0)
      const only = yield* run(discoverModbus("10.0.0.21", undefined))
      expect(only.nothing).toBe("Nothing was asked on 10.0.0.21: this gateway reads every address of it already.")
    }).pipe(Effect.scoped)
  )

  it.effect("names an address that takes the connection but answers on no unit id", () =>
    Effect.gen(function* () {
      const { discoverModbus, controls } = yield* setup()
      const [, quiet] = controls
      if (quiet !== undefined) quiet.silent = true
      const found = yield* run(discoverModbus("10.0.0.20-21", undefined))
      expect(found.units.map((unit) => unit.host)).toEqual(["10.0.0.20"])
      expect(found.notes).toEqual([
        "10.0.0.21:502 took the connection, but no unit answered (asked: 1, 255, 0). If it is a Modbus gateway, its devices answer on their own unit ids. Scan 10.0.0.21:502 alone with the unit ids to ask, e.g. 1-16."
      ])
    }).pipe(Effect.scoped)
  )

  it("gives each draft an id neither the config nor an earlier draft has", () => {
    const freeId = freeIds(["meter"])
    expect([freeId("meter"), freeId("meter-2"), freeId("room"), freeId("room")]).toEqual([
      "meter-2",
      "meter-2-2",
      "room",
      "room-2"
    ])
  })

  it.effect("says what to check when nothing answers", () =>
    Effect.gen(function* () {
      const { discoverModbus } = yield* setup()
      const found = yield* run(discoverModbus("10.0.0.30-31", "1,2"))
      expect(found.units).toEqual([])
      expect(found.nothing).toContain("No Modbus TCP device answered on 10.0.0.30-31 (port 502)")
    }).pipe(Effect.scoped)
  )

  it.effect("refuses a range it cannot read, one larger than a page's scan, too many unit ids, and no network", () =>
    Effect.gen(function* () {
      const { discoverModbus } = yield* setup()
      const refused = (range: string | undefined, unitIds?: string) =>
        discoverModbus(range, unitIds).pipe(
          Effect.flip,
          Effect.map((error) => `${error._tag}: ${error.message}`)
        )
      expect(yield* refused("10.0.0.999")).toContain("TestInvalid: 10.0.0.999 is not an address")
      expect(yield* refused("10.0.0.0/23")).toContain(
        `TestInvalid: 510 addresses, more than the ${MAX_SCAN_ADDRESSES} a scan from the page asks`
      )
      expect(yield* refused("10.0.0.20", "1-247")).toContain("at most 16 unit ids on an address")
      expect(yield* refused("10.0.0.0/26", "1-16")).toContain("512 address and unit id pairs in all")
      expect(yield* refused("10.0.0.20", "300")).toContain("unit ids are 0 to 255, as 1, 1,2,5 or 1-16")
      // A simulated network has no interfaces of this machine: the range must be given.
      expect(yield* refused(undefined)).toContain("Give a range")
    }).pipe(Effect.scoped)
  )

  it.effect("runs one scan at a time", () =>
    Effect.gen(function* () {
      const { discoverModbus } = yield* setup()
      const first = yield* Effect.forkChild(discoverModbus("10.0.0.20-21", undefined))
      yield* TestClock.adjust("10 millis")
      const second = yield* discoverModbus("10.0.0.20", undefined).pipe(Effect.flip)
      expect(second._tag).toBe("TestBusy")
      for (let step = 0; step < 600 && first.pollUnsafe() === undefined; step++) yield* TestClock.adjust("100 millis")
      expect((yield* Fiber.join(first)).units.length).toBe(2)
    }).pipe(Effect.scoped)
  )

  it("asks this machine's first network by its /24 when no range is given", () => {
    const lans = lanInterfaces({
      eth0: [
        {
          address: "192.168.4.17",
          netmask: "255.255.252.0",
          family: "IPv4",
          mac: "",
          internal: false,
          cidr: "192.168.4.17/22"
        }
      ],
      wlan0: [
        { address: "10.1.2.3", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "10.1.2.3/24" }
      ]
    })
    expect(pageDefaultRange(lans)).toBe("192.168.4.0/24")
    expect(pageDefaultRange([])).toBeUndefined()
    // A network smaller than a /24 is asked as it is, never its neighbours.
    const small = lanInterfaces({
      eth0: [
        {
          address: "192.168.1.130",
          netmask: "255.255.255.128",
          family: "IPv4",
          mac: "",
          internal: false,
          cidr: "192.168.1.130/25"
        }
      ]
    })
    expect(pageDefaultRange(small)).toBe("192.168.1.128/25")
  })
})
