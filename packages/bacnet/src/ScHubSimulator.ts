/**
 * A simulated BACnet/SC hub (ASHRAE 135-2020, Annex AB.5.2): the hub function a supervisory controller runs, on any
 * socket server, so the hub connector and the BACnet/SC datalink are tested without hardware (RULES.md R9.1).
 *
 * - Takes WebSocket connections with the `hub.bsc.bacnet.org` subprotocol, and Connect-Request on them: Connect-Accept,
 *   or a NAK of `node-duplicate-vmac` when another device (another UUID) holds the VMAC. The same device connecting
 *   again replaces its old connection.
 * - Forwards Encapsulated-NPDUs: to the destination VMAC with the origin set in place of it, or, for the Local
 *   Broadcast VMAC, to every other node with the origin added (AB.5.2.2). A destination it does not know is dropped.
 * - Answers Heartbeat-Request and Disconnect-Request.
 *
 * `control` lets a test refuse connections, go silent, drop every node, or send a node a message of its own.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { Deferred, type Duration, Effect, Exit, Option, Result, Scope } from "effect"
import * as Socket from "effect/socket/Socket"
import {
  BvlcScErrorCode,
  BvlcScFunction,
  BvlcScSubprotocol,
  type BvlcScMessage,
  decodeBvlcSc,
  encodeBvlcSc,
  formatVmac,
  isBroadcastVmac,
  nakFor
} from "./BvlcSc.ts"
import { acceptWebSocket, type WebSocketConnection } from "./WebSocket.ts"

export interface ScHubNode {
  readonly vmac: string
  readonly uuid: string
}

export interface ScHubControl {
  /** The nodes connected now. */
  readonly nodes: () => ReadonlyArray<ScHubNode>
  /** Every Connect-Request so far, by VMAC. */
  readonly connects: Array<string>
  /** Answer Connect-Request with this NAK error code instead of accepting. */
  refuseWith: number | undefined
  /** The error details of that NAK. */
  refuseDetails: string
  /** Answer nothing at all: neither Connect-Request nor heartbeats nor forwarding. */
  silent: boolean
  /** Close every node's connection, as a hub restart does. */
  readonly dropAll: () => Effect.Effect<void>
  /** Send a node, by VMAC, a message of the test's own. */
  readonly sendTo: (vmac: Uint8Array, message: BvlcScMessage) => Effect.Effect<boolean>
  /** Messages nodes sent the hub itself (not forwarded): heartbeats, Disconnect-Requests, NAKs, Advertisements. */
  readonly toHub: Array<BvlcScMessage>
  /**
   * Whether `connects` and `toHub` are kept (default true, for tests). A hub that runs for days (`simulate sc`) keeps
   * neither, so its memory does not grow with every heartbeat.
   */
  record: boolean
  /** Connections at once; more are closed as they come. Not set, any number. */
  maxConnections?: number
  /**
   * How long a connected node may send nothing before the hub asks it for a heartbeat (AB.6.3), and closes the
   * connection when none comes. Not set, for ever.
   */
  idleTimeout?: Duration.Input
}

/** How long a connection may stay without an accepted Connect-Request: longer than a node waits for its answer. */
const CONNECT_REQUEST_TIMEOUT = "15 seconds"

/** How long a silent node has to answer the hub's Heartbeat-Request. */
const HEARTBEAT_ANSWER_TIMEOUT = "30 seconds"

export const makeScHubControl = (): ScHubControl => {
  const control: ScHubControl = {
    nodes: () => [],
    connects: [],
    refuseWith: undefined,
    refuseDetails: "refused",
    silent: false,
    dropAll: () => Effect.void,
    sendTo: () => Effect.succeed(false),
    toHub: [],
    record: true
  }
  return control
}

interface Connected {
  readonly vmac: Uint8Array
  readonly uuid: string
  readonly ws: WebSocketConnection
  readonly scope: Scope.Closeable
}

const send = (ws: WebSocketConnection, message: BvlcScMessage) => ws.send(encodeBvlcSc(message)).pipe(Effect.ignore)

const HUB_VMAC = Uint8Array.of(0x02, 0x00, 0x00, 0x00, 0x00, 0x01)
const HUB_UUID = new Uint8Array(16).fill(0x5c)

/** Closes a connection the hub has no room for. A handler that only returned would leave it open. */
const turnAway = (socket: Socket.Socket) =>
  Effect.gen(function* () {
    const net = yield* Effect.serviceOption(NodeSocket.NetSocket)
    if (Option.isSome(net)) {
      net.value.destroy()
      return
    }
    // Elsewhere (an in-memory network), the portable way: end the socket's writer.
    const writer = yield* socket.writer
    yield* writer.write(new Socket.CloseEvent())
  }).pipe(Effect.scoped, Effect.ignore)

