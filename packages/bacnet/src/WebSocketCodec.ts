/**
 * The WebSocket protocol (RFC 6455) as far as BACnet/SC needs it (Annex AB.7): the opening handshake of a client,
 * and frames both ways. Pure functions over bytes; the transport (`WebSocket.ts`) brings the socket, the random
 * mask keys and the SHA-1 of the handshake.
 *
 * - A client masks every frame it sends, and a server masks none (§5.1, §5.3); a reader is told which side it is on
 *   and refuses the other kind.
 * - No extension is offered, so every RSV bit must be 0 (§5.2).
 * - Control frames (close, ping, pong) are whole and at most 125 bytes, and may arrive between the fragments of a
 *   message (§5.4, §5.5).
 * - A message longer than the reader's limit is refused as soon as a frame header says so, before its bytes are
 *   buffered (§7.4.1 code 1009).
 */
import { Result, Schema } from "effect"

/** The GUID the server appends to the key before hashing it into Sec-WebSocket-Accept (§1.3, §4.2.2). */
export const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

export const Opcode = { Continuation: 0x0, Text: 0x1, Binary: 0x2, Close: 0x8, Ping: 0x9, Pong: 0xa } as const

/** Close codes (§7.4.1). */
export const CloseCode = {
  Normal: 1000,
  GoingAway: 1001,
  ProtocolError: 1002,
  UnsupportedData: 1003,
  NoStatus: 1005,
  Abnormal: 1006,
  InvalidData: 1007,
  PolicyViolation: 1008,
  MessageTooBig: 1009,
  InternalError: 1011
} as const

/**
 * Text a peer chose (a reason phrase, a close reason, a subprotocol, a hub's error details) as it may go into a
 * message a person reads in a terminal, a log or doctor's report: every control and format character (C0, C1,
 * escape sequences, bidi overrides) and line or paragraph separator becomes `?`, and it is cut to `max` characters
 * (code points, so no surrogate pair is split).
 */
export const peerText = (text: string, max = 120): string => {
  const shown = Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?"))
  return shown.length > max ? `${shown.slice(0, max).join("")}…` : shown.join("")
}

export class WebSocketCodecError extends Schema.TaggedError<WebSocketCodecError>()("WebSocketCodecError", {
  message: Schema.String
}) {}

// --- Opening handshake (§4.1, §4.2.2) ----------------------------------------

export interface UpgradeRequest {
  /** The host and port the request names (`hub.example:443`). */
  readonly host: string
  /** The resource, `/` when the URI has none. */
  readonly path: string
  /** 16 random bytes, base64. */
  readonly key: string
  readonly protocols: ReadonlyArray<string>
}

const encoder = new TextEncoder()

export const encodeUpgradeRequest = (request: UpgradeRequest): Uint8Array => {
  for (const value of [request.host, request.path, request.key, ...request.protocols]) {
    if (/[\r\n]/.test(value)) throw new WebSocketCodecError({ message: "a handshake field with a line break" })
  }
  const lines = [
    `GET ${request.path} HTTP/1.1`,
    `Host: ${request.host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${request.key}`,
    "Sec-WebSocket-Version: 13",
    ...(request.protocols.length === 0 ? [] : [`Sec-WebSocket-Protocol: ${request.protocols.join(", ")}`])
  ]
  return encoder.encode(`${lines.join("\r\n")}\r\n\r\n`)
}

export interface UpgradeResponse {
  readonly status: number
  readonly reason: string
  /** Header names in lower case; a header given twice is joined with ", " (RFC 9110 §5.3). */
  readonly headers: ReadonlyMap<string, string>
  /** The bytes after the head: the first frames, when the server sent them at once. */
  readonly rest: Uint8Array
}

/** The longest HTTP head either side waits for; a peer that sends more is not one to talk to. */
export const MAX_RESPONSE_HEAD = 8192

const latin1 = new TextDecoder("latin1")

/**
 * The server's response head, once all of it is in `bytes`: `undefined` while it is still coming, an error when it
 * is not an HTTP/1.1 response or is longer than `MAX_RESPONSE_HEAD`.
 */
/**
 * The start line and headers of an HTTP/1.1 head, once all of it is in `bytes`: `undefined` while it is still
 * coming, an error when it is longer than `MAX_RESPONSE_HEAD` or has a header line without a name.
 */
