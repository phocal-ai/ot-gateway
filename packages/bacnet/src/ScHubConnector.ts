/**
 * The hub connector of a BACnet/SC node (ASHRAE 135-2020, Annex AB.5.3 and AB.6): the gateway's one connection to
 * the site's hub, through which it reaches every other node.
 *
 * - **Connecting.** The primary hub first, then the failover hub when one is configured. A connection is a WebSocket
 *   (`hub.bsc.bacnet.org`) followed by Connect-Request, which the hub answers with Connect-Accept within the connect
 *   wait timeout (AB.6.2.2). When neither hub takes the node, it waits the reconnect time, from the minimum doubling
 *   up to the maximum, jittered, and starts over with the primary. A hub that drops the node within a heartbeat
 *   timeout of taking it counts as a failed round too, so two gateways with one UUID cannot make it spin.
 * - **Duplicate VMAC.** A hub that already has a node with the gateway's VMAC refuses it with `node-duplicate-vmac`.
 *   The gateway then picks a new random VMAC (AB.1.5.2) and asks again, at most three times per attempt.
 * - **Failover.** While connected to the failover hub, the primary is tried again at the reconnect time, and taken as
 *   soon as it accepts: the primary carries the traffic from then on, and the failover connection is closed with
 *   Disconnect-Request beside it.
 * - **Heartbeat.** When nothing has been received for the heartbeat timeout, Heartbeat-Request goes out (AB.6.3). A
 *   hub from which nothing at all arrives for twice the heartbeat timeout is taken as gone: the connection is closed
 *   and the connector starts over.
 * - **Messages.** Encapsulated-NPDUs go out through `send`, to a VMAC or to the Local Broadcast VMAC, and the ones
 *   that arrive wait in `received` (at most 256; more are dropped and counted). Advertisement-Solicitation is
 *   answered, Address-Resolution is refused because this node takes no direct connections, a message with an option
 *   the node must understand and does not is refused, and a unicast message that cannot be read gets a NAK
 *   (AB.3.1.5).
 * - **Disconnect.** A hub's Disconnect-Request is acknowledged and ends the connection. Closing the connector's scope
 *   sends Disconnect-Request and waits at most the disconnect wait timeout for its ACK (AB.6.2.4).
 *
 * `status` says where the connector stands, for the status page, doctor and the log. Every attempt is counted in
 * `ot_gateway_bacnet_sc_connects` by hub and outcome, and `ot_gateway_bacnet_sc_connected` is 1 while a hub holds
 * the node. test/tla/sc-hub models the connection's life.
 */
import {
  bacnetScConnected,
  bacnetScConnects,
  bacnetScReceivedDropped,
  monotonicMillis,
  peerText
} from "@ot-gateway/core"
import { Duration, Effect, Exit, Fiber, Metric, Option, Queue, Random, Result, Schema, Scope } from "effect"
import {
  answerWithNak,
  BvlcScErrorCode,
  BvlcScFunction,
  bvlcScFunctionName,
  bvlcScFunctionOf,
  type BvlcScMessage,
  BvlcScOptionType,
  decodeBvlcSc,
  encodeBvlcSc,
  formatVmac,
  headerMarkerOf,
  HubConnectionStatus,
  isBroadcastVmac,
  nakFor,
  optionNotUnderstood,
  VMAC_LENGTH
} from "./BvlcSc.ts"
import { tryEncode } from "./Encoding.ts"
import type { WebSocketConnection, WebSocketError } from "./WebSocket.ts"

export type ScHubRole = "primary" | "failover"

/** Why an attempt to connect to a hub failed. */
export class ScHubConnectError extends Schema.TaggedError<ScHubConnectError>()("ScHubConnectError", {
  hub: Schema.Literals(["primary", "failover"]),
  /** `connect`: TCP or TLS; `websocket`: the upgrade; `timeout`: no Connect-Accept; `refused`: a NAK. */
  reason: Schema.Literals(["connect", "websocket", "timeout", "refused", "duplicate-vmac"]),
  message: Schema.String
}) {}

