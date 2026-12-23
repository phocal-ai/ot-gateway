/**
 * The BACnet client on BACnet/SC: a simulated device and the gateway on one simulated hub, on the in-memory network
 * under virtual time. Discovery, reads, writes and COV work by VMAC as they do by IP address on BACnet/IP.
 */
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it, vi } from "@effect/vitest"
import { createConnection } from "node:net"
import { makeMemoryNetwork, type MemoryNetwork } from "@ot-gateway/core"
import { Deferred, Effect, Exit, Fiber, Result } from "effect"
import { TestClock } from "effect/testing"
import {
  BvlcScSubprotocol,
  decodeBvlcSc,
  encodeBvlcSc,
  formatVmac,
  makeBacnetScClient,
  makeScHubConnector,
  makeScHubControl,
  makeSimulatedDevice,
  ObjectType,
  openWebSocket,
  parseDeviceAddress,
  parseScNodeAddress,
  PropertyId,
  type ScHubConnector,
  serveScHub,
  serveSimulatedScDevice,
  setPresentValue,
  type WebSocketConnection
} from "../src/index.ts"

const HUB = "10.0.0.2"

/** A hub for as long as the test's scope lives. */
const startHub = (memory: MemoryNetwork) =>
  Effect.gen(function* () {
    yield* serveScHub(yield* memory.listen(HUB, 4443)).pipe(Effect.forkScoped)
  })

let uuids = 0
const node = (memory: MemoryNetwork, host: string, vmac?: Uint8Array) =>
  makeScHubConnector({
    dial: () =>
      Effect.flatMap(memory.host(host).tcp({ host: HUB, port: 4443, openTimeout: "5 seconds" }), (socket) =>
        openWebSocket(socket, {
          host: "hub.test",
          path: "/",
          protocols: [BvlcScSubprotocol.Hub],
          maxMessageBytes: 1600,
          handshakeTimeout: "10 seconds"
        })
      ),
    hasFailover: false,
    uuid: new Uint8Array(16).fill(++uuids),
    ...(vmac === undefined ? {} : { vmac }),
    maxBvlcLength: 1600,
    maxNpduLength: 1497,
    connectWaitTimeout: "10 seconds",
    disconnectWaitTimeout: "10 seconds",
    heartbeatTimeout: "60 seconds",
    minimumReconnect: "10 seconds",
    maximumReconnect: "10 minutes"
  })

const connected = (connector: ScHubConnector) =>
  Effect.gen(function* () {
    for (let i = 0; i < 10; i++) {
      if ((yield* connector.status)._tag === "Connected") return
      yield* TestClock.adjust("1 second")
    }
    throw new Error("the node did not connect to the hub")
  })

const DEVICE_VMAC = Uint8Array.of(0x02, 0x4f, 0xa1, 0x00, 0x13, 0x9c)
const supplyTemp = { objectType: ObjectType["analog-input"], instance: 1 }
const setpoint = { objectType: ObjectType["analog-value"], instance: 2 }
const presentValue = PropertyId["present-value"]

const makeDevice = () =>
  makeSimulatedDevice({
    instance: 2001,
    name: "room-2001",
    vendorId: 260,
    objects: [
      { objectType: "analog-input", instance: 1, name: "supply-temp", presentValue: { type: "real", value: 18.5 } },
      { objectType: "analog-value", instance: 2, name: "setpoint", presentValue: { type: "real", value: 21 } }
    ]
  })

/** A device and the gateway's client on one hub. */
const site = Effect.gen(function* () {
  const memory = makeMemoryNetwork()
  yield* startHub(memory)
  const device = makeDevice()
  const deviceNode = yield* node(memory, "10.0.0.20", DEVICE_VMAC)
  yield* serveSimulatedScDevice(deviceNode, device)
  const gateway = yield* node(memory, "10.0.0.10")
  yield* connected(deviceNode)
  yield* connected(gateway)
  const client = yield* makeBacnetScClient(gateway, { requestTimeout: "3 seconds", retries: 1 })
  return { device, deviceNode, gateway, client }
})

