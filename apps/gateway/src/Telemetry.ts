/**
 * OTLP export of the gateway's traces, metrics and logs.
 *
 * Configured only through the standard OpenTelemetry environment variables,
 * read by Effect's `Otlp.layerFromConfig`; nothing secret lives in the gateway
 * config file. With no `OTEL_EXPORTER_OTLP_ENDPOINT`, or a signal whose
 * `OTEL_<SIGNAL>_EXPORTER` is not `otlp`, that signal is not exported and the
 * gateway runs exactly as before. See `observability/README.md`.
 */
import { hostname } from "node:os"
import { debugActive, type GatewayConfig, telemetryExportFailures } from "@ot-gateway/core"
import { Cause, Config, ConfigProvider, Context, Effect, Layer, Metric, Option, Queue } from "effect"
import { FetchHttpClient, HttpClient, type HttpClientError } from "effect/http"
import { Otlp, OtlpSerialization } from "effect/observability"
import { keepFailedCycles } from "./CycleSampling.ts"
import { signalDestinations, type TelemetrySignal } from "./DebugRun.ts"
import { withheldHeaders, withheldText } from "./OtlpHeaders.ts"

export const serviceName = "ot-gateway"

/**
 * Defaults that keep a gateway inside the Grafana Cloud free plan and light on
 * a site's network. An explicitly set environment variable always wins.
 *
 * - Metrics once a minute: the free plan includes 1 data point per minute per
 *   series, and Effect's own 10 s interval would bill every series 6 times.
 * - Every request gzipped: OTLP protobuf shrinks to about a fifth.
 * - Spans sent every 30 s and logs every 10 s (Effect: 5 s and 1 s), so a
 *   healthy gateway makes a handful of requests a minute, not dozens.
 */
export const budgetDefaults = {
  OTEL_METRIC_EXPORT_INTERVAL: "60000",
  OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
  OTEL_BSP_SCHEDULE_DELAY: "30000",
  OTEL_BLRP_SCHEDULE_DELAY: "10000"
} as const

export const withBudgetDefaults = ConfigProvider.layerAdd(ConfigProvider.fromUnknown(budgetDefaults))

/** Share of healthy cycles traced when no sampler is set; failed cycles are always traced (`keepFailedCycles`). */
export const DEFAULT_TRACE_SAMPLE_RATIO = 0.1

/**
 * Share of polling cycles exported as traces, from the standard
 * `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` variables. Supports
 * `always_on`, `always_off` and `traceidratio` (and their `parentbased_`
 * forms, since cycles are root spans). With none set, a tenth.
 */
export const traceSampleRatio = Effect.gen(function* () {
  const sampler = yield* Config.String("OTEL_TRACES_SAMPLER").pipe(Config.withDefault(""))
  switch (
    sampler
      .trim()
      .toLowerCase()
      .replace(/^parentbased_/, "")
  ) {
    case "":
      return DEFAULT_TRACE_SAMPLE_RATIO
    case "always_off":
      return 0
    case "traceidratio": {
      const ratio = yield* Config.Number("OTEL_TRACES_SAMPLER_ARG").pipe(Config.withDefault(1))
      return Math.min(1, Math.max(0, ratio))
    }
    default:
      return 1
  }
})

/**
 * Whether traces leave the gateway, as Effect's `OtlpTracer.layerFromConfig`
 * decides it: `OTEL_TRACES_EXPORTER` lists `otlp`, an endpoint is set
 * (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`), and
 * `OTEL_SDK_DISABLED` is not true. Without that, a sample ratio means nothing.
 */
export const tracesExported = Effect.gen(function* () {
  const disabled = yield* Config.Boolean("OTEL_SDK_DISABLED").pipe(Config.withDefault(false))
  const exporters = yield* Config.String("OTEL_TRACES_EXPORTER").pipe(Config.withDefault(""))
  const endpoint = yield* Config.String("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").pipe(
    Config.orElse(() => Config.String("OTEL_EXPORTER_OTLP_ENDPOINT")),
    Config.withDefault("")
  )
  const otlp = exporters.split(",").some((exporter) => exporter.trim().toLowerCase() === "otlp")
  return !disabled && otlp && endpoint.trim() !== ""
})

