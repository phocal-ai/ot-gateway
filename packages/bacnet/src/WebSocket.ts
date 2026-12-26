/**
 * A WebSocket client (RFC 6455) over any stream socket: the transport under a BACnet/SC connection (Annex AB.7).
 * Node's own `WebSocket` cannot present a client certificate, and BACnet/SC is mutual TLS, so the handshake and the
 * frames are done here (`WebSocketCodec.ts`) over the TLS socket of `dialWebSocket`.
 *
 * - The opening handshake has a deadline, and its answer is checked as §4.1 asks (status, Upgrade, Connection, the
 *   accept value, no extension, an offered subprotocol).
 * - Binary messages come out of `receive` in order. A bounded queue sits between the socket and `receive`, so a
 *   reader that falls behind stops the socket from being read rather than growing memory.
 * - Pings are answered with pongs. A close from the peer is answered and ends the connection; so does a protocol
 *   error, with the close code §7.4.1 gives for it. Either way `receive` and `send` then fail with `WebSocketError`.
 * - Closing the scope sends a normal close (1000) when the connection is still up. A pong or a close that the
 *   server does not take within 5 s ends the connection, so a server that stops reading cannot hold it open.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { describeSocketError, peerText } from "@ot-gateway/core"
import { Deferred, Duration, Effect, Exit, Queue, Result, Schema, Scope } from "effect"
import type * as Socket from "effect/socket/Socket"
import { createHash, randomBytes } from "node:crypto"
import { isIP } from "node:net"
import { createSecureContext } from "node:tls"
import {
  checkUpgradeResponse,
  CloseCode,
  closePayload,
  decodeUpgradeRequest,
  decodeUpgradeResponse,
  encodeHttpRefusal,
  encodeUpgradeRequest,
  encodeUpgradeResponse,
  encodeWebSocketFrame,
  makeWebSocketReader,
  Opcode,
  WEBSOCKET_GUID,
  type WebSocketCodecError
} from "./WebSocketCodec.ts"

export class WebSocketError extends Schema.TaggedError<WebSocketError>()("WebSocketError", {
  message: Schema.String,
  /** Where it failed: opening the socket (TCP or TLS), the HTTP upgrade, or the open connection. */
  stage: Schema.Literals(["connect", "handshake", "connection"]),
  /** The close code, when the connection ended with a close frame (sent or received). */
  code: Schema.optionalKey(Schema.Number)
}) {}

export interface WebSocketConnection {
  /** The subprotocol the server chose. */
  readonly protocol: string | undefined
  /**
   * The next binary message. Fails once the connection has ended, with why. Keep taking: while 64 messages wait
   * unread, the socket is not read, so pings go unanswered and a close from the server is not seen.
   */
  readonly receive: Effect.Effect<Uint8Array, WebSocketError>
  /**
   * Send one binary message as one frame. Fails when the connection ends, also halfway. No deadline of its own: the
   * caller times the exchange it is part of.
   */
  readonly send: (message: Uint8Array) => Effect.Effect<void, WebSocketError>
  /** Completes with why the connection ended, once it has. */
  readonly ended: Effect.Effect<WebSocketError>
}

export interface WebSocketOptions {
  /** The Host header: the URI's host, and its port when not the scheme's default. */
  readonly host: string
  readonly path: string
  readonly protocols: ReadonlyArray<string>
  /** The longest message taken from the peer; a longer one closes the connection with 1009. */
  readonly maxMessageBytes: number
  /** How long the server has to answer the upgrade. */
  readonly handshakeTimeout: Duration.Input
}

/** Messages read off the socket and not yet taken by `receive`. */
const RECEIVE_QUEUE = 64

/** The base64 key of a handshake and the accept value it asks for (§4.2.2 item 5.4). */
export const handshakeKey = (): { readonly key: string; readonly accept: string } => {
  const key = randomBytes(16).toString("base64")
  return { key, accept: acceptFor(key) }
}

