/**
 * `ot-gateway simulate bacnet`: the room model on its own, what the device prints, and the device on an in-memory
 * network as a gateway on another host meets it: found by a broadcast, read, and a written setpoint that switches
 * the heating and moves the temperature.
 */
import { runHeatPump } from "../src/SimulateHeatPump.ts"
import { describe, expect, it } from "@effect/vitest"
import { makeBacnetDriverFromClient, makeBacnetNetwork, ObjectType } from "@ot-gateway/bacnet"
import { type BacnetDevice, makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Effect, Fiber } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { discover } from "../src/Discover.ts"
import {
  COLDEST,
  HEATING_POWER_KW,
  HYSTERESIS,
  makeRoomDevice,
  nextScheduledSetpoint,
  SETPOINT_PERIOD_MS,
  simulateBacnet,
  type SimulateOptions,
  START,
  START_ENERGY_KWH,
  START_SETPOINT,
  stepEnergy,
  startBanner,
  stepRoom,
  fewLines,
  takeWrites,
  WARMEST
} from "../src/Simulate.ts"

describe("stepRoom", () => {
  it("heats while the room is below the setpoint, and switches off above it, not at it", () => {
    const warming = stepRoom({ temperature: 19, heating: false }, 21, 1)
    expect(warming).toEqual({ temperature: 19.01, heating: true })
    // Inside the band the heating stays as it was: no flicker around the setpoint.
    expect(stepRoom({ temperature: 21.1, heating: true }, 21, 1).heating).toBe(true)
    expect(stepRoom({ temperature: 21.1, heating: false }, 21, 1).heating).toBe(false)
    expect(stepRoom({ temperature: 21 + HYSTERESIS + 0.1, heating: true }, 21, 1).heating).toBe(false)
  })

  it("cools with the heating off, and stays within its limits whatever the setpoint", () => {
    expect(stepRoom({ temperature: 22, heating: false }, 15, 10)).toEqual({ temperature: 21.95, heating: false })
    expect(stepRoom({ temperature: COLDEST, heating: false }, 5, 3600).temperature).toBe(COLDEST)
    expect(stepRoom({ temperature: WARMEST, heating: true }, 90, 3600).temperature).toBe(WARMEST)
  })
})

describe("the heating left alone", () => {
  it("switches on and off every few minutes around the setpoint, in steps of a second", () => {
    let state = { temperature: START_SETPOINT, heating: false }
    const switches: Array<number> = []
    for (let second = 1; second <= 1200; second++) {
      const next = stepRoom(state, START_SETPOINT, 1)
      if (next.heating !== state.heating) switches.push(second)
      state = next
    }
    const gaps = switches.slice(1).map((at, index) => at - (switches[index] ?? at))
    // Off for about 200 s (1 K at 0.005 K/s), on for about 100 s (1 K at 0.01 K/s).
    expect(gaps.filter((_, index) => index % 2 === 0).every((gap) => gap >= 95 && gap <= 105)).toBe(true)
    expect(gaps.filter((_, index) => index % 2 === 1).every((gap) => gap >= 195 && gap <= 205)).toBe(true)
  })
})

describe("stepEnergy", () => {
  it("counts the heating's power while it runs, and holds while it is off", () => {
    expect(stepEnergy(1250, true, 3600)).toBe(1252)
    expect(stepEnergy(1250, true, 1.8)).toBeCloseTo(1250.001, 9)
    expect(stepEnergy(1250, false, 3600)).toBe(1250)
  })
})

const options: SimulateOptions = { instance: 1001, listen: "0.0.0.0", port: 47_808 }
/** How discover drafts a measurement: its window or its value, once a minute. */
const aggregate = { mode: "aggregate", intervalMs: 60_000 }
const minute = { mode: "sample", intervalMs: 60_000 }
const lans = [{ name: "eth0", address: "192.168.1.20" }]