/**
 * The line a run without `--debug` starts with: which signals go where and how much of each, or that telemetry stays
 * off. So a person in a plant room, and an agent reading the log, knows whether anything outside sees this building.
 */
export const telemetryLine = (
  destinations: ReadonlyArray<{ readonly signal: TelemetrySignal; readonly host: string }>,
  ratio: number,
  metricIntervalMs = 60_000
) => {
  if (destinations.length === 0) {
    return "Telemetry: off, nothing leaves this machine (OTEL_EXPORTER_OTLP_ENDPOINT sends metrics, logs and traces to any OTLP endpoint)"
  }
  const what: Record<TelemetrySignal, string> = {
    metrics:
      metricIntervalMs === 60_000
        ? "metrics every minute"
        : `metrics every ${Math.round(metricIntervalMs / 100) / 10} s`,
    logs: "logs from info up",
    traces:
      ratio >= 1
        ? "every cycle traced"
        : ratio <= 0
          ? "no traces (always_off)"
          : `${Math.round(ratio * 100)} % of healthy cycles traced and every failed one`
  }
  const hosts = [...new Set(destinations.map(({ host }) => host))]
  const byHost = hosts.map((host) => {
    const signals = destinations.filter((each) => each.host === host).map(({ signal }) => what[signal])
    return `${signals.join(", ")} to ${host}`
  })
  return `Telemetry: sending ${byHost.join("; ")}`
}

/**
 * `effect` with every failed polling cycle traced (`keepFailedCycles`), when traces are exported and only some
 * healthy cycles are sampled. `always_off` (a ratio of 0) keeps its meaning: no traces at all.
 */
export const withFailedCyclesKept = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    // A setting that does not decode fails the gateway where it starts its devices, with that error; not here.
    const partly = yield* Effect.all([traceSampleRatio, tracesExported]).pipe(
      Effect.map(([ratio, exported]) => exported && ratio > 0 && ratio < 1),
      Effect.orElseSucceed(() => false)
    )
    if (!partly) return yield* effect
    const inner = yield* Effect.tracer
    return yield* effect.pipe(Effect.withTracer(keepFailedCycles(inner)))
  })

/**
 * The signal an OTLP request carries: from the exporter's user agent (`…-Effect-OtlpTracer/…`, set on every request
 * Effect's exporters send), else from the path (`/v1/traces`); `otlp` only for a request neither names.
 */
export const signalOf = (url: string, userAgent = ""): TelemetrySignal | "otlp" => {
  const agent = /Effect-Otlp(Tracer|Metrics|Logger)\b/.exec(userAgent)?.[1]
  if (agent !== undefined) return agent === "Tracer" ? "traces" : agent === "Metrics" ? "metrics" : "logs"
  const path = /\/v1\/(traces|metrics|logs)\b/.exec(url)?.[1]
  return path === "traces" || path === "metrics" || path === "logs" ? path : "otlp"
}

/** The collector's host, and nothing else of the URL (no path, query or userinfo), for a log line. */
const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return "the endpoint"
  }
}

/** A signal's exports started failing, or work again. */
export type ExportChange =
  | { readonly _tag: "Failing"; readonly signal: string; readonly host: string; readonly reason: string }
  | { readonly _tag: "Working"; readonly signal: string; readonly host: string }

/**
 * What the running gateway says about its telemetry: the line it starts with (`telemetryLine`), and each signal that
 * starts failing or works again. The exporters run outside the gateway, so they hand these over instead of logging
 * them: logged by the gateway (`reportTelemetry`), they reach its log ring, `ot-gateway logs` and stdout too.
 */
export class TelemetryExports extends Context.Service<
  TelemetryExports,
  {
    readonly summary: string
    readonly changes: Queue.Queue<ExportChange>
    /** `site` and `building`, as every other metric of the gateway carries them. */
    readonly attributes: Readonly<Record<string, string>>
  }
>()("@ot-gateway/gateway/TelemetryExports") {}