/** The Sec-WebSocket-Accept value a key asks for. */
export const acceptFor = (key: string): string =>
  createHash("sha1")
    .update(key + WEBSOCKET_GUID)
    .digest("base64")

const connectionError = (stage: WebSocketError["stage"]) => (error: Socket.SocketError) =>
  new WebSocketError({ message: peerText(describeSocketError(error), 300), stage })

/** How long a control frame (pong, close) may take to go out before the server counts as gone. */
const CONTROL_WRITE_TIMEOUT = "5 seconds"

/**
 * Upgrade `socket` to a WebSocket and run it for as long as the current scope lives. Fails with stage `handshake`
 * when the server does not complete the upgrade in time or as the client must check. A failed upgrade closes the
 * socket at once, so a caller that retries in one long scope does not collect open sockets.
 */
export const openWebSocket = Effect.fn("openWebSocket")(function* (socket: Socket.Socket, options: WebSocketOptions) {
  const child = yield* Scope.fork(yield* Effect.scope)
  return yield* upgrade(socket, options).pipe(
    Scope.provide(child),
    Effect.onError(() => Scope.close(child, Exit.void))
  )
})

const upgrade = Effect.fnUntraced(function* (socket: Socket.Socket, options: WebSocketOptions) {
  const reader = yield* socket.reader.pipe(Effect.mapError(connectionError("connect")))
  const pull = reader.pull.pipe(Effect.mapError(connectionError("connection")))
  const writer = yield* socket.writer
  const write = (bytes: Uint8Array) => writer.write(bytes).pipe(Effect.mapError(connectionError("connection")))

  // The opening handshake (§4.1).
  const { key, accept } = handshakeKey()
  const request = yield* Effect.try({
    try: () => encodeUpgradeRequest({ host: options.host, path: options.path, key, protocols: options.protocols }),
    catch: (error) =>
      new WebSocketError({ message: `cannot ask for the upgrade: ${String(error)}`, stage: "handshake" })
  })
  // One deadline for both: a server that takes no bytes would hold the request for ever.
  const response = yield* write(request).pipe(
    Effect.mapError((error) => new WebSocketError({ message: error.message, stage: "handshake" })),
    Effect.andThen(readHead(pull, decodeUpgradeResponse)),
    handshakeWithin(options.handshakeTimeout, "no answer to the WebSocket upgrade")
  )
  if (Result.isFailure(response)) {
    return yield* new WebSocketError({ message: response.failure.message, stage: "handshake" })
  }
  const checked = checkUpgradeResponse(response.success, { accept, protocols: options.protocols })
  if (Result.isFailure(checked))
    return yield* new WebSocketError({ message: checked.failure.message, stage: "handshake" })

  return yield* runConnection({
    pull,
    write,
    rest: response.success.rest,
    side: "client",
    maxMessageBytes: options.maxMessageBytes,
    protocol: checked.success
  })
})

/**
 * Accept a WebSocket on `socket`, as a server: the simulated hub's side. Takes the client's upgrade when it asks for
 * one of `protocols` (the first of the client's that is), and fails with stage `handshake` otherwise, after
 * answering 400. Runs the connection for as long as the current scope lives.
 */
export const acceptWebSocket = Effect.fn("acceptWebSocket")(function* (
  socket: Socket.Socket,
  options: Pick<WebSocketOptions, "protocols" | "maxMessageBytes" | "handshakeTimeout">
) {
  const child = yield* Scope.fork(yield* Effect.scope)
  return yield* acceptUpgrade(socket, options).pipe(
    Scope.provide(child),
    Effect.onError(() => Scope.close(child, Exit.void))
  )
})

