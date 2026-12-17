import { createServer as createHttpServer } from "node:http"
import { createServer, type Server, type Socket } from "node:net"
import { describe, expect, it } from "@effect/vitest"
import { Config, ConfigProvider, Effect, Layer, Logger } from "effect"
import { HttpClient } from "effect/http"
import {
  DEFAULT_TRACE_SAMPLE_RATIO,
  ExportWatch,
  otlpHttpClient,
  reportTelemetry,
  signalOf,
  telemetryExportsLayer,
  telemetryLayer,
  telemetryLine,
  traceSampleRatio,
  tracesExported,
  withBudgetDefaults,
  withoutTraceSampler
} from "../src/Telemetry.ts"

const withEnv = (env: Record<string, string>) => Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))

describe("traceSampleRatio", () => {
  it.effect("samples a tenth of the cycles when no sampler is set, and every one with always_on", () =>
    Effect.gen(function* () {
      expect(yield* traceSampleRatio.pipe(withEnv({}))).toBe(DEFAULT_TRACE_SAMPLE_RATIO)
      expect(DEFAULT_TRACE_SAMPLE_RATIO).toBe(0.1)
      expect(yield* traceSampleRatio.pipe(withEnv({ OTEL_TRACES_SAMPLER: "always_on" }))).toBe(1)
      expect(yield* traceSampleRatio.pipe(withEnv({ OTEL_TRACES_SAMPLER: "parentbased_always_on" }))).toBe(1)
    })
  )

  it.effect("reads the ratio for traceidratio and its parentbased form", () =>
    Effect.gen(function* () {
      const env = { OTEL_TRACES_SAMPLER_ARG: "0.25" }
      expect(yield* traceSampleRatio.pipe(withEnv({ ...env, OTEL_TRACES_SAMPLER: "traceidratio" }))).toBe(0.25)
      expect(yield* traceSampleRatio.pipe(withEnv({ ...env, OTEL_TRACES_SAMPLER: "parentbased_traceidratio" }))).toBe(
        0.25
      )
    })
  )

  it.effect("clamps the ratio to 0..1 and turns always_off into 0", () =>
    Effect.gen(function* () {
      const ratio = (arg: string) =>
        traceSampleRatio.pipe(withEnv({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: arg }))
      expect(yield* ratio("7")).toBe(1)
      expect(yield* ratio("-1")).toBe(0)
      expect(yield* traceSampleRatio.pipe(withEnv({ OTEL_TRACES_SAMPLER: "always_off" }))).toBe(0)
    })
  )
})

describe("tracesExported", () => {
  const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" }

  it.effect("is false with no telemetry configured, as on a gateway set up by init", () =>
    Effect.gen(function* () {
      expect(yield* tracesExported.pipe(withEnv({}))).toBe(false)
      expect(yield* tracesExported.pipe(withEnv(endpoint))).toBe(false)
      expect(yield* tracesExported.pipe(withEnv({ OTEL_TRACES_EXPORTER: "otlp" }))).toBe(false)
    })
  )

  it.effect("is true with the otlp exporter and an endpoint, either the shared or the traces one", () =>
    Effect.gen(function* () {
      expect(yield* tracesExported.pipe(withEnv({ ...endpoint, OTEL_TRACES_EXPORTER: "otlp" }))).toBe(true)
      expect(
        yield* tracesExported.pipe(
          withEnv({
            OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces",
            OTEL_TRACES_EXPORTER: "console, OTLP"
          })
        )
      ).toBe(true)
    })
  )

  it.effect("is false when the SDK is disabled", () =>
    Effect.gen(function* () {
      expect(
        yield* tracesExported.pipe(withEnv({ ...endpoint, OTEL_TRACES_EXPORTER: "otlp", OTEL_SDK_DISABLED: "true" }))
      ).toBe(false)
    })
  )
})

const readWithDefaults = (name: string, env: Record<string, string>) =>
  Config.String(name).pipe(Effect.provide(withBudgetDefaults), withEnv(env))

