/**
 * The WebSocket client against a server written here from the same codec: over the in-memory network under virtual
 * time for the protocol, and over real TLS 1.3 with the test site's certificates (test/certs, made by generate.sh)
 * for the mutual authentication BACnet/SC asks for.
 */
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork } from "@ot-gateway/core"
import { Effect, Fiber, Result } from "effect"
import * as Socket from "effect/socket/Socket"
import { TestClock } from "effect/testing"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import {
  acceptWebSocket,
  BvlcScSubprotocol,
  closePayload,
  dialWebSocket,
  encodeWebSocketFrame,
  makeWebSocketReader,
  Opcode,
  openWebSocket,
  parseWebSocketUrl,
  WEBSOCKET_GUID,
  type WebSocketEvent,
  type WebSocketTls
} from "../src/index.ts"

const pem = (name: string) => readFileSync(new URL(`./certs/${name}`, import.meta.url), "utf8")

/** What the test server does once the upgrade is done. */
type Behaviour =
  | "echo"
  /** Pings, waits for the pong, then sends "pong seen". */
  | "ping"
  /** Closes with 1001 at once. */
  | "close"
  /** Sends a text message. */
  | "text"
  /** Sends a masked frame, as no server may. */
  | "masked"
  /** Answers the upgrade with another accept value. */
  | "bad-accept"
  /** Never answers the upgrade. */
  | "silent"

interface Seen {
  readonly requests: Array<string>
  readonly closes: Array<number | undefined>
}

/** A WebSocket server for one behaviour, on every connection `server` accepts. */
const serve = (
  server: { readonly run: (handler: (socket: Socket.Socket) => Effect.Effect<void>) => Effect.Effect<never, unknown> },
  behaviour: Behaviour,
  seen: Seen
) =>
  server.run((socket) =>
    Effect.gen(function* () {
      const { pull } = yield* socket.reader
      const writer = yield* socket.writer
      const send = (opcode: number, payload: Uint8Array, mask?: Uint8Array) =>
        writer.write(encodeWebSocketFrame({ opcode, payload, ...(mask === undefined ? {} : { mask }) }))
      let head = ""
      let rest = new Uint8Array()
      while (!head.includes("\r\n\r\n")) {
        for (const chunk of yield* pull)
          head += typeof chunk === "string" ? chunk : new TextDecoder("latin1").decode(chunk)
      }
      const [request = "", after = ""] = head.split("\r\n\r\n")
      rest = new TextEncoder().encode(after)
      seen.requests.push(request)
      if (behaviour === "silent") return yield* Effect.never
      const key = /sec-websocket-key: (.*)/i.exec(request)?.[1] ?? ""
      const accept =
        behaviour === "bad-accept"
          ? "AAAA"
          : createHash("sha1")
              .update(key + WEBSOCKET_GUID)
              .digest("base64")
      yield* writer.write(
        new TextEncoder().encode(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            `Sec-WebSocket-Protocol: ${BvlcScSubprotocol.Hub}`,
            "",
            ""
          ].join("\r\n")
        )
      )
      if (behaviour === "close") yield* send(Opcode.Close, closePayload(1001, "hub \u001b[2Jrestarting\u2028"))
      if (behaviour === "text") yield* send(Opcode.Text, new TextEncoder().encode("hello"))
      if (behaviour === "masked") yield* send(Opcode.Binary, Uint8Array.of(1), Uint8Array.of(1, 2, 3, 4))
      if (behaviour === "ping") yield* send(Opcode.Ping, Uint8Array.of(42))
      const frames = makeWebSocketReader({ maxMessageBytes: 1 << 16, masked: true })
      frames.push(rest)
      while (true) {
        const event: WebSocketEvent = frames.next()
        switch (event._tag) {
          case "Incomplete":
            for (const chunk of yield* pull)
              frames.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk)
            break
          case "Message":
            yield* send(Opcode.Binary, event.data)
            break
          case "Pong":
            yield* send(Opcode.Binary, new TextEncoder().encode("pong seen"))
            break
          case "Ping":
            break
          case "Close":
            seen.closes.push(event.code)
            if (behaviour !== "close") yield* send(Opcode.Close, closePayload(event.code ?? 1000))
            return
          case "Invalid":
            seen.closes.push(event.code)
            return
        }
      }
    }).pipe(Effect.scoped, Effect.ignore)
  )

