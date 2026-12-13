/**
 * `discover` where the machine's own broadcast finds nothing or not everything, on an in-memory network: the devices
 * behind a BACnet router, drafted with their network and MAC address, and the devices of a subnet whose BBMD the
 * discovery registers with as a foreign device (`--bbmd`, or the config's `bacnet.foreignDevice`).
 */
import { describe, expect, it } from "@effect/vitest"
import { makeSimulatedDevice, serveSimulatedDevice, type ServeOptions } from "@ot-gateway/bacnet"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Fiber, FileSystem, Result } from "effect"
import { join } from "node:path"
import * as NetAddress from "effect/net/NetAddress"
import { TestClock, TestConsole } from "effect/testing"
import { discover, type DiscoverOptions, foreignDeviceLine } from "../src/Discover.ts"
import { runDoctor } from "../src/Doctor.ts"
import { startBanner } from "../src/Simulate.ts"

const room = (instance: number) =>
  makeSimulatedDevice({
    instance,
    name: `Room ${instance}`,
    objects: [
      {
        objectType: "analog-input",
        instance: 1,
        name: "Temperature",
        presentValue: { type: "real", value: 21 },
        units: 62
      }
    ]
  })

interface Host {
  readonly ip: string
  readonly instance: number
  readonly serve?: ServeOptions
}

/** `discover --json` from 10.0.0.1 with `hosts` on the network: the devices drafted and what stderr said. */
const run = Effect.fn("run")(
  function* (hosts: ReadonlyArray<Host>, options: DiscoverOptions, bacnet: object = {}) {
    const network = makeMemoryNetwork()
    yield* Effect.forEach(hosts, ({ ip, instance, serve }) =>
      Effect.flatMap(network.host(ip).udp({ address: ip, port: 47_808 }), (socket) =>
        serveSimulatedDevice(socket, room(instance), undefined, serve)
      )
    )
    const config = yield* parseConfig(
      JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, bacnet, devices: [] })
    )
    const running = yield* discover(config, network.host("10.0.0.1"), options).pipe(Effect.forkChild)
    // In steps: a BBMD passes the Who-Is on, and the answers travel while the clock stands.
    yield* Effect.repeat(TestClock.adjust("250 millis"), { times: 80 })
    yield* Fiber.join(running)
    // The draft is the JSON document; a test's default logger prints the client's log lines beside it.
    const draft = (yield* TestConsole.logLines).map(String).find((line) => line.startsWith("{"))
    const parsed: {
      readonly devices: ReadonlyArray<Record<string, unknown>>
      readonly next: ReadonlyArray<string>
    } = JSON.parse(draft ?? "{}")
    return { devices: parsed.devices, next: parsed.next, errors: (yield* TestConsole.errorLines).map(String) }
  },
  Effect.scoped,
  Effect.provide(TestConsole.layer)
)

const where = (devices: ReadonlyArray<Record<string, unknown>>) =>
  devices
    .map((device) => [device["deviceInstance"], device["address"], device["network"], device["mac"]])
    .toSorted((left, right) => Number(left[0]) - Number(right[0]))

const behindRouter = { behindRouter: { network: 2001, address: Uint8Array.of(12) } }
const at = (ip: string) => NetAddress.inetAddressUnsafe(NetAddress.ipFromStringUnsafe(ip), 47_808)

describe("discover and devices behind a BACnet router", () => {
  it.effect("drafts one with the router's address, its network and its mac, beside a device on this network", () =>
    Effect.gen(function* () {
      const { devices } = yield* run(
        [
          { ip: "10.0.0.20", instance: 1001 },
          { ip: "10.0.0.40", instance: 3001, serve: behindRouter }
        ],
        {}
      )
      expect(where(devices)).toEqual([
        [1001, "10.0.0.20", undefined, undefined],
        [3001, "10.0.0.40", 2001, "12"]
      ])
      // Its objects were read through the router.
      expect(devices.find((device) => device["deviceInstance"] === 3001)?.["points"]).toHaveLength(1)
    })
  )

  it.effect("asked at the router's address, finds the devices behind it", () =>
    Effect.gen(function* () {
      const { devices } = yield* run([{ ip: "10.0.0.40", instance: 3001, serve: behindRouter }], {
        address: "10.0.0.40"
      })
      expect(where(devices)).toEqual([[3001, "10.0.0.40", 2001, "12"]])
    })
  )
})

/** A subnet the machine's broadcast does not reach: its BBMD (10.0.5.1) and one more device (10.0.5.2). */
const remoteSubnet = (acceptForeignDevices = true): ReadonlyArray<Host> => [
  { ip: "10.0.5.1", instance: 5001, serve: { bbmd: { acceptForeignDevices, subnet: [at("10.0.5.2")] } } },
  { ip: "10.0.5.2", instance: 5002 }
]
/** A broadcast that reaches no device here: a port nothing listens on. */
const isolated = { broadcastAddress: "10.0.0.255:47999" }

