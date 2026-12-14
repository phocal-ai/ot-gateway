/**
 * The status page with `status.tls`: HTTPS on the network with a `Secure` session cookie, plain HTTP on this
 * machine only, and a certificate that cannot be read keeps the page off the network. The certificates are the
 * MQTT tests' (packages/mqtt/test/certs): a broker certificate for 127.0.0.1 signed by their test CA.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { makeHealthRegistry, parseConfig, type StatusSettings, StatusSettings as StatusSchema } from "@ot-gateway/core"
import { Effect, Fiber, Option, Redacted, Result, Schedule, Schema } from "effect"
import { readFileSync } from "node:fs"
import { type IncomingMessage, request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { createServer, type Server } from "node:net"
import { networkInterfaces } from "node:os"
import { fileURLToPath } from "node:url"
import { gatewayEventsLayer } from "../src/Events.ts"
import { pageAccess } from "../src/PageLogin.ts"
import { statusUrlOf } from "../src/GatewayTarget.ts"
import { resolveConfigPaths } from "../src/LoadConfig.ts"
import { makeStatusState, SECURITY_HEADERS, serveStatus } from "../src/Status.ts"

const cert = (name: string) => fileURLToPath(new URL(`../../../packages/mqtt/test/certs/${name}`, import.meta.url))
const ca = readFileSync(cert("ca.pem"), "utf8")

const config = parseConfig(
  JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, status: {}, devices: [] })
)

const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const probe = createServer()
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address()
        probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
      })
    })
)

interface Answer {
  readonly status: number
  readonly cookie: string | undefined
  readonly headers: Readonly<Record<string, unknown>>
}

/** One request, over HTTPS (trusting the test CA) or plain HTTP. */
const ask = (
  secure: boolean,
  host: string,
  port: number,
  options: {
    readonly method?: "GET" | "POST"
    readonly path: string
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: string
  }
) =>
  Effect.tryPromise(
    () =>
      new Promise<Answer>((resolve, reject) => {
        const base = {
          host,
          port,
          path: options.path,
          method: options.method ?? "GET",
          headers: {
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
            ...options.headers
          },
          timeout: 2_000
        }
        const onResponse = (response: IncomingMessage) => {
          response.resume()
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              cookie: response.headers["set-cookie"]?.[0],
              headers: response.headers
            })
          )
        }
        const sent = secure
          ? httpsRequest({ ...base, ca, servername: "localhost" }, onResponse)
          : httpRequest(base, onResponse)
        sent.on("timeout", () => sent.destroy(new Error("timeout")))
        sent.on("error", reject)
        sent.end(options.body)
      })
  )

/** Why a request failed: the socket's own error (ECONNREFUSED), not tryPromise's wrapper. */
const failure = (error: { readonly cause?: unknown }) => String(error.cause)