const options = {
  host: "hub.test:4443",
  path: "/bsc",
  protocols: [BvlcScSubprotocol.Hub],
  maxMessageBytes: 1600,
  handshakeTimeout: "10 seconds"
} as const

/** A hub on the in-memory network with `behaviour`, and a socket from the gateway's host to it. */
const memoryHub = (behaviour: Behaviour) =>
  Effect.gen(function* () {
    const memory = makeMemoryNetwork()
    const seen: Seen = { requests: [], closes: [] }
    yield* serve(yield* memory.listen("10.0.0.2", 4443), behaviour, seen).pipe(Effect.forkScoped)
    const socket = yield* memory.host("10.0.0.1").tcp({ host: "10.0.0.2", port: 4443, openTimeout: "5 seconds" })
    return { socket, seen, memory }
  })

describe("WebSocket client", () => {
  it.effect("upgrades with the BACnet/SC subprotocol and exchanges binary messages", () =>
    Effect.gen(function* () {
      const { socket, seen } = yield* memoryHub("echo")
      yield* Effect.gen(function* () {
        const connection = yield* openWebSocket(socket, options)
        expect(connection.protocol).toBe("hub.bsc.bacnet.org")
        yield* connection.send(Uint8Array.of(1, 2, 3))
        yield* connection.send(new Uint8Array(1500).fill(5))
        expect(Array.from(yield* connection.receive)).toEqual([1, 2, 3])
        expect((yield* connection.receive).length).toBe(1500)
      }).pipe(Effect.scoped)
      expect(seen.requests[0]).toContain("GET /bsc HTTP/1.1\r\nHost: hub.test:4443")
      expect(seen.requests[0]).toContain("Sec-WebSocket-Protocol: hub.bsc.bacnet.org")
      // Closing the scope sent a normal close.
      expect(seen.closes).toEqual([1000])
    })
  )

  it.effect("answers a ping with a pong", () =>
    Effect.gen(function* () {
      const { socket } = yield* memoryHub("ping")
      const connection = yield* openWebSocket(socket, options)
      expect(new TextDecoder().decode(yield* connection.receive)).toBe("pong seen")
    }).pipe(Effect.scoped)
  )

  it.effect("ends when the server closes, with its code and reason, and refuses to send after", () =>
    Effect.gen(function* () {
      const { socket } = yield* memoryHub("close")
      const connection = yield* openWebSocket(socket, options)
      const error = yield* Effect.flip(connection.receive)
      expect(error).toMatchObject({ stage: "connection", code: 1001 })
      // The hub's words, without the escape sequence or the line separator.
      expect(error.message).toContain("hub ?[2Jrestarting?")
      expect(yield* connection.ended).toBe(error)
      expect(yield* Effect.flip(connection.send(Uint8Array.of(1)))).toBe(error)
    }).pipe(Effect.scoped)
  )

  it.effect("closes with 1003 on a text message and 1002 on a masked frame", () =>
    Effect.gen(function* () {
      for (const [behaviour, code] of [
        ["text", 1003],
        ["masked", 1002]
      ] as const) {
        const { socket, seen } = yield* memoryHub(behaviour)
        const connection = yield* openWebSocket(socket, options)
        expect(yield* Effect.flip(connection.receive)).toMatchObject({ code })
        expect(seen.closes).toEqual([code])
      }
    }).pipe(Effect.scoped)
  )

  it.effect("refuses an upgrade answered with the wrong accept value", () =>
    Effect.gen(function* () {
      const { socket, memory } = yield* memoryHub("bad-accept")
      const error = yield* Effect.flip(openWebSocket(socket, options))
      expect(error).toMatchObject({ stage: "handshake" })
      expect(error.message).toContain("Sec-WebSocket-Accept")
      // The socket is closed at once, not when the caller's scope ends.
      expect(memory.stats().openEnds.get("10.0.0.1") ?? 0).toBe(0)
    }).pipe(Effect.scoped)
  )

  it.effect("gives up on a server that never answers the upgrade, at the deadline", () =>
    Effect.gen(function* () {
      const { socket } = yield* memoryHub("silent")
      const opening = yield* Effect.forkScoped(Effect.flip(openWebSocket(socket, options)))
      yield* TestClock.adjust("9 seconds")
      expect(opening.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(opening)
      expect(error).toMatchObject({ stage: "handshake" })
      expect(error.message).toContain("no answer to the WebSocket upgrade within 10s")
    }).pipe(Effect.scoped)
  )

  it.effect("gives up on a server that takes no bytes, at the same deadline", () =>
    Effect.gen(function* () {
      const { socket } = yield* memoryHub("silent")
      const blocked = Socket.make({
        reader: socket.reader,
        writer: Effect.map(socket.writer, (writer) => ({ ...writer, write: () => Effect.never }))
      })
      const opening = yield* Effect.forkScoped(Effect.flip(openWebSocket(blocked, options)))
      yield* TestClock.adjust("10 seconds")
      expect(opening.pollUnsafe()).toBeDefined()
      expect((yield* Fiber.join(opening)).message).toContain("no answer to the WebSocket upgrade within 10s")
    }).pipe(Effect.scoped)
  )

  it.effect("fails a send the server does not take once the connection has ended", () =>
    Effect.gen(function* () {
      const { socket } = yield* memoryHub("close")
      let writes = 0
      // Takes the upgrade, then nothing more.
      const stuck = Socket.make({
        reader: socket.reader,
        writer: Effect.map(socket.writer, (writer) => ({
          ...writer,
          write: (chunk) => (writes++ === 0 ? writer.write(chunk) : Effect.never)
        }))
      })
      const connection = yield* openWebSocket(stuck, options)
      const sending = yield* Effect.forkScoped(Effect.flip(connection.send(Uint8Array.of(1))))
      yield* TestClock.adjust("4 seconds")
      expect(sending.pollUnsafe()).toBeUndefined()
      // The answer to the server's close has 5 seconds; then the connection is over, and so is the send.
      yield* TestClock.adjust("1 second")
      expect(sending.pollUnsafe()).toBeDefined()
      expect(yield* Fiber.join(sending)).toMatchObject({ stage: "connection", code: 1001 })
    }).pipe(Effect.scoped)
  )
})

describe("WebSocket server", () => {
  it.effect("takes a client's upgrade with an offered subprotocol, and both sides exchange messages", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const server = yield* memory.listen("10.0.0.2", 4443)
      const accepted: Array<string | undefined> = []
      yield* server
        .run((socket) =>
          Effect.gen(function* () {
            const connection = yield* acceptWebSocket(socket, {
              protocols: [BvlcScSubprotocol.Hub],
              maxMessageBytes: 1600,
              handshakeTimeout: "10 seconds"
            })
            accepted.push(connection.protocol)
            const message = yield* connection.receive
            yield* connection.send(Uint8Array.from([...message, 0xff]))
            return yield* Effect.never
          }).pipe(Effect.scoped, Effect.ignore)
        )
        .pipe(Effect.forkScoped)
      const socket = yield* memory.host("10.0.0.1").tcp({ host: "10.0.0.2", port: 4443, openTimeout: "5 seconds" })
      const client = yield* openWebSocket(socket, options)
      yield* client.send(Uint8Array.of(1, 2))
      expect(Array.from(yield* client.receive)).toEqual([1, 2, 0xff])
      expect(accepted).toEqual(["hub.bsc.bacnet.org"])

      // A client that offers only the direct-connect subprotocol is turned away with 400.
      const other = yield* memory.host("10.0.0.1").tcp({ host: "10.0.0.2", port: 4443, openTimeout: "5 seconds" })
      const error = yield* Effect.flip(openWebSocket(other, { ...options, protocols: [BvlcScSubprotocol.Direct] }))
      expect(error.message).toContain("400")
    }).pipe(Effect.scoped)
  )
})