describe("withBudgetDefaults", () => {
  const interval = Config.Int("OTEL_METRIC_EXPORT_INTERVAL")

  it.effect("exports metrics once a minute when the interval is not set", () =>
    Effect.gen(function* () {
      const value = yield* interval.pipe(Effect.provide(withBudgetDefaults), withEnv({}))
      expect(value).toBe(60_000)
    })
  )

  it.effect("gzips every request and batches spans and logs, unless the environment says otherwise", () =>
    Effect.gen(function* () {
      expect(yield* readWithDefaults("OTEL_EXPORTER_OTLP_COMPRESSION", {})).toBe("gzip")
      expect(
        yield* readWithDefaults("OTEL_EXPORTER_OTLP_COMPRESSION", { OTEL_EXPORTER_OTLP_COMPRESSION: "none" })
      ).toBe("none")
      expect(yield* readWithDefaults("OTEL_BSP_SCHEDULE_DELAY", {})).toBe("30000")
      expect(yield* readWithDefaults("OTEL_BLRP_SCHEDULE_DELAY", {})).toBe("10000")
    })
  )

  it.effect("keeps an interval set in the environment", () =>
    Effect.gen(function* () {
      const value = yield* interval.pipe(
        Effect.provide(withBudgetDefaults),
        withEnv({ OTEL_METRIC_EXPORT_INTERVAL: "30000" })
      )
      expect(value).toBe(30_000)
    })
  )
})

/**
 * A TCP server that accepts connections and never answers, like a hung
 * collector. `pending` counts open connections a request was sent on (fetch
 * also opens spare connections, which close on their own).
 */
const silentServer = Effect.acquireRelease(
  Effect.callback<{
    readonly port: number
    readonly pending: () => number
    readonly sockets: Set<Socket>
    readonly server: Server
  }>((resume) => {
    const sockets = new Set<Socket>()
    const requested = new Set<Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on("data", () => requested.add(socket))
      socket.on("close", () => {
        sockets.delete(socket)
        requested.delete(socket)
      })
      socket.on("error", () => {})
    })
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resume(Effect.succeed({ port, pending: () => requested.size, sockets, server }))
    })
  }),
  ({ server, sockets }) =>
    Effect.sync(() => {
      for (const socket of sockets) socket.destroy()
      server.close()
    })
)

describe("otlpHttpClient", () => {
  it.live("gives up on a collector that never answers, and closes the socket", () =>
    Effect.gen(function* () {
      const collector = yield* silentServer
      const client = yield* HttpClient.HttpClient.pipe(
        Effect.provide(otlpHttpClient.pipe(Layer.provide(telemetryExportsLayer({}, {})))),
        withEnv({ OTEL_EXPORTER_OTLP_TIMEOUT: "200" })
      )
      for (let request = 0; request < 3; request++) {
        const error = yield* Effect.flip(client.post(`http://127.0.0.1:${collector.port}/v1/metrics`))
        expect(error.message).toContain("timed out")
      }
      // Every abandoned request released its socket; none piles up.
      yield* Effect.sleep("300 millis")
      expect(collector.pending()).toBe(0)
    }).pipe(Effect.scoped)
  )
})

/** A collector that answers each request with the next status of `statuses`, then 200. */
const scriptedCollector = (statuses: Array<number>) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly port: number; readonly close: () => void }>((resume) => {
      const server = createHttpServer((request, response) => {
        request.resume()
        response.statusCode = statuses.shift() ?? 200
        response.end()
      })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        const port = typeof address === "object" && address !== null ? address.port : 0
        resume(Effect.succeed({ port, close: () => server.close() }))
      })
    }),
    ({ close }) => Effect.sync(close)
  )

