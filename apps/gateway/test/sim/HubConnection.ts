/**
 * The BACnet/SC hub connection in a small world of its own: the gateway's connector with a primary and a failover hub
 * and a node on each hub that listens, over an in-memory network that takes its time. Hubs go down and come back, fall
 * silent, refuse the gateway, or let it go, also right after they took it; cables are pulled. The connector, the
 * WebSocket under it and the hubs are the real ones (packages/bacnet: ScHubConnector.ts, WebSocket.ts,
 * ScHubSimulator.ts).
 *
 * The rules are those of the TLA+ model (test/tla/sc-hub/ScHub.tla), checked here on the code: the model takes a
 * connect and a disconnect for one step each, here a fault hits them halfway. And two of its own: no connection is
 * left open beside the one in use, and what is sent while a hub holds the gateway arrives.
 *
 * Not tried: TLS, bytes that are no BACnet/SC, and a clock that jumps (the connector reads only the monotonic one).
 */
import {
  BROADCAST_VMAC,
  BvlcScErrorCode,
  BvlcScSubprotocol,
  formatVmac,
  makeScHubConnector,
  makeScHubControl,
  openWebSocket,
  type ScHubConnector,
  type ScHubControl,
  type ScHubRole,
  type ScHubStatus,
  serveScHub
} from "@ot-gateway/bacnet"
import { makeMemoryNetwork } from "@ot-gateway/core"
import { Effect, Exit, Logger, Queue, Random, Scope } from "effect"
import * as Socket from "effect/socket/Socket"
import { TestClock } from "effect/testing"
import { seeded } from "./Seeded.ts"

/** What a run came across, so a set of runs can say that it tried what it is for. */
export const emptyCounts = () => ({
  /** Connections a hub took, by hub, and changes from the failover back to the primary. */
  primary: 0,
  failover: 0,
  backToPrimary: 0,
  /** Connections that ended within a heartbeat timeout of their start. */
  shortLived: 0,
  /** Attempts that found no hub at all, so the connector waited. */
  waits: 0,
  hubsDown: 0,
  hubsSilent: 0,
  /** Of those, the ones that no longer read either. */
  hubsStuck: 0,
  hubsRefusing: 0,
  /** The hub let the gateway go: it closed the socket, or said Disconnect-Request. */
  dropped: 0,
  disconnected: 0,
  /** Dropped again each time it had just taken it. */
  flapping: 0,
  /** The failover dropped it while the primary's answer was on its way. */
  crossed: 0,
  cablesPulled: 0,
  /** Another node had the gateway's VMAC. */
  duplicates: 0,
  sent: 0,
  arrived: 0,
  /** Sends refused, since no hub held the gateway. */
  notSent: 0
})
export type Counts = ReturnType<typeof emptyCounts>

export interface HubConnectionRun {
  readonly violations: ReadonlyArray<string>
  readonly counts: Counts
  /** What happened, in order, with the virtual millisecond: what a failing seed is read by. */
  readonly trace: ReadonlyArray<string>
}

const HEARTBEAT = 60_000
const MIN_RECONNECT = 10_000
const MAX_RECONNECT = 600_000
const ANSWER_WAIT = 10_000
/** Everything the network adds to one exchange, and more. */
const SLACK = 3_000
/** The longest round: both hubs dialled, upgraded and asked in vain, each to its deadline. */
const ROUND = 2 * (5_000 + 10_000 + ANSWER_WAIT)
/** From when a hub has been fit without a break, the connector must have found it. */
const FOUND_AFTER = 2 * HEARTBEAT + MAX_RECONNECT + ROUND + SLACK

const GATEWAY = "10.0.0.10"
const LISTENER = "10.0.0.11"
const hubIps = { primary: "10.0.0.2", failover: "10.0.0.3" } as const
const roles = ["primary", "failover"] as const
const GATEWAY_UUID = new Uint8Array(16).fill(1)
const GATEWAY_VMAC = Uint8Array.of(0x02, 1, 2, 3, 4, 5)

