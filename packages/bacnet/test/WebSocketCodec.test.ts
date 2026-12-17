import { describe, expect, it } from "@effect/vitest"
import { Result } from "effect"
import { createHash } from "node:crypto"
import {
  checkUpgradeResponse,
  CloseCode,
  closePayload,
  decodeUpgradeRequest,
  decodeUpgradeResponse,
  encodeUpgradeRequest,
  encodeUpgradeResponse,
  encodeWebSocketFrame,
  makeWebSocketReader,
  MAX_RESPONSE_HEAD,
  Opcode,
  peerText,
  WEBSOCKET_GUID,
  type WebSocketEvent
} from "../src/index.ts"

const hex = (text: string) => Uint8Array.from(Buffer.from(text.replace(/\s+/g, ""), "hex"))
const text = (value: string) => new TextEncoder().encode(value)

/** Every event the bytes make, as a client reads them, up to the first Incomplete. */
const read = (bytes: Uint8Array, options: { readonly masked?: boolean; readonly max?: number } = {}) => {
  const reader = makeWebSocketReader({ maxMessageBytes: options.max ?? 1 << 20, masked: options.masked ?? false })
  reader.push(bytes)
  const events: Array<WebSocketEvent> = []
  for (let i = 0; i < 20; i++) {
    const event = reader.next()
    if (event._tag === "Incomplete") break
    events.push(event)
    if (event._tag === "Close" || event._tag === "Invalid") break
  }
  return events
}

const response = (lines: ReadonlyArray<string>) => text(`${lines.join("\r\n")}\r\n\r\n`)

describe("WebSocket frames (RFC 6455 §5.7 examples)", () => {
  it("reads a single-frame unmasked text message", () => {
    expect(read(hex("810548656c6c6f"))).toEqual([{ _tag: "Message", binary: false, data: text("Hello") }])
  })

  it("reads a masked one on the server side, and masks the same bytes when encoding", () => {
    const masked = hex("818537fa213d7f9f4d5158")
    expect(read(masked, { masked: true })).toEqual([{ _tag: "Message", binary: false, data: text("Hello") }])
    expect(encodeWebSocketFrame({ opcode: Opcode.Text, payload: text("Hello"), mask: hex("37fa213d") })).toEqual(masked)
  })

  it("reassembles a fragmented message, with a ping between the fragments", () => {
    expect(read(hex("010348656c 8900 80026c6f"))).toEqual([
      { _tag: "Ping", data: new Uint8Array() },
      { _tag: "Message", binary: false, data: text("Hello") }
    ])
  })

  it("reads 256 and 65536 bytes of binary data with the 16- and 64-bit lengths", () => {
    const small = new Uint8Array(256).fill(7)
    const large = new Uint8Array(65_536).fill(9)
    expect(Buffer.from(encodeWebSocketFrame({ opcode: Opcode.Binary, payload: small })).subarray(0, 4)).toEqual(
      Buffer.from(hex("827e0100"))
    )
    expect(Buffer.from(encodeWebSocketFrame({ opcode: Opcode.Binary, payload: large })).subarray(0, 10)).toEqual(
      Buffer.from(hex("827f0000000000010000"))
    )
    expect(read(encodeWebSocketFrame({ opcode: Opcode.Binary, payload: small }))).toEqual([
      { _tag: "Message", binary: true, data: small }
    ])
    expect(read(encodeWebSocketFrame({ opcode: Opcode.Binary, payload: large }))).toEqual([
      { _tag: "Message", binary: true, data: large }
    ])
  })

  it("waits for a frame that arrives one byte at a time", () => {
    const reader = makeWebSocketReader({ maxMessageBytes: 100, masked: false })
    const frame = encodeWebSocketFrame({ opcode: Opcode.Binary, payload: hex("0102030405") })
    for (const byte of frame.subarray(0, -1)) {
      reader.push(Uint8Array.of(byte))
      expect(reader.next()).toEqual({ _tag: "Incomplete" })
    }
    reader.push(frame.subarray(-1))
    expect(reader.next()).toEqual({ _tag: "Message", binary: true, data: hex("0102030405") })
  })

  it("reads a close with its code and reason, and then nothing more", () => {
    const close = encodeWebSocketFrame({ opcode: Opcode.Close, payload: closePayload(1001, "going") })
    const reader = makeWebSocketReader({ maxMessageBytes: 100, masked: false })
    reader.push(close)
    reader.push(encodeWebSocketFrame({ opcode: Opcode.Binary, payload: hex("01") }))
    expect(reader.next()).toEqual({ _tag: "Close", code: 1001, reason: "going" })
    expect(reader.next()).toEqual({ _tag: "Close", code: 1001, reason: "going" })
    expect(read(hex("8800"))).toEqual([{ _tag: "Close", reason: "" }])
  })

  it("refuses what breaks the protocol, with the close code §7.4.1 gives", () => {
    const cases: ReadonlyArray<[string, string, number, { masked?: boolean; max?: number }?]> = [
      ["a masked frame from the server", "818537fa213d7f9f4d5158", CloseCode.ProtocolError],
      ["an unmasked frame from a client", "810548656c6c6f", CloseCode.ProtocolError, { masked: true }],
      ["an RSV bit", "c10548656c6c6f", CloseCode.ProtocolError],
      ["an unknown opcode", "830100", CloseCode.ProtocolError],
      ["a fragmented ping", "0900", CloseCode.ProtocolError],
      ["a ping of 126 bytes", `897e007e${"00".repeat(126)}`, CloseCode.ProtocolError],
      ["a continuation with nothing to continue", "800100", CloseCode.ProtocolError],
      ["a new message inside a fragmented one", "010161820162", CloseCode.ProtocolError],
      ["a 16-bit length below 126", "827e000500", CloseCode.ProtocolError],
      ["a 64-bit length with its top bit set", "827f8000000000000000", CloseCode.ProtocolError],
      ["a message above the limit", "827f0000000100000000", CloseCode.MessageTooBig],
      [
        "fragments above the limit together",
        "020a" + "00".repeat(10) + "000a" + "00".repeat(10),
        CloseCode.MessageTooBig,
        { max: 15 }
      ],
      ["a text message that is not UTF-8", "8102c328", CloseCode.InvalidData],
      ["a close of one byte", "880103", CloseCode.ProtocolError],
      ["a close reason that is not UTF-8", "880403e8c328", CloseCode.InvalidData],
      ["a close with code 999", "880203e7", CloseCode.ProtocolError],
      ["a close with code 1005, which stands for none", "880203ed", CloseCode.ProtocolError],
      ["a message in 1025 empty frames", `0200${"0000".repeat(1023)}8000`, CloseCode.PolicyViolation]
    ]
    for (const [what, bytes, code, options] of cases) {
      expect({
        what,
        events: read(hex(bytes), options).map((event) => (event._tag === "Invalid" ? event.code : event._tag))
      }).toEqual({
        what,
        events: [code]
      })
    }
  })

  it("refuses a message above the limit before its bytes are in", () => {
    const reader = makeWebSocketReader({ maxMessageBytes: 1000, masked: false })
    reader.push(hex("827e1000"))
    expect(reader.next()).toMatchObject({ _tag: "Invalid", code: CloseCode.MessageTooBig })
  })

  it("keeps a close reason within the 125 bytes of a control frame", () => {
    const payload = closePayload(1000, "x".repeat(300))
    expect(payload.length).toBe(125)
    expect(() => encodeWebSocketFrame({ opcode: Opcode.Ping, payload: new Uint8Array(126) })).toThrow(
      "at most 125 bytes"
    )
  })
})

