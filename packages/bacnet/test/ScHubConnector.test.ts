/**
 * The BACnet/SC hub connector against the simulated hub, on the in-memory network under virtual time: connecting,
 * failover and back, a duplicate VMAC, refusals, the heartbeat, a silent or partitioned hub, and the messages a node
 * must answer.
 */
import { describe, expect, it } from "@effect/vitest"
import { bacnetScConnected, bacnetScConnects, makeMemoryNetwork, type MemoryNetwork } from "@ot-gateway/core"
import { Effect, Exit, Metric, Queue, Scope } from "effect"
import * as Socket from "effect/socket/Socket"
import { TestClock } from "effect/testing"
import {
  BROADCAST_VMAC,
  BvlcScErrorCode,
  BvlcScSubprotocol,
  formatVmac,
  makeScHubConnector,
  makeScHubControl,
  openWebSocket,
  type ScHubConnector,
  type ScHubConnectorOptions,
  type ScHubControl,
  type ScHubRole,
  serveScHub
} from "../src/index.ts"

const PRIMARY = "10.0.0.2"
const FAILOVER = "10.0.0.3"

const hubAt = (memory: MemoryNetwork, ip: string, control: ScHubControl = makeScHubControl()) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* serveScHub(yield* memory.listen(ip, 4443).pipe(Scope.provide(scope)), control).pipe(Effect.forkIn(scope))
    return { control, stop: Scope.close(scope, Exit.void) }
  })

let uuids = 0
const connector = (memory: MemoryNetwork, host: string, overrides: Partial<ScHubConnectorOptions> = {}) =>
  makeScHubConnector({
    dial: (hub: ScHubRole) =>
      Effect.flatMap(
        memory.host(host).tcp({ host: hub === "primary" ? PRIMARY : FAILOVER, port: 4443, openTimeout: "5 seconds" }),
        (socket) =>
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
    maxBvlcLength: 1600,
    maxNpduLength: 1497,
    connectWaitTimeout: "10 seconds",
    disconnectWaitTimeout: "10 seconds",
    heartbeatTimeout: "60 seconds",
    minimumReconnect: "10 seconds",
    maximumReconnect: "10 minutes",
    ...overrides
  })

/** Let virtual time pass a second at a time until `check` holds, at most `seconds`. */
const until = (seconds: number, check: () => Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let i = 0; i <= seconds; i++) {
      if (yield* check()) return true
      yield* TestClock.adjust("1 second")
    }
    return false
  })

const connectedTo = (node: ScHubConnector, hub: ScHubRole) =>
  Effect.map(node.status, (status) => status._tag === "Connected" && status.hub === hub)

