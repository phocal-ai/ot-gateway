/**
 * `ot-gateway run --debug`: the gateway with debug mode on (`DebugMode` in `@ot-gateway/core`) for a field test.
 *
 * One flag, nothing else to set: every cycle is traced, each BACnet request gets a span with its round trip and what
 * came back, logs go down to debug, and commands are refused unless `--allow-commands` is given. It ends on its own
 * after `--debug-hours` (8 by default), so a laptop left running does not keep tracing every cycle.
 *
 * Telemetry leaves the machine only when the OpenTelemetry endpoint is set, as without `--debug`. The banner says
 * where it goes, so nobody in a plant room has to wonder where the data went. When the hours are up, cycles are
 * sampled again and requests no longer traced one by one; the log stays at debug level and commands stay refused
 * until the gateway stops, since nobody chose otherwise when it started.
 */
import { DebugMode, monotonicMillis } from "@ot-gateway/core"
import { Console, Effect, References } from "effect"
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

/** Why the debug flags of `run` do not go together, or `undefined` when they do. */
export const debugFlagsProblem = (flags: {
  readonly debug: boolean
  readonly hours: number | undefined
  readonly allowCommands: boolean
}) => {
  if (!flags.debug && (flags.hours !== undefined || flags.allowCommands)) {
    return `${flags.hours === undefined ? "--allow-commands" : "--debug-hours"} only goes with --debug: without it the gateway runs as configured`
  }
  if (flags.hours === undefined) return undefined
  return Number.isFinite(flags.hours) && flags.hours > 0 && flags.hours <= MAX_DEBUG_HOURS
    ? undefined
    : `--debug-hours takes more than 0 and at most ${MAX_DEBUG_HOURS} hours, not ${flags.hours}`
}

/** A variable as the OTLP exporters read it: unset when empty or only spaces (`preserveEmptyStrings` aside). */
const setting = (env: Readonly<Record<string, string | undefined>>, name: string) => {
  const value = (env[name] ?? "").trim()
  return value === "" ? undefined : value
}

/** `Config.Boolean`'s true: `true`, `yes`, `on`, `1`, `y`. */
const isTrue = (value: string | undefined) =>
  value !== undefined && ["true", "yes", "on", "1", "y"].includes(value.toLowerCase())

export type TelemetrySignal = "traces" | "metrics" | "logs"

/**
 * Each signal that leaves the machine and the host it goes to, as the OTLP exporters decide it from the standard
 * variables: a signal whose `OTEL_<SIGNAL>_EXPORTER` lists `otlp` goes to `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT`, or
 * else to `OTEL_EXPORTER_OTLP_ENDPOINT`. Empty when nothing leaves the machine (`OTEL_SDK_DISABLED` included). The
 * host only, never the path or userinfo: this is printed and logged.
 */
export const signalDestinations = (
  env: Readonly<Record<string, string | undefined>>
): ReadonlyArray<{ readonly signal: TelemetrySignal; readonly host: string }> => {
  if (isTrue(setting(env, "OTEL_SDK_DISABLED"))) return []
  return (["traces", "metrics", "logs"] as const).flatMap((signal) => {
    const upper = signal.toUpperCase()
    const exporters = setting(env, `OTEL_${upper}_EXPORTER`) ?? ""
    const otlp = exporters.split(",").some((exporter) => exporter.trim().toLowerCase() === "otlp")
    const endpoint = setting(env, `OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`) ?? setting(env, "OTEL_EXPORTER_OTLP_ENDPOINT")
    if (!otlp || endpoint === undefined) return []
    try {
      return [{ signal, host: new URL(endpoint).host }]
    } catch {
      return [{ signal, host: "the endpoint" }]
    }
  })
}

/** The hosts telemetry goes to (`signalDestinations`), each once. Empty when nothing leaves the machine. */
export const telemetryDestinations = (env: Readonly<Record<string, string | undefined>>): ReadonlyArray<string> => [
  ...new Set(signalDestinations(env).map(({ host }) => host))
]

/** The lines `run --debug` starts with: until when, where it records, where telemetry goes, whether commands are written. */
export const debugBanner = (
  options: DebugOptions,
  endsAt: number,
  destinations: ReadonlyArray<string>,
  folder: string
) => [
  `Debug mode on until ${localTime(endsAt, endsAt - options.hours * 3_600_000)} (${plural(options.hours, "hour")}): every cycle traced, each BACnet request timed, debug logs.`,
  `Recording to a new folder in ${folder} (BACnet traffic, log, spans, metrics) until debug mode ends; it stays on this machine.`,
  destinations.length === 0
    ? "Telemetry: off, nothing leaves this machine (set OTEL_EXPORTER_OTLP_ENDPOINT to send it to any OTLP endpoint; see observability/README.md)."
    : `Telemetry: sending to ${destinations.join(" and ")}.`,
  options.allowCommands
    ? "Commands: written, as without --debug."
    : "Commands: refused until the gateway stops, read-only (--allow-commands writes them)."
]

/**
 * `running` in debug mode for `options.hours`: the banner on stderr first, then the gateway with `DebugMode` set and
 * logs down to debug. The gateway says when the mode ends (`debugModeEnds`, forked inside it so the line reaches its
 * log ring and telemetry too); logs stay at debug and commands stay refused until it stops.
 */
export const withDebugMode =
  (options: DebugOptions, env: Readonly<Record<string, string | undefined>>, wallNow: number, folder: string) =>
  <A, E, R>(running: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const durationMs = options.hours * 3_600_000
      const until = (yield* monotonicMillis) + durationMs
      yield* Console.error(debugBanner(options, wallNow + durationMs, telemetryDestinations(env), folder).join("\n"))
      return yield* running.pipe(
        Effect.provideService(DebugMode, { until, readOnly: !options.allowCommands }),
        Effect.provideService(References.MinimumLogLevel, "Debug")
      )
    })
