/**
 * `telemetry grafana|test`: the OTLP variables written into `ot-gateway.env` next to the config with the token never
 * in a result, and one log line sent where they point, with what a refusal means.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, type Scope } from "effect"
import { createServer, type IncomingHttpHeaders } from "node:http"
import { parseEnv } from "node:util"
import {
  formatTelemetrySet,
  grafanaVariables,
  logsTarget,
  parseOtlpHeaders,
  refusalOf,
  setupGrafana,
  TelemetryFailed,
  testTelemetry
} from "../src/TelemetrySetup.ts"

const ENDPOINT = "https://otlp-gateway-prod-eu-west-2.grafana.net/otlp"
const TOKEN = "glc_s3cret+token/="

const folder = (env?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const path = `${directory}/ot-gateway.json`
    yield* fs.writeFileString(
      path,
      JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker.example:1883" }, devices: [] })
    )
    if (env !== undefined) yield* fs.writeFileString(`${directory}/ot-gateway.env`, env)
    return { fs, path, envFile: `${directory}/ot-gateway.env` }
  })

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("grafanaVariables", () => {
  it("makes the endpoint, the Basic credential and an otlp exporter per signal", () => {
    const variables = grafanaVariables(`${ENDPOINT}/`, " 123456 ", TOKEN)
    expect(variables).toEqual([
      ["OTEL_EXPORTER_OTLP_ENDPOINT", ENDPOINT],
      ["OTEL_EXPORTER_OTLP_HEADERS", `Authorization=Basic%20${Buffer.from(`123456:${TOKEN}`).toString("base64")}`],
      ["OTEL_TRACES_EXPORTER", "otlp"],
      ["OTEL_METRICS_EXPORTER", "otlp"],
      ["OTEL_LOGS_EXPORTER", "otlp"]
    ])
  })

  it("refuses an endpoint that is no http(s) URL or holds a credential, and an instance id that is no number", () => {
    expect(grafanaVariables("otlp-gateway", "1", TOKEN)).toMatchObject({ code: "telemetry-endpoint-invalid" })
    expect(grafanaVariables("ftp://x.example", "1", TOKEN)).toMatchObject({ code: "telemetry-endpoint-invalid" })
    expect(grafanaVariables("https://u:p@x.example/otlp", "1", TOKEN)).toMatchObject({
      code: "telemetry-endpoint-invalid"
    })
    expect(grafanaVariables(ENDPOINT, "stack-1", TOKEN)).toMatchObject({ code: "telemetry-instance-invalid" })
    expect(grafanaVariables(ENDPOINT, "1", " ")).toMatchObject({ code: "secret-empty" })
  })
})

describe("setupGrafana", () => {
  it.effect(
    "writes the variables into the env file next to the config, keeps its other lines, never reports the token",
    () =>
      run(
        Effect.gen(function* () {
          const { fs, path, envFile } = yield* folder("TZ=Europe/Vienna\n# OTEL_EXPORTER_OTLP_ENDPOINT=\n")
          const report = yield* setupGrafana(path, { endpoint: ENDPOINT, instanceId: "123456", token: TOKEN })
          const text = yield* fs.readFileString(envFile)
          const env = parseEnv(text)
          expect(env["TZ"]).toBe("Europe/Vienna")
          expect(env["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBe(ENDPOINT)
          expect(env["OTEL_LOGS_EXPORTER"]).toBe("otlp")
          expect(parseOtlpHeaders(env["OTEL_EXPORTER_OTLP_HEADERS"] ?? "")).toEqual({
            authorization: `Basic ${Buffer.from(`123456:${TOKEN}`).toString("base64")}`
          })
          expect(report.host).toBe("otlp-gateway-prod-eu-west-2.grafana.net")
          const shown = `${JSON.stringify(report)}\n${formatTelemetrySet(report)}`
          expect(shown).not.toContain(TOKEN)
          expect(shown).not.toContain(Buffer.from(`123456:${TOKEN}`).toString("base64"))
          expect(report.next[0]?.command).toContain("telemetry test")
        })
      )
  )

  it.effect("writes nothing when the endpoint cannot work", () =>
    run(
      Effect.gen(function* () {
        const { fs, path, envFile } = yield* folder()
        const error = yield* Effect.flip(setupGrafana(path, { endpoint: "nope", instanceId: "1", token: TOKEN }))
        expect(error).toBeInstanceOf(TelemetryFailed)
        expect(yield* fs.exists(envFile)).toBe(false)
      })
    )
  )
})

describe("logsTarget", () => {
  it("is where the gateway's logs go, with their headers, or undefined when they go nowhere", () => {
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: `${ENDPOINT}/`,
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20abc,X-Scope=a%2Cb",
      OTEL_LOGS_EXPORTER: "otlp"
    }
    expect(logsTarget(env)).toEqual({
      url: `${ENDPOINT}/v1/logs`,
      headers: { authorization: "Basic abc", "x-scope": "a,b" }
    })
    expect(logsTarget({ ...env, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://logs.example/in" })?.url).toBe(
      "http://logs.example/in"
    )
    expect(logsTarget({ ...env, OTEL_LOGS_EXPORTER: "none" })).toBeUndefined()
    expect(logsTarget({})).toBeUndefined()
  })
})

describe("refusalOf", () => {
  it("tells a wrong credential from a wrong endpoint and a collector's own trouble", () => {
    expect(refusalOf(401, "h", "ot-gateway", "site/ot-gateway.json")).toMatchObject({ code: "telemetry-refused" })
    expect(refusalOf(403, "h", "ot-gateway", "site/ot-gateway.json")).toMatchObject({ code: "telemetry-refused" })
    expect(refusalOf(404, "h", "ot-gateway", "site/ot-gateway.json")).toMatchObject({ code: "telemetry-not-found" })
    expect(refusalOf(503, "h", "ot-gateway", "site/ot-gateway.json")).toMatchObject({
      code: "telemetry-unreachable",
      next: "ot-gateway telemetry test site/ot-gateway.json"
    })
    expect(refusalOf(401, "h", "ot-gateway", "site/ot-gateway.json").next).toBe(
      "ot-gateway telemetry grafana --endpoint URL --instance ID --config site/ot-gateway.json"
    )
  })
})

/** A collector that answers every request with `status`, and keeps what it was sent. */
const collector = (status: number) =>
  Effect.acquireRelease(
    Effect.callback<{
      readonly url: string
      readonly received: Array<{ readonly path: string; readonly headers: IncomingHttpHeaders; readonly body: string }>
      readonly close: () => void
    }>((resume) => {
      const received: Array<{ path: string; headers: IncomingHttpHeaders; body: string }> = []
      const server = createServer((request, response) => {
        const chunks: Array<Buffer> = []
        request.on("data", (chunk: Buffer) => chunks.push(chunk))
        request.on("end", () => {
          received.push({
            path: request.url ?? "",
            headers: request.headers,
            body: Buffer.concat(chunks).toString("utf8")
          })
          response.statusCode = status
          response.end()
        })
      })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        const port = typeof address === "object" && address !== null ? address.port : 0
        resume(Effect.succeed({ url: `http://127.0.0.1:${port}/otlp`, received, close: () => server.close() }))
      })
    }),
    ({ close }) => Effect.sync(close)
  )

