import { Schema } from "effect"
import { type DatagramSocketError, isDatagramSocketError } from "effect/socket/DatagramSocket"
import { isSocketError, type SocketError } from "effect/socket/Socket"
import { SocketServerError } from "effect/socket/SocketServer"

/** An expected failure while talking to a field device. */
export class DriverError extends Schema.TaggedError<DriverError>()("DriverError", {
  device: Schema.String,
  reason: Schema.Literals([
    "timeout",
    "connection",
    "protocol",
    "invalid-response",
    "configuration",
    "not-implemented"
  ]),
  message: Schema.String
}) {}

/** A write the driver did not send: its turn came after the time the command was good for. The device saw nothing. */
export class WriteExpired extends Schema.TaggedError<WriteExpired>()("WriteExpired", {
  message: Schema.String
}) {}

/**
 * A failure while publishing northbound. `unavailable`: the broker cannot be
 * reached right now, so the message may be retried (or buffered).
 * `rejected`: this message is refused (too large, not authorized, invalid
 * topic), so retrying it will not help.
 *
 * `inFlight` marks an `unavailable` failure after the message went out: the
 * connection broke while it waited for its acknowledgement. The broker may
 * have it, or the message itself may be what broke the connection, so a
 * store-and-forward buffer counts these per message. A missing acknowledgement
 * on a connection that stays up is a slow broker and is not `inFlight`.
 */
export class PublishError extends Schema.TaggedError<PublishError>()("PublishError", {
  topic: Schema.String,
  reason: Schema.Literals(["unavailable", "rejected"]),
  message: Schema.String,
  inFlight: Schema.optionalKey(Schema.Boolean)
}) {}

/**
 * A step of a device's pipeline that did not finish within the device's
 * cycle deadline: a polling cycle (`poll-cycle`: reading the device and
 * publishing its values), or handling one value the device pushed
 * (`pushed-value`). Something below it hangs, a device or the broker side.
 */
export class PipelineTimeout extends Schema.TaggedError<PipelineTimeout>()("PipelineTimeout", {
  device: Schema.String,
  stage: Schema.Literals(["poll-cycle", "pushed-value", "publish-window"]),
  timeoutMs: Schema.Number,
  message: Schema.String
}) {}

/** A property of a Node system error (`code`, `address`, `port`, `hostname`), when it has one of that type. */
const field = (error: Error, key: string): string | undefined => {
  const value: unknown = Reflect.get(error, key)
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined
}

/**
 * A Node system error in words, for the usual connect failures that carry the address they were about:
 * `connect ECONNREFUSED 127.0.0.1:5020` becomes `connection refused by 127.0.0.1:5020`. Others keep Node's text.
 */
const systemErrorText = (error: Error): string | undefined => {
  const code = field(error, "code")
  const address = field(error, "address")
  const port = field(error, "port")
  const hostname = field(error, "hostname")
  if (code === "ENOTFOUND" && hostname !== undefined) return `host name ${hostname} not found`
  if (address === undefined) return undefined
  const host = address.includes(":") ? `[${address}]` : address
  const target = port === undefined ? address : `${host}:${port}`
  if (code === "ECONNREFUSED") return `connection refused by ${target}`
  if (code === "ETIMEDOUT") return `no answer from ${target}`
  if (code === "EHOSTUNREACH") return `host ${address} unreachable`
  if (code === "ENETUNREACH") return `no route to ${address}`
  if (code === "EADDRINUSE") return `${target} is in use by another program`
  if (code === "EADDRNOTAVAIL") return `${address} is not an address of this machine`
  return undefined
}

/** OpenSSL's verify results for a certificate no trusted CA signed, as Node names them in `code`. */
const untrustedCodes = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT"
])

/**
 * A failed TLS handshake in words. Node's own text advises a Node flag (`--use-system-ca`) nobody running a
 * gateway can pass, or is OpenSSL's error queue (`…:SSL routines:ssl3_read_bytes:tlsv13 alert certificate
 * required:…`). A server that turns the client's certificate away says so in an alert (RFC 8446 §6.2), under
 * TLS 1.3 only after the handshake, so it arrives as a failed read.
 */