const splitHead = (
  bytes: Uint8Array
):
  | Result.Result<
      { readonly start: string; readonly headers: ReadonlyMap<string, string>; readonly rest: Uint8Array },
      WebSocketCodecError
    >
  | undefined => {
  let end = -1
  for (let i = 3; i < bytes.length && i < MAX_RESPONSE_HEAD; i++) {
    if (bytes[i - 3] === 13 && bytes[i - 2] === 10 && bytes[i - 1] === 13 && bytes[i] === 10) {
      end = i + 1
      break
    }
  }
  if (end < 0) {
    return bytes.length >= MAX_RESPONSE_HEAD
      ? Result.fail(new WebSocketCodecError({ message: `no end to the HTTP head within ${MAX_RESPONSE_HEAD} bytes` }))
      : undefined
  }
  const lines = latin1.decode(bytes.subarray(0, end - 4)).split("\r\n")
  const headers = new Map<string, string>()
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":")
    if (colon <= 0) {
      return Result.fail(
        new WebSocketCodecError({ message: `a header line without a name: ${JSON.stringify(peerText(line, 80))}` })
      )
    }
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    const before = headers.get(name)
    headers.set(name, before === undefined ? value : `${before}, ${value}`)
  }
  return Result.succeed({ start: lines[0] ?? "", headers, rest: bytes.subarray(end) })
}

/**
 * The server's response head, once all of it is in `bytes`: `undefined` while it is still coming, an error when it
 * is not an HTTP/1.1 response or is longer than `MAX_RESPONSE_HEAD`.
 */
export const decodeUpgradeResponse = (
  bytes: Uint8Array
): Result.Result<UpgradeResponse, WebSocketCodecError> | undefined => {
  const head = splitHead(bytes)
  if (head === undefined) return undefined
  if (Result.isFailure(head)) return Result.fail(head.failure)
  const { start, headers, rest } = head.success
  const statusLine = /^HTTP\/1\.1 (\d{3})(?: (.*))?$/.exec(start)
  if (statusLine === null) {
    return Result.fail(
      new WebSocketCodecError({ message: `not an HTTP/1.1 response: ${JSON.stringify(peerText(start, 80))}` })
    )
  }
  return Result.succeed({ status: Number(statusLine[1]), reason: statusLine[2] ?? "", headers, rest })
}

const tokens = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== "")

/**
 * Whether a response completes the handshake (§4.1, the client's checks): status 101, `Upgrade: websocket`,
 * `Connection: Upgrade`, the accept value the key asks for, no extension, and one of the offered subprotocols.
 * Succeeds with the subprotocol the server chose.
 */
export const checkUpgradeResponse = (
  response: UpgradeResponse,
  expected: { readonly accept: string; readonly protocols: ReadonlyArray<string> }
): Result.Result<string | undefined, WebSocketCodecError> => {
  const refuse = (message: string) => Result.fail(new WebSocketCodecError({ message }))
  if (response.status !== 101) {
    return refuse(
      `the server answered ${response.status}${response.reason === "" ? "" : ` ${peerText(response.reason)}`}, not 101 Switching Protocols`
    )
  }
  if (!tokens(response.headers.get("upgrade")).includes("websocket"))
    return refuse("the server's answer has no Upgrade: websocket")
  if (!tokens(response.headers.get("connection")).includes("upgrade"))
    return refuse("the server's answer has no Connection: Upgrade")
  if (response.headers.get("sec-websocket-accept") !== expected.accept)
    return refuse("the server's Sec-WebSocket-Accept does not match the key")
  if ((response.headers.get("sec-websocket-extensions") ?? "") !== "") {
    return refuse("the server chose an extension none was offered for")
  }
  const protocol = response.headers.get("sec-websocket-protocol")
  if (protocol === undefined || protocol === "") {
    return expected.protocols.length === 0
      ? Result.succeed(undefined)
      : refuse(`the server chose none of the subprotocols ${expected.protocols.join(", ")}`)
  }
  if (!expected.protocols.includes(protocol))
    return refuse(`the server chose subprotocol ${peerText(protocol)}, which was not offered`)
  return Result.succeed(protocol)
}

// --- The server's side of the handshake (§4.2) ------------------------------