/** The variables of a gateway whose logs go to `url`. */
const envFor = (url: string) => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: url,
  OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20abc",
  OTEL_LOGS_EXPORTER: "otlp"
})

describe("testTelemetry", () => {
  it.live("sends one log line where the logs go, with the credential, and says it was taken", () =>
    run(
      Effect.gen(function* () {
        const { path } = yield* folder()
        const server = yield* collector(200)
        const report = yield* testTelemetry(path, envFor(server.url), 1_700_000_000_000)
        expect(report).toMatchObject({ ok: true, status: 200 })
        expect(server.received).toHaveLength(1)
        const [sent] = server.received
        expect(sent?.path).toBe("/otlp/v1/logs")
        expect(sent?.headers.authorization).toBe("Basic abc")
        expect(sent?.body).toContain("telemetry test")
        expect(sent?.body).toContain('"stringValue":"s"')
      })
    )
  )

  it.live("says what a refusal means", () =>
    run(
      Effect.gen(function* () {
        const { path } = yield* folder()
        const server = yield* collector(401)
        const error = yield* Effect.flip(testTelemetry(path, envFor(server.url), 0))
        expect(error).toMatchObject({ code: "telemetry-refused" })
      })
    )
  )

  it.effect("says telemetry is off when nothing points anywhere, and sends nothing", () =>
    run(
      Effect.gen(function* () {
        const { path } = yield* folder()
        const error = yield* Effect.flip(testTelemetry(path, {}, 0))
        expect(error).toMatchObject({ code: "telemetry-off" })
      })
    )
  )
})