describe("nextScheduledSetpoint", () => {
  it("moves through 21, 22 and 20 °C in turn, and from a written setpoint back to the first", () => {
    expect(nextScheduledSetpoint(21)).toBe(22)
    expect(nextScheduledSetpoint(22)).toBe(20)
    expect(nextScheduledSetpoint(20)).toBe(21)
    expect(nextScheduledSetpoint(24)).toBe(21)
  })
})

describe("startBanner", () => {
  it("names the device, its five objects, this machine's address and the command that finds it", () => {
    const lines = startBanner(options, lans).join("\n")
    expect(lines).toContain('device 1001 "Demo room" on UDP 0.0.0.0:47808, 5 objects')
    expect(lines).toContain("analog-value 1   Temperature setpoint")
    expect(lines).toContain("This machine on its network:\n  192.168.1.20 (eth0)")
    expect(lines).toContain(
      "npx ot-gateway discover     (it asks every network; or discover --address 192.168.1.20 where"
    )
  })

  it("lists every network one per line, wired first, and names a link-local one a direct cable", () => {
    const kit = [
      { name: "eth0", address: "169.254.12.7", kind: "link-local" as const },
      { name: "wlan0", address: "192.168.4.2", kind: "lan" as const }
    ]
    const lines = startBanner(options, kit)
    expect(lines).toContain("This machine on its networks:")
    expect(lines).toContain("  169.254.12.7 (eth0, a direct cable: no DHCP)")
    expect(lines).toContain("  192.168.4.2 (wlan0)")
    expect(lines.indexOf("  169.254.12.7 (eth0, a direct cable: no DHCP)")).toBeLessThan(
      lines.indexOf("  192.168.4.2 (wlan0)")
    )
    expect(lines.join("\n")).toContain(
      "npx ot-gateway discover     (it asks every network; or discover --address 169.254.12.7"
    )
  })

  it("says a device on another port is found by its address only", () => {
    const lines = startBanner({ ...options, port: 47_810 }, lans).join("\n")
    expect(lines).toContain("npx ot-gateway discover --address 192.168.1.20:47810")
    expect(lines).toContain("a broadcast Who-Is goes to 47808 only")
  })

  it("does not offer a broadcast to a device that listens on one address, which gets none", () => {
    const one = startBanner({ ...options, listen: "192.168.1.20" }, lans).join("\n")
    expect(one).toContain("npx ot-gateway discover --address 192.168.1.20     (it listens on one address")
    expect(one).toContain("Find it from another machine")
    const loopback = startBanner({ ...options, listen: "127.0.0.1" }, lans).join("\n")
    expect(loopback).toContain("Find it from this machine")
    expect(loopback).toContain("discover --address 127.0.0.1 ")
  })
})

describe("startBanner of a ReadProperty-only device", () => {
  it("says it answers like an older device", () => {
    expect(startBanner({ ...options, readPropertyOnly: true }, lans).join("\n")).toContain(
      "It answers like an older device: ReadProperty and WriteProperty only"
    )
    expect(startBanner(options, lans).join("\n")).not.toContain("older device")
  })
})

describe("takeWrites", () => {
  it("is a line per write since the last call, with the object's name", () => {
    const device = makeRoomDevice(1001)
    device.writes.push({
      object: { objectType: ObjectType["analog-value"], instance: 1 },
      value: { type: "real", value: 24 },
      priority: 8
    })
    expect(takeWrites(device)).toEqual(["write: Temperature setpoint set to 24 °C (priority 8)"])
    expect(takeWrites(device)).toEqual([])
  })

  it("prints the first few of many, and how many more", () => {
    expect(fewLines(["a", "b"])).toEqual(["a", "b"])
    expect(fewLines(Array.from({ length: 12 }, (_, index) => `${index}`))).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "… and 7 more writes in the same moment"
    ])
  })

  it.effect("empties the heat pump's too", () =>
    Effect.gen(function* () {
      const device = makeRoomDevice(1001)
      const written = {
        object: { objectType: ObjectType["analog-value"], instance: 2 },
        value: { type: "real", value: 24 }
      } as const
      device.writes.push(written)
      expect(fewLines(["a"], 3)).toEqual(["a", "… and 3 more writes in the same moment"])
      yield* runHeatPump(device, () => takeWrites(device)).pipe(Effect.forkScoped)
      yield* TestClock.adjust("5 seconds")
      expect(device.writes).toEqual([])
    })
  )
})