export interface UpgradeRequestHead {
  readonly path: string
  /** The client's Sec-WebSocket-Key. */
  readonly key: string
  /** The subprotocols the client offered, in its order of preference. */
  readonly protocols: ReadonlyArray<string>
  /** The bytes after the head: the client's first frames, when it sent them at once. */
  readonly rest: Uint8Array
}

/**
 * A client's upgrade request, once all of its head is in `bytes`, checked as §4.2.1 asks of a server: a GET over
 * HTTP/1.1 with `Upgrade: websocket`, `Connection: Upgrade`, version 13 and a key of 16 bytes.
 */
export const decodeUpgradeRequest = (
  bytes: Uint8Array
): Result.Result<UpgradeRequestHead, WebSocketCodecError> | undefined => {
  const head = splitHead(bytes)
  if (head === undefined) return undefined
  if (Result.isFailure(head)) return Result.fail(head.failure)
  const { start, headers, rest } = head.success
  const refuse = (message: string) => Result.fail(new WebSocketCodecError({ message }))
  const requestLine = /^GET (\S+) HTTP\/1\.1$/.exec(start)
  if (requestLine === null) return refuse(`not a GET over HTTP/1.1: ${JSON.stringify(peerText(start, 80))}`)
  if (!tokens(headers.get("upgrade")).includes("websocket")) return refuse("no Upgrade: websocket")
  if (!tokens(headers.get("connection")).includes("upgrade")) return refuse("no Connection: Upgrade")
  if (headers.get("sec-websocket-version") !== "13") return refuse("not WebSocket version 13")
  const key = headers.get("sec-websocket-key") ?? ""
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) return refuse("no Sec-WebSocket-Key of 16 bytes")
  return Result.succeed({
    path: requestLine[1] ?? "/",
    key,
    protocols: (headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== ""),
    rest
  })
}

