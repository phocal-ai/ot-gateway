/**
 * Debug mode (`ot-gateway run --debug`): what a field test needs to find a bug afterwards, for a limited time.
 *
 * While it lasts, every polling cycle is traced whatever the sampler says, and drivers open a span per request with
 * what came back (service, round trip, error class and code, reject or abort reason) and count requests by service
 * and outcome. Outside it none of that exists: a span per request would multiply a healthy gateway's trace volume,
 * which is why drivers normally only count requests. When `readOnly` is set, the command guard writes nothing.
 *
 * The mode is a reference read where it is needed, so it ends on its own at `until` without a restart.
 */
import { Context, Duration, Effect, Metric } from "effect"
import { monotonicMillis } from "./Monotonic.ts"

export interface DebugModeShape {
  /** When debug mode ends, in monotonic milliseconds (`monotonicMillis`); `undefined` when it is off. */
  readonly until: number | undefined
  /** Commands are refused, so a test in a live building changes nothing by accident. */
  readonly readOnly: boolean
}

export const DebugMode = Context.Reference<DebugModeShape>("@ot-gateway/core/DebugMode", {
  defaultValue: () => ({ until: undefined, readOnly: false })
})

/** Why the command guard refused a command in read-only debug mode: the result's `message`, with reason `not-writable`. */
export const READ_ONLY_MESSAGE =
  "the gateway runs in debug mode, which writes nothing: start it with --allow-commands to write"

/** Whether debug mode is on now: started and not yet past its end. */
export const debugActive: Effect.Effect<boolean> = Effect.flatMap(DebugMode, ({ until }) =>
  until === undefined ? Effect.succeed(false) : Effect.map(monotonicMillis, (now) => now < until)
)

/**
 * Requests a driver sent while debug mode was on, by `service` (`read_property`, `read_property_multiple`, …) and
 * `outcome` (`ok`, `timeout`, `error`, `reject`, `abort`, `invalid_response`, `connection`, `not_sent`, `interrupted`). The span of
 * each request has the detail (error class and code, reason).
 */
export const debugRequests = Metric.counter("ot_gateway_debug_requests", {
  description: "Requests to field devices in debug mode, by service and outcome",
  incremental: true
})

/**
 * Round trip of one request in debug mode, by `service`: from asking to the answer or the give-up, waiting for a free
 * invoke ID or COV permit included, as a polling cycle sees it.
 */
export const debugRequestSeconds = Metric.histogram("ot_gateway_debug_request_seconds", {
  description: "Round trip of one request to a field device in debug mode, by service",
  attributes: { unit: "seconds" },
  // Four buckets: a quick answer, a slow one, one near the request timeout, and one that needed a resend.
  boundaries: [0.05, 0.25, 1, 5]
})

/**
 * Waits until debug mode ends, then says so once; nothing when it is off. The gateway forks it, so the line reaches
 * its log ring and telemetry like any other.
 */
export const debugModeEnds: Effect.Effect<void> = Effect.gen(function* () {
  const { until, readOnly } = yield* DebugMode
  if (until === undefined) return
  const left = until - (yield* monotonicMillis)
  if (left > 0) yield* Effect.sleep(Duration.millis(left))
  yield* Effect.logInfo(
    "debug mode ended: cycles are sampled again and requests no longer traced one by one; the log stays at debug level until the gateway stops"
  ).pipe(Effect.annotateLogs(readOnly ? { commands: "still refused until the gateway stops" } : {}))
})
