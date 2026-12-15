import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Tracer } from "effect"
import { CYCLE_SPAN, keepFailedCycles, MAX_HELD } from "../src/CycleSampling.ts"
import { recordingTracer } from "../src/DebugRecording.ts"

/** The spans telemetry's tracer would export: those that ended sampled, in the order they ended. */
const exporting = () => {
  const exported: Array<string> = []
  const tracer = keepFailedCycles(
    recordingTracer(Tracer.nativeTracer, (span) => {
      if (span.sampled) exported.push(span.name)
    })
  )
  return { exported, tracer }
}

/** A polling cycle as the pipeline opens it: a root span, drawn or not, with a request span inside. */
const cycle = <A, E>(body: Effect.Effect<A, E>, sampled: boolean) =>
  Effect.gen(function* () {
    yield* Effect.void.pipe(Effect.withSpan("Driver.readAll"))
    return yield* body
  }).pipe(Effect.withSpan(CYCLE_SPAN, { root: true, sampled }))

describe("keepFailedCycles", () => {
  it.effect("drops a healthy cycle that was not drawn, with its spans", () =>
    Effect.gen(function* () {
      const { exported, tracer } = exporting()
      yield* cycle(Effect.void, false).pipe(Effect.withTracer(tracer))
      expect(exported).toEqual([])
    })
  )

  it.effect("exports a cycle that was not drawn but failed to read, children first", () =>
    Effect.gen(function* () {
      const { exported, tracer } = exporting()
      yield* cycle(Effect.annotateCurrentSpan({ "ot_gateway.outcome": "read_failed" }), false).pipe(
        Effect.withTracer(tracer)
      )
      expect(exported).toEqual(["Driver.readAll", CYCLE_SPAN])
    })
  )

  it.effect("exports a cycle that was not drawn and failed outright", () =>
    Effect.gen(function* () {
      const { exported, tracer } = exporting()
      yield* cycle(Effect.fail("boom"), false).pipe(Effect.withTracer(tracer), Effect.ignore)
      expect(exported).toEqual(["Driver.readAll", CYCLE_SPAN])
    })
  )

  it.effect("drops a cycle that was only stopped, as at shutdown", () =>
    Effect.gen(function* () {
      const { exported, tracer } = exporting()
      const fiber = yield* cycle(Effect.never, false).pipe(Effect.withTracer(tracer), Effect.forkChild)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(fiber)
      expect(exported).toEqual([])
    })
  )

  it.effect("leaves a drawn cycle and every other span as telemetry's tracer has them", () =>
    Effect.gen(function* () {
      const { exported, tracer } = exporting()
      yield* cycle(Effect.void, true).pipe(Effect.withTracer(tracer))
      yield* Effect.void.pipe(Effect.withSpan("BACnet.locate", { root: true }), Effect.withTracer(tracer))
      yield* Effect.void.pipe(Effect.withSpan("Unsampled", { root: true, sampled: false }), Effect.withTracer(tracer))
      expect(exported).toEqual(["Driver.readAll", CYCLE_SPAN, "BACnet.locate"])
    })
  )

  it.effect("holds at most MAX_HELD spans of one cycle", () =>
    Effect.gen(function* () {
      const { exported, tracer } = exporting()
      const many = Effect.forEach(Array.from({ length: MAX_HELD + 10 }), () =>
        Effect.void.pipe(Effect.withSpan("Request"))
      )
      yield* cycle(Effect.andThen(many, Effect.fail("boom")), false).pipe(Effect.withTracer(tracer), Effect.ignore)
      // The read span and MAX_HELD - 1 requests were held; the cycle itself is never cut.
      expect(exported.length).toBe(MAX_HELD + 1)
      expect(exported.at(-1)).toBe(CYCLE_SPAN)
    })
  )
})
