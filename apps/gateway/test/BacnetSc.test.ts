/**
 * BACnet/SC in the gateway: the `bacnet.sc` block and `bacnet-sc` devices in the config, the certificate files read
 * and checked with the config key and file named, the device UUID, and a device read through a simulated hub, by
 * `ot-gateway read` and by the running gateway (both on the in-memory network under virtual time).
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import {
  awaitHub,
  BvlcScSubprotocol,
  formatUuid,
  makeBacnetDriverFromClient,
  makeBacnetScNetwork,
  makeScHubConnector,
  makeSimulatedDevice,
  openWebSocket,
  readScTls,
  scUuidFor,
  serveScHub,
  serveSimulatedScDevice
} from "@ot-gateway/bacnet"
import { makeMemoryNetwork, type MemoryNetwork, parseConfig } from "@ot-gateway/core"
import { makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { writesTouched } from "../src/ConfigEdit.ts"
import { runGateway } from "../src/Gateway.ts"
import { resolveConfigPaths } from "../src/LoadConfig.ts"
import { readOnce, selectDevices } from "../src/ReadOnce.ts"

const certs = fileURLToPath(new URL("../../../packages/bacnet/test/certs/", import.meta.url))
const HUB = "10.0.0.2"
const DEVICE_VMAC = "02:4f:a1:00:13:9c"

const sc = { primaryHubUri: `wss://${HUB}:4443`, caFile: "ca.pem", certFile: "node.pem", keyFile: "node.key" }

const room = (extra: Record<string, unknown> = {}) => ({
  protocol: "bacnet-sc",
  id: "room",
  deviceInstance: 2001,
  ...extra,
  points: [
    { id: "supply-temp", name: "Supply temperature", objectType: "analog-input", instance: 1, unit: "unit:DEG_C" },
    { id: "setpoint", name: "Setpoint", objectType: "analog-value", instance: 2, unit: "unit:DEG_C" }
  ]
})

const configWith = (bacnet: Record<string, unknown>, devices: ReadonlyArray<unknown>, url = "mqtt://127.0.0.1") =>
  parseConfig(JSON.stringify({ site: "home", building: "pi", mqtt: { url }, bacnet, devices }))

describe("bacnet.sc and bacnet-sc devices in the config", () => {
  it.effect("decode with their defaults, the VMAC optional", () =>
    Effect.gen(function* () {
      const config = yield* configWith({ sc }, [room(), { ...room({ vmac: DEVICE_VMAC }), id: "fixed" }])
      expect(config.bacnet.sc).toEqual({ ...sc, heartbeatTimeoutSeconds: 60 })
      expect(config.devices[0]).toMatchObject({ protocol: "bacnet-sc", deviceInstance: 2001, cov: true })
      expect(config.devices[1]).toMatchObject({ vmac: DEVICE_VMAC })
    })
  )

  it.effect("refuses a bacnet-sc device without bacnet.sc, a ws:// hub, the primary as failover and a bad VMAC", () =>
    Effect.gen(function* () {
      const noHub = yield* Effect.flip(configWith({}, [room()]))
      expect(noHub.message).toContain('"room" is on BACnet/SC, which needs bacnet.sc')
      const plain = yield* Effect.flip(configWith({ sc: { ...sc, primaryHubUri: "ws://hub:4443" } }, []))
      expect(plain.message).toContain("must be a hub's secure WebSocket URI")
      const twice = yield* Effect.flip(configWith({ sc: { ...sc, failoverHubUri: sc.primaryHubUri } }, []))
      expect(twice.message).toContain("is the primary hub again")
      const vmac = yield* Effect.flip(configWith({ sc }, [room({ vmac: "02:4f" })]))
      expect(vmac.message).toContain("vmac")
      // BACnet/IP's address fields mean nothing on the hub.
      const address = yield* Effect.flip(configWith({ sc }, [room({ address: "10.0.0.5" })]))
      expect(address.message).toContain("address")
    })
  )
})

describe("resolveConfigPaths", () => {
  it.effect("resolves bacnet.sc's files against the config's folder, absolute ones as they are", () =>
    Effect.gen(function* () {
      const config = yield* configWith({ sc: { ...sc, keyFile: "/etc/ot/node.key" } }, [])
      expect(resolveConfigPaths(config, "/data", "/site/config").bacnet.sc).toMatchObject({
        caFile: "/site/config/ca.pem",
        certFile: "/site/config/node.pem",
        keyFile: "/etc/ot/node.key"
      })
    })
  )
})

describe("writesTouched", () => {
  it.effect("counts a writable BACnet/SC point as moved when the hub or its CA changes", () =>
    Effect.gen(function* () {
      const device = {
        ...room({ vmac: DEVICE_VMAC }),
        points: [
          {
            id: "setpoint",
            name: "Setpoint",
            objectType: "analog-value",
            instance: 2,
            writable: true,
            limits: { min: 10, max: 30 }
          }
        ]
      }
      const before = yield* configWith({ sc }, [device])
      const otherHub = yield* configWith({ sc: { ...sc, primaryHubUri: "wss://10.9.9.9:4443" } }, [device])
      const otherCa = yield* configWith({ sc: { ...sc, caFile: "other-ca.pem" } }, [device])
      const heartbeat = yield* configWith({ sc: { ...sc, heartbeatTimeoutSeconds: 30 } }, [device])
      expect(writesTouched(before, otherHub)).toEqual(["room/setpoint"])
      expect(writesTouched(before, otherCa)).toEqual(["room/setpoint"])
      expect(writesTouched(before, heartbeat)).toEqual([])
    })
  )
})

describe("the device UUID", () => {
  it("is the configured one, or made from the gateway's identity, the same every time and version 8", () => {
    const identity = { site: "home", building: "pi", gateway: "main" }
    expect(formatUuid(scUuidFor("0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0", identity))).toBe(
      "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"
    )
    const made = formatUuid(scUuidFor(undefined, identity))
    expect(made).toBe(formatUuid(scUuidFor(undefined, identity)))
    expect(made).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(made).not.toBe(formatUuid(scUuidFor(undefined, { ...identity, gateway: "roof" })))
  })
})

const readFiles = (files: { caFile: string; certFile: string; keyFile?: string }) =>
  readScTls(files).pipe(Effect.provide(NodeFileSystem.layer))
const at = (name: string) => join(certs, name)

describe("readScTls", () => {
  it.effect("reads the site's CA, the certificate and its key", () =>
    Effect.gen(function* () {
      const tls = yield* readFiles({ caFile: at("ca.pem"), certFile: at("node.pem"), keyFile: at("node.key") })
      expect(tls.ca).toContain("BEGIN CERTIFICATE")
      expect(tls.key).toMatch(/BEGIN [A-Z ]*PRIVATE KEY/)
    })
  )

  it.effect("names the key and the file for a missing file, a missing key and a key of another certificate", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(readFiles({ caFile: at("nope.pem"), certFile: at("node.pem") }))
      expect(missing.message).toMatch(/^bacnet\.sc\.caFile: .*nope\.pem does not exist/)
      const noKey = yield* Effect.flip(readFiles({ caFile: at("ca.pem"), certFile: at("node.pem") }))
      expect(noKey.message).toContain("bacnet.sc.certFile")
      expect(noKey.message).toContain("name the key's file in bacnet.sc.keyFile")
      const other = yield* Effect.flip(
        readFiles({ caFile: at("ca.pem"), certFile: at("node.pem"), keyFile: at("stranger.key") })
      )
      expect(other.message).toMatch(/^bacnet\.sc\.keyFile: .*stranger\.key does not hold the key of the certificate/)
      const notCa = join(mkdtempSync(join(tmpdir(), "sc-")), "ca.pem")
      writeFileSync(notCa, "not a certificate")
      const empty = yield* Effect.flip(readFiles({ caFile: notCa, certFile: at("node.pem"), keyFile: at("node.key") }))
      expect(empty.message).toContain("holds no certificate in PEM")
    })
  )
})

const makeRoom = () =>
  makeSimulatedDevice({
    instance: 2001,
    name: "room-2001",
    objects: [
      { objectType: "analog-input", instance: 1, name: "supply-temp", presentValue: { type: "real", value: 18.5 } },
      { objectType: "analog-value", instance: 2, name: "setpoint", presentValue: { type: "real", value: 21 } }
    ]
  })

/** The hub at 10.0.0.2:4443 and the room on it as a BACnet/SC node at `DEVICE_VMAC`, from 10.0.0.20. */
const startSite = (memory: MemoryNetwork) =>
  Effect.gen(function* () {
    yield* serveScHub(yield* memory.listen(HUB, 4443)).pipe(Effect.forkScoped)
    const node = yield* makeScHubConnector({
      dial: () =>
        Effect.flatMap(memory.host("10.0.0.20").tcp({ host: HUB, port: 4443, openTimeout: "5 seconds" }), (socket) =>
          openWebSocket(socket, {
            host: "hub.test",
            path: "/",
            protocols: [BvlcScSubprotocol.Hub],
            maxMessageBytes: 1600,
            handshakeTimeout: "10 seconds"
          })
        ),
      hasFailover: false,
      uuid: new Uint8Array(16).fill(7),
      vmac: Uint8Array.from(DEVICE_VMAC.split(":"), (octet) => Number.parseInt(octet, 16)),
      maxBvlcLength: 1600,
      maxNpduLength: 1497,
      connectWaitTimeout: "10 seconds",
      disconnectWaitTimeout: "5 seconds",
      heartbeatTimeout: "60 seconds",
      minimumReconnect: "2 seconds",
      maximumReconnect: "1 minute"
    })
    yield* serveSimulatedScDevice(node, makeRoom())
  })

