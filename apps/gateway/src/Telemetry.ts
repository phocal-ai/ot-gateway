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
import { type GatewayConfig, telemetryExportFailures } from "@ot-gateway/core"
import { Cause, Config, ConfigProvider, Context, Effect, Layer, Metric, Option, Queue } from "effect"
import { FetchHttpClient, HttpClient, type HttpClientError } from "effect/http"
import { Otlp, OtlpSerialization } from "effect/observability"
import { keepFailedCycles } from "./CycleSampling.ts"
import { telemetryDestinations } from "./DebugRun.ts"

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
 * The line a run without `--debug` starts with: where telemetry goes and how much of it, or that it stays off. So a
 * person in a plant room, and an agent reading the log, knows whether Grafana will see this building.
 */
export const telemetryLine = (
  destinations: ReadonlyArray<string>,
  ratio: number,
  tracesSent: boolean,
  metricIntervalMs = 60_000
) => {
  if (destinations.length === 0) {
    return "Telemetry: off, nothing leaves this machine (OTEL_EXPORTER_OTLP_ENDPOINT sends metrics, logs and traces to Grafana)"
  }
  const traces = !tracesSent
    ? "no traces"
    : ratio >= 1
      ? "every cycle traced"
      : ratio <= 0
        ? "no traces"
        : `${Math.round(ratio * 100)} % of healthy cycles traced and every failed one`
  const metrics = metricIntervalMs === 60_000 ? "every minute" : `every ${Math.round(metricIntervalMs / 100) / 10} s`
  return `Telemetry: sending to ${destinations.join(" and ")} (metrics ${metrics}, info logs and up, ${traces})`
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

/** The signal an OTLP request carries, from its path (`/v1/traces`, `/v1/metrics`, `/v1/logs`). */
export const signalOf = (url: string) => /\/v1\/(traces|metrics|logs)\b/.exec(url)?.[1] ?? "otlp"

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
  { readonly summary: string; readonly changes: Queue.Queue<ExportChange> }
>()("@ot-gateway/gateway/TelemetryExports") {}

/** The line `run` starts with, and a queue of the changes. Few: two per signal and outage at most, a sliding window. */
export const telemetryExportsLayer = (env: Readonly<Record<string, string | undefined>> = process.env) =>
  Layer.effect(
    TelemetryExports,
    Effect.gen(function* () {
      const sending = yield* Effect.all([traceSampleRatio, tracesExported]).pipe(Effect.option)
      const [ratio, traces] = Option.getOrElse(sending, () => [DEFAULT_TRACE_SAMPLE_RATIO, false] as const)
      const intervalMs = yield* Config.Int("OTEL_METRIC_EXPORT_INTERVAL").pipe(
        Config.withDefault(60_000),
        Effect.orElseSucceed(() => 60_000)
      )
      return {
        summary: telemetryLine(telemetryDestinations(env), ratio, traces, intervalMs),
        changes: yield* Queue.sliding<ExportChange>(32)
      }
    })
  ).pipe(Layer.provide(withBudgetDefaults))

/** Logs the telemetry line, then each change of an export, for as long as `effect`'s gateway runs. */
export const reportTelemetry = Effect.gen(function* () {
  const exports = yield* Effect.serviceOption(TelemetryExports)
  if (Option.isNone(exports)) return
  const { summary, changes } = exports.value
  yield* Effect.log(summary)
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

/**
 * The HTTP client the OTLP exporters send with, with a deadline on every
 * request: `OTEL_EXPORTER_OTLP_TIMEOUT` ms (default 10 s, as in the
 * OpenTelemetry spec). Effect's exporter only uses that variable for the
 * shutdown flush, so without this a collector that accepts the connection
 * and never answers holds each request, and its socket, forever: about one
 * leaked socket a minute, until the gateway runs out of file descriptors.
 * A request that times out is aborted, which closes its socket.
 *
 * Each failed request is counted (`ot_gateway_telemetry_export_failures_total`), and a signal that starts failing is
 * handed to the gateway once (`TelemetryExports`), with the host and the HTTP status or the error's kind (never the
 * URL's path or a header, which holds the token), and once more when it works again. Effect's exporter drops a failed batch and pauses for a minute, so a
 * building whose uplink is down loses telemetry, never memory, and says so in its own log.
 */
export const otlpHttpClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const timeoutMs = yield* Config.Int("OTEL_EXPORTER_OTLP_TIMEOUT").pipe(Config.withDefault(10_000))
    const { changes } = yield* TelemetryExports
    const failing = new Set<string>()
    const failed = (url: string, reason: string) =>
      Effect.gen(function* () {
        const signal = signalOf(url)
        yield* Metric.update(Metric.withAttributes(telemetryExportFailures, { signal }), 1)
        if (failing.has(signal)) return
        failing.add(signal)
        yield* Queue.offer(changes, { _tag: "Failing", signal, host: hostOf(url), reason })
      })
    const worked = (url: string) =>
      Effect.gen(function* () {
        const signal = signalOf(url)
        if (!failing.delete(signal)) return
        yield* Queue.offer(changes, { _tag: "Working", signal, host: hostOf(url) })
      })
    return (yield* HttpClient.HttpClient).pipe(
      HttpClient.timeout(timeoutMs),
      HttpClient.tap((response) =>
        response.status >= 200 && response.status < 300
          ? worked(response.request.url)
          : failed(response.request.url, `HTTP ${response.status}`)
      ),
      HttpClient.tapError((error) => failed(error.request.url, exportFailureReason(error, timeoutMs)))
    )
  })
).pipe(Layer.provide(FetchHttpClient.layer))

/** `version` is the build (`readVersion`), exported as `service.version`. */
export const telemetryLayer = (config: GatewayConfig, version: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const envAttributes = yield* Config.String("OTEL_RESOURCE_ATTRIBUTES").pipe(Config.withDefault(""))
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
      })
    })
  ).pipe(
    Layer.provide(OtlpSerialization.layerProtobuf),
    Layer.provide(otlpHttpClient),
    Layer.provideMerge(telemetryExportsLayer()),
    Layer.provide(withBudgetDefaults)
  )
