/**
 * The status page's test write (`POST /api/test/write`): one value to one writable point, to see during
 * commissioning that a command arrives. It builds the command a consumer would send on the point's `$set` topic and
 * hands it to the gateway's command routing (Commands.ts), so it waits its turn behind the device's other commands
 * and goes through the command guard like any other: only a point with `writable: true`, within its `limits`,
 * logged, counted, listed among the device's commands and answered on `…/$set/result` (RULES.md R6.1). Nothing here
 * reaches a driver by another way.
 *
 * It runs through the setup tools' test gate (one test at a time, the same point not again within a moment) and
 * waits for the outcome a little longer than the guard gives a write.
 */
import type { TestBusy, WriteTest } from "@ot-gateway/api"
import { type GatewayConfig, monotonicMillis, topicPrefixOf } from "@ot-gateway/core"
import { Duration, Effect, Option } from "effect"
import { RequestSource } from "./Audit.ts"
import type { CommandRouting } from "./Commands.ts"
import { notSentReasons, refusedByDevice } from "./Write.ts"

/** Longer than the guard's 10 s for a write and its 10 s for a command's turn. */
const WRITE_TEST_TIMEOUT = Duration.seconds(22)

type Gate = <A, E, R>(target: string, test: Effect.Effect<A, E, R>) => Effect.Effect<A, E | TestBusy, R>

export const makePageWrite = (deps: {
  readonly gate: Gate
  readonly running: () => GatewayConfig
  /** The running config's command routing; none while it has no writable point. */
  readonly routing: () => Pick<CommandRouting, "submit"> | undefined
}) => {
  const testWrite = Effect.fn("Setup.testWrite")(function* (device: string, point: string, value: number | boolean) {
    const config = deps.running()
    const routing = deps.routing()
    const target = `${device}/${point}`
    const topic = `${topicPrefixOf(config)}/${device}/${point}/$set`
    // No point of the running config takes commands, so no guard runs: this one would refuse it the same way.
    if (routing === undefined) {
      const known = config.devices.some((each) => each.id === device && each.points.some((one) => one.id === point))
      const refused: WriteTest = {
        target,
        topic,
        status: "rejected",
        reason: known ? "not-writable" : "unknown-point",
        message: known ? "the point is not writable in the gateway's config" : "no such device or point",
        written: false
      }
      return refused
    }
    const submitted = yield* deps.gate(
      target,
      Effect.gen(function* () {
        yield* Effect.logInfo("command from the status page").pipe(Effect.annotateLogs({ device, point, value }))
        return yield* routing
          .submit({
            topic,
            payload: JSON.stringify({ value }),
            retain: false,
            receivedAt: yield* monotonicMillis,
            sender: yield* RequestSource
          })
          .pipe(Effect.timeoutOption(WRITE_TEST_TIMEOUT))
      })
    )
    const answer = (fields: Omit<WriteTest, "target" | "topic">): WriteTest => ({ target, topic, ...fields })
    if (Option.isNone(submitted)) {
      return answer({
        status: "failed",
        reason: "no-result",
        message: `no result within ${Duration.format(WRITE_TEST_TIMEOUT)}; the device may have applied it`,
        written: "unknown"
      })
    }
    const result = submitted.value
    if (result._tag === "dropped") {
      return answer({
        status: "rejected",
        reason: "busy",
        message: "too many commands are waiting for this device; nothing was written",
        written: false
      })
    }
    if (result._tag === "stopped") {
      return result.taken
        ? answer({
            status: "failed",
            reason: "restarting",
            message: "the gateway applied another config while it wrote; the device may have applied it",
            written: "unknown"
          })
        : answer({
            status: "rejected",
            reason: "restarting",
            message: "the gateway is applying another config; nothing was written, try again in a moment",
            written: false
          })
    }
    const { outcome } = result
    if (outcome.status === "written") return answer({ status: "written", value: outcome.value, written: true })
    return answer({
      status: outcome.status,
      reason: outcome.reason,
      message: outcome.message,
      // As `ot-gateway write` tells it: a refusal by the guard or by the device itself changed nothing; a write
      // that broke off or was not answered may have been applied.
      written:
        outcome.status === "failed" &&
        !notSentReasons.has(outcome.reason) &&
        !refusedByDevice(outcome.reason, outcome.message)
          ? "unknown"
          : false
    })
  })
  return { testWrite }
}
