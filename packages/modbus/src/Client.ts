/**
 * Modbus TCP client: one connection to one endpoint (`host:port`), one
 * request at a time, for one unit or several.
 *
 * A link (`makeModbusLink`) owns the connection; `link.unit(id)` is the
 * client for one unit id on it. Several devices behind one Modbus TCP gateway
 * (RS-485 meters, say) share its link: many such gateways accept only one or
 * two connections, and their serial bus answers one request at a time anyway.
 *
 * Requests are serialized because many devices and serial gateways handle a
 * single outstanding transaction only (Messaging on TCP/IP Implementation
 * Guide §4.2.1), and the request gap applies across every unit on the link.
 * The connection is opened on first use and dropped after a socket error or an
 * unreadable frame, so the next request starts on a clean stream. After a
 * timeout it is dropped only when no unit on it has answered since its own
 * last request: one dead device on a serial bus does not reset the connection
 * the others are using, but a connection that has gone silent for every unit
 * is replaced. A read that is not answered is sent again (`resends`), and a
 * unit that stays silent is asked in a lane of its own while others answer
 * (`SilentLane.ts`). Backoff between other failing requests comes from the
 * caller (the pipeline's retry policy and poll interval).
 *
 * A reader fiber per connection consumes everything the device sends, so:
 * - a response is paired with its request by the MBAP transaction id
 *   (Implementation Guide §3.1.3); stale and unsolicited frames are dropped,
 *   and stray bytes left over are discarded before the next request goes out;
 * - a connection the peer closed while idle is noticed when it happens, and
 *   the next request dials again instead of writing into a dead socket;
 * - a request on a reused connection that the peer closed before any byte of
 *   the response arrived is sent once more on a new connection. Devices that
 *   close the connection after every response depend on this.
 */
import {
  describeSocketError,
  driverConnects,
  driverRequests,
  monotonicMillis,
  timeRequest,
  WriteExpired
} from "@ot-gateway/core"
import { Cause, Deferred, Duration, Effect, Exit, Metric, Option, Schedule, Schema, Scope, Semaphore } from "effect"
import type * as Socket from "effect/socket/Socket"
import {
  appendChunks,
  decodeBitResponse,
  decodeDeviceIdResponse,
  decodeReadResponse,
  decodeWriteResponse,
  encodeDeviceIdRequest,
  encodeReadRequest,
  encodeWriteRequest,
  frameTransactionId,
  FunctionCode,
  isGatewayException,
  ModbusFrameError,
  takeFrame
} from "./Frame.ts"
import type { BitReadCode, DeviceIdentification, ModbusException, RegisterReadCode, WriteRequest } from "./Frame.ts"
import { makeSilentLane } from "./SilentLane.ts"

/** No complete response arrived within the request timeout. */
export class ModbusTimeout extends Schema.TaggedError<ModbusTimeout>()("ModbusTimeout", {
  message: Schema.String
}) {}

/** The TCP connection could not be opened, or broke during a request. */
export class ModbusConnectionError extends Schema.TaggedError<ModbusConnectionError>()("ModbusConnectionError", {
  message: Schema.String
}) {}

export type ModbusClientError = ModbusTimeout | ModbusConnectionError | ModbusException | ModbusFrameError

export interface ModbusLinkOptions {
  /** Time allowed for one request, from sending it to a complete response (default 2 s). */
  readonly requestTimeout?: Duration.Input
  /**
   * Pause after each request before the next one goes out (default none).
   * Slow gateways and serial bridges drop requests sent back to back.
   */
  readonly requestGap?: Duration.Input
  /**
   * How often a read is sent again when its unit did not answer (default never), and with it whether a unit that
   * stays silent is asked in a lane of its own (`SilentLane.ts`). A scan asks once.
   */
  readonly resends?: number
  /** Where the link dials, `host:port`, so a timeout says who did not answer. */
  readonly endpoint?: string
}

/** Whether a unit left a request unanswered: nothing came, or its gateway said so for it. */
const isUnanswered = (error: ModbusClientError) =>
  error._tag === "ModbusTimeout" || (error._tag === "ModbusException" && isGatewayException(error.exceptionCode))

/** Between a read and its resend. */
const resendSchedule = Schedule.exponential("100 millis").pipe(Schedule.jittered)