describe("WebSocket opening handshake (§4.1, §4.2.2)", () => {
  // §1.3: the key of the example and the accept value it asks for.
  const key = "dGhlIHNhbXBsZSBub25jZQ=="
  const accept = createHash("sha1")
    .update(key + WEBSOCKET_GUID)
    .digest("base64")
  const ok = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "Sec-WebSocket-Protocol: hub.bsc.bacnet.org"
  ]
  const check = (lines: ReadonlyArray<string>) => {
    const decoded = decodeUpgradeResponse(response(lines))
    if (decoded === undefined || Result.isFailure(decoded)) throw new Error("not decoded")
    return checkUpgradeResponse(decoded.success, { accept, protocols: ["hub.bsc.bacnet.org"] })
  }

  const refused = (lines: ReadonlyArray<string>) => Result.isFailure(check(lines))

  it("computes the accept value of the RFC's example", () => {
    expect(accept).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
  })

  it("asks for the upgrade with the key, version 13 and the subprotocols", () => {
    const request = new TextDecoder().decode(
      encodeUpgradeRequest({ host: "hub.test:4443", path: "/bsc", key, protocols: ["hub.bsc.bacnet.org"] })
    )
    expect(request).toBe(
      [
        "GET /bsc HTTP/1.1",
        "Host: hub.test:4443",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Protocol: hub.bsc.bacnet.org",
        "",
        ""
      ].join("\r\n")
    )
    expect(() => encodeUpgradeRequest({ host: "a\r\nX: y", path: "/", key, protocols: [] })).toThrow("line break")
  })

  it("takes a 101 with the right accept value and the offered subprotocol, and keeps the bytes after it", () => {
    expect(check(ok)).toEqual(Result.succeed("hub.bsc.bacnet.org"))
    const withFrame = new Uint8Array([...response(ok), 0x82, 0x01, 0x07])
    const decoded = decodeUpgradeResponse(withFrame)
    expect(decoded !== undefined && Result.isSuccess(decoded) ? Array.from(decoded.success.rest) : []).toEqual([
      0x82, 0x01, 0x07
    ])
    // Header names in any case, tokens in lists.
    expect(check(ok.map((line) => line.replace("Connection: Upgrade", "connection: keep-alive, upgrade")))).toEqual(
      Result.succeed("hub.bsc.bacnet.org")
    )
  })

  it("refuses every answer §4.1 says a client must fail", () => {
    expect(refused(ok.map((line) => line.replace("101 Switching Protocols", "403 Forbidden")))).toBe(true)
    expect(refused(ok.filter((line) => !line.startsWith("Upgrade")))).toBe(true)
    expect(refused(ok.filter((line) => !line.startsWith("Connection")))).toBe(true)
    expect(refused(ok.map((line) => line.replace(accept, "AAAA")))).toBe(true)
    expect(refused(ok.filter((line) => !line.startsWith("Sec-WebSocket-Protocol")))).toBe(true)
    expect(refused(ok.map((line) => line.replace("hub.bsc.bacnet.org", "dc.bsc.bacnet.org")))).toBe(true)
    expect(refused([...ok, "Sec-WebSocket-Extensions: permessage-deflate"])).toBe(true)
  })

  it("says what the server sent without its control characters, so a terminal shows it as text", () => {
    const forbidden = check(ok.map((line) => line.replace("101 Switching Protocols", "403 \u001b[2J\u001b[31mgo away")))
    expect(forbidden).toMatchObject({
      _tag: "Failure",
      failure: { message: "the server answered 403 ?[2J?[31mgo away, not 101 Switching Protocols" }
    })
    const chosen = check(ok.map((line) => line.replace("hub.bsc.bacnet.org", "x\u001b[0m")))
    expect(chosen).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining("subprotocol x?[0m,") }
    })
    expect(peerText("a".repeat(200))).toHaveLength(121)
    expect(peerText("plain text")).toBe("plain text")
    expect(peerText("one\u2028two\u2029three")).toBe("one?two?three")
    expect(peerText("😀".repeat(3), 2)).toBe("😀😀…")
  })

  it("waits for the whole head, and gives up on one without an end", () => {
    expect(decodeUpgradeResponse(text("HTTP/1.1 101 Switching Protocols\r\n"))).toBeUndefined()
    expect(decodeUpgradeResponse(new Uint8Array(MAX_RESPONSE_HEAD).fill(0x41))).toMatchObject({ _tag: "Failure" })
    expect(decodeUpgradeResponse(response(["SSH-2.0-OpenSSH"]))).toMatchObject({ _tag: "Failure" })
  })
})