const acceptUpgrade = Effect.fnUntraced(function* (
  socket: Socket.Socket,
  options: Pick<WebSocketOptions, "protocols" | "maxMessageBytes" | "handshakeTimeout">
) {
  const reader = yield* socket.reader.pipe(Effect.mapError(connectionError("connect")))
  const pull = reader.pull.pipe(Effect.mapError(connectionError("connection")))
  const writer = yield* socket.writer
  const write = (bytes: Uint8Array) => writer.write(bytes).pipe(Effect.mapError(connectionError("connection")))
  const request = yield* readHead(pull, decodeUpgradeRequest).pipe(
    handshakeWithin(options.handshakeTimeout, "no upgrade request")
  )
  if (Result.isFailure(request)) {
    yield* write(encodeHttpRefusal(400, request.failure.message)).pipe(Effect.ignore)
    return yield* new WebSocketError({ message: request.failure.message, stage: "handshake" })
  }
  const offered = request.success.protocols
  const protocol = offered.find((name) => options.protocols.includes(name))
  if (protocol === undefined) {
    const message = `the client offered none of the subprotocols ${options.protocols.join(", ")}`
    yield* write(encodeHttpRefusal(400, message)).pipe(Effect.ignore)
    return yield* new WebSocketError({ message, stage: "handshake" })
  }
  yield* write(encodeUpgradeResponse({ accept: acceptFor(request.success.key), protocol }))
  return yield* runConnection({
    pull,
    write,
    rest: request.success.rest,
    side: "server",
    maxMessageBytes: options.maxMessageBytes,
    protocol
  })
})

/** Fails a step of the handshake that takes longer than `timeout`. */
const handshakeWithin = (timeout: Duration.Input, what: string) =>
  Effect.timeoutOrElse({
    duration: timeout,
    orElse: () =>
      Effect.fail(
        new WebSocketError({
          message: `${what} within ${Duration.format(Duration.fromInputUnsafe(timeout))}`,
          stage: "handshake"
        })
      )
  })

/** The head of an HTTP message, read until `decode` has all of it. */
const readHead = <A>(
  pull: Effect.Effect<ReadonlyArray<Uint8Array | string>, WebSocketError>,
  decode: (bytes: Uint8Array) => Result.Result<A, WebSocketCodecError> | undefined
) =>
  Effect.gen(function* () {
    let received = new Uint8Array()
    while (true) {
      const decoded = decode(received)
      if (decoded !== undefined) return decoded
      for (const chunk of yield* pull) {
        const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk
        const joined = new Uint8Array(received.length + bytes.length)
        joined.set(received)
        joined.set(bytes, received.length)
        received = joined
      }
    }
  }).pipe(Effect.mapError((error) => new WebSocketError({ message: error.message, stage: "handshake" })))