/** `3 s`, `2.5 s` or `500 ms`: a request timeout as a person reads it. */
const timeoutText = (timeout: Duration.Input) => {
  const millis = Duration.toMillis(Duration.fromInputUnsafe(timeout))
  return millis < 1000 ? `${millis} ms` : `${Number((millis / 1000).toFixed(1))} s`
}

export interface ModbusClientOptions extends ModbusLinkOptions {
  readonly unitId: number
}

export interface ModbusClient {
  /** Read holding (FC 03) or input (FC 04) registers. */
  readonly readRegisters: (
    functionCode: RegisterReadCode,
    address: number,
    quantity: number
  ) => Effect.Effect<ReadonlyArray<number>, ModbusClientError>
  /** Read coils (FC 01) or discrete inputs (FC 02). */
  readonly readBits: (
    functionCode: BitReadCode,
    address: number,
    quantity: number
  ) => Effect.Effect<ReadonlyArray<boolean>, ModbusClientError>
  /**
   * Write a coil (FC 05) or holding registers (FC 06, FC 16). Sent at most
   * once: never repeated on a fresh connection, since a device that took it
   * and then dropped the connection would apply it twice. Not sent at all (`WriteExpired`) when its turn on the
   * link comes after `notAfter` (monotonic milliseconds).
   */
  readonly write: (request: WriteRequest, notAfter?: number) => Effect.Effect<void, ModbusClientError | WriteExpired>
  /**
   * What the device says it is (FC 43 / MEI 0x0E, Read Device Identification, spec §6.21): its basic objects,
   * vendor name, product code and revision. Read-only; many devices answer illegal function.
   */
  readonly readDeviceIdentification: () => Effect.Effect<DeviceIdentification, ModbusClientError>
}

/** One connection to an endpoint, shared by the units behind it. */
export interface ModbusLink {
  /** The client for one unit id on this link. */
  readonly unit: (unitId: number) => ModbusClient
}

/** A request waiting for its response. */
interface Pending {
  readonly transactionId: number
  readonly response: Deferred.Deferred<Uint8Array, ModbusConnectionError | ModbusFrameError>
  /** Bytes received since the request was written. */
  received: number
}

interface Connection {
  readonly scope: Scope.Closeable
  readonly writer: Socket.Writer
  /** Bytes received but not yet a complete frame. */
  buffer: Uint8Array
  pending: Pending | undefined
  /** Set once the reader stopped: the peer closed the connection or it broke. */
  closed: ModbusConnectionError | undefined
  /** Responses received on this connection. */
  answered: number
  /** Units whose last request on this connection was answered (a response or an exception). */
  readonly answering: Set<number>
  /** Bytes since the last answer that belong to no request: they came with none waiting, or in another's frame. */
  unasked: number
}

/** How much a device may send that nobody asked for before its connection is dropped. */
const MAX_UNASKED_BYTES = 65_536

const countRequest = (outcome: "ok" | "timeout" | "exception" | "invalid_response" | "connection") =>
  Metric.update(Metric.withAttributes(driverRequests, { outcome }), 1)

const countConnect = (outcome: "ok" | "failed") => Metric.update(Metric.withAttributes(driverConnects, { outcome }), 1)

const emptyBuffer = new Uint8Array(0)

/** Mark `conn` dead and fail the request waiting on it, if any. */
const markClosed = (conn: Connection, error: ModbusConnectionError) =>
  Effect.suspend(() => {
    conn.closed ??= error
    const pending = conn.pending
    conn.pending = undefined
    return pending === undefined ? Effect.void : Deferred.fail(pending.response, error)
  })

/** Hand every complete frame in the buffer to the waiting request, dropping the ones it did not ask for. */
const takeFrames = (conn: Connection) =>
  Effect.gen(function* () {
    while (true) {
      const split = takeFrame(conn.buffer)
      switch (split._tag) {
        case "Incomplete":
          return
        case "Invalid": {
          // The stream is out of step. With no request waiting the bytes are
          // junk to drop; otherwise the request fails and the caller reconnects.
          conn.buffer = emptyBuffer
          const pending = conn.pending
          conn.pending = undefined
          if (pending !== undefined)
            yield* Deferred.fail(pending.response, new ModbusFrameError({ message: split.message }))
          return
        }
        case "Frame": {
          conn.buffer = split.rest
          const pending = conn.pending
          if (pending !== undefined && frameTransactionId(split.frame) === pending.transactionId) {
            conn.pending = undefined
            conn.unasked = 0
            yield* Deferred.succeed(pending.response, split.frame)
          } else if (pending !== undefined) conn.unasked += split.frame.length
        }
      }
    }
  })