describe("otlpHttpClient's failures", () => {
  it("names the signal from the exporter's user agent, else from the request's path", () => {
    expect(signalOf("https://otlp.example/x", "OTel-OTLP-Exporter-JavaScript-Effect-OtlpMetrics/4.0.0")).toBe("metrics")
    expect(signalOf("https://otlp.example/x", "OTel-OTLP-Exporter-JavaScript-Effect-OtlpLogger/4.0.0")).toBe("logs")
    expect(signalOf("https://otlp.example/otlp/v1/traces")).toBe("traces")
    expect(signalOf("http://collector:4318/v1/logs")).toBe("logs")
    expect(signalOf("http://collector:4318/somewhere")).toBe("otlp")
  })

  it.live("logs a signal once when it starts failing and once when it works again, never the URL's path", () =>
    Effect.gen(function* () {
      const collector = yield* scriptedCollector([401, 401, 200, 503, 503])
      const lines: Array<string> = []
      const capture = Logger.make<unknown, void>(({ message, logLevel }) => {
        lines.push(`${logLevel}: ${Array.isArray(message) ? message.join(" ") : String(message)}`)
      })
      const layer = otlpHttpClient.pipe(Layer.provideMerge(telemetryExportsLayer({}, {})))
      yield* Effect.gen(function* () {
        yield* reportTelemetry.pipe(Effect.provide(Logger.layer([capture])))
        const client = yield* HttpClient.HttpClient
        for (let request = 0; request < 5; request++) {
          yield* client.post(`http://127.0.0.1:${collector.port}/otlp/v1/traces`)
        }
        // The gateway's reporter logs what the exporters handed over.
        while (lines.length < 4) yield* Effect.yieldNow
      }).pipe(Effect.provide(layer), withEnv({}))
      expect(lines).toEqual([
        "Info: Telemetry: off, nothing leaves this machine (OTEL_EXPORTER_OTLP_ENDPOINT sends metrics, logs and traces to any OTLP endpoint)",
        `Warn: telemetry export failing: traces not accepted by 127.0.0.1:${collector.port} (HTTP 401)`,
        `Info: telemetry export works again: traces accepted by 127.0.0.1:${collector.port}`,
        `Warn: telemetry export failing: traces not accepted by 127.0.0.1:${collector.port} (HTTP 503)`
      ])
    }).pipe(Effect.scoped)
  )
})

describe("ExportWatch", () => {
  it("fails a signal at once on a refusal, and at the second transient failure in a row", () => {
    const watch = new ExportWatch()
    expect(watch.failed("logs", "h", watch.start(), "HTTP 401", false)).toEqual({
      _tag: "Failing",
      signal: "logs",
      host: "h",
      reason: "HTTP 401"
    })
    // A 503 the exporter's retry rides out is no outage.
    expect(watch.failed("traces", "h", watch.start(), "HTTP 503", true)).toBeUndefined()
    expect(watch.worked("traces", "h", watch.start())).toBeUndefined()
    expect(watch.failed("traces", "h", watch.start(), "HTTP 503", true)).toBeUndefined()
    expect(watch.failed("traces", "h", watch.start(), "HTTP 503", true)?._tag).toBe("Failing")
  })

  it("works again only on an attempt that started after the last failure", () => {
    const watch = new ExportWatch()
    const early = watch.start()
    expect(watch.failed("metrics", "h", watch.start(), "HTTP 401", false)?._tag).toBe("Failing")
    // In flight before the failure: says nothing about the outage.
    expect(watch.worked("metrics", "h", early)).toBeUndefined()
    expect(watch.worked("metrics", "h", watch.start())).toEqual({ _tag: "Working", signal: "metrics", host: "h" })
    expect(watch.worked("metrics", "h", watch.start())).toBeUndefined()
  })
})

/** Every signal, to `host`. */
const all = (host: string) => (["traces", "metrics", "logs"] as const).map((signal) => ({ signal, host }))