/** A message the node cannot send at all: an NPDU longer than the hub takes, or one that cannot be encoded. */
export class ScSendRefused extends Schema.TaggedError<ScSendRefused>()("ScSendRefused", {
  message: Schema.String
}) {}

/** Options the connector cannot run with: a device UUID or a VMAC of the wrong length. */
export class ScHubConfigInvalid extends Schema.TaggedError<ScHubConfigInvalid>()("ScHubConfigInvalid", {
  message: Schema.String
}) {}

/** `send` while no hub holds the node, or a send the hub did not take in time. */
export class ScNotConnected extends Schema.TaggedError<ScNotConnected>()("ScNotConnected", {
  message: Schema.String
}) {}

export type ScHubStatus =
  | { readonly _tag: "Connecting"; readonly lastFailure?: string }
  | {
      readonly _tag: "Connected"
      readonly hub: ScHubRole
      /** The node's VMAC on this connection. */
      readonly vmac: string
      /** The hub's own VMAC and the largest NPDU it takes. */
      readonly hubVmac: string
      readonly maxNpduLength: number
      /** Monotonic milliseconds. */
      readonly since: number
      /** On the failover hub: why the primary did not take the node. */
      readonly primaryFailure?: string
    }
  /** Neither hub took the node; the next attempt is due at `retryAt` (monotonic milliseconds). */
  | { readonly _tag: "Disconnected"; readonly lastFailure: string; readonly retryAt: number }

/** An Encapsulated-NPDU that arrived through the hub. */
export interface ScReceivedNpdu {
  /** The node that sent it, or the hub's VMAC for an NPDU from the hub itself. */
  readonly origin: Uint8Array
  readonly npdu: Uint8Array
  /** Whether it was sent to the Local Broadcast VMAC. */
  readonly broadcast: boolean
}

export interface ScHubConnectorOptions {
  /**
   * Opens the WebSocket to a hub, in the scope given; `dialWebSocket` with the hub's URI and the node's TLS. It must
   * end within its own deadlines (`dialWebSocket`'s `openTimeout` and `handshakeTimeout`): the connector adds none.
   */
  readonly dial: (hub: ScHubRole) => Effect.Effect<WebSocketConnection, WebSocketError, Scope.Scope>
  readonly hasFailover: boolean
  /** The device UUID (AB.1.5.3): the same for the device's whole life. */
  readonly uuid: Uint8Array
  /** A fixed VMAC; a random one when absent, and always after a duplicate. */
  readonly vmac?: Uint8Array
  /** The largest BVLC message and NPDU the node takes (AB.6.2.2); the WebSocket limit must allow the first. */
  readonly maxBvlcLength: number
  readonly maxNpduLength: number
  readonly connectWaitTimeout: Duration.Input
  readonly disconnectWaitTimeout: Duration.Input
  readonly heartbeatTimeout: Duration.Input
  readonly minimumReconnect: Duration.Input
  readonly maximumReconnect: Duration.Input
  /**
   * Whether this node counts in the gateway's BACnet/SC metrics (default true). A node of its own beside the gateway's
   * (the status page's device test) leaves them alone: its connects and its end are not the gateway's.
   */
  readonly metrics?: boolean
}

export interface ScHubConnector {
  readonly status: Effect.Effect<ScHubStatus>
  /** How many times a hub has taken the node: it goes up with every new connection, whose VMAC may be another. */
  readonly session: Effect.Effect<number>
  /** Send an NPDU to a node's VMAC, or to `BROADCAST_VMAC`. Fails at once while no hub holds the node. */
  readonly send: (destination: Uint8Array, npdu: Uint8Array) => Effect.Effect<void, ScNotConnected | ScSendRefused>
  /** NPDUs from other nodes, oldest first. */
  readonly received: Queue.Dequeue<ScReceivedNpdu>
}