describe("a bacnet-sc device through a simulated hub", () => {
  it.effect("is read once by ot-gateway read, found by Who-Is or at its VMAC", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      for (const extra of [{}, { vmac: DEVICE_VMAC }]) {
        const config = yield* configWith({ sc }, [room(extra)])
        const timeout = Duration.seconds(15)
        const reading = yield* readOnce(config, yield* selectDevices(config, []), {
          network: memory.host("10.0.0.1"),
          timeout
        }).pipe(Effect.forkChild)
        for (let i = 0; i < 300; i++) yield* TestClock.adjust("100 millis")
        const report = yield* Fiber.join(reading)
        expect(report.ok).toBe(true)
        expect(report.devices[0]).toMatchObject({ protocol: "bacnet-sc", ok: true })
        expect(report.devices[0]?.points.map((point) => [point.id, point.value])).toEqual([
          ["supply-temp", 18.5],
          ["setpoint", 21]
        ])
      }
    }).pipe(Effect.scoped)
  )

  it.effect("takes a write at its VMAC, as on BACnet/IP", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      const config = yield* configWith({ sc }, [
        {
          ...room({ vmac: DEVICE_VMAC }),
          points: [
            {
              id: "setpoint",
              name: "Setpoint",
              objectType: "analog-value",
              instance: 2,
              writable: true,
              limits: { min: 10, max: 30 }
            }
          ]
        }
      ])
      const device = config.devices[0]
      const settings = config.bacnet.sc
      if (device?.protocol !== "bacnet-sc" || settings === undefined) return expect.unreachable("a bacnet-sc device")
      const { client, connector } = yield* makeBacnetScNetwork(settings, {
        identity: { site: "home", building: "pi", gateway: "main" },
        requestTimeoutMs: 3000,
        retries: 1,
        network: memory.host("10.0.0.1")
      })
      const work = Effect.gen(function* () {
        yield* awaitHub(connector, "10 seconds")
        const driver = yield* makeBacnetDriverFromClient({ ...device, cov: false }, client)
        // As in the gateway, the device is found by its first read, and written after.
        expect((yield* driver.readAll).find((reading) => reading.pointId === "setpoint")?.value).toBe(21)
        yield* driver.write("setpoint", 23.5)
        return yield* driver.readAll
      })
      const running = yield* work.pipe(Effect.forkChild)
      for (let i = 0; i < 200; i++) yield* TestClock.adjust("100 millis")
      const readings = yield* Fiber.join(running)
      expect(readings.find((reading) => reading.pointId === "setpoint")?.value).toBe(23.5)
    }).pipe(Effect.scoped)
  )

  it.effect("refuses a writable point without a fixed VMAC", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        configWith({ sc }, [
          {
            ...room(),
            points: [
              {
                id: "setpoint",
                name: "Setpoint",
                objectType: "analog-value",
                instance: 2,
                writable: true,
                limits: { min: 10, max: 30 }
              }
            ]
          }
        ])
      )
      expect(error.message).toContain("needs a fixed vmac")
    })
  )

  it.effect("fails only the BACnet/SC devices when a file of bacnet.sc cannot be used, and reads the rest", () =>
    Effect.gen(function* () {
      const config = yield* configWith({ sc: { ...sc, caFile: "/nowhere/ca.pem" } }, [
        room(),
        {
          protocol: "simulator",
          id: "meter",
          points: [{ id: "power", name: "Power", waveform: "constant", min: 3, max: 3 }]
        }
      ])
      const report = yield* readOnce(config, yield* selectDevices(config, []))
      expect(report.devices.map((device) => [device.device, device.ok])).toEqual([
        ["room", false],
        ["meter", true]
      ])
      expect(report.devices[0]?.error).toMatchObject({ code: "configuration" })
      expect(report.devices[0]?.error?.message).toContain("bacnet.sc.caFile: /nowhere/ca.pem does not exist")
    }).pipe(Effect.scoped)
  )

  it.effect("fails as not on the hub when no hub answers, with what to check", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const config = yield* configWith({ sc }, [room({ vmac: DEVICE_VMAC })])
      const reading = yield* readOnce(config, yield* selectDevices(config, []), {
        network: memory.host("10.0.0.1"),
        timeout: Duration.seconds(5)
      }).pipe(Effect.forkChild)
      for (let i = 0; i < 300; i++) yield* TestClock.adjust("100 millis")
      const report = yield* Fiber.join(reading)
      expect(report.ok).toBe(false)
      expect(report.devices[0]?.error).toMatchObject({ code: "connection" })
      expect(report.devices[0]?.error?.message).toContain("BACnet/SC")
      expect(report.devices[0]?.error?.checks?.[0]).toContain("bacnet.sc.primaryHubUri")
    }).pipe(Effect.scoped)
  )

  it.effect("is polled by the running gateway, whose values reach the broker", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      const control = makeBrokerControl()
      yield* serveMqtt(yield* memory.listen("10.0.0.3", 1883), control).pipe(Effect.forkScoped)
      const config = yield* configWith({ sc }, [room()], "mqtt://10.0.0.3:1883")
      const running = yield* runGateway(config, { network: memory.host("10.0.0.1") }).pipe(Effect.forkScoped)
      for (let step = 0; step < 60; step++) {
        for (let tick = 0; tick < 50; tick++) yield* Effect.yieldNow
        yield* TestClock.adjust("500 millis")
      }
      const values = control.messages
        .filter((message) => message.topic === "v1/home/pi/room/setpoint")
        .map((message): unknown => JSON.parse(message.payload))
      expect(values[0]).toMatchObject({ value: 21 })
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