/** Runs an upgraded connection, either side, for as long as the current scope lives. */
const runConnection = Effect.fnUntraced(function* (connection: {
  readonly pull: Effect.Effect<ReadonlyArray<Uint8Array | string>, WebSocketError>
  readonly write: (bytes: Uint8Array) => Effect.Effect<void, WebSocketError>
  /** Bytes that came with the handshake. */
  readonly rest: Uint8Array
  /** A client masks what it sends and reads unmasked frames; a server the other way round (§5.1). */
  readonly side: "client" | "server"
  readonly maxMessageBytes: number
  readonly protocol: string | undefined
}) {
  const { pull, write } = connection
  const peer = connection.side === "client" ? "the server" : "the client"
  const frames = makeWebSocketReader({
    maxMessageBytes: connection.maxMessageBytes,
    masked: connection.side === "server"
  })
  frames.push(connection.rest)
  const messages = yield* Queue.bounded<Uint8Array, WebSocketError>(RECEIVE_QUEUE)
  const ended = yield* Deferred.make<WebSocketError>()
  let closeSent = false

  const sendFrame = (opcode: number, payload: Uint8Array) =>
    write(
      encodeWebSocketFrame(
        connection.side === "client" ? { opcode, payload, mask: randomBytes(4) } : { opcode, payload }
      )
    )

  /** A pong or close: a server that takes no bytes for a while is gone, so the write has a deadline. */
  const sendControl = (opcode: number, payload: Uint8Array) =>
    sendFrame(opcode, payload).pipe(
      Effect.timeoutOrElse({
        duration: CONTROL_WRITE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new WebSocketError({
              message: `${peer} stopped taking bytes: a control frame could not be sent within 5s`,
              stage: "connection"
            })
          )
      })
    )

  /** At most one close goes out (§5.5.1), best effort: the connection ends either way. */
  const sendClose = (code: number, reason: string) =>
    Effect.suspend(() => {
      if (closeSent) return Effect.void
      closeSent = true
      return sendControl(Opcode.Close, closePayload(code, reason)).pipe(Effect.ignore)
    })

  /** The connection is over: say why to `receive`, `send` and `ended`. The first reason wins. */
  let endedWith: WebSocketError | undefined
  const end = (error: WebSocketError) =>
    Effect.suspend(() => {
      endedWith ??= error
      return Effect.andThen(Queue.fail(messages, error), Deferred.succeed(ended, error))
    }).pipe(Effect.asVoid)

  const receiveLoop = Effect.gen(function* () {
    while (true) {
      const event = frames.next()
      switch (event._tag) {
        case "Incomplete":
          for (const chunk of yield* pull)
            frames.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk)
          break
        case "Message":
          if (!event.binary) {
            yield* sendClose(CloseCode.UnsupportedData, "text messages are not taken")
            return yield* new WebSocketError({
              message: `${peer} sent a text message, which BACnet/SC does not use`,
              stage: "connection",
              code: CloseCode.UnsupportedData
            })
          }
          yield* Queue.offer(messages, event.data)
          break
        case "Ping":
          yield* sendControl(Opcode.Pong, event.data)
          break
        case "Pong":
          break
        case "Close": {
          // Echo the code (§5.5.1); the reader has refused the codes that may not be sent (§7.4.2).
          yield* sendClose(event.code ?? CloseCode.Normal, "")
          return yield* new WebSocketError({
            message:
              event.code === undefined
                ? `${peer} closed the connection`
                : `${peer} closed the connection with code ${event.code}${event.reason === "" ? "" : ` (${peerText(event.reason)})`}`,
            stage: "connection",
            ...(event.code === undefined ? {} : { code: event.code })
          })
        }
        case "Invalid":
          yield* sendClose(event.code, event.message)
          return yield* new WebSocketError({
            message: `${peer} broke the WebSocket protocol: ${event.message}`,
            stage: "connection",
            code: event.code
          })
      }
    }
  }).pipe(Effect.catchTag("WebSocketError", end))
  yield* Effect.forkScoped(receiveLoop)
  yield* Effect.addFinalizer(() =>
    Effect.andThen(
      sendClose(CloseCode.Normal, ""),
      end(
        new WebSocketError({ message: "the connection was closed here", stage: "connection", code: CloseCode.Normal })
      )
    )
  )

  const failIfEnded = Effect.suspend(() => (endedWith === undefined ? Effect.void : Effect.fail(endedWith)))

  return {
    protocol: connection.protocol,
    receive: Queue.take(messages),
    // Raced: bytes a server does not take would hold the caller past the end of the connection.
    send: (message: Uint8Array) =>
      Effect.andThen(
        failIfEnded,
        Effect.raceFirst(sendFrame(Opcode.Binary, message), Effect.flatMap(Deferred.await(ended), Effect.fail))
      ),
    ended: Deferred.await(ended)
  } satisfies WebSocketConnection
})

export interface WebSocketUrl {
  readonly host: string
  readonly port: number
  readonly path: string
  /** The Host header's value. */
  readonly hostHeader: string
}

/**
 * Read a `wss://host[:port][/path]` URI (443 by default). BACnet/SC is TLS only (AB.7.4), so `ws://` is refused.
 * Fails with a sentence that says what is wrong.
 */