/** NPDUs waiting to be taken; more are dropped, since the hub connection must keep being read. */
const RECEIVED_CAPACITY = 256
/** New VMACs tried in one attempt after `node-duplicate-vmac`. */
const DUPLICATE_RETRIES = 3
/** The device UUID's length (AB.1.5.3). */
const UUID_LENGTH = 16
/** AB.3.1.5: a node that takes no direct connections refuses Address-Resolution with this code, class COMMUNICATION. */
const OPTIONAL_FUNCTIONALITY_NOT_SUPPORTED = 45

/** A random VMAC (AB.1.5.2, RANDOM-48): six random bytes with B'0010' as the first byte's low four bits. */
export const randomVmac: Effect.Effect<Uint8Array> = Effect.gen(function* () {
  const bytes = new Uint8Array(VMAC_LENGTH)
  for (let i = 0; i < VMAC_LENGTH; i++) bytes[i] = yield* Random.nextIntBetween(0, 255)
  bytes[0] = ((bytes[0] ?? 0) & 0xf0) | 0x02
  return bytes
})

const millisOf = (input: Duration.Input) => Duration.toMillis(Duration.fromInputUnsafe(input))

const encode = (message: BvlcScMessage) => tryEncode(() => encodeBvlcSc(message))

const count = (hub: ScHubRole, outcome: string) =>
  Metric.update(Metric.withAttributes(bacnetScConnects, { hub, outcome }), 1)

const setConnected = (hub: ScHubRole, connected: boolean) =>
  Metric.update(Metric.withAttributes(bacnetScConnected, { hub }), connected ? 1 : 0)

interface Session {
  readonly hub: ScHubRole
  /** Holds the WebSocket: closing it closes the connection. */
  readonly scope: Scope.Closeable
  readonly ws: WebSocketConnection
  readonly vmac: Uint8Array
  readonly hubVmac: Uint8Array
  readonly maxNpduLength: number
  /** The message id of a Disconnect-Request from the hub whose ACK has not been written yet. */
  ackOwed?: number
}