describe("wss:// URIs", () => {
  it("reads host, port and path, 443 by default, and refuses ws://", () => {
    expect(parseWebSocketUrl("wss://hub.site.example/bsc?x=1")).toEqual(
      Result.succeed({ host: "hub.site.example", port: 443, path: "/bsc?x=1", hostHeader: "hub.site.example" })
    )
    expect(parseWebSocketUrl("wss://[fd00::5]:4443")).toEqual(
      Result.succeed({ host: "fd00::5", port: 4443, path: "/", hostHeader: "[fd00::5]:4443" })
    )
    expect(parseWebSocketUrl("ws://10.0.0.2:4443")).toEqual(
      Result.fail("ws://10.0.0.2:4443: BACnet/SC needs TLS, so wss://, not ws://")
    )
    expect(Result.isFailure(parseWebSocketUrl("https://hub"))).toBe(true)
    expect(parseWebSocketUrl("wss://user:s3cret@hub")).toEqual(
      Result.fail("wss://hub: a hub's URI carries no user name or password")
    )
    expect(Result.isFailure(parseWebSocketUrl("hub:4443"))).toBe(true)
  })
})

const dial = (url: Parameters<typeof dialWebSocket>[0], tls: WebSocketTls) =>
  dialWebSocket(url, tls, {
    protocols: [BvlcScSubprotocol.Hub],
    maxMessageBytes: 1600,
    handshakeTimeout: "5 seconds",
    openTimeout: "5 seconds"
  })