/** Run a hub on `server` until the scope closes. */
export const serveScHub = (
  server: {
    readonly run: <R, E, _>(
      handler: (socket: Socket.Socket) => Effect.Effect<_, E, R>
    ) => Effect.Effect<never, unknown, R>
  },
  control: ScHubControl = makeScHubControl()
) =>
  Effect.gen(function* () {
    const nodes = new Map<string, Connected>()
    let open = 0
    const hubScope = yield* Effect.scope

    Object.assign(control, {
      nodes: () => [...nodes.entries()].map(([vmac, node]) => ({ vmac, uuid: node.uuid })),
      dropAll: () =>
        Effect.gen(function* () {
          const all = [...nodes.values()]
          nodes.clear()
          for (const node of all) yield* Scope.close(node.scope, Exit.void)
        }),
      sendTo: (vmac: Uint8Array, message: BvlcScMessage) =>
        Effect.gen(function* () {
          const node = nodes.get(formatVmac(vmac))
          if (node === undefined) return false
          yield* send(node.ws, message)
          return true
        })
    })

    const serveOne = (socket: Socket.Socket) =>
      Effect.suspend(() => {
        if (control.maxConnections !== undefined && open >= control.maxConnections) return turnAway(socket)
        open++
        return serveNode(socket).pipe(Effect.ensuring(Effect.sync(() => open--)))
      })

    const serveNode = (socket: Socket.Socket) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(hubScope)
        const ws = yield* acceptWebSocket(socket, {
          protocols: [BvlcScSubprotocol.Hub],
          maxMessageBytes: 1 << 16,
          handshakeTimeout: "10 seconds"
        }).pipe(
          Scope.provide(scope),
          Effect.onError(() => Scope.close(scope, Exit.void))
        )
        let mine: string | undefined
        const closed = Effect.suspend(() => {
          if (mine !== undefined && nodes.get(mine)?.ws === ws) nodes.delete(mine)
          return Scope.close(scope, Exit.void)
        })
        const serve = Effect.gen(function* () {
          const connected = yield* Deferred.make<void>()
          yield* Deferred.await(connected).pipe(
            Effect.timeoutOption(CONNECT_REQUEST_TIMEOUT),
            Effect.flatMap((inTime) => (Option.isNone(inTime) ? closed : Effect.void)),
            Effect.forkIn(scope)
          )
          // A node that only listens sends nothing for as long as its own heartbeat lets it (up to an hour), so a
          // silent one is asked before it is let go.
          const heard =
            control.idleTimeout === undefined
              ? Effect.asSome(ws.receive)
              : Effect.timeoutOption(ws.receive, control.idleTimeout)
          const next = Effect.flatMap(heard, (received) =>
            Option.isSome(received)
              ? Effect.succeed(received)
              : send(ws, { messageId: 0, body: { _tag: "HeartbeatRequest" } }).pipe(
                  Effect.andThen(Effect.timeoutOption(ws.receive, HEARTBEAT_ANSWER_TIMEOUT))
                )
          )
          while (true) {
            const received = yield* next
            if (Option.isNone(received)) return
            const bytes = received.value
            if (control.silent) continue
            const decoded = decodeBvlcSc(bytes)
            if (Result.isFailure(decoded)) continue
            const message = decoded.success
            const body = message.body
            if (body._tag === "ConnectRequest") {
              const vmac = formatVmac(body.vmac)
              const uuid = Buffer.from(body.uuid).toString("hex")
              if (control.record) control.connects.push(vmac)
              const holder = nodes.get(vmac)
              const refusal =
                control.refuseWith ??
                (holder !== undefined && holder.uuid !== uuid ? BvlcScErrorCode["node-duplicate-vmac"] : undefined)
              if (refusal !== undefined) {
                yield* send(
                  ws,
                  nakFor(
                    { function: BvlcScFunction.ConnectRequest, messageId: message.messageId },
                    refusal,
                    control.refuseDetails
                  )
                )
                continue
              }
              // The same device again: its old connection is replaced.
              if (holder !== undefined) yield* Scope.close(holder.scope, Exit.void)
              // The node under another VMAC: it has one at a time.
              if (mine !== undefined && mine !== vmac && nodes.get(mine)?.ws === ws) nodes.delete(mine)
              mine = vmac
              yield* Deferred.succeed(connected, undefined)
              nodes.set(vmac, { vmac: body.vmac, uuid, ws, scope })
              yield* send(ws, {
                messageId: message.messageId,
                body: {
                  _tag: "ConnectAccept",
                  vmac: HUB_VMAC,
                  uuid: HUB_UUID,
                  maxBvlcLength: 1600,
                  maxNpduLength: 1497
                }
              })
            } else if (body._tag === "HeartbeatRequest") {
              if (control.record) control.toHub.push(message)
              yield* send(ws, { messageId: message.messageId, body: { _tag: "HeartbeatAck" } })
            } else if (body._tag === "DisconnectRequest") {
              if (control.record) control.toHub.push(message)
              yield* send(ws, { messageId: message.messageId, body: { _tag: "DisconnectAck" } })
              return
            } else if (body._tag === "EncapsulatedNpdu") {
              const sender = mine === undefined ? undefined : nodes.get(mine)
              if (sender === undefined || sender.ws !== ws || message.destination === undefined) continue
              const origin = sender.vmac
              if (isBroadcastVmac(message.destination)) {
                for (const [vmac, node] of nodes) {
                  if (vmac !== mine) yield* send(node.ws, { ...message, origin })
                }
              } else {
                const target = nodes.get(formatVmac(message.destination))
                const { destination: _, ...forwarded } = message
                if (target !== undefined) yield* send(target.ws, { ...forwarded, origin })
              }
            } else {
              if (control.record) control.toHub.push(message)
            }
          }
        })
        return yield* serve.pipe(Effect.ensuring(closed))
      }).pipe(
        Effect.catchTag("WebSocketError", () => Effect.void),
        Effect.ignore
      )

    return yield* server.run(serveOne)
  })
