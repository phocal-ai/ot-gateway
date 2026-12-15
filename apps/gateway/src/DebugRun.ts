/**
 * `ot-gateway run --debug`: the gateway with debug mode on (`DebugMode` in `@ot-gateway/core`) for a field test.
 *
 * One flag, nothing else to set: every cycle is traced, each BACnet request gets a span with its round trip and what
 * came back, logs go down to debug, and commands are refused unless `--allow-commands` is given. It ends on its own
 * after `--debug-hours` (8 by default), so a laptop left running does not keep tracing every cycle.
 *
 * Telemetry leaves the machine only when the OpenTelemetry endpoint is set, as without `--debug`. The banner says
 * which, so nobody in a plant room has to wonder where the data went.
 */
import { DebugMode, monotonicMillis } from "@ot-gateway/core"
import { Console, Duration, Effect, References } from "effect"
import { localTime } from "./Output.ts"
import { plural } from "./Words.ts"

export interface DebugOptions {
  /** How long debug mode lasts. */
  readonly hours: number
  /** Commands are written as without `--debug`; otherwise every one is refused. */
  readonly allowCommands: boolean
}

export const DEFAULT_DEBUG_HOURS = 8
/** Three days: a weekend in a building, and no longer, so debug mode is never left on for good. */
export const MAX_DEBUG_HOURS = 72

/** Why `hours` is not a duration debug mode takes, or `undefined` when it is one. */
export const debugHoursProblem = (hours: number) =>
  Number.isFinite(hours) && hours > 0 && hours <= MAX_DEBUG_HOURS
    ? undefined
    : `--debug-hours takes more than 0 and at most ${MAX_DEBUG_HOURS} hours, not ${hours}`

/**
 * Where telemetry goes, as the OTLP exporters decide it from the standard variables: the endpoint's host when it is
 * set and at least one signal's exporter is `otlp`, otherwise `undefined`.
 */
export const telemetryDestination = (env: Readonly<Record<string, string | undefined>>) => {
  if ((env["OTEL_SDK_DISABLED"] ?? "").trim().toLowerCase() === "true") return undefined
  const otlp = ["TRACES", "METRICS", "LOGS"].some((signal) =>
    (env[`OTEL_${signal}_EXPORTER`] ?? "").split(",").some((exporter) => exporter.trim().toLowerCase() === "otlp")
  )
  const endpoint = (env["OTEL_EXPORTER_OTLP_ENDPOINT"] ?? env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] ?? "").trim()
  if (!otlp || endpoint === "") return undefined
  try {
    return new URL(endpoint).host
  } catch {
    return endpoint
  }
}

/** The lines `run --debug` starts with: until when, where the data goes, whether commands are written. */
export const debugBanner = (options: DebugOptions, endsAt: number, destination: string | undefined) => [
  `Debug mode on until ${localTime(endsAt, endsAt - options.hours * 3_600_000)} (${plural(options.hours, "hour")}): every cycle traced, each BACnet request timed, debug logs.`,
  destination === undefined
    ? "Telemetry: off, nothing leaves this machine (set OTEL_EXPORTER_OTLP_ENDPOINT to send it to Grafana; see observability/README.md)."
    : `Telemetry: sending to ${destination}.`,
  options.allowCommands
    ? "Commands: written, as without --debug."
    : "Commands: refused, read-only (--allow-commands writes them)."
]

/**
 * `running` in debug mode for `options.hours`: the banner on stderr first, then the gateway with `DebugMode` set and
 * logs down to debug. When the time is up the mode ends on its own (cycles sampled again, no request spans) and one
 * line says so; logs stay at debug until the gateway stops.
 */
export const withDebugMode =
  (options: DebugOptions, env: Readonly<Record<string, string | undefined>>, wallNow: number) =>
  <A, E, R>(running: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const durationMs = options.hours * 3_600_000
      const until = (yield* monotonicMillis) + durationMs
      yield* Console.error(debugBanner(options, wallNow + durationMs, telemetryDestination(env)).join("\n"))
      const ends = Effect.sleep(Duration.millis(durationMs)).pipe(
        Effect.andThen(
          Effect.logInfo("debug mode ended: cycles are sampled again and requests no longer timed one by one").pipe(
            Effect.annotateLogs({ hours: options.hours })
          )
        ),
        Effect.andThen(Effect.never)
      )
      return yield* Effect.raceFirst(running, ends).pipe(
        Effect.provideService(DebugMode, { until, readOnly: !options.allowCommands }),
        Effect.provideService(References.MinimumLogLevel, "Debug")
      )
    })