export const parseWebSocketUrl = (text: string): Result.Result<WebSocketUrl, string> => {
  // What the URI says without a user name or password, for the sentences below: a secret never goes into a log line.
  const shown = text.replace(/\/\/[^/@]*@/, "//")
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return Result.fail(`${shown} is not a URI: write wss://host:port/path`)
  }
  if (url.protocol === "ws:") return Result.fail(`${shown}: BACnet/SC needs TLS, so wss://, not ws://`)
  if (url.protocol !== "wss:") return Result.fail(`${shown}: a hub's URI starts with wss://`)
  if (url.username !== "" || url.password !== "") {
    return Result.fail(`${shown}: a hub's URI carries no user name or password`)
  }
  if (url.hash !== "") return Result.fail(`${shown}: a WebSocket URI has no #fragment`)
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname
  return Result.succeed({
    host,
    port: url.port === "" ? 443 : Number(url.port),
    path: `${url.pathname === "" ? "/" : url.pathname}${url.search}`,
    hostHeader: url.host
  })
}

/** What a BACnet/SC connection proves and checks with (AB.7.4): PEM text, read by the caller. */
export interface WebSocketTls {
  /** The operational certificate (chain) the node presents. */
  readonly cert: string
  readonly key: string
  readonly passphrase?: string
  /** The CA certificates the hub's certificate must chain to. */
  readonly ca: string
}

/**
 * Open a WebSocket to `url` over TLS 1.3 with mutual authentication, for the current scope. The hub's certificate
 * must chain to `tls.ca`, the site's issuer, and that is the whole check: an operational certificate names a device,
 * not the host or address it is reached at (AB.7.4), so the name in the URI is sent (SNI) but not matched.
 */
export const dialWebSocket = Effect.fn("dialWebSocket")(function* (
  url: WebSocketUrl,
  tls: WebSocketTls,
  options: Pick<WebSocketOptions, "protocols" | "maxMessageBytes" | "handshakeTimeout"> & {
    readonly openTimeout: Duration.Input
  }
) {
  // Without a CA of its own, Node would trust every public CA, and the name is not checked: an empty or cut-off CA
  // file must stop the dial, not open it to any certificate.
  if (!/-----BEGIN CERTIFICATE-----/.test(tls.ca)) {
    return yield* new WebSocketError({
      message: "the site's CA holds no certificate in PEM (-----BEGIN CERTIFICATE-----)",
      stage: "connect"
    })
  }
  // Built first, so a key that does not fit or a wrong passphrase is a failure with a reason, not a throw.
  const secureContext = yield* Effect.try({
    try: () =>
      createSecureContext({
        minVersion: "TLSv1.3",
        cert: tls.cert,
        key: tls.key,
        ...(tls.passphrase === undefined ? {} : { passphrase: tls.passphrase }),
        ca: tls.ca
      }),
    catch: (error) =>
      new WebSocketError({
        message: `the certificate, its key or the CA cannot be used: ${error instanceof Error ? error.message : String(error)}`,
        stage: "connect"
      })
  })
  const socket = yield* NodeSocket.makeTls({
    host: url.host,
    port: url.port,
    // An IP address is no name to send (RFC 6066 §3).
    ...(isIP(url.host) === 0 ? { servername: url.host } : {}),
    secureContext,
    minVersion: "TLSv1.3",
    // Set, not left to NODE_TLS_REJECT_UNAUTHORIZED: with the name unchecked, the chain is the whole check.
    rejectUnauthorized: true,
    checkServerIdentity: () => undefined,
    openTimeout: options.openTimeout
  }).pipe(
    Effect.mapError(
      (error) => new WebSocketError({ message: peerText(describeSocketError(error), 300), stage: "connect" })
    )
  )
  return yield* openWebSocket(socket, {
    host: url.hostHeader,
    path: url.path,
    protocols: options.protocols,
    maxMessageBytes: options.maxMessageBytes,
    handshakeTimeout: options.handshakeTimeout
  })
})