/** Read until the connection ends, then mark it closed. Runs in the connection's scope. */
const readLoop = (conn: Connection, reader: Socket.Reader) =>
  Effect.gen(function* () {
    while (true) {
      const chunks = yield* reader.pull
      const before = conn.buffer.length
      conn.buffer = appendChunks(conn.buffer, chunks)
      const received = conn.buffer.length - before
      if (conn.pending === undefined) conn.unasked += received
      else conn.pending.received += received
      yield* takeFrames(conn)
      if (conn.unasked <= MAX_UNASKED_BYTES) continue
      // The rest is left unread, so the device's sending stalls; the next request drops this connection and dials.
      conn.buffer = emptyBuffer
      return yield* markClosed(
        conn,
        new ModbusConnectionError({ message: "the device keeps sending data nobody asked for" })
      )
    }
  }).pipe(
    Effect.catchTag("SocketError", (error) =>
      markClosed(conn, new ModbusConnectionError({ message: describeSocketError(error) }))
    )
  )

/**
 * Build a link on `socket`, which describes how to dial the endpoint (for
 * production, `NodeSocket.makeNet`). The open connection is closed with the
 * surrounding scope.
 */
export const makeModbusLink = Effect.fn("makeModbusLink")(function* (
  socket: Socket.Socket,
  options: ModbusLinkOptions
) {
  const requestTimeout = options.requestTimeout ?? "2 seconds"
  const requestGapMillis = Duration.toMillis(Duration.fromInputUnsafe(options.requestGap ?? 0))
  const lock = yield* Semaphore.make(1)
  // When the last request ended (monotonic ms), for the gap before the next one.
  let lastEnded = Number.NEGATIVE_INFINITY
  let connection: Connection | undefined
  let transactionId = 0
  /** Whether the request whose turn it is was written, rather than still dialing. */
  let written = false
  const resends = options.resends ?? 0
  /** How long the last request to each unit held the link (ms). */
  const tookMillis = new Map<number, number>()
  const silent = makeSilentLane(resends + 1, (unitId) => tookMillis.get(unitId) ?? 0)

  const disconnect = Effect.suspend(() => {
    const current = connection
    connection = undefined
    if (current === undefined) return Effect.void
    return markClosed(current, new ModbusConnectionError({ message: "connection closed by the client" })).pipe(
      Effect.andThen(Scope.close(current.scope, Exit.void))
    )
  })
  yield* Effect.addFinalizer(() => disconnect)
  // Each connection's scope is a child of the client's, so a socket opened by an
  // interrupted connect is still closed when the client goes away.
  const clientScope = yield* Effect.scope

  const connect = Effect.gen(function* () {
    if (connection !== undefined && connection.closed === undefined) return connection
    // A connection the peer closed while idle is replaced before anything is written to it.
    yield* disconnect
    const scope = yield* Scope.fork(clientScope)
    const [reader, writer] = yield* Effect.all([socket.reader, socket.writer]).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
      Effect.catchTag("SocketError", (error) =>
        countConnect("failed").pipe(
          Effect.andThen(Effect.fail(new ModbusConnectionError({ message: describeSocketError(error) })))
        )
      )
    )
    yield* countConnect("ok")
    const conn: Connection = {
      scope,
      writer,
      buffer: emptyBuffer,
      pending: undefined,
      closed: undefined,
      answered: 0,
      answering: new Set(),
      unasked: 0
    }
    yield* Effect.forkIn(readLoop(conn, reader), scope)
    connection = conn
    return conn
  })

  /** Write one request and wait for the response frame the reader pairs with it. */
  const exchange = Effect.fnUntraced(function* (conn: Connection, pending: Pending, request: Uint8Array) {
    // Closed since `connect` handed it out: nothing would ever fail the wait.
    if (conn.closed !== undefined) return yield* conn.closed
    // Leftovers (padding after the last response, half a frame) would shift
    // the framing of this request's response.
    conn.buffer = emptyBuffer
    conn.pending = pending
    // The write runs beside the wait: on a socket the peer has just closed it
    // may never settle, and the reader's close event fails the request instead.
    yield* conn.writer.write(request).pipe(
      Effect.catchTag("SocketError", (error) =>
        Deferred.fail(pending.response, new ModbusConnectionError({ message: describeSocketError(error) }))
      ),
      Effect.forkIn(conn.scope)
    )
    return yield* Deferred.await(pending.response)
  })

  /**
   * Send a request and return its response frame. A reused connection the
   * peer closed before any byte of the response arrived is replaced and the
   * request sent once more (`resend`): the device never saw it, or dropped it
   * unanswered. That is safe for reads only: writes pass `resend: false`.
   */
  const send: (
    unitId: number,
    quantity: number,
    encode: (transactionId: number) => Uint8Array,
    resend: boolean
  ) => Effect.Effect<Uint8Array, ModbusTimeout | ModbusConnectionError | ModbusFrameError> = Effect.fnUntraced(
    function* (unitId, quantity, encode, resend) {
      // Dialing has its own timeout (the socket's openTimeout); the request timeout starts once connected.
      const conn = yield* connect
      transactionId = (transactionId + 1) & 0xffff
      written = true
      const pending: Pending = {
        transactionId,
        response: yield* Deferred.make<Uint8Array, ModbusConnectionError | ModbusFrameError>(),
        received: 0
      }
      const frame = yield* exchange(conn, pending, encode(pending.transactionId)).pipe(
        Effect.timeoutOrElse({
          duration: requestTimeout,
          orElse: () =>
            Effect.fail(
              new ModbusTimeout({
                message: `no reply from ${options.endpoint === undefined ? "" : `${options.endpoint} `}unit ${unitId} within ${timeoutText(requestTimeout)} (${quantity} item(s) asked)`
              })
            )
        }),
        Effect.catchTag("ModbusConnectionError", (error) =>
          resend && conn.answered > 0 && pending.received === 0
            ? Effect.andThen(disconnect, send(unitId, quantity, encode, false))
            : Effect.fail(error)
        )
      )
      conn.answered++
      conn.answering.add(unitId)
      return frame
    }
  )

  /** Drop the connection after a failure that leaves the stream in an unknown state. */
  const reset = (outcome: "connection" | "invalid_response") =>
    Effect.all([disconnect, countRequest(outcome)], { discard: true })

  /**
   * A unit did not answer in time. Its late answer, if any, is dropped by
   * transaction id, so the connection is only replaced when no unit on it is
   * known to answer: then the connection itself is what went quiet.
   */
  const timedOut = (unitId: number) =>
    Effect.suspend(() => {
      connection?.answering.delete(unitId)
      const stillAnswering = (connection?.answering.size ?? 0) > 0
      return Effect.all([stillAnswering ? Effect.void : disconnect, countRequest("timeout")], { discard: true })
    })

  /** Connected, and still in time: dialing may have taken the rest of what a write queued behind other units had. */
  const readyBefore = (notAfter: number) =>
    connect.pipe(
      Effect.catchTag("ModbusConnectionError", (error) => reset("connection").pipe(Effect.andThen(Effect.fail(error)))),
      Effect.andThen(monotonicMillis),
      Effect.flatMap((now) =>
        now > notAfter
          ? Effect.fail(
              new WriteExpired({ message: `its turn on the connection came ${Math.ceil(now - notAfter)} ms too late` })
            )
          : Effect.void
      )
    )

  const sendWhen = <A, E>(
    unitId: number,
    quantity: number,
    encode: (transactionId: number) => Uint8Array,
    decode: (frame: Uint8Array) => Effect.Effect<A, ModbusFrameError | ModbusException>,
    resend: boolean,
    /** Run once the link is this request's, right before it is sent; when it fails, nothing is sent. */
    ready: Effect.Effect<void, E>
  ): Effect.Effect<A, ModbusClientError | E> =>
    Effect.gen(function* () {
      if (requestGapMillis <= 0) return
      const wait = lastEnded + requestGapMillis - (yield* monotonicMillis)
      if (wait > 0) yield* Effect.sleep(Duration.millis(wait))
    }).pipe(
      Effect.andThen(ready),
      Effect.andThen(monotonicMillis),
      Effect.tap(() => Effect.sync(() => (written = false))),
      Effect.flatMap((sentAt) =>
        // Time from sending (connecting, if need be) to the answer: not the gap or the wait for the lock.
        timeRequest(send(unitId, quantity, encode, resend)).pipe(
          Effect.flatMap(decode),
          Effect.tap(() => countRequest("ok")),
          Effect.catchTags({
            ModbusException: (error) => countRequest("exception").pipe(Effect.andThen(Effect.fail(error))),
            ModbusTimeout: (error) => timedOut(unitId).pipe(Effect.andThen(Effect.fail(error))),
            ModbusConnectionError: (error) => reset("connection").pipe(Effect.andThen(Effect.fail(error))),
            ModbusFrameError: (error) => reset("invalid_response").pipe(Effect.andThen(Effect.fail(error)))
          }),
          Effect.onExit((exit) =>
            Effect.map(monotonicMillis, (now) => {
              tookMillis.set(unitId, now - sentAt)
              if (Exit.isSuccess(exit)) return silent.answered(unitId)
              const error = Cause.findErrorOption(exit.cause)
              // Sent and cut off (a cycle's deadline) is no answer either; cut off while dialing says nothing of the
              // unit, nor does a write without an answer.
              if (Option.isNone(error) ? written : isUnanswered(error.value)) {
                if (resend) silent.unanswered(unitId)
              } else if (Option.isSome(error) && error.value._tag === "ModbusException") silent.answered(unitId)
            })
          )
        )
      ),
      Effect.ensuring(Effect.flatMap(monotonicMillis, (now) => Effect.sync(() => (lastEnded = now)))),
      Semaphore.withPermit(lock)
    )

  /**
   * A read: sent whenever its turn comes, and once more when a reused connection turns out to be closed. Not
   * answered, it is sent again up to `resends` times; to a unit that was silent already it goes once. The attempts
   * count per unit, not per read, so reads that a cycle's deadline cuts short add up.
   */
  const request = <A>(
    unitId: number,
    quantity: number,
    encode: (transactionId: number) => Uint8Array,
    decode: (frame: Uint8Array) => Effect.Effect<A, ModbusFrameError | ModbusException>
  ): Effect.Effect<A, ModbusClientError> =>
    Effect.suspend(() => {
      const once = sendWhen(unitId, quantity, encode, decode, true, Effect.void)
      if (resends === 0) return once
      if (silent.takes(unitId)) {
        return silent.inLane(
          unitId,
          once,
          () => new ModbusTimeout({ message: `unit ${unitId} was not asked: too many others do not answer either` })
        )
      }
      return Effect.retry(once, {
        schedule: resendSchedule,
        times: resends,
        while: (error) => isUnanswered(error) && !silent.isSilent(unitId)
      })
    })

  const unit = (unitId: number): ModbusClient => ({
    readRegisters: (functionCode, address, quantity) =>
      request(
        unitId,
        quantity,
        (id) => encodeReadRequest({ transactionId: id, unitId, functionCode, address, quantity }),
        (frame) =>
          Effect.map(decodeReadResponse(frame, { unitId, functionCode, quantity }), (response) => response.registers)
      ),
    readBits: (functionCode, address, quantity) =>
      request(
        unitId,
        quantity,
        (id) => encodeReadRequest({ transactionId: id, unitId, functionCode, address, quantity }),
        (frame) => Effect.map(decodeBitResponse(frame, { unitId, functionCode, quantity }), (response) => response.bits)
      ),
    write: (writeRequest, notAfter) =>
      sendWhen(
        unitId,
        writeRequest.functionCode === FunctionCode.WriteMultipleRegisters ? writeRequest.values.length : 1,
        (id) => encodeWriteRequest(id, unitId, writeRequest),
        (frame) => decodeWriteResponse(frame, unitId, writeRequest),
        false,
        notAfter === undefined ? Effect.void : readyBefore(notAfter)
      ),
    readDeviceIdentification: () =>
      request(
        unitId,
        1,
        (id) => encodeDeviceIdRequest(id, unitId),
        (frame) => decodeDeviceIdResponse(frame, unitId)
      )
  })
  return { unit } satisfies ModbusLink
})

/** A client for one device: a link of its own, for its unit id. */
export const makeModbusClient = Effect.fn("makeModbusClient")(function* (
  socket: Socket.Socket,
  options: ModbusClientOptions
) {
  const link = yield* makeModbusLink(socket, options)
  return link.unit(options.unitId)
})