/** The line `run` starts with, and a queue of the changes. Few: two per signal and outage at most, a sliding window. */
export const telemetryExportsLayer = (
  attributes: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string | undefined>> = process.env
) =>
  Layer.effect(
    TelemetryExports,
    Effect.gen(function* () {
      const ratio = yield* traceSampleRatio.pipe(Effect.orElseSucceed(() => DEFAULT_TRACE_SAMPLE_RATIO))
      const intervalMs = yield* Config.Int("OTEL_METRIC_EXPORT_INTERVAL").pipe(
        Config.withDefault(60_000),
        Effect.orElseSucceed(() => 60_000)
      )
      return {
        summary: telemetryLine(signalDestinations(env), ratio, intervalMs),
        changes: yield* Queue.sliding<ExportChange>(32),
        attributes
      }
    })
  ).pipe(Layer.provide(withBudgetDefaults))

/** Logs the telemetry line, then each change of an export, for as long as `effect`'s gateway runs. */
export const reportTelemetry = Effect.gen(function* () {
  const exports = yield* Effect.serviceOption(TelemetryExports)
  if (Option.isNone(exports)) return
  const { summary, changes } = exports.value
  // Debug mode's banner says where telemetry goes, and that its logs are at debug level.
  if (!(yield* debugActive)) yield* Effect.log(summary)
  yield* Queue.take(changes).pipe(
    Effect.flatMap((change) =>
      change._tag === "Failing"
        ? Effect.logWarning(
            `telemetry export failing: ${change.signal} not accepted by ${change.host} (${change.reason})`
          ).pipe(Effect.annotateLogs({ signal: change.signal, reason: change.reason }))
        : Effect.log(`telemetry export works again: ${change.signal} accepted by ${change.host}`).pipe(
            Effect.annotateLogs({ signal: change.signal })
          )
    ),
    Effect.forever,
    Effect.forkScoped
  )
})

/** Why an export request failed, in words that hold no URL or header: the HTTP status, a timeout or the network. */
export const exportFailureReason = (error: HttpClientError.HttpClientError, timeoutMs: number) => {
  const { reason } = error
  if (error.response !== undefined) return `HTTP ${error.response.status}`
  if (reason._tag !== "TransportError") return reason._tag
  return Cause.isTimeoutError(reason.cause) ? `no answer within ${timeoutMs} ms` : "not sent: network"
}

/** A status Effect's exporter retries (as `retryTransient` does): a timeout, too many requests, a server error. */
export const isTransientStatus = (status: number) => status === 408 || status === 429 || status >= 500

/**
 * Whether each signal's exports fail, from the attempts in the order they started, so one outage is one warning:
 *
 * - A refusal that will not change by itself (401, 403, 404: a token or an endpoint that is wrong) fails the signal
 *   at once; a transient one (a server error, a timeout, the network) only at the second in a row, since Effect's
 *   exporter retries it and a blip it rides out is no outage.
 * - It works again on a success of an attempt that started after the last failure; an attempt that was already in
 *   flight (up to 4 are) and succeeds during an outage says nothing.
 */
export class ExportWatch {
  #started = 0
  readonly #signals = new Map<string, { failing: boolean; streak: number; failedAt: number }>()
  /** The number of an attempt that starts now. */
  start() {
    return ++this.#started
  }
  #of(signal: string) {
    let state = this.#signals.get(signal)
    if (state === undefined) {
      state = { failing: false, streak: 0, failedAt: 0 }
      this.#signals.set(signal, state)
    }
    return state
  }
  /** The change when attempt `attempt` failed, if it starts an outage. */
  failed(signal: string, host: string, attempt: number, reason: string, transient: boolean): ExportChange | undefined {
    const state = this.#of(signal)
    state.streak++
    state.failedAt = Math.max(state.failedAt, attempt)
    if (state.failing || (transient && state.streak < 2)) return undefined
    state.failing = true
    return { _tag: "Failing", signal, host, reason }
  }
  /** The change when attempt `attempt` succeeded, if it ends an outage. */
  worked(signal: string, host: string, attempt: number): ExportChange | undefined {
    const state = this.#of(signal)
    if (attempt < state.failedAt) return undefined
    state.streak = 0
    if (!state.failing) return undefined
    state.failing = false
    return { _tag: "Working", signal, host }
  }
}