const request = (lines: ReadonlyArray<string>) => decodeUpgradeRequest(response(lines))

describe("WebSocket opening handshake, the server's side (§4.2.1)", () => {
  const key = "dGhlIHNhbXBsZSBub25jZQ=="
  const ok = [
    "GET /bsc HTTP/1.1",
    "Host: hub.test",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Protocol: hub.bsc.bacnet.org, dc.bsc.bacnet.org"
  ]

  it("reads what the client asks for, and what came after the head", () => {
    const encoded = encodeUpgradeRequest({ host: "hub.test", path: "/bsc", key, protocols: ["hub.bsc.bacnet.org"] })
    const decoded = decodeUpgradeRequest(new Uint8Array([...encoded, 0x82]))
    expect(decoded).toEqual(
      Result.succeed({ path: "/bsc", key, protocols: ["hub.bsc.bacnet.org"], rest: Uint8Array.of(0x82) })
    )
    expect(request(ok)).toMatchObject({
      _tag: "Success",
      success: { protocols: ["hub.bsc.bacnet.org", "dc.bsc.bacnet.org"] }
    })
  })

  it("refuses a request that is no WebSocket upgrade", () => {
    for (const lines of [
      ok.map((line) => line.replace("GET", "POST")),
      ok.filter((line) => !line.startsWith("Upgrade")),
      ok.filter((line) => !line.startsWith("Connection")),
      ok.map((line) => line.replace("Version: 13", "Version: 8")),
      ok.map((line) => line.replace(key, "short"))
    ]) {
      expect(request(lines)).toMatchObject({ _tag: "Failure" })
    }
  })

  it("answers with the accept value and the subprotocol chosen", () => {
    const answer = new TextDecoder().decode(encodeUpgradeResponse({ accept: "abc=", protocol: "hub.bsc.bacnet.org" }))
    expect(answer).toBe(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc=\r\nSec-WebSocket-Protocol: hub.bsc.bacnet.org\r\n\r\n"
    )
  })
})