/** Runs the hub connector for as long as the current scope lives. */
export const makeScHubConnector = Effect.fn("makeScHubConnector")(function* (options: ScHubConnectorOptions) {
  if (options.uuid.length !== UUID_LENGTH) {
    return yield* new ScHubConfigInvalid({
      message: `the device UUID has ${options.uuid.length} bytes; it must have ${UUID_LENGTH}`
    })
  }
  if (options.vmac !== undefined && options.vmac.length !== VMAC_LENGTH) {
    return yield* new ScHubConfigInvalid({
      message: `the VMAC has ${options.vmac.length} bytes; it must have ${VMAC_LENGTH}`
    })
  }
  // Every connection lives in a scope of its own under this one, which the connector closes itself, after it has
  // stopped its loop and said Disconnect-Request: the connector's own scope would close them first.
  const sessions = yield* Scope.make()
  const received = yield* Queue.make<ScReceivedNpdu>({ capacity: RECEIVED_CAPACITY, strategy: "dropping" })
  const heartbeatMillis = millisOf(options.heartbeatTimeout)
  const minimumReconnect = millisOf(options.minimumReconnect)
  const maximumReconnect = millisOf(options.maximumReconnect)
  let status: ScHubStatus = { _tag: "Connecting" }
  const counts = options.metrics !== false
  const countConnect = (hub: ScHubRole, outcome: string) => (counts ? count(hub, outcome) : Effect.void)
  const markConnected = (hub: ScHubRole, connected: boolean) => (counts ? setConnected(hub, connected) : Effect.void)
  let current: Session | undefined
  let sessionsStarted = 0
  let vmac = options.vmac ?? (yield* randomVmac)
  let messageId = yield* Random.nextIntBetween(0, 0xff_ff)
  const nextMessageId = () => {
    messageId = (messageId + 1) & 0xff_ff
    return messageId
  }

  /** One message on a connection, within the connect wait timeout: a hub that takes nothing for that long is gone. */
  const write = (
    ws: WebSocketConnection,
    message: BvlcScMessage
  ): Effect.Effect<void, ScNotConnected | ScSendRefused> => {
    const bytes = encode(message)
    if (Result.isFailure(bytes)) {
      return Effect.fail(new ScSendRefused({ message: `the message cannot be encoded: ${bytes.failure.message}` }))
    }
    return ws.send(bytes.success).pipe(
      Effect.timeoutOrElse({
        duration: options.connectWaitTimeout,
        orElse: () =>
          Effect.fail(
            new ScNotConnected({
              message: `the hub took no message for ${Duration.format(Duration.fromInputUnsafe(options.connectWaitTimeout))}`
            })
          )
      }),
      Effect.catchTag("WebSocketError", (error) => Effect.fail(new ScNotConnected({ message: error.message })))
    )
  }

  /** An answer the node owes (a NAK, an ACK): one it cannot encode is left out, since it changes nothing here. */
  const reply = (session: Session, message: BvlcScMessage) =>
    write(session.ws, message).pipe(
      Effect.catchTag("ScSendRefused", (error) => Effect.logDebug(`a BACnet/SC answer was not sent: ${error.message}`))
    )

  // tla:sc-hub begin (ScHub.tla: Round, TryPrimary, Hear, Notice, Silent and the connector's own Disconnect-Request)
  /**
   * One attempt at one hub: the WebSocket, Connect-Request, and the wait for Connect-Accept. A NAK of
   * `node-duplicate-vmac` takes a new VMAC and asks again on a new connection.
   */
  const connectTo = (hub: ScHubRole): Effect.Effect<Session, ScHubConnectError> =>
    Effect.gen(function* () {
      for (let tries = 0; ; tries++) {
        const scope = yield* Scope.fork(sessions)
        const outcome = yield* connectOnce(hub, scope).pipe(
          Effect.onError(() => Scope.close(scope, Exit.void)),
          Effect.result
        )
        if (Result.isSuccess(outcome)) return outcome.success
        const error = outcome.failure
        yield* countConnect(hub, error.reason)
        if (error.reason !== "duplicate-vmac" || tries >= DUPLICATE_RETRIES) return yield* error
        const taken = formatVmac(vmac)
        vmac = yield* randomVmac
        yield* Effect.logWarning(
          `the ${hub} BACnet/SC hub has another node with VMAC ${taken}; trying ${formatVmac(vmac)}`
        )
      }
    })

  /** Dial and connect; the session's scope is the one the WebSocket was opened in. */
  const connectOnce = (hub: ScHubRole, scope: Scope.Closeable) =>
    Effect.gen(function* () {
      const ws = yield* options.dial(hub).pipe(
        Scope.provide(scope),
        Effect.mapError(
          (error) =>
            new ScHubConnectError({
              hub,
              reason: error.stage === "connect" ? "connect" : "websocket",
              message: error.message
            })
        )
      )
      const id = nextMessageId()
      const asked = vmac
      yield* write(ws, {
        messageId: id,
        body: {
          _tag: "ConnectRequest",
          vmac: asked,
          uuid: options.uuid,
          maxBvlcLength: options.maxBvlcLength,
          maxNpduLength: options.maxNpduLength
        }
      }).pipe(
        Effect.catchTags({
          ScNotConnected: (error) =>
            Effect.fail(new ScHubConnectError({ hub, reason: "websocket", message: error.message })),
          ScSendRefused: (error) =>
            Effect.fail(new ScHubConnectError({ hub, reason: "refused", message: `Connect-Request: ${error.message}` }))
        })
      )
      const answer = yield* Effect.gen(function* () {
        while (true) {
          const message = decodeBvlcSc(yield* ws.receive)
          // Only the answer to this Connect-Request counts (AB.6.2.2: it carries the request's message id).
          if (Result.isFailure(message) || message.success.messageId !== id) continue
          const body = message.success.body
          if (body._tag === "ConnectAccept") return body
          if (body._tag === "Result" && body.forFunction === BvlcScFunction.ConnectRequest && body.nak !== undefined) {
            const duplicate = body.nak.errorCode === BvlcScErrorCode["node-duplicate-vmac"]
            const details = body.nak.details === "" ? "" : `: ${peerText(body.nak.details)}`
            return yield* new ScHubConnectError({
              hub,
              reason: duplicate ? "duplicate-vmac" : "refused",
              message: duplicate
                ? `the hub has another node with VMAC ${formatVmac(asked)}`
                : `the hub refused the connection (error class ${body.nak.errorClass}, code ${body.nak.errorCode})${details}`
            })
          }
        }
      }).pipe(
        Effect.catchTag("WebSocketError", (error) =>
          Effect.fail(new ScHubConnectError({ hub, reason: "websocket", message: error.message }))
        ),
        Effect.timeoutOrElse({
          duration: options.connectWaitTimeout,
          orElse: () =>
            Effect.fail(
              new ScHubConnectError({
                hub,
                reason: "timeout",
                message: `no Connect-Accept within ${Duration.format(Duration.fromInputUnsafe(options.connectWaitTimeout))}: is this URI a BACnet/SC hub?`
              })
            )
        })
      )
      yield* countConnect(hub, "ok")
      return {
        hub,
        scope,
        ws,
        vmac: asked,
        hubVmac: answer.vmac,
        maxNpduLength: answer.maxNpduLength
      } satisfies Session
    })

  /**
   * Leave a hub: Disconnect-Request, its ACK within the disconnect wait timeout, then the socket, whatever the hub
   * answered. What still arrives meanwhile is handled as on a connected session, so no NPDU is lost unseen.
   */
  const disconnect = (session: Session) =>
    Effect.gen(function* () {
      yield* write(session.ws, { messageId: nextMessageId(), body: { _tag: "DisconnectRequest" } }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            while (true) {
              const bytes = yield* session.ws.receive
              const message = decodeBvlcSc(bytes)
              if (Result.isSuccess(message) && message.success.body._tag === "DisconnectAck") return
              if ((yield* handle(session, bytes)) !== undefined) return
            }
          })
        ),
        Effect.timeoutOrElse({ duration: options.disconnectWaitTimeout, orElse: () => Effect.void }),
        Effect.ignore
      )
      yield* owedAck(session)
      yield* Scope.close(session.scope, Exit.void)
    })

  /** The ACK of a Disconnect-Request the hub sent, written once the session no longer counts as connected. */
  const owedAck = (session: Session) =>
    Effect.gen(function* () {
      const id = session.ackOwed
      if (id === undefined) return
      session.ackOwed = undefined
      yield* reply(session, { messageId: id, body: { _tag: "DisconnectAck" } }).pipe(Effect.ignore)
    })

  /** Answer one message that arrived on a connected session. Returns why the session ends, if it does. */
  const handle = (session: Session, bytes: Uint8Array): Effect.Effect<string | undefined, ScNotConnected> =>
    Effect.gen(function* () {
      const decoded = decodeBvlcSc(bytes)
      if (Result.isFailure(decoded)) {
        const error = decoded.failure
        if (
          answerWithNak(error) &&
          error.function !== undefined &&
          error.messageId !== undefined &&
          error.errorCode !== undefined
        ) {
          yield* reply(
            session,
            nakFor(
              { function: error.function, messageId: error.messageId, origin: error.origin },
              error.errorCode,
              error.message
            )
          )
        }
        yield* Effect.logDebug(`dropped a BACnet/SC message that could not be read: ${error.message}`)
        return undefined
      }
      const message = decoded.success
      const unicast = message.destination === undefined || !isBroadcastVmac(message.destination)
      const fn = bvlcScFunctionOf(message.body)
      const notUnderstood = optionNotUnderstood(message, new Set([BvlcScOptionType.SecurePath]))
      if (notUnderstood !== undefined) {
        if (unicast && fn !== BvlcScFunction.Result) {
          yield* reply(
            session,
            nakFor(
              { function: fn, messageId: message.messageId, origin: message.origin },
              BvlcScErrorCode["header-not-understood"],
              "",
              {
                errorHeaderMarker: headerMarkerOf(notUnderstood)
              }
            )
          )
        }
        return undefined
      }
      const body = message.body
      switch (body._tag) {
        case "EncapsulatedNpdu": {
          const taken = yield* Queue.offer(received, {
            origin: message.origin ?? session.hubVmac,
            npdu: body.npdu,
            broadcast: !unicast
          })
          if (!taken && counts) yield* Metric.update(bacnetScReceivedDropped, 1)
          return undefined
        }
        case "HeartbeatRequest":
          yield* reply(session, { messageId: message.messageId, body: { _tag: "HeartbeatAck" } })
          return undefined
        case "DisconnectRequest":
          // The ACK is written after the session is marked lost (`owedAck`): a hub that no longer reads would hold
          // this write up for the connect wait, with the status saying "connected" all the while.
          session.ackOwed = message.messageId
          return "the hub disconnected the node"
        case "AdvertisementSolicitation":
          yield* reply(session, {
            messageId: nextMessageId(),
            ...(message.origin === undefined ? {} : { destination: message.origin }),
            body: {
              _tag: "Advertisement",
              hubConnection: session.hub === "primary" ? HubConnectionStatus.Primary : HubConnectionStatus.Failover,
              acceptsDirectConnections: false,
              maxBvlcLength: options.maxBvlcLength,
              maxNpduLength: options.maxNpduLength
            }
          })
          return undefined
        case "AddressResolution":
          if (unicast) {
            yield* reply(
              session,
              nakFor(
                { function: fn, messageId: message.messageId, origin: message.origin },
                OPTIONAL_FUNCTIONALITY_NOT_SUPPORTED,
                "direct connections are not supported"
              )
            )
          }
          return undefined
        case "ProprietaryMessage":
          if (unicast) {
            yield* reply(
              session,
              nakFor(
                { function: fn, messageId: message.messageId, origin: message.origin },
                BvlcScErrorCode["bvlc-proprietary-function-unknown"],
                ""
              )
            )
          }
          return undefined
        case "Result":
          if (body.nak !== undefined) {
            yield* Effect.logDebug(
              `the BACnet/SC hub refused a ${bvlcScFunctionName(body.forFunction)} (error class ${body.nak.errorClass}, code ${body.nak.errorCode})${body.nak.details === "" ? "" : `: ${peerText(body.nak.details)}`}`
            )
          }
          return undefined
        case "HeartbeatAck":
        case "DisconnectAck":
        case "Advertisement":
        case "AddressResolutionAck":
        case "ConnectRequest":
        case "ConnectAccept":
          return undefined
      }
    })

  /** Read a connected session until it ends, with the heartbeat beside it. Returns why it ended. */
  const runSession = (session: Session): Effect.Effect<string> =>
    Effect.gen(function* () {
      let heardAt = yield* monotonicMillis
      const reader = Effect.gen(function* () {
        while (true) {
          const bytes = yield* session.ws.receive
          heardAt = yield* monotonicMillis
          const ended = yield* handle(session, bytes)
          if (ended !== undefined) return ended
        }
      }).pipe(
        Effect.catchTags({
          WebSocketError: (error) => Effect.succeed(error.message),
          ScNotConnected: (error) => Effect.succeed(error.message)
        })
      )
      // Heartbeat-Request after a heartbeat timeout of silence; gone after two (AB.6.3).
      const heartbeat = Effect.gen(function* () {
        while (true) {
          const silentFor = (yield* monotonicMillis) - heardAt
          if (silentFor >= 2 * heartbeatMillis) {
            return `nothing from the hub for ${Duration.format(Duration.millis(silentFor))}`
          }
          if (silentFor >= heartbeatMillis) {
            const sent = yield* reply(session, { messageId: nextMessageId(), body: { _tag: "HeartbeatRequest" } }).pipe(
              Effect.result
            )
            if (Result.isFailure(sent)) return sent.failure.message
            yield* Effect.sleep(Duration.millis(Math.max(1, 2 * heartbeatMillis - silentFor)))
          } else {
            yield* Effect.sleep(Duration.millis(heartbeatMillis - silentFor))
          }
        }
      })
      return yield* Effect.raceFirst(reader, heartbeat)
    })

  /**
   * Connected to the failover hub: keep trying the primary at the reconnect time. The session goes to `reached`
   * the moment the primary accepts, so it is not lost when the failover session ends in the same step.
   */
  const reachPrimary = (reached: (primary: Session) => void) =>
    Effect.gen(function* () {
      let delay = minimumReconnect
      while (true) {
        yield* Effect.sleep(Duration.millis(delay * (0.5 + (yield* Random.next) / 2)))
        const primary = yield* connectTo("primary").pipe(Effect.option)
        if (Option.isSome(primary)) {
          reached(primary.value)
          return undefined
        }
        delay = Math.min(delay * 2, maximumReconnect)
      }
    })

  /** The session that carries the traffic from now on. `quiet` while the hub keeps dropping the node. */
  const connected = (session: Session, quiet: boolean, primaryFailure?: string) =>
    Effect.gen(function* () {
      current = session
      sessionsStarted++
      vmac = session.vmac
      const since = yield* monotonicMillis
      status = {
        _tag: "Connected",
        hub: session.hub,
        vmac: formatVmac(session.vmac),
        hubVmac: formatVmac(session.hubVmac),
        maxNpduLength: session.maxNpduLength,
        since,
        ...(session.hub === "failover" && primaryFailure !== undefined ? { primaryFailure } : {})
      }
      yield* markConnected(session.hub, true)
      const line = `connected to the ${session.hub} BACnet/SC hub as ${formatVmac(session.vmac)}`
      yield* quiet ? Effect.logDebug(line) : Effect.log(line)
      return since
    })

  /** A session that ended on its own: its socket is closed at once. */
  const lost = (session: Session, why: string, quiet: boolean) =>
    Effect.gen(function* () {
      if (current === session) {
        current = undefined
        // Before the socket is closed, which a hub that reads nothing can hold up.
        status = { _tag: "Connecting", ...(why === "" ? {} : { lastFailure: why }) }
      }
      yield* markConnected(session.hub, false)
      const line = `lost the ${session.hub} BACnet/SC hub: ${why}`
      yield* quiet ? Effect.logDebug(line) : Effect.logWarning(line)
      yield* owedAck(session)
      yield* Scope.close(session.scope, Exit.void)
    })

  const loop = Effect.gen(function* () {
    let delay = minimumReconnect
    /** The last failure per hub, so that each is logged when it starts and not every round. */
    const failures = new Map<ScHubRole, string>()
    let lastFailure: string | undefined
    /** Whether the last session ended within a heartbeat timeout of its start. */
    let flapping = false
    /** The reconnect wait, doubling up to the maximum, jittered. */
    const wait = (why: string) =>
      Effect.gen(function* () {
        const millis = delay * (0.5 + (yield* Random.next) / 2)
        status = { _tag: "Disconnected", lastFailure: why, retryAt: (yield* monotonicMillis) + millis }
        yield* Effect.sleep(Duration.millis(millis))
        delay = Math.min(delay * 2, maximumReconnect)
        status = { _tag: "Connecting", lastFailure: why }
      })
    while (true) {
      // The primary, then the failover.
      let session: Session | undefined
      for (const hub of options.hasFailover ? (["primary", "failover"] as const) : (["primary"] as const)) {
        const attempt = yield* connectTo(hub).pipe(Effect.result)
        if (Result.isSuccess(attempt)) {
          session = attempt.success
          failures.delete(hub)
          break
        }
        const message = attempt.failure.message
        if (failures.get(hub) !== message) {
          yield* Effect.logWarning(`could not connect to the ${hub} BACnet/SC hub: ${message}`)
        }
        failures.set(hub, message)
        lastFailure = message
        // Still in the round: whoever waits for an outcome can say why the primary did not take the node.
        status = { _tag: "Connecting", lastFailure: message }
      }
      if (session === undefined) {
        yield* wait(lastFailure ?? "")
        continue
      }
      // Connected: run the session; on the failover, until the primary takes the node.
      let since = yield* connected(session, flapping, failures.get("primary"))
      while (true) {
        const running: Session = session
        let reached: Session | undefined
        const why =
          running.hub === "primary"
            ? yield* runSession(running)
            : yield* Effect.raceFirst(
                runSession(running),
                reachPrimary((primary) => {
                  reached = primary
                })
              )
        if (reached === undefined) {
          const lasted = (yield* monotonicMillis) - since
          yield* lost(running, why ?? "", flapping)
          lastFailure = why
          if (lasted >= heartbeatMillis) {
            // The hub kept the node a while: the next round starts at once, with the shortest wait.
            delay = minimumReconnect
            flapping = false
          } else {
            // The hub dropped the node right after taking it (another gateway with the same UUID, a hub that
            // turns it away): wait the reconnect time, as after a round that found no hub, so this does not spin.
            if (!flapping) {
              yield* Effect.logWarning(
                `the ${running.hub} BACnet/SC hub dropped the gateway right after taking it; waiting before each new attempt`
              )
            }
            flapping = true
            yield* wait(why ?? "")
          }
          break
        }
        // The primary took the node: it carries the traffic from now on, and the failover is let go beside it.
        const primary: Session = reached
        yield* markConnected(running.hub, false)
        since = yield* connected(primary, flapping)
        if (why === undefined) {
          yield* Effect.log("the primary BACnet/SC hub is back; leaving the failover hub")
          yield* Effect.forkIn(disconnect(running), sessions)
        } else {
          yield* lost(running, why, flapping)
        }
        session = primary
      }
    }
  })

  // A defect in the loop is a bug: log it, close what it held, and start the loop again after the longest wait.
  const supervised = loop.pipe(
    Effect.catchDefect((defect) =>
      Effect.gen(function* () {
        yield* Effect.logError("the BACnet/SC hub connector failed; starting it again", defect)
        const session = current
        current = undefined
        status = {
          _tag: "Disconnected",
          lastFailure: "the connector failed",
          retryAt: (yield* monotonicMillis) + maximumReconnect
        }
        if (session !== undefined) {
          yield* markConnected(session.hub, false)
          yield* Scope.close(session.scope, Exit.void)
        }
        yield* Effect.sleep(Duration.millis(maximumReconnect))
      })
    ),
    Effect.forever
  )

  const fiber = yield* Effect.forkScoped(supervised)
  // Runs before the loop's own fiber is interrupted by the scope: stop the loop, then leave the hub with
  // Disconnect-Request (AB.6.2.4), then close every connection still open.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Fiber.interrupt(fiber)
      const session = current
      current = undefined
      status = { _tag: "Connecting", lastFailure: "the connector was stopped" }
      if (session !== undefined) {
        yield* markConnected(session.hub, false)
        yield* disconnect(session)
      }
      yield* Scope.close(sessions, Exit.void)
    })
  )
  // tla:sc-hub end

  return {
    status: Effect.sync(() => status),
    session: Effect.sync(() => sessionsStarted),
    send: (destination, npdu) =>
      Effect.suspend(() => {
        const session = current
        if (session === undefined) {
          return Effect.fail(new ScNotConnected({ message: "no BACnet/SC hub holds the gateway" }))
        }
        if (npdu.length > session.maxNpduLength) {
          return Effect.fail(
            new ScSendRefused({
              message: `an NPDU of ${npdu.length} bytes is longer than the ${session.maxNpduLength} the hub takes`
            })
          )
        }
        return write(session.ws, { messageId: nextMessageId(), destination, body: { _tag: "EncapsulatedNpdu", npdu } })
      }),
    received
  } satisfies ScHubConnector
})