/**
 * The HTTP client the OTLP exporters send with, with a deadline on every
 * request: `OTEL_EXPORTER_OTLP_TIMEOUT` ms (default 10 s, as in the
 * OpenTelemetry spec). Effect's exporter only uses that variable for the
 * shutdown flush, so without this a collector that accepts the connection
 * and never answers holds each request, and its socket, forever: about one
 * leaked socket a minute, until the gateway runs out of file descriptors.
 * A request that times out is aborted, which closes its socket.
 *
 * Each failed attempt is counted (`ot_gateway_telemetry_export_failures_total`, retries included), and a signal that
 * starts failing is handed to the gateway once (`ExportWatch`, `TelemetryExports`), with the host and the HTTP status
 * or the error's kind (never the URL's path or a header, which holds the token), and once more when it works again.
 * Effect's exporter drops a failed batch and pauses for a minute, so a building whose uplink is down loses
 * telemetry, never memory, and says so in its own log.
 */
export const otlpHttpClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const timeoutMs = yield* Config.Int("OTEL_EXPORTER_OTLP_TIMEOUT").pipe(Config.withDefault(10_000))
    const { changes, attributes } = yield* TelemetryExports
    const watch = new ExportWatch()
    const handOver = (change: ExportChange | undefined) =>
      change === undefined ? Effect.void : Queue.offer(changes, change)
    return (yield* HttpClient.HttpClient).pipe(
      HttpClient.timeout(timeoutMs),
      HttpClient.transform((response, request) =>
        Effect.suspend(() => {
          const signal = signalOf(request.url, request.headers["user-agent"])
          const host = hostOf(request.url)
          const attempt = watch.start()
          const failed = (reason: string, transient: boolean) =>
            Effect.andThen(
              Metric.update(Metric.withAttributes(telemetryExportFailures, { ...attributes, signal }), 1),
              handOver(watch.failed(signal, host, attempt, reason, transient))
            )
          return response.pipe(
            Effect.tap((answer) =>
              answer.status >= 200 && answer.status < 300
                ? handOver(watch.worked(signal, host, attempt))
                : failed(`HTTP ${answer.status}`, isTransientStatus(answer.status))
            ),
            Effect.tapError((error) =>
              failed(
                exportFailureReason(error, timeoutMs),
                error.response === undefined || isTransientStatus(error.response.status)
              )
            )
          )
        })
      )
    )
  })
).pipe(Layer.provide(FetchHttpClient.layer))

/**
 * Keeps `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG` away from Effect's
 * Otlp layer. Since Effect 4.2 that layer samples by them too, which would drop
 * the failed cycles `keepFailedCycles` marks as sampled and stop the gateway on
 * a value `traceSampleRatio` tolerates. The gateway samples once, at the cycle.
 */
const samplerKeys: ReadonlySet<string> = new Set(["OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG"])
const without = (keys: ReadonlySet<string>) =>
  ConfigProvider.layer(
    Effect.gen(function* () {
      const current = yield* ConfigProvider.ConfigProvider
      return ConfigProvider.make((path) => (keys.has(String(path[0])) ? Effect.succeed(undefined) : current.load(path)))
    })
  )
export const withoutTraceSampler = without(samplerKeys)

/** `version` is the build (`readVersion`), exported as `service.version`. */
export const telemetryLayer = (config: Pick<GatewayConfig, "site" | "building">, version: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const envAttributes = yield* Config.String("OTEL_RESOURCE_ATTRIBUTES").pipe(Config.withDefault(""))
      const withheld = withheldHeaders()
      if (withheld.size > 0) yield* Effect.logWarning(`telemetry: ${withheldText(withheld)}`)
      const envServiceName = yield* Config.String("OTEL_SERVICE_NAME").pipe(Config.withDefault(serviceName))
      return Otlp.layerFromConfig({
        resource: {
          serviceName: envServiceName,
          serviceVersion: version,
          attributes: {
            "ot_gateway.site": config.site,
            "ot_gateway.building": config.building,
            // One cumulative series per running gateway; OTEL_RESOURCE_ATTRIBUTES can set its own.
            ...(envAttributes.includes("service.instance.id=") ? {} : { "service.instance.id": hostname() })
          }
        }
      }).pipe(Layer.provide(without(new Set([...samplerKeys, ...withheld]))))
    })
  ).pipe(
    Layer.provide(OtlpSerialization.layerProtobuf),
    Layer.provide(otlpHttpClient),
    Layer.provideMerge(telemetryExportsLayer({ site: config.site, building: config.building })),
    Layer.provide(withBudgetDefaults)
  )