describe("telemetryLine", () => {
  it("says telemetry is off when nothing is exported", () => {
    expect(telemetryLine([], 0.1)).toContain("Telemetry: off, nothing leaves this machine")
  })

  it("says which signals go where and how much of the cycles are traced", () => {
    expect(telemetryLine(all("otlp.example"), 0.1)).toBe(
      "Telemetry: sending 10 % of healthy cycles traced and every failed one, metrics every minute, logs from info up to otlp.example"
    )
    expect(telemetryLine(all("otlp.example"), 1)).toContain("every cycle traced")
    expect(telemetryLine(all("otlp.example"), 0)).toContain("no traces (always_off)")
    expect(telemetryLine(all("otlp.example"), 0.1, 10_000)).toContain("metrics every 10 s")
    expect(telemetryLine([{ signal: "metrics", host: "otlp.example" }], 0.1)).toBe(
      "Telemetry: sending metrics every minute to otlp.example"
    )
    expect(
      telemetryLine(
        [
          { signal: "metrics", host: "m.example" },
          { signal: "logs", host: "l.example" }
        ],
        0.1
      )
    ).toBe("Telemetry: sending metrics every minute to m.example; logs from info up to l.example")
  })
})

describe("withoutTraceSampler", () => {
  it.effect("hides the sampler variables from Effect's Otlp layer and passes every other one", () =>
    Effect.gen(function* () {
      const env = {
        OTEL_TRACES_SAMPLER: "Always_On",
        OTEL_TRACES_SAMPLER_ARG: "10",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318"
      }
      const read = Effect.all([
        Config.String("OTEL_TRACES_SAMPLER").pipe(Config.withDefault("unset")),
        Config.String("OTEL_TRACES_SAMPLER_ARG").pipe(Config.withDefault("unset")),
        Config.String("OTEL_EXPORTER_OTLP_ENDPOINT")
      ])
      const layer = withoutTraceSampler.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))))
      expect(yield* read.pipe(Effect.provide(layer))).toEqual(["unset", "unset", "http://collector:4318"])
      // The gateway's own sampling still reads them.
      expect(yield* traceSampleRatio.pipe(withEnv(env))).toBe(1)
    })
  )
})

/** A collector that keeps the paths of the requests it gets. */
const recordingCollector = Effect.acquireRelease(
  Effect.callback<{ readonly port: number; readonly paths: Array<string>; readonly close: () => void }>((resume) => {
    const paths: Array<string> = []
    const server = createHttpServer((request, response) => {
      paths.push(request.url ?? "")
      request.resume()
      response.end()
    })
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resume(Effect.succeed({ port, paths, close: () => server.close() }))
    })
  }),
  ({ close }) => Effect.sync(close)
)

const exportOneSpan = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const collector = yield* recordingCollector
    const layer = telemetryLayer({ site: "s", building: "b" }, "0.0.0").pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ...env,
            OTEL_TRACES_EXPORTER: "otlp",
            OTEL_METRICS_EXPORTER: "none",
            OTEL_LOGS_EXPORTER: "none",
            OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`
          })
        )
      )
    )
    // A span the gateway has already decided to keep, as keepFailedCycles does for a failed cycle.
    yield* Effect.void.pipe(
      Effect.withSpan("Device.pollCycle", { root: true, sampled: true }),
      Effect.scoped,
      Effect.provide(layer)
    )
    return collector.paths.filter((path) => path.endsWith("/v1/traces")).length
  })

describe("telemetryLayer and the trace sampler variables", () => {
  it.live("exports a span the gateway keeps, whatever OTEL_TRACES_SAMPLER says, and starts on loose values", () =>
    Effect.gen(function* () {
      // Effect's Otlp layer would drop it at ratio 0, and refuse "Always_On" and a ratio of 10.
      expect(yield* exportOneSpan({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "0" })).toBe(1)
      expect(yield* exportOneSpan({ OTEL_TRACES_SAMPLER: "Always_On" })).toBe(1)
      expect(yield* exportOneSpan({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "10" })).toBe(1)
    }).pipe(Effect.scoped)
  )
})