describe("BACnet/SC hub connector", () => {
  it.effect("connects to the primary hub, and nodes reach each other through it, by VMAC and by broadcast", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* hubAt(memory, PRIMARY)
      const a = yield* connector(memory, "10.0.0.10")
      const b = yield* connector(memory, "10.0.0.11")
      expect(
        yield* until(5, () => Effect.zipWith(connectedTo(a, "primary"), connectedTo(b, "primary"), (x, y) => x && y))
      ).toBe(true)
      const bStatus = yield* b.status
      if (bStatus._tag !== "Connected") return
      const bVmac = Uint8Array.from(Buffer.from(bStatus.vmac.replace(/:/g, ""), "hex"))
      // The random VMAC has B'0010' as the low bits of its first byte (AB.1.5.2).
      expect((bVmac[0] ?? 0) & 0x0f).toBe(0x02)

      yield* a.send(bVmac, Uint8Array.of(1, 4, 0xaa))
      const unicast = yield* Queue.take(b.received)
      expect({ npdu: Array.from(unicast.npdu), broadcast: unicast.broadcast }).toEqual({
        npdu: [1, 4, 0xaa],
        broadcast: false
      })
      const aStatus = yield* a.status
      expect(aStatus._tag === "Connected" ? formatVmac(unicast.origin) : "").toBe(
        aStatus._tag === "Connected" ? aStatus.vmac : "x"
      )

      yield* b.send(BROADCAST_VMAC, Uint8Array.of(1, 0x20))
      const broadcast = yield* Queue.take(a.received)
      expect({ npdu: Array.from(broadcast.npdu), broadcast: broadcast.broadcast }).toEqual({
        npdu: [1, 0x20],
        broadcast: true
      })

      // An NPDU longer than the hub takes (1497 bytes here) is refused, not sent.
      const refused = yield* a.send(bVmac, new Uint8Array(1498)).pipe(Effect.flip)
      expect(refused._tag).toBe("ScSendRefused")
      expect(refused.message).toContain("1498 bytes")
    }).pipe(Effect.scoped)
  )

  it.effect("fails over when the primary is not there, and goes back to it once it is", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const failover = yield* hubAt(memory, FAILOVER)
      const node = yield* connector(memory, "10.0.0.10", { hasFailover: true })
      expect(yield* until(5, () => connectedTo(node, "failover"))).toBe(true)
      expect(failover.control.nodes()).toHaveLength(1)
      // Why the primary did not take the node stays on the status, for doctor to say.
      expect(yield* node.status).toMatchObject({
        hub: "failover",
        primaryFailure: expect.stringContaining("ECONNREFUSED")
      })
      yield* hubAt(memory, PRIMARY)
      // Tried again at the reconnect time (10 s, jittered down by up to half).
      expect(yield* until(11, () => connectedTo(node, "primary"))).toBe(true)
      // The failover connection was closed with Disconnect-Request.
      expect(yield* until(2, () => Effect.sync(() => failover.control.nodes().length === 0))).toBe(true)
      expect(failover.control.toHub.map((message) => message.body._tag)).toContain("DisconnectRequest")
    }).pipe(Effect.scoped)
  )

  it.effect("leaves the gateway's hub metrics alone with metrics false, as a node of its own beside it", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* hubAt(memory, PRIMARY)
      const connects = Metric.withAttributes(bacnetScConnects, { hub: "primary", outcome: "ok" })
      const connected = Metric.withAttributes(bacnetScConnected, { hub: "primary" })
      const gateway = yield* connector(memory, "10.0.0.10")
      expect(yield* until(5, () => connectedTo(gateway, "primary"))).toBe(true)
      const before = (yield* Metric.value(connects)).count
      yield* Effect.scoped(
        Effect.gen(function* () {
          const side = yield* connector(memory, "10.0.0.11", { metrics: false })
          expect(yield* until(5, () => connectedTo(side, "primary"))).toBe(true)
        })
      )
      expect((yield* Metric.value(connects)).count).toBe(before)
      expect((yield* Metric.value(connected)).value).toBe(1)
    }).pipe(Effect.scoped)
  )

  it.effect("waits longer each time no hub takes it, and connects once one does", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const node = yield* connector(memory, "10.0.0.10")
      yield* TestClock.adjust("1 second")
      const down = yield* node.status
      expect(yield* node.session).toBe(0)
      expect(down).toMatchObject({ _tag: "Disconnected" })
      expect(down._tag === "Disconnected" ? down.lastFailure : "").toContain("ECONNREFUSED")
      yield* node.send(BROADCAST_VMAC, Uint8Array.of(1, 0)).pipe(
        Effect.flip,
        Effect.map((error) => expect(error._tag).toBe("ScNotConnected"))
      )
      // 10, 20, 40, 80 s and so on, each jittered: after five minutes about five attempts, not thirty.
      yield* TestClock.adjust("5 minutes")
      yield* hubAt(memory, PRIMARY)
      expect(yield* until(10 * 60, () => connectedTo(node, "primary"))).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect("takes a new random VMAC when the hub has another device with its own", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const hub = yield* hubAt(memory, PRIMARY)
      const fixed = Uint8Array.of(0x02, 1, 2, 3, 4, 5)
      const first = yield* connector(memory, "10.0.0.10", { vmac: fixed })
      expect(yield* until(5, () => connectedTo(first, "primary"))).toBe(true)
      const second = yield* connector(memory, "10.0.0.11", { vmac: fixed })
      expect(yield* until(5, () => connectedTo(second, "primary"))).toBe(true)
      const status = yield* second.status
      expect(status._tag === "Connected" ? status.vmac : "").not.toBe(formatVmac(fixed))
      expect(hub.control.connects.filter((vmac) => vmac === formatVmac(fixed))).toHaveLength(2)
    }).pipe(Effect.scoped)
  )

  it.effect("says why a hub refused it, and that one that never answers may be no hub", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const refusing = makeScHubControl()
      refusing.refuseWith = BvlcScErrorCode["not-a-bacnet-sc-hub"]
      yield* hubAt(memory, PRIMARY, refusing)
      const node = yield* connector(memory, "10.0.0.10")
      yield* until(5, () => Effect.map(node.status, (status) => status._tag === "Disconnected"))
      const refused = yield* node.status
      expect(refused._tag === "Disconnected" ? refused.lastFailure : "").toContain(
        "refused the connection (error class 7, code 148)"
      )

      // The hub's own words go into the status, doctor and the terminal: without control or format characters.
      const sneaky = makeMemoryNetwork()
      const sneakyHub = makeScHubControl()
      sneakyHub.refuseWith = BvlcScErrorCode["not-a-bacnet-sc-hub"]
      sneakyHub.refuseDetails = "\u001b]0;owned\u0007\u001b[2Jno\u202e"
      yield* hubAt(sneaky, PRIMARY, sneakyHub)
      const told = yield* connector(sneaky, "10.0.0.10")
      yield* until(5, () => Effect.map(told.status, (status) => status._tag === "Disconnected"))
      const toldStatus = yield* told.status
      expect(toldStatus._tag === "Disconnected" ? toldStatus.lastFailure : "").toContain(": ?]0;owned??[2Jno?")

      const silentMemory = makeMemoryNetwork()
      const silent = makeScHubControl()
      silent.silent = true
      yield* hubAt(silentMemory, PRIMARY, silent)
      const waiting = yield* connector(silentMemory, "10.0.0.10")
      yield* TestClock.adjust("11 seconds")
      const timedOut = yield* waiting.status
      expect(timedOut._tag === "Disconnected" ? timedOut.lastFailure : "").toContain("no Connect-Accept within 10s")
    }).pipe(Effect.scoped)
  )

  it.effect("sends heartbeats when idle, and leaves a hub it hears nothing from", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const hub = yield* hubAt(memory, PRIMARY)
      const node = yield* connector(memory, "10.0.0.10")
      expect(yield* until(5, () => connectedTo(node, "primary"))).toBe(true)
      yield* TestClock.adjust("61 seconds")
      expect(hub.control.toHub.filter((message) => message.body._tag === "HeartbeatRequest")).toHaveLength(1)
      // The cable to the hub is pulled: nothing arrives, the heartbeat goes unanswered.
      memory.partition(PRIMARY, true)
      yield* TestClock.adjust("121 seconds")
      expect((yield* node.status)._tag).not.toBe("Connected")
      memory.partition(PRIMARY, false)
      expect(yield* until(15 * 60, () => connectedTo(node, "primary"))).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect("connects again after the hub drops it, and after the hub's Disconnect-Request", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const hub = yield* hubAt(memory, PRIMARY)
      const node = yield* connector(memory, "10.0.0.10")
      expect(yield* until(5, () => connectedTo(node, "primary"))).toBe(true)
      yield* hub.control.dropAll()
      expect(yield* until(1, () => Effect.map(node.status, (status) => status._tag !== "Connected"))).toBe(true)
      expect(yield* until(30, () => connectedTo(node, "primary"))).toBe(true)

      const [only] = hub.control.nodes()
      const vmac = Uint8Array.from(Buffer.from((only?.vmac ?? "").replace(/:/g, ""), "hex"))
      expect(yield* hub.control.sendTo(vmac, { messageId: 9, body: { _tag: "DisconnectRequest" } })).toBe(true)
      expect(
        yield* until(1, () =>
          Effect.sync(() => hub.control.toHub.some((message) => message.body._tag === "DisconnectAck"))
        )
      ).toBe(true)
      expect(yield* until(30, () => connectedTo(node, "primary"))).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect("answers Advertisement-Solicitation, refuses Address-Resolution and options it must understand", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const hub = yield* hubAt(memory, PRIMARY)
      const node = yield* connector(memory, "10.0.0.10")
      expect(yield* until(5, () => connectedTo(node, "primary"))).toBe(true)
      const [only] = hub.control.nodes()
      const vmac = Uint8Array.from(Buffer.from((only?.vmac ?? "").replace(/:/g, ""), "hex"))
      const other = Uint8Array.of(0x12, 9, 9, 9, 9, 9)
      yield* hub.control.sendTo(vmac, { messageId: 1, origin: other, body: { _tag: "AdvertisementSolicitation" } })
      yield* hub.control.sendTo(vmac, { messageId: 2, origin: other, body: { _tag: "AddressResolution" } })
      yield* hub.control.sendTo(vmac, {
        messageId: 3,
        origin: other,
        destinationOptions: [{ type: 31, mustUnderstand: true, data: Uint8Array.of(0, 7, 1) }],
        body: { _tag: "EncapsulatedNpdu", npdu: Uint8Array.of(1, 0) }
      })
      yield* TestClock.adjust("1 second")
      const answers = hub.control.toHub.map((message) => ({
        tag: message.body._tag,
        to: message.destination === undefined ? "" : formatVmac(message.destination),
        nak: message.body._tag === "Result" ? [message.body.nak?.errorClass, message.body.nak?.errorCode] : undefined
      }))
      // Every BVLC-SC NAK is of class COMMUNICATION (7); 45 is OPTIONAL_FUNCTIONALITY_NOT_SUPPORTED (AB.3.1.5).
      expect(answers).toEqual([
        { tag: "Advertisement", to: formatVmac(other), nak: undefined },
        { tag: "Result", to: formatVmac(other), nak: [7, 45] },
        { tag: "Result", to: formatVmac(other), nak: [7, BvlcScErrorCode["header-not-understood"]] }
      ])
      // The NPDU with the option it does not understand was not taken.
      expect(yield* Queue.size(node.received)).toBe(0)
    }).pipe(Effect.scoped)
  )

  it.effect("disconnects with Disconnect-Request when its scope closes", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const hub = yield* hubAt(memory, PRIMARY)
      yield* Effect.gen(function* () {
        const node = yield* connector(memory, "10.0.0.10")
        expect(yield* until(5, () => connectedTo(node, "primary"))).toBe(true)
        expect(hub.control.nodes()).toHaveLength(1)
      }).pipe(Effect.scoped)
      expect(hub.control.nodes()).toHaveLength(0)
      expect(hub.control.toHub.map((message) => message.body._tag)).toEqual(["DisconnectRequest"])
    }).pipe(Effect.scoped)
  )

  it.effect("closes the connection of a hub that holds it but has fallen silent", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const hub = yield* hubAt(memory, PRIMARY)
      const node = yield* connector(memory, "10.0.0.10")
      expect(yield* until(5, () => connectedTo(node, "primary"))).toBe(true)
      // The hub keeps the socket open and answers nothing: no heartbeat, no Connect-Request.
      hub.control.silent = true
      yield* TestClock.adjust("121 seconds")
      expect((yield* node.status)._tag).not.toBe("Connected")
      // The connector closed its side, so the hub let the node go: no socket is left behind.
      expect(yield* until(1, () => Effect.sync(() => hub.control.nodes().length === 0))).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect("does not say it is connected while it closes a lost hub's connection, which can take a while", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const { control } = yield* hubAt(memory, PRIMARY)
      let stuck = false
      const node = yield* connector(memory, "10.0.0.10", {
        dial: () =>
          Effect.flatMap(
            memory.host("10.0.0.10").tcp({ host: PRIMARY, port: 4443, openTimeout: "5 seconds" }),
            (socket) =>
              openWebSocket(
                // A hub that no longer reads: what is written stays in the socket's buffer until that is full.
                Socket.make({
                  reader: socket.reader,
                  writer: Effect.map(socket.writer, (writer) => ({
                    ...writer,
                    write: (chunk) => (stuck ? Effect.never : writer.write(chunk))
                  }))
                }),
                {
                  host: "hub.test",
                  path: "/",
                  protocols: [BvlcScSubprotocol.Hub],
                  maxMessageBytes: 1600,
                  handshakeTimeout: "10 seconds"
                }
              )
          )
      })
      expect(yield* until(5, () => connectedTo(node, "primary"))).toBe(true)
      control.silent = true
      // The heartbeat's request goes out; nothing comes back.
      yield* TestClock.adjust("100 seconds")
      stuck = true
      yield* TestClock.adjust("21 seconds")
      const status = yield* node.status
      // Let the close end before the test does.
      stuck = false
      yield* TestClock.adjust("10 seconds")
      expect(status).toMatchObject({ _tag: "Connecting", lastFailure: expect.stringContaining("nothing") })
    }).pipe(Effect.scoped)
  )

  it.effect("waits the reconnect time when a hub drops it right after taking it", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const hub = yield* hubAt(memory, PRIMARY)
      // Two gateways with one device UUID and VMAC (a copied folder): the hub replaces one with the other each time.
      const twin = { uuid: new Uint8Array(16).fill(0xee), vmac: Uint8Array.of(0x02, 7, 7, 7, 7, 7) }
      yield* connector(memory, "10.0.0.10", twin)
      yield* connector(memory, "10.0.0.11", twin)
      yield* until(120, () => Effect.succeed(false))
      // Without a wait they would replace each other hundreds of times; with it (10 s doubling) a handful.
      expect(hub.control.connects.length).toBeGreaterThan(2)
      expect(hub.control.connects.length).toBeLessThan(20)
    }).pipe(Effect.scoped)
  )
})