describe("BACnet client on BACnet/SC", () => {
  it.effect("finds a device by Who-Is to every node of the hub, and reads and writes it by its VMAC", () =>
    Effect.gen(function* () {
      const { device, client } = yield* site
      const discovering = yield* client.discover({ within: "2 seconds" }).pipe(Effect.forkChild)
      // In steps, so the hub's messages flow between them.
      for (let i = 0; i < 20; i++) yield* TestClock.adjust("100 millis")
      const found = yield* Fiber.join(discovering)
      expect(found.map((each) => ({ instance: each.instance, at: each.address.vmac }))).toEqual([
        { instance: 2001, at: formatVmac(DEVICE_VMAC) }
      ])
      const [first] = found
      if (first === undefined) return

      expect(yield* client.readProperty(first, { object: supplyTemp, property: presentValue })).toEqual([
        { type: "real", value: 18.5 }
      ])
      yield* client.writeProperty(first, {
        object: setpoint,
        property: presentValue,
        value: { type: "real", value: 22.5 },
        priority: 8
      })
      expect(device.writes.map((write) => write.value)).toEqual([{ type: "real", value: 22.5 }])

      const locating = yield* client.locate(2001).pipe(Effect.forkChild)
      for (let i = 0; i < 10; i++) yield* TestClock.adjust("100 millis")
      const located = yield* Fiber.join(locating)
      expect(located.address).toEqual({ _tag: "ScVmac", vmac: formatVmac(DEVICE_VMAC) })
    }).pipe(Effect.scoped)
  )

  it.effect("gets COV notifications from the VMAC it subscribed at", () =>
    Effect.gen(function* () {
      const { device, client } = yield* site
      const target = { address: { _tag: "ScVmac", vmac: formatVmac(DEVICE_VMAC) } } as const
      const processId = yield* client.newProcessId
      const first = yield* Deferred.make<string>()
      const changed = yield* Deferred.make<unknown>()
      yield* client.onCovNotification(processId, (notification, from) => {
        const value = notification.values.find((each) => each.property === presentValue)?.values
        if (!Deferred.isDoneUnsafe(first)) Deferred.doneUnsafe(first, Exit.succeed(from.address.vmac))
        else Deferred.doneUnsafe(changed, Exit.succeed(value))
      })
      yield* client.subscribeCov(target, { processId, object: supplyTemp, lifetime: 300 })
      expect(yield* Deferred.await(first)).toBe(formatVmac(DEVICE_VMAC))
      setPresentValue(device, { objectType: "analog-input", instance: 1 }, { type: "real", value: 19.25 })
      expect(yield* Deferred.await(changed)).toEqual([{ type: "real", value: 19.25 }])
    }).pipe(Effect.scoped)
  )

  it.effect("takes a VMAC as a person types it, and refuses an IP address or a VMAC it would not match", () =>
    Effect.gen(function* () {
      const { device, client } = yield* site
      const typed = parseScNodeAddress("02:4F:A1:00:13:9C")
      expect(typed).toEqual({ _tag: "ScVmac", vmac: formatVmac(DEVICE_VMAC) })
      expect(parseScNodeAddress("024fa100139c")).toEqual(typed)
      expect(parseScNodeAddress("02:4f:a1:00:13")).toBeUndefined()
      if (typed === undefined) return
      expect(yield* client.readProperty({ address: typed }, { object: supplyTemp, property: presentValue })).toEqual([
        { type: "real", value: 18.5 }
      ])
      // Not built through parseScNodeAddress: refused before anything is sent, not written and then never matched.
      const upper = { address: { _tag: "ScVmac", vmac: "02:4F:A1:00:13:9C" } } as const
      const refused = yield* client
        .writeProperty(upper, { object: setpoint, property: presentValue, value: { type: "real", value: 30 } })
        .pipe(Effect.flip)
      expect(refused).toMatchObject({
        _tag: "BacnetSocketError",
        message: expect.stringContaining("is not a BACnet/SC VMAC")
      })
      const ip = Result.getOrThrow(parseDeviceAddress("10.0.0.20"))
      const wrongKind = yield* client
        .readProperty({ address: ip }, { object: supplyTemp, property: presentValue })
        .pipe(Effect.flip)
      expect(wrongKind).toMatchObject({ _tag: "BacnetSocketError" })
      expect(device.writes).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect("drops a message it cannot read and goes on; ignores IP broadcast addresses", () =>
    Effect.gen(function* () {
      const { deviceNode, gateway, client } = yield* site
      // The device's node sends the gateway bytes that are no NPDU.
      const status = yield* gateway.status
      if (status._tag !== "Connected") return
      const gatewayVmac = Uint8Array.from(status.vmac.split(":"), (octet) => Number.parseInt(octet, 16))
      yield* deviceNode.send(gatewayVmac, Uint8Array.of(0xff, 0xff, 0xff))
      // An empty list means "the BBMD only" on BACnet/IP; on BACnet/SC the hub's broadcast is the only one.
      const discovering = yield* client.discover({ within: "2 seconds", broadcastAddresses: [] }).pipe(Effect.forkChild)
      for (let i = 0; i < 20; i++) yield* TestClock.adjust("100 millis")
      expect((yield* Fiber.join(discovering)).map((each) => each.instance)).toEqual([2001])
    }).pipe(Effect.scoped)
  )

  it.effect("fails a request at once while no hub holds the gateway", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const gateway = yield* node(memory, "10.0.0.10")
      const client = yield* makeBacnetScClient(gateway)
      const target = { address: { _tag: "ScVmac", vmac: formatVmac(DEVICE_VMAC) } } as const
      const failed = yield* client
        .readProperty(target, { object: supplyTemp, property: presentValue })
        .pipe(Effect.flip)
      expect(failed._tag).toBe("BacnetSocketError")
      expect(failed.message).toContain("no BACnet/SC hub holds the gateway")
    }).pipe(Effect.scoped)
  )
})

const ended = (ws: WebSocketConnection) => ws.receive.pipe(Effect.exit, Effect.forkChild)
const connect = (ws: WebSocketConnection, last: number) =>
  ws.send(
    encodeBvlcSc({
      messageId: last,
      body: {
        _tag: "ConnectRequest",
        vmac: Uint8Array.of(2, 0, 0, 0, 1, last),
        uuid: new Uint8Array(16).fill(7),
        maxBvlcLength: 1600,
        maxNpduLength: 1497
      }
    })
  )

describe("a simulated hub that runs for days", () => {
  it.effect("lets go of connections that never become a node or fall silent, and takes so many at once", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const control = { ...makeScHubControl(), maxConnections: 2, idleTimeout: "15 minutes" as const }
      yield* serveScHub(yield* memory.listen(HUB, 4443), control).pipe(Effect.forkScoped)
      const open = (host: string) =>
        Effect.flatMap(memory.host(host).tcp({ host: HUB, port: 4443, openTimeout: "5 seconds" }), (socket) =>
          openWebSocket(socket, {
            host: "hub.test",
            path: "/",
            protocols: [BvlcScSubprotocol.Hub],
            maxMessageBytes: 1600,
            handshakeTimeout: "10 seconds"
          })
        )
      const silent = yield* open("10.0.0.21")
      const known = yield* open("10.0.0.22")
      expect(
        // Closed at once: no clock moves, so no timeout of its own ends it.
        (yield* Effect.exit(open("10.0.0.23")))._tag
      ).toBe("Failure")
      yield* connect(known, 1)
      yield* known.receive
      const gone = yield* ended(silent)
      yield* TestClock.adjust("15 seconds")
      expect((yield* Fiber.join(gone))._tag).toBe("Failure")
      // Another VMAC on the same connection takes the place of the first.
      yield* connect(known, 2)
      yield* known.receive
      expect(control.nodes()).toHaveLength(1)
      // Asked for a heartbeat first; one that answers stays.
      const heartbeat = () =>
        Effect.gen(function* () {
          const asked = yield* ended(known)
          yield* TestClock.adjust("15 minutes")
          const message = Exit.map(yield* Fiber.join(asked), decodeBvlcSc)
          expect(message).toMatchObject(Exit.succeed(Result.succeed({ body: { _tag: "HeartbeatRequest" } })))
        })
      yield* heartbeat()
      yield* known.send(encodeBvlcSc({ messageId: 0, body: { _tag: "HeartbeatAck" } }))
      yield* TestClock.adjust("1 minute")
      expect(control.nodes()).toHaveLength(1)
      yield* TestClock.adjust("14 minutes")
      yield* known.receive
      const idle = yield* ended(known)
      yield* TestClock.adjust("30 seconds")
      expect((yield* Fiber.join(idle))._tag).toBe("Failure")
      expect(control.nodes()).toEqual([])
    })
  )

  it.live("closes a real connection it has no room for", () =>
    Effect.gen(function* () {
      const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
      yield* serveScHub(server, { ...makeScHubControl(), maxConnections: 0 }).pipe(Effect.forkScoped)
      const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
      const ending = yield* Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            const socket = createConnection({ host: "127.0.0.1", port })
            socket.on("error", () => resolve("closed")).on("close", () => resolve("closed"))
          })
      )
      expect(ending).toBe("closed")
    }).pipe(Effect.scoped)
  )
})

describe("a simulated device on a hub", () => {
  it.effect("goes on with the next message after one it could not handle", () =>
    Effect.gen(function* () {
      const { device, client } = yield* site
      const discovering = yield* client.discover({ within: "2 seconds" }).pipe(Effect.forkChild)
      for (let i = 0; i < 20; i++) yield* TestClock.adjust("100 millis")
      const [first] = yield* Fiber.join(discovering)
      if (first === undefined) throw new Error("not found")
      const get = vi.spyOn(device.objects, "get").mockImplementationOnce(() => {
        throw new Error("a bug in the simulator")
      })
      const read = yield* client
        .readProperty(first, { object: supplyTemp, property: presentValue })
        .pipe(Effect.forkChild)
      // The first try gets no answer, the retry does.
      yield* TestClock.adjust("4 seconds")
      expect(yield* Fiber.join(read)).toEqual([{ type: "real", value: 18.5 }])
      expect(get.mock.calls.length).toBeGreaterThan(1)
    }).pipe(Effect.scoped)
  )
})