describe("discover and a BBMD on another subnet", () => {
  it.effect("finds nothing by broadcast alone, and says how to register", () =>
    Effect.gen(function* () {
      const { devices, errors } = yield* run(remoteSubnet(), {}, isolated)
      expect(devices).toEqual([])
      expect(errors.join("\n")).toContain("discover --bbmd ip[:port]")
    })
  )

  it.effect("with --bbmd, registers as a foreign device and finds the subnet's devices", () =>
    Effect.gen(function* () {
      const { devices, next, errors } = yield* run(remoteSubnet(), { bbmd: "10.0.5.1" }, isolated)
      // The save asks through the BBMD again: without it nothing would answer.
      expect(next[0]).toBe("ot-gateway discover --bbmd 10.0.5.1 --save all")
      expect(where(devices)).toEqual([
        [5001, "10.0.5.1", undefined, undefined],
        [5002, "10.0.5.2", undefined, undefined]
      ])
      expect(errors.join("\n")).toContain("registered with the BBMD at 10.0.5.1:47808 as a foreign device")
    })
  )

  it.effect("does the same with the config's bacnet.foreignDevice", () =>
    Effect.gen(function* () {
      const { devices } = yield* run(remoteSubnet(), {}, { ...isolated, bbmdAddress: "10.0.5.1", foreignDevice: true })
      expect(where(devices).map(([instance]) => instance)).toEqual([5001, 5002])
    })
  )

  it.effect("says when the BBMD takes no foreign devices, with the code to explain", () =>
    Effect.gen(function* () {
      const { devices, errors } = yield* run(remoteSubnet(false), { bbmd: "10.0.5.1" }, isolated)
      expect(devices).toEqual([])
      expect(errors.join("\n")).toContain("refused the foreign device registration (ot-gateway explain bbmd-refused)")
    })
  )

  it.effect("refuses a --bbmd that is no address", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.result(run([], { bbmd: "bbmd.local" }))
      expect(Result.isFailure(failed) && String(failed.failure)).toContain("--bbmd takes ip or ip:port")
    })
  )

  it("has a line for each outcome of the registration, and none without one", () => {
    expect(foreignDeviceLine({ _tag: "Off" })).toBeUndefined()
    expect(foreignDeviceLine({ _tag: "NoAnswer", bbmd: "10.0.5.1:47808" }, "otg")).toContain(
      "otg explain bbmd-no-answer"
    )
  })
})

describe("doctor", () => {
  const doctorOn = Effect.fn("doctorOn")(
    function* (hosts: ReadonlyArray<Host>, bacnet: object, device: object) {
      const network = makeMemoryNetwork()
      yield* Effect.forEach(hosts, ({ ip, instance, serve }) =>
        Effect.flatMap(network.host(ip).udp({ address: ip, port: 47_808 }), (socket) =>
          serveSimulatedDevice(socket, room(instance), undefined, serve)
        )
      )
      const fs = yield* FileSystem.FileSystem
      const path = join(yield* fs.makeTempDirectoryScoped(), "ot-gateway.json")
      yield* fs.writeFileString(
        path,
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://10.0.0.2:1883" },
          status: { port: 1 },
          bacnet: { requestTimeoutMs: 200, retries: 0, ...bacnet },
          devices: [
            {
              protocol: "bacnet-ip",
              id: "vav",
              points: [{ id: "temp", name: "Temp", objectType: "analog-input", instance: 1 }],
              ...device
            }
          ]
        })
      )
      const doctor = yield* runDoctor(path, { network: network.host("10.0.0.1"), platform: "linux" })
      return Object.fromEntries(doctor.findings.map((finding) => [finding.subject ?? finding.check, finding]))
    },
    Effect.scoped,
    Effect.provide(NodeServices.layer)
  )

  it.live("asks a device behind a router through it, and fails one at the wrong mac", () =>
    Effect.gen(function* () {
      const hosts = [{ ip: "10.0.0.40", instance: 3001, serve: behindRouter }]
      const routed = { deviceInstance: 3001, address: "10.0.0.40", network: 2001 }
      const right = yield* doctorOn(hosts, {}, { ...routed, mac: "12" })
      expect(right["vav"]).toMatchObject({
        status: "ok",
        message: "bacnet-ip device 3001: answered from 10.0.0.40:47808"
      })
      const wrong = yield* doctorOn(hosts, {}, { ...routed, mac: "13" })
      expect(wrong["vav"]).toMatchObject({ status: "fail" })
      expect(wrong["vav"]?.message).toContain("at 10.0.0.40 on network 2001, mac 13")
    })
  )

  it.live("says whether the foreign device registration went through", () =>
    Effect.gen(function* () {
      const foreign = { ...isolated, bbmdAddress: "10.0.5.1", foreignDevice: true }
      const found = yield* doctorOn(remoteSubnet(), foreign, { deviceInstance: 5002 })
      expect(found["bacnet.foreignDevice"]).toMatchObject({
        status: "ok",
        message: "registered with the BBMD at 10.0.5.1:47808 as a foreign device"
      })
      // Found by a broadcast the BBMD passed on.
      expect(found["vav"]).toMatchObject({ status: "ok" })
      const refused = yield* doctorOn(remoteSubnet(false), foreign, { deviceInstance: 5002 })
      expect(refused["bacnet.foreignDevice"]).toMatchObject({ status: "fail", code: "bbmd-refused" })
      const silent = yield* doctorOn([], foreign, { deviceInstance: 5002 })
      expect(silent["bacnet.foreignDevice"]).toMatchObject({ status: "fail", code: "bbmd-no-answer" })
    })
  )
})

describe("simulate bacnet --network --mac and --bbmd", () => {
  it("says what it answers as", () => {
    const banner = startBanner(
      { instance: 1001, listen: "0.0.0.0", port: 47_808, behindRouter: { network: 2001, mac: "12" }, bbmd: true },
      [{ name: "eth0", address: "192.168.1.20", kind: "lan" }]
    ).join("\n")
    expect(banner).toContain("behind a BACnet router: network 2001, mac 12")
    expect(banner).toContain("discover --bbmd 192.168.1.20")
  })
})