/** This machine's first address that is not loopback, to ask the page as another machine on the LAN would. */
const lanAddress = Object.values(networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .find((address) => address.family === "IPv4" && !address.internal)?.address

const page = pageAccess("0.0.0.0", Option.some(Redacted.make("a-page-password")), Option.none())

/** The page bound to the network with `tls`, until the test's scope closes. */
const served = (tls: (tlsPort: number) => NonNullable<StatusSettings["tls"]>) =>
  Effect.gen(function* () {
    const port = yield* freePort
    const tlsPort = yield* freePort
    const state = makeStatusState(yield* config, makeHealthRegistry([]), 500)
    const server = yield* serveStatus(
      { bindAddress: "0.0.0.0", port, webRoot: "/nonexistent", tls: tls(tlsPort) },
      state,
      undefined,
      undefined,
      undefined,
      page
    ).pipe(Effect.provide([NodeServices.layer, gatewayEventsLayer()]), Effect.forkChild)
    yield* Effect.addFinalizer(() => Fiber.interrupt(server))
    yield* ask(false, "127.0.0.1", port, { path: "/api/session" }).pipe(
      Effect.filterOrFail((answer) => answer.status === 200),
      Effect.retry({ schedule: Schedule.spaced("50 millis") }),
      Effect.timeout("5 seconds")
    )
    return { port, tlsPort }
  })

const readable = (tlsPort: number) => ({ certFile: cert("broker.pem"), keyFile: cert("broker.key"), port: tlsPort })

describe("a status page with status.tls", () => {
  it.live("serves the network over HTTPS, with its security headers and a Secure session cookie", () =>
    Effect.gen(function* () {
      const { tlsPort } = yield* served(readable)
      const shell = yield* ask(true, "127.0.0.1", tlsPort, { path: "/api/session" })
      expect(shell.status).toBe(200)
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(shell.headers[name]).toBe(value)
      const origin = `https://192.168.1.20:${tlsPort}`
      const signedIn = yield* ask(true, "127.0.0.1", tlsPort, {
        method: "POST",
        path: "/api/login",
        headers: { origin, host: `192.168.1.20:${tlsPort}`, "x-ot-gateway": "1", "x-forwarded-for": "192.168.1.77" },
        body: JSON.stringify({ password: "a-page-password" })
      })
      expect(signedIn.status).toBe(200)
      expect(signedIn.cookie).toContain("Secure")
      expect(signedIn.cookie).toContain("HttpOnly")
    }).pipe(Effect.scoped)
  )

  it.live("keeps plain HTTP on this machine: loopback answers, the LAN address does not", () =>
    Effect.gen(function* () {
      const { port, tlsPort } = yield* served(readable)
      expect((yield* ask(false, "127.0.0.1", port, { path: "/api/status" })).status).toBe(200)
      if (lanAddress !== undefined) {
        const refused = yield* ask(false, lanAddress, port, { path: "/api/status" }).pipe(Effect.flip)
        expect(failure(refused)).toMatch(/ECONNREFUSED|timeout/)
        // The same address over HTTPS does answer.
        const https = yield* ask(true, lanAddress, tlsPort, { path: "/api/session" })
        expect(https.status).toBe(200)
      }
    }).pipe(Effect.scoped)
  )

  it.live("serves on this machine only when its certificate cannot be read, never in clear text on the network", () =>
    Effect.gen(function* () {
      const { port, tlsPort } = yield* served((https) => ({
        certFile: "/nonexistent/status.pem",
        keyFile: "/nonexistent/status.key",
        port: https
      }))
      expect((yield* ask(false, "127.0.0.1", port, { path: "/api/status" })).status).toBe(200)
      expect(failure(yield* ask(true, "127.0.0.1", tlsPort, { path: "/api/session" }).pipe(Effect.flip))).toMatch(
        /ECONNREFUSED/
      )
      if (lanAddress !== undefined) {
        expect(failure(yield* ask(false, lanAddress, port, { path: "/api/status" }).pipe(Effect.flip))).toMatch(
          /ECONNREFUSED|timeout/
        )
      }
    }).pipe(Effect.scoped)
  )

  it.live("keeps the loopback page when the key does not fit the certificate, and serves no HTTPS", () =>
    Effect.gen(function* () {
      const { port, tlsPort } = yield* served((https) => ({
        certFile: cert("broker.pem"),
        keyFile: cert("client.key"),
        port: https
      }))
      expect((yield* ask(false, "127.0.0.1", port, { path: "/api/status" })).status).toBe(200)
      expect(failure(yield* ask(true, "127.0.0.1", tlsPort, { path: "/api/session" }).pipe(Effect.flip))).toMatch(
        /ECONNREFUSED/
      )
    }).pipe(Effect.scoped)
  )

  it.live("keeps the loopback page when the HTTPS port is taken", () =>
    Effect.gen(function* () {
      const taken = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<Server>((resolve) => {
              const holder = createServer()
              holder.listen(0, "0.0.0.0", () => resolve(holder))
            })
        ),
        (holder) => Effect.promise(() => new Promise<void>((resolve) => holder.close(() => resolve())))
      )
      const address = taken.address()
      const takenPort = typeof address === "object" && address !== null ? address.port : 0
      const { port } = yield* served(() => ({ ...readable(takenPort) }))
      expect((yield* ask(false, "127.0.0.1", port, { path: "/api/status" })).status).toBe(200)
    }).pipe(Effect.scoped)
  )
})

describe("status.tls in the config", () => {
  it("refuses an HTTPS port equal to the page's own", () => {
    const decoded = Schema.decodeUnknownResult(StatusSchema)({
      port: 8080,
      tls: { certFile: "a.pem", keyFile: "a.key", port: 8080 }
    })
    expect(Result.isFailure(decoded)).toBe(true)
    expect(String(Result.isFailure(decoded) ? decoded.failure : "")).toContain("must differ from status.port")
  })

  it("is asked on loopback by the CLI", () => {
    const settings = Schema.decodeUnknownSync(StatusSchema)({
      bindAddress: "0.0.0.0",
      tls: { certFile: "certs/s.pem", keyFile: "certs/s.key" }
    })
    expect(statusUrlOf(settings)).toBe("http://127.0.0.1:8080")
    expect(statusUrlOf({ ...settings, bindAddress: "127.0.0.2" })).toBe("http://127.0.0.2:8080")
    expect(statusUrlOf({ ...settings, bindAddress: "192.168.1.20" })).toBe("http://127.0.0.1:8080")
  })

  it.effect("resolves its files against the config's folder", () =>
    Effect.gen(function* () {
      const parsed = yield* parseConfig(
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://broker" },
          status: { tls: { certFile: "certs/s.pem", keyFile: "/abs/s.key" } },
          devices: []
        })
      )
      const resolved = resolveConfigPaths(parsed, "/data", "/site/config")
      expect(resolved.status?.tls).toEqual({ certFile: "/site/config/certs/s.pem", keyFile: "/abs/s.key", port: 8443 })
    })
  )
})