const tlsErrorText = (error: Error): string | undefined => {
  const code = field(error, "code")
  if (code !== undefined && untrustedCodes.has(code)) {
    return "the server's certificate is not signed by a CA that is trusted here"
  }
  if (code === "CERT_HAS_EXPIRED") return "the server's certificate has expired"
  if (code === "CERT_NOT_YET_VALID") return "the server's certificate is not valid yet"
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    // `Hostname/IP does not match certificate's altnames: Host: a.test. is not in the cert's altnames: DNS:b.test`
    const names = /is not in the cert's (?:altnames|list): (.*)$/.exec(error.message)?.[1]
    return `the server's certificate is for another name${names === undefined || names.trim() === "" ? "" : ` (${names})`}`
  }
  // OpenSSL 3.2 and later say `ssl/tls alert` where earlier ones said `sslv3 alert`.
  const alert = /:(?:tlsv1\d*|sslv3|ssl\/tls) alert ([a-z ]+):/.exec(error.message)?.[1]
  if (alert !== undefined) return `the server refused the TLS connection: ${alert}`
  if (code === "ERR_SSL_WRONG_VERSION_NUMBER") return "the server does not speak TLS on this port"
  // Node's own text for a close before `secureConnect`; ECONNRESET is only its code.
  if (/disconnected before secure TLS connection was established/.test(error.message)) {
    return "the server ended the connection during the TLS handshake"
  }
  return undefined
}

/**
 * The most specific text in a Node error. Dialing a name with several
 * addresses (`localhost` is `::1` and `127.0.0.1`) fails with an
 * `AggregateError` whose message is empty; its parts carry the detail.
 */
export const causeText = (cause: unknown): string | undefined => {
  if (!(cause instanceof Error)) return undefined
  const plain = systemErrorText(cause) ?? tlsErrorText(cause)
  if (plain !== undefined) return plain
  if (cause.message !== "") return cause.message
  if (cause instanceof AggregateError) {
    const parts = cause.errors.map(causeText).filter((part) => part !== undefined)
    if (parts.length > 0) return [...new Set(parts)].join("; ")
  }
  return "code" in cause && typeof cause.code === "string" ? cause.code : undefined
}

const withCause = (what: string, cause: unknown) => {
  const text = causeText(cause)
  return text === undefined ? what : `${what}: ${text}`
}

/**
 * A log-friendly description of a socket failure, for the protocol clients.
 * `SocketError.message` alone is a bare close code ("1000") or a generic
 * "An error occurred during Open"; the useful part (ECONNREFUSED, a timeout)
 * is in `reason`.
 */
export const describeSocketError = (error: SocketError): string => {
  const reason = error.reason
  switch (reason._tag) {
    case "SocketCloseError":
      return reason.code === 1000 ? "connection closed by the peer" : `connection closed with code ${reason.message}`
    case "SocketOpenError":
      return reason.kind === "Timeout"
        ? "timed out opening the connection"
        : withCause("could not connect", reason.cause)
    case "SocketReadError":
      return withCause("read failed", reason.cause)
    case "SocketWriteError":
      return withCause("write failed", reason.cause)
    case "SocketUpgradeError":
      return reason.message
  }
}

/** A log-friendly description of a UDP socket failure, for the BACnet/IP client. */
export const describeDatagramSocketError = (error: DatagramSocketError): string => {
  const reason = error.reason
  switch (reason._tag) {
    case "DatagramSocketOpenError": {
      const text = causeText(reason.cause)
      if (reason.kind !== "AddressInUse" || text?.endsWith("in use by another program") === true) {
        return withCause("could not open the UDP socket", reason.cause)
      }
      return withCause("could not open the UDP socket, the port is in use", reason.cause)
    }
    case "DatagramSocketReadError":
      return withCause("UDP read failed", reason.cause)
    case "DatagramSocketWriteError":
      return withCause("UDP write failed", reason.cause)
    case "DatagramSocketClosedError":
      return "UDP socket closed"
    case "DatagramSocketUnsupportedError":
      return reason.message
  }
}

/** A log-friendly description of a server socket that could not listen: its own message is a bare "Open". */
export const describeSocketServerError = (error: SocketServerError): string =>
  withCause(
    error.reason._tag === "SocketServerOpenError" ? "could not listen" : "server socket failed",
    error.reason.cause
  )

/**
 * An expected failure in words, for the command line's last line. Socket errors carry their detail in a reason
 * (a UDP socket that could not bind has an empty message, a server socket says "Open"), so they are described
 * from it; any other error with an empty message is named by its tag and cause, never printed as nothing.
 */
export const describeFailure = (error: { readonly message: string }): string => {
  if (isDatagramSocketError(error)) return describeDatagramSocketError(error)
  if (isSocketError(error)) return describeSocketError(error)
  if (error instanceof SocketServerError) return describeSocketServerError(error)
  if (error.message.trim() !== "") return error.message
  const tag: unknown = Reflect.get(error, "_tag")
  return withCause(typeof tag === "string" ? tag : "failed", Reflect.get(error, "cause"))
}