describe("wss:// with mutual TLS 1.3", () => {
  const hubIdentity = {
    key: pem("hub.key"),
    cert: pem("hub.pem"),
    ca: pem("ca.pem"),
    requestCert: true,
    rejectUnauthorized: true
  }
  const node: WebSocketTls = { cert: pem("node.pem"), key: pem("node.key"), ca: pem("ca.pem") }

  /** A hub behind a real TLS listener on a free port, for the current scope. */
  const tlsHub = (tlsOptions: Parameters<typeof NodeSocketServer.makeTls>[0] = hubIdentity) =>
    Effect.gen(function* () {
      const server = yield* NodeSocketServer.makeTls({ host: "127.0.0.1", port: 0, ...tlsOptions })
      const seen: Seen = { requests: [], closes: [] }
      yield* serve(server, "echo", seen).pipe(Effect.forkScoped)
      const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
      const url = parseWebSocketUrl(`wss://127.0.0.1:${port}/bsc`)
      if (Result.isFailure(url)) return yield* Effect.die(new Error(url.failure))
      return { url: url.success, seen }
    })

  it.live("connects with the node's operational certificate, and the hub's checked against the site CA only", () =>
    Effect.gen(function* () {
      const { url } = yield* tlsHub()
      const connection = yield* dial(url, node)
      yield* connection.send(Uint8Array.of(9))
      expect(Array.from(yield* connection.receive)).toEqual([9])
    }).pipe(Effect.scoped)
  )

  it.live("is refused with a certificate of another CA", () =>
    Effect.gen(function* () {
      const { url } = yield* tlsHub()
      // TLS 1.3 sends the hub's verdict on the client's certificate after the handshake, so the refusal comes as
      // the upgrade or the first read failing, whichever is first.
      const error = yield* Effect.flip(
        dial(url, { ...node, cert: pem("stranger.pem"), key: pem("stranger.key") }).pipe(
          Effect.flatMap((connection) => connection.receive)
        )
      )
      expect(error._tag).toBe("WebSocketError")
    }).pipe(Effect.scoped)
  )

  it.live("refuses a hub whose certificate is not of the site CA", () =>
    Effect.gen(function* () {
      const { url } = yield* tlsHub()
      const error = yield* Effect.flip(dial(url, { ...node, ca: pem("other-ca.pem") }))
      expect(error.stage).toBe("connect")
    }).pipe(Effect.scoped)
  )

  it.effect("refuses an empty CA before dialling, since Node would then trust every public CA", () =>
    Effect.gen(function* () {
      const url = parseWebSocketUrl("wss://127.0.0.1:1/bsc")
      if (Result.isFailure(url)) return
      const error = yield* Effect.flip(dial(url.success, { ...node, ca: "" }))
      expect(error).toMatchObject({ stage: "connect", message: expect.stringContaining("holds no certificate") })
    }).pipe(Effect.scoped)
  )

  it.effect("fails with a reason, not a throw, for a key that does not fit the certificate", () =>
    Effect.gen(function* () {
      const url = parseWebSocketUrl("wss://127.0.0.1:1/bsc")
      if (Result.isFailure(url)) return
      const error = yield* Effect.flip(dial(url.success, { ...node, key: pem("hub.key") }))
      expect(error).toMatchObject({ stage: "connect", message: expect.stringContaining("cannot be used") })
    }).pipe(Effect.scoped)
  )

  it.live("refuses a hub that offers TLS 1.2 only", () =>
    Effect.gen(function* () {
      const { url } = yield* tlsHub({ ...hubIdentity, maxVersion: "TLSv1.2" })
      const error = yield* Effect.flip(dial(url, node))
      expect(error.stage).toBe("connect")
    }).pipe(Effect.scoped)
  )
})