const ACTIVE_MS = 2 * 3_600_000
const QUIET_MS = FOUND_AFTER + 60_000

const eventLoopTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

const connectedAt = (status: ScHubStatus) => (status._tag === "Connected" ? status.since : undefined)

/** One hub, and since when it could hold the gateway without a break. */
interface Hub {
  readonly role: ScHubRole
  control: ScHubControl
  scope: Scope.Closeable | undefined
  cutOff: boolean
  /** Silent, and it no longer reads what it is sent either. */
  stuck: boolean
  /** Drops the gateway each time it has taken it, until then. */
  flapsUntil: number
  fitSince: number
  /** When it last held the gateway and answered it. */
  heldAt: number
  /** Since when it holds a gateway that uses the other hub; undefined when it does not. */
  besideSince: number | undefined
}

const newHub = (role: ScHubRole): Hub => ({
  role,
  control: makeScHubControl(),
  scope: undefined,
  cutOff: false,
  stuck: false,
  flapsUntil: 0,
  fitSince: 0,
  heldAt: 0,
  besideSince: undefined
})

export const simulateHubConnection = (seed: number) =>
  Effect.gen(function* () {
    const random = seeded(seed)
    const between = (low: number, high: number) => Math.round(low + random() * (high - low))
    const chance = (share: number) => random() < share
    const testClock = yield* TestClock.testClockWith(Effect.succeed)
    const now = () => testClock.currentTimeMillisUnsafe()

    const counts = emptyCounts()
    const violations: Array<string> = []
    const trace: Array<string> = []
    const note = (what: string) => void trace.push(`${now()} ${what}`)
    const violated = (what: string) => {
      note(`VIOLATED ${what}`)
      violations.push(`at ${now()} ms: ${what}`)
    }

    // --- The network and the hubs --------------------------------------------------------------------------------
    const memory = makeMemoryNetwork(random)
    let gatewayCutOff = false
    const latency = Effect.suspend(() => Effect.sleep(chance(0.05) ? between(100, 900) : between(1, 30)))

    const taken = <A, E>(role: ScHubRole, write: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        yield* latency
        while (hubs[role].stuck) yield* Effect.sleep(between(200, 1_000))
        return yield* write
      })

    /** Each way takes its time, and a hub that no longer reads takes nothing. */
    const slow = (socket: Socket.Socket, role: ScHubRole) =>
      Socket.make({
        reader: Effect.map(Effect.andThen(latency, socket.reader), (reader) => ({
          ...reader,
          pull: Effect.tap(reader.pull, () => latency)
        })),
        writer: Effect.map(socket.writer, (writer) => ({
          write: (chunk) => taken(role, writer.write(chunk)),
          writeAll: (chunks) => taken(role, writer.writeAll(chunks))
        }))
      })

    const dialFrom = (ip: string, role: ScHubRole) =>
      Effect.flatMap(memory.host(ip).tcp({ host: hubIps[role], port: 4443, openTimeout: "5 seconds" }), (socket) =>
        openWebSocket(slow(socket, role), {
          host: "hub.test",
          path: "/",
          protocols: [BvlcScSubprotocol.Hub],
          maxMessageBytes: 1600,
          handshakeTimeout: "10 seconds"
        })
      )

    const hubs = { primary: newHub("primary"), failover: newHub("failover") }

    const startHub = (hub: Hub) =>
      Effect.gen(function* () {
        if (hub.scope !== undefined) return
        hub.control = makeScHubControl()
        hub.stuck = false
        hub.scope = yield* Scope.make()
        hub.fitSince = now()
        const server = yield* memory.listen(hubIps[hub.role], 4443).pipe(Scope.provide(hub.scope))
        yield* serveScHub(server, hub.control).pipe(Effect.forkIn(hub.scope))
        note(`the ${hub.role} is up`)
      })
    const stopHub = (hub: Hub) =>
      Effect.gen(function* () {
        const { scope } = hub
        if (scope === undefined) return
        hub.scope = undefined
        note(`the ${hub.role} goes down`)
        yield* Scope.close(scope, Exit.void)
      })

    const uuid = Buffer.from(GATEWAY_UUID).toString("hex")
    const nodesOf = (hub: Hub) =>
      hub.scope === undefined ? [] : hub.control.nodes().filter((node) => node.uuid === uuid)
    /** Up, on the network and willing: it takes the gateway and answers it. */
    const isFit = (hub: Hub) =>
      hub.scope !== undefined &&
      !hub.cutOff &&
      !gatewayCutOff &&
      !hub.control.silent &&
      hub.control.refuseWith === undefined &&
      now() >= hub.flapsUntil

    // --- The gateway, and a listener on each hub -----------------------------------------------------------------
    let status: ScHubStatus = { _tag: "Connecting" }
    let connectedSince = 0
    /** Since when no hub has held it. */
    let looksSince = 0
    /** After a connection that ended at once: no attempt before this. */
    let pacedUntil = 0

    const dial = (role: ScHubRole) =>
      Effect.suspend(() => {
        if (status._tag !== "Connected" && now() < pacedUntil) {
          violated(`the ${role} is tried ${pacedUntil - now()} ms too early after a connection that ended at once`)
        }
        return dialFrom(GATEWAY, role)
      })
    const timing = {
      maxBvlcLength: 1600,
      maxNpduLength: 1497,
      connectWaitTimeout: ANSWER_WAIT,
      disconnectWaitTimeout: ANSWER_WAIT,
      heartbeatTimeout: HEARTBEAT,
      minimumReconnect: MIN_RECONNECT,
      maximumReconnect: MAX_RECONNECT,
      metrics: false
    }
    for (const hub of [hubs.primary, hubs.failover]) if (chance(0.8)) yield* startHub(hub)

    /** What each hub's listener heard, by the number in the NPDU. */
    const heard = { primary: new Set<number>(), failover: new Set<number>() }
    const listening = new Map<ScHubRole, ScHubConnector>()
    const listeners = yield* Scope.make()
    for (const [index, role] of roles.entries()) {
      const listener = yield* makeScHubConnector({
        ...timing,
        maximumReconnect: 60_000,
        dial: () => dialFrom(LISTENER, role),
        hasFailover: false,
        uuid: new Uint8Array(16).fill(2 + index),
        // Now and then the gateway's own, so that whoever comes second must take another.
        ...(chance(0.3) ? { vmac: GATEWAY_VMAC } : {})
      }).pipe(Scope.provide(listeners))
      listening.set(role, listener)
      yield* Queue.take(listener.received).pipe(
        Effect.tap(({ npdu }) =>
          Effect.sync(() => heard[role].add(new DataView(npdu.buffer, npdu.byteOffset).getUint32(2)))
        ),
        Effect.forever,
        Effect.forkIn(listeners)
      )
    }

    const life = yield* Scope.make()
    const gateway: ScHubConnector = yield* makeScHubConnector({
      ...timing,
      dial,
      hasFailover: true,
      uuid: GATEWAY_UUID,
      vmac: GATEWAY_VMAC
    }).pipe(Scope.provide(life))

    const hubInUse = () => (status._tag === "Connected" ? status.hub : undefined)

    const drop = (hub: Hub) =>
      Effect.gen(function* () {
        const [node] = nodesOf(hub)
        if (node === undefined) return false
        hub.fitSince = now()
        if (chance(0.5)) {
          note(`the ${hub.role} says Disconnect-Request to the gateway`)
          counts.disconnected++
          const vmac = Uint8Array.from(Buffer.from(node.vmac.replaceAll(":", ""), "hex"))
          yield* hub.control.sendTo(vmac, { messageId: between(0, 0xff_ff), body: { _tag: "DisconnectRequest" } })
        } else {
          note(`the ${hub.role} drops its nodes`)
          counts.dropped++
          yield* hub.control.dropAll()
        }
        return true
      })

    let primaryHeld = false
    /** The primary has just taken the gateway, which does not know yet: now and then the failover drops it here. */
    const cross = Effect.gen(function* () {
      const holds = nodesOf(hubs.primary).length > 0
      const takes = holds && !primaryHeld && hubInUse() === "failover"
      primaryHeld = holds
      if (takes && now() < ACTIVE_MS && chance(0.7) && (yield* drop(hubs.failover))) counts.crossed++
    })

    // --- What must hold at every moment --------------------------------------------------------------------------
    const check = Effect.gen(function* () {
      const before = status
      status = yield* gateway.status
      const connection = status._tag === "Connected" ? status : undefined
      const last = before._tag === "Connected" ? before : undefined
      if (last !== undefined && last.since !== connection?.since) {
        note(`the gateway left the ${last.hub}`)
        looksSince = now()
        // In whole milliseconds, as the connector counts: a jittered sleep ends between two of them.
        if (Math.floor(now()) - Math.floor(connectedSince) < HEARTBEAT) {
          counts.shortLived++
          if (connection === undefined) pacedUntil = now() + MIN_RECONNECT / 2
        }
      }
      if (connection !== undefined && connection.since !== last?.since) {
        note(`the gateway is on the ${connection.hub} as ${connection.vmac}`)
        counts[connection.hub]++
        if (last?.hub === "failover" && connection.hub === "primary") counts.backToPrimary++
        if (connection.vmac !== formatVmac(GATEWAY_VMAC)) counts.duplicates++
        connectedSince = now()
        hubs[connection.hub].heldAt = now()
        pacedUntil = 0
      }
      if (status._tag === "Disconnected" && before._tag !== "Disconnected") counts.waits++

      for (const role of roles) {
        const hub = hubs[role]
        if (!isFit(hub)) hub.fitSince = Number.POSITIVE_INFINITY
        else if (hub.fitSince === Number.POSITIVE_INFINITY) hub.fitSince = now()
        const holds = nodesOf(hub)
        const answers = hub.scope !== undefined && !hub.cutOff && !gatewayCutOff && !hub.control.silent
        if (answers && holds.some((node) => node.vmac === connection?.vmac)) hub.heldAt = now()
        // ClaimIsHeld.
        if (connection?.hub === role && now() > hub.heldAt + 2 * HEARTBEAT + SLACK) {
          violated(`the gateway says the ${role} holds it, which it has not since ${hub.heldAt}`)
          hub.heldAt = now()
        }
        // OneHub: Disconnect-Request, its ACK, then the socket.
        const beside = connection !== undefined && connection.hub !== role && holds.length > 0 && answers
        hub.besideSince = beside && connection.hub === "primary" ? (hub.besideSince ?? now()) : undefined
        if (hub.besideSince !== undefined && now() > hub.besideSince + ANSWER_WAIT + SLACK) {
          violated(`the ${role} still holds the gateway, which is on the primary`)
          hub.besideSince = now()
        }
        // PrimaryPreferred, and the failover rather than nothing.
        const missed = role === "failover" ? Math.max(hub.fitSince, looksSince) : hub.fitSince
        if (now() > missed + FOUND_AFTER && connection?.hub !== role && connection?.hub !== "primary") {
          violated(`the ${role} has been fit since ${hub.fitSince}, and the gateway is on ${connection?.hub ?? "none"}`)
          hub.fitSince = now()
        }
      }
    })

    // --- The faults and the traffic ------------------------------------------------------------------------------
    const isOver = () => now() >= ACTIVE_MS

    const repair = (hub: Hub) =>
      Effect.suspend(() => {
        hub.control.silent = false
        hub.stuck = false
        hub.control.refuseWith = undefined
        hub.flapsUntil = 0
        hub.cutOff = false
        memory.partition(hubIps[hub.role], false)
        return startHub(hub)
      })

    const faults = Effect.gen(function* () {
      while (!isOver()) {
        // Now and then nothing happens for so long that the reconnect wait is at its longest.
        yield* Effect.sleep(chance(0.1) ? between(600_000, 2_000_000) : between(10, chance(0.5) ? 5_000 : 200_000))
        const hub = hubs[chance(0.6) ? "primary" : "failover"]
        const roll = random()
        // What is broken is as a rule repaired before the next thing breaks, or no hub would hold the gateway for long.
        if (gatewayCutOff && chance(0.7)) {
          gatewayCutOff = false
          note("the gateway's cable is back")
          memory.partition(GATEWAY, false)
        } else if (hub.scope !== undefined && now() >= hub.flapsUntil && !isFit(hub) && chance(0.6)) {
          yield* repair(hub)
          note(`the ${hub.role} works again`)
        } else if (hub.scope === undefined) {
          yield* startHub(hub)
        } else if (roll < 0.25) {
          counts.hubsDown++
          yield* stopHub(hub)
        } else if (roll < 0.4) {
          hub.control.silent = !hub.control.silent
          hub.stuck = hub.control.silent && chance(0.5)
          if (hub.control.silent) counts.hubsSilent++
          if (hub.stuck) counts.hubsStuck++
          note(
            `the ${hub.role} ${hub.stuck ? "reads and says nothing any more" : hub.control.silent ? "falls silent" : "answers again"}`
          )
        } else if (roll < 0.5) {
          const refuses = hub.control.refuseWith === undefined
          hub.control.refuseWith = refuses ? BvlcScErrorCode["not-a-bacnet-sc-hub"] : undefined
          if (refuses) counts.hubsRefusing++
          note(`the ${hub.role} ${refuses ? "refuses new nodes" : "takes nodes again"}`)
        } else if (roll < 0.7) {
          yield* drop(hub)
        } else if (roll < 0.75) {
          hub.flapsUntil = now() + between(10_000, 400_000)
          note(`the ${hub.role} drops the gateway each time it has taken it, until ${hub.flapsUntil}`)
        } else if (roll < 0.9) {
          hub.cutOff = !hub.cutOff
          if (hub.cutOff) counts.cablesPulled++
          note(`the ${hub.role}'s cable is ${hub.cutOff ? "pulled" : "back"}`)
          memory.partition(hubIps[hub.role], hub.cutOff)
        } else {
          gatewayCutOff = !gatewayCutOff
          if (gatewayCutOff) counts.cablesPulled++
          note(`the gateway's cable is ${gatewayCutOff ? "pulled" : "back"}`)
          memory.partition(GATEWAY, gatewayCutOff)
        }
      }
      // All is well from here on.
      for (const role of roles) yield* repair(hubs[role])
      gatewayCutOff = false
      memory.partition(GATEWAY, false)
      note("everything works again")
    })

    const flaps = Effect.gen(function* () {
      while (!isOver()) {
        yield* Effect.sleep(between(100, 3_000))
        for (const role of roles) {
          if (now() < hubs[role].flapsUntil && (yield* drop(hubs[role]))) counts.flapping++
        }
      }
    })

    let numbers = 0
    /** Something to say now and then: it must arrive when the hub held both ends all the while. */
    const traffic = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(between(1_000, 60_000))
        const number = ++numbers
        const npdu = new Uint8Array(6)
        npdu[0] = 1
        new DataView(npdu.buffer).setUint32(2, number)
        const at = status._tag === "Connected" ? status : undefined
        const hub = at === undefined ? undefined : hubs[at.hub]
        const listenerThere = () => hub !== undefined && hub.scope !== undefined && hub.control.nodes().length > 1
        const well = hub !== undefined && isFit(hub) && nodesOf(hub).length > 0 && listenerThere()
        // A listener that connects anew meanwhile hears nothing in between, with a node on the hub before and after.
        const listenerSince = Effect.suspend(() => {
          const listener = hub === undefined ? undefined : listening.get(hub.role)
          return listener === undefined ? Effect.succeed(undefined) : Effect.map(listener.status, connectedAt)
        })
        const heardSince = yield* listenerSince
        const { control } = hub ?? {}
        const sent = yield* Effect.exit(gateway.send(BROADCAST_VMAC, npdu))
        if (Exit.isFailure(sent)) {
          counts.notSent++
          const why = String(sent.cause)
          // The hub has not read for as long as a write may take: it is gone when the heartbeat says so.
          if (why.includes("the hub took no message")) continue
          // Only the connection it was sent on counts: another may have begun since.
          const since = at?.since
          if (since === undefined) continue
          // A socket that has just ended is noticed in a moment; that there is none to send on is known.
          if (!why.includes("no BACnet/SC hub holds the gateway")) yield* Effect.sleep(SLACK)
          if (connectedAt(yield* gateway.status) === since)
            violated(`the gateway is connected and does not send: ${why}`)
          continue
        }
        counts.sent++
        yield* Effect.sleep(SLACK)
        if (hub !== undefined && heard[hub.role].has(number)) counts.arrived++
        else if (
          well &&
          hub.control === control &&
          hub.fitSince < now() - SLACK - 1_000 &&
          listenerThere() &&
          heardSince !== undefined &&
          heardSince === (yield* listenerSince) &&
          at?.since === connectedAt(yield* gateway.status)
        ) {
          violated(`what the gateway sent through the ${hub.role} did not arrive`)
        }
      }
    })

    const people = [yield* Effect.forkDetach(faults), yield* Effect.forkDetach(flaps)]
    yield* Effect.forkIn(traffic, listeners)

    /** From one sleep's end to the next, everything that follows from it done in between (`ConfigSaves.ts`). */
    const settle = Effect.promise(async () => {
      await eventLoopTurn()
      await eventLoopTurn()
    })
    const runUntil = (end: number, each: Effect.Effect<void> = Effect.andThen(check, cross)) =>
      Effect.gen(function* () {
        while (true) {
          const next = testClock.stateUnsafe().sleeps[0]
          if (next === undefined || next[0] > end) break
          yield* testClock.setTime(next[0])
          yield* settle
          yield* each
        }
        yield* testClock.setTime(end)
      })
    yield* settle
    yield* runUntil(ACTIVE_MS + 2_000_000)
    for (const fiber of people) if (fiber.pollUnsafe() === undefined) violated("the faults never ended")
    yield* runUntil(now() + QUIET_MS)

    if (hubInUse() !== "primary") violated("the gateway is not on the primary at the end")
    const open = memory.stats().openEnds.get(GATEWAY) ?? 0
    if (open !== 1) violated(`the gateway has ${open} connections open at the end, not one`)

    // A gateway that stops says so to the hub, and leaves nothing open.
    yield* Effect.forkDetach(Scope.close(life, Exit.void))
    yield* runUntil(now() + ANSWER_WAIT + SLACK, Effect.void)
    if (memory.stats().openEnds.has(GATEWAY)) violated("a stopped gateway leaves a connection open")
    if (!hubs.primary.control.toHub.some((message) => message.body._tag === "DisconnectRequest")) {
      violated("a stopped gateway did not say Disconnect-Request")
    }

    const run: HubConnectionRun = { violations: [...violations], counts: { ...counts }, trace: [...trace] }
    yield* Effect.forkDetach(Scope.close(listeners, Exit.void))
    for (const role of roles) yield* Effect.forkDetach(stopHub(hubs[role]))
    yield* runUntil(now() + 60_000, Effect.void)
    return run
  }).pipe(Random.withSeed(seed), Effect.provide(Logger.layer([])), Effect.provide(TestClock.layer()))