/** The server's 101 (§4.2.2): the accept value for the client's key and the subprotocol chosen. */
export const encodeUpgradeResponse = (response: { readonly accept: string; readonly protocol: string }): Uint8Array =>
  encoder.encode(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${response.accept}`,
      `Sec-WebSocket-Protocol: ${response.protocol}`,
      "",
      ""
    ].join("\r\n")
  )

/** A refusal of the upgrade, with the reason as its body, after which the server closes the connection. */
export const encodeHttpRefusal = (status: number, reason: string): Uint8Array => {
  const body = encoder.encode(reason.replace(/[\r\n]/g, " "))
  return new Uint8Array([
    ...encoder.encode(
      `HTTP/1.1 ${status} ${status === 400 ? "Bad Request" : "Refused"}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`
    ),
    ...body
  ])
}

// --- Frames (§5.2) -----------------------------------------------------------

export interface OutgoingFrame {
  readonly opcode: number
  readonly payload: Uint8Array
  /** Four bytes for a client's frame, none for a server's. */
  readonly mask?: Uint8Array
  /** `false` for every fragment but the last; whole messages are the default. */
  readonly fin?: boolean
}

export const encodeWebSocketFrame = (frame: OutgoingFrame): Uint8Array => {
  const { payload, mask } = frame
  if (mask !== undefined && mask.length !== 4) throw new WebSocketCodecError({ message: "a mask key is 4 bytes" })
  if (frame.opcode >= Opcode.Close && payload.length > 125) {
    throw new WebSocketCodecError({ message: "a control frame carries at most 125 bytes" })
  }
  const lengthBytes = payload.length < 126 ? 0 : payload.length <= 0xff_ff ? 2 : 8
  const headerLength = 2 + lengthBytes + (mask === undefined ? 0 : 4)
  const out = new Uint8Array(headerLength + payload.length)
  out[0] = (frame.fin === false ? 0 : 0x80) | (frame.opcode & 0x0f)
  const maskBit = mask === undefined ? 0 : 0x80
  const view = new DataView(out.buffer)
  if (lengthBytes === 0) out[1] = maskBit | payload.length
  else if (lengthBytes === 2) {
    out[1] = maskBit | 126
    view.setUint16(2, payload.length)
  } else {
    out[1] = maskBit | 127
    view.setUint32(2, Math.floor(payload.length / 0x1_00_00_00_00))
    view.setUint32(6, payload.length >>> 0)
  }
  if (mask === undefined) {
    out.set(payload, headerLength)
  } else {
    out.set(mask, 2 + lengthBytes)
    for (let i = 0; i < payload.length; i++) out[headerLength + i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0)
  }
  return out
}

/** A close frame's payload (§5.5.1): the code, then the reason in UTF-8, cut to fit 125 bytes. */
export const closePayload = (code: number, reason = ""): Uint8Array => {
  let text = encoder.encode(reason)
  if (text.length > 123) text = text.subarray(0, 123)
  const out = new Uint8Array(2 + text.length)
  out[0] = code >> 8
  out[1] = code & 0xff
  out.set(text, 2)
  return out
}

export type WebSocketEvent =
  | { readonly _tag: "Incomplete" }
  | { readonly _tag: "Message"; readonly binary: boolean; readonly data: Uint8Array }
  | { readonly _tag: "Ping"; readonly data: Uint8Array }
  | { readonly _tag: "Pong"; readonly data: Uint8Array }
  /** `code` is absent when the close frame carried none (§7.1.5: 1005). */
  | { readonly _tag: "Close"; readonly code?: number; readonly reason: string }
  /** The peer broke the protocol: close the connection with `code`. Nothing after it is read. */
  | { readonly _tag: "Invalid"; readonly code: number; readonly message: string }

/** Reassembles frames and messages from the chunks a socket delivers. */
export interface WebSocketReader {
  readonly push: (chunk: Uint8Array) => void
  readonly next: () => WebSocketEvent
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true })

/** The most frames one message may come in: empty fragments add no bytes, so the byte limit alone does not bound them. */
export const MAX_FRAGMENTS = 1024

/**
 * Whether a close code may appear in a close frame (§7.4.1, §7.4.2, and the IANA registry's 1012 to 1014): 1005,
 * 1006 and 1015 stand for no frame at all, and below 1000 or between 1016 and 2999 nothing is defined.
 */
export const isSendableCloseCode = (code: number): boolean =>
  (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999)

export const makeWebSocketReader = (options: {
  /** The longest message taken, in bytes, over all its fragments. */
  readonly maxMessageBytes: number
  /** `true` on a server, which reads only masked frames; `false` on a client, which reads only unmasked ones. */
  readonly masked: boolean
}): WebSocketReader => {
  const chunks: Array<Uint8Array> = []
  let head = 0
  let buffered = 0
  let broken: WebSocketEvent | undefined
  // The fragments of the message being received, and its opcode (text or binary).
  let fragments: Array<Uint8Array> = []
  let fragmentBytes = 0
  let fragmentOpcode: number | undefined

  const peek = (n: number): Uint8Array => {
    const out = new Uint8Array(Math.min(n, buffered))
    let filled = 0
    let skip = head
    for (const chunk of chunks) {
      if (filled === out.length) break
      const part = chunk.subarray(skip, skip + out.length - filled)
      out.set(part, filled)
      filled += part.length
      skip = 0
    }
    return out
  }

  const take = (n: number): Uint8Array => {
    const out = new Uint8Array(n)
    let filled = 0
    buffered -= n
    while (filled < n) {
      const chunk = chunks[0]
      if (chunk === undefined) break
      const part = chunk.subarray(head, head + n - filled)
      out.set(part, filled)
      filled += part.length
      head += part.length
      if (head === chunk.length) {
        chunks.shift()
        head = 0
      }
    }
    return out
  }

  const invalid = (code: number, message: string): WebSocketEvent => {
    broken = { _tag: "Invalid", code, message }
    chunks.length = 0
    buffered = 0
    fragments = []
    return broken
  }

  const nextFrame = (): WebSocketEvent | undefined => {
    const header = peek(14)
    if (header.length < 2) return { _tag: "Incomplete" }
    const first = header[0] ?? 0
    const second = header[1] ?? 0
    const fin = (first & 0x80) !== 0
    const opcode = first & 0x0f
    if ((first & 0x70) !== 0)
      return invalid(CloseCode.ProtocolError, "a frame with an RSV bit set, and no extension agreed")
    const isMasked = (second & 0x80) !== 0
    if (isMasked !== options.masked) {
      return invalid(
        CloseCode.ProtocolError,
        options.masked ? "an unmasked frame from a client" : "a masked frame from the server"
      )
    }
    const control = opcode >= Opcode.Close
    if (
      ![Opcode.Continuation, Opcode.Text, Opcode.Binary, Opcode.Close, Opcode.Ping, Opcode.Pong].some(
        (known) => known === opcode
      )
    ) {
      return invalid(CloseCode.ProtocolError, `a frame with the unknown opcode 0x${opcode.toString(16)}`)
    }
    let length = second & 0x7f
    let offset = 2
    if (length === 126) {
      if (header.length < 4) return { _tag: "Incomplete" }
      length = ((header[2] ?? 0) << 8) | (header[3] ?? 0)
      if (length < 126) return invalid(CloseCode.ProtocolError, "a frame length not in its shortest form")
      offset = 4
    } else if (length === 127) {
      if (header.length < 10) return { _tag: "Incomplete" }
      const high = new DataView(header.buffer, header.byteOffset + 2, 8)
      if ((header[2] ?? 0) & 0x80) return invalid(CloseCode.ProtocolError, "a frame length with its top bit set")
      length = high.getUint32(0) * 0x1_00_00_00_00 + high.getUint32(4)
      if (length <= 0xff_ff) return invalid(CloseCode.ProtocolError, "a frame length not in its shortest form")
      offset = 10
    }
    if (control && (!fin || length > 125)) return invalid(CloseCode.ProtocolError, "a fragmented or long control frame")
    if (!control) {
      if (opcode === Opcode.Continuation && fragmentOpcode === undefined) {
        return invalid(CloseCode.ProtocolError, "a continuation frame with no message to continue")
      }
      if (opcode !== Opcode.Continuation && fragmentOpcode !== undefined) {
        return invalid(CloseCode.ProtocolError, "a new message before the last one ended")
      }
      if (fragments.length >= MAX_FRAGMENTS) {
        return invalid(CloseCode.PolicyViolation, `a message in more than ${MAX_FRAGMENTS} frames`)
      }
      if (fragmentBytes + length > options.maxMessageBytes) {
        return invalid(CloseCode.MessageTooBig, `a message of more than ${options.maxMessageBytes} bytes`)
      }
    }
    const maskLength = isMasked ? 4 : 0
    if (buffered < offset + maskLength + length) return { _tag: "Incomplete" }
    take(offset)
    const mask = take(maskLength)
    const payload = take(length)
    if (isMasked) for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0)

    switch (opcode) {
      case Opcode.Ping:
        return { _tag: "Ping", data: payload }
      case Opcode.Pong:
        return { _tag: "Pong", data: payload }
      case Opcode.Close: {
        if (payload.length === 0) return { _tag: "Close", reason: "" }
        if (payload.length === 1) return invalid(CloseCode.ProtocolError, "a close frame with a 1-byte payload")
        const code = ((payload[0] ?? 0) << 8) | (payload[1] ?? 0)
        if (!isSendableCloseCode(code)) return invalid(CloseCode.ProtocolError, `a close frame with code ${code}`)
        let reason: string
        try {
          reason = strictUtf8.decode(payload.subarray(2))
        } catch {
          return invalid(CloseCode.InvalidData, "a close reason that is not UTF-8")
        }
        broken = { _tag: "Close", code, reason }
        return broken
      }
    }
    if (opcode !== Opcode.Continuation) fragmentOpcode = opcode
    fragments.push(payload)
    fragmentBytes += payload.length
    if (!fin) return undefined
    const binary = fragmentOpcode === Opcode.Binary
    const data = fragments.length === 1 ? (fragments[0] ?? new Uint8Array()) : concat(fragments, fragmentBytes)
    fragments = []
    fragmentBytes = 0
    fragmentOpcode = undefined
    if (!binary) {
      try {
        strictUtf8.decode(data)
      } catch {
        return invalid(CloseCode.InvalidData, "a text message that is not UTF-8")
      }
    }
    return { _tag: "Message", binary, data }
  }

  return {
    push: (chunk) => {
      if (broken !== undefined || chunk.length === 0) return
      chunks.push(chunk)
      buffered += chunk.length
    },
    next: () => {
      // After a close or a protocol error nothing more is read (§5.5.1, §7.1.7).
      if (broken !== undefined) return broken
      while (true) {
        const event = nextFrame()
        if (event !== undefined) return event
      }
    }
  }
}

const concat = (parts: ReadonlyArray<Uint8Array>, length: number) => {
  const out = new Uint8Array(length)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