const room: BacnetDevice = {
  protocol: "bacnet-ip",
  id: "demo-room",
  deviceInstance: 1001,
  address: "10.0.2.1",
  cov: false,
  pollIntervalMs: 5_000,
  points: [
    { id: "room-temperature", name: "Room temperature", writable: false, objectType: "analog-input", instance: 1 },
    { id: "setpoint", name: "Temperature setpoint", writable: true, objectType: "analog-value", instance: 1 },
    { id: "heating", name: "Heating", writable: false, objectType: "binary-input", instance: 1 },
    { id: "power", name: "Heating power", writable: false, objectType: "analog-input", instance: 2 },
    { id: "energy", name: "Heating energy", writable: false, objectType: "analog-input", instance: 3 }
  ].map((point) => ({ ...point, property: "present-value", priority: 8 }))
}

const gatewayConfig = parseConfig(JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://x" }, devices: [] }))

describe("simulateBacnet", () => {
  it.effect("is found by a broadcast from another host, with its five objects", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* simulateBacnet(options, network.host("10.0.2.1"), () => lans).pipe(Effect.forkScoped)
      yield* TestClock.adjust("1 second")
      const banner = (yield* TestConsole.logLines).map(String)
      expect(banner[0]).toContain("Simulated BACnet/IP device 1001")

      const running = yield* discover(yield* gatewayConfig, network.host("10.0.0.1")).pipe(Effect.forkChild)
      yield* TestClock.adjust("4 seconds")
      yield* Fiber.join(running)
      const draft: unknown = JSON.parse(String((yield* TestConsole.logLines).at(-1)))
      expect(draft).toMatchObject({
        devices: [
          {
            id: "demo-room",
            deviceInstance: 1001,
            address: "10.0.2.1",
            pollIntervalMs: 10_000,
            points: [
              // Measurements read every 10 s and sent once a minute; the setpoint and the heating's on and off by change
              // of value.
              {
                name: "Room temperature",
                unit: "unit:DEG_C",
                publish: aggregate,
                objectType: "analog-input",
                instance: 1
              },
              {
                name: "Temperature setpoint",
                unit: "unit:DEG_C",
                publish: { mode: "change" },
                objectType: "analog-value",
                instance: 1
              },
              { name: "Heating", publish: { mode: "change" }, objectType: "binary-input", instance: 1 },
              {
                name: "Heating power",
                unit: "unit:KiloW",
                publish: aggregate,
                objectType: "analog-input",
                instance: 2
              },
              {
                name: "Heating energy",
                unit: "unit:KiloW-HR",
                publish: minute,
                objectType: "analog-input",
                instance: 3
              }
            ]
          }
        ]
      })
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("is found and its five objects listed as an older, ReadProperty-only device too", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* simulateBacnet({ ...options, readPropertyOnly: true }, network.host("10.0.2.1"), () => lans).pipe(
        Effect.forkScoped
      )
      yield* TestClock.adjust("1 second")
      const running = yield* discover(yield* gatewayConfig, network.host("10.0.0.1")).pipe(Effect.forkChild)
      yield* TestClock.adjust("10 seconds")
      yield* Fiber.join(running)
      const draft: unknown = JSON.parse(String((yield* TestConsole.logLines).at(-1)))
      expect(draft).toMatchObject({
        devices: [
          {
            id: "demo-room",
            deviceInstance: 1001,
            points: [
              { name: "Room temperature", unit: "unit:DEG_C", objectType: "analog-input", instance: 1 },
              { name: "Temperature setpoint", unit: "unit:DEG_C", objectType: "analog-value", instance: 1 },
              { name: "Heating", objectType: "binary-input", instance: 1 },
              { name: "Heating power", unit: "unit:KiloW", objectType: "analog-input", instance: 2 },
              { name: "Heating energy", unit: "unit:KiloW-HR", objectType: "analog-input", instance: 3 }
            ]
          }
        ]
      })
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("warms towards a written setpoint, switches the heating off there, and prints the write", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* simulateBacnet(options, network.host("10.0.2.1"), () => lans).pipe(Effect.forkScoped)
      // The device listens once its fiber ran; that is the room's first second too.
      yield* TestClock.adjust("1 second")
      const client = yield* makeBacnetNetwork((yield* gatewayConfig).bacnet, network.host("10.0.0.1"))
      const driver = yield* makeBacnetDriverFromClient(room, client)
      const read = Effect.map(driver.readAll, (readings) =>
        Object.fromEntries(readings.map((reading) => [reading.pointId, reading.value]))
      )
      expect(yield* read).toEqual({
        "room-temperature": START.temperature + 0.01,
        setpoint: START_SETPOINT,
        heating: true,
        power: HEATING_POWER_KW,
        // One second of 2 kW (0.56 Wh), shown to the Wh.
        energy: START_ENERGY_KWH + 0.001
      })

      yield* driver.write("setpoint", 24)
      yield* TestClock.adjust("30 seconds")
      const warming = yield* read
      expect(warming.setpoint).toBe(24)
      expect(warming.heating).toBe(true)
      expect(warming["room-temperature"]).toBeCloseTo(19.81, 2)

      // 24.5 is reached 500 s after the start; then it cools, the heating off.
      yield* TestClock.adjust("480 seconds")
      const there = yield* read
      expect(there.heating).toBe(false)
      expect(there.power).toBe(0)
      // About 500 s of 2 kW, then nothing more while it is off.
      expect(Number(there.energy) - START_ENERGY_KWH).toBeCloseTo((500 * HEATING_POWER_KW) / 3600, 2)
      expect(Number(there["room-temperature"])).toBeGreaterThan(24 - HYSTERESIS)

      const lines = (yield* TestConsole.logLines).map(String)
      expect(lines).toContain("write: Temperature setpoint set to 24 °C (priority 8)")
      expect(lines.some((line) => line.startsWith("heating off at 24."))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("moves its setpoint on its own every 7 minutes, and holds a written one for 15", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* simulateBacnet(options, network.host("10.0.2.1"), () => lans).pipe(Effect.forkScoped)
      yield* TestClock.adjust("1 second")
      const client = yield* makeBacnetNetwork((yield* gatewayConfig).bacnet, network.host("10.0.0.1"))
      const driver = yield* makeBacnetDriverFromClient(room, client)
      const setpoint = Effect.map(driver.readAll, (readings) => readings.find((r) => r.pointId === "setpoint")?.value)

      yield* TestClock.adjust(SETPOINT_PERIOD_MS - 2000)
      expect(yield* setpoint).toBe(START_SETPOINT)
      yield* TestClock.adjust("2 seconds")
      expect(yield* setpoint).toBe(22)
      expect((yield* TestConsole.logLines).map(String)).toContain("setpoint 22 °C (schedule)")

      yield* driver.write("setpoint", 24)
      yield* TestClock.adjust("14 minutes")
      expect(yield* setpoint).toBe(24)
      yield* TestClock.adjust("2 minutes")
      expect(yield* setpoint).toBe(21)
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.effect("says what to do when another program holds the port", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const host = network.host("10.0.2.1")
      yield* Effect.flatMap(host.udp({ address: "0.0.0.0", port: 47_808 }), (socket) => socket.reader)
      const error = yield* Effect.flip(simulateBacnet(options, host, () => lans))
      expect(error._tag).toBe("SimulateError")
      expect(error.message).toContain("UDP port 47808 is in use")
      // Not 47809: the demo holds it.
      expect(error.message).toContain("--port 47810")
    }).pipe(Effect.scoped)
  )
})
