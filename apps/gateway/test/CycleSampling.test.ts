import { describe, expect, it } from "@effect/vitest"
import { type Driver, DriverError, makeMemoryPublisher, type Reading, runDevice } from "@ot-gateway/core"
import { Clock, Effect, Fiber, Option, Tracer } from "effect"
import { TestClock } from "effect/testing"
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

  it.effect("holds at most MAX_HELD spans of one cycle, drops what is under a dropped one and says how many", () =>
    Effect.gen(function* () {
      const exported: Array<Tracer.Span> = []
      const tracer = keepFailedCycles(
        recordingTracer(Tracer.nativeTracer, (span) => {
          if (span.sampled) exported.push(span)
        })
      )
      const request = Effect.void.pipe(Effect.withSpan("Inner"), Effect.withSpan("Request"))
      const many = Effect.forEach(Array.from({ length: MAX_HELD }), () => request)
      yield* cycle(Effect.andThen(many, Effect.fail("boom")), false).pipe(Effect.withTracer(tracer), Effect.ignore)
      // The read span and MAX_HELD - 1 more were held; every span after them is dropped with all under it.
      expect(exported).toHaveLength(MAX_HELD + 1)
      const ids = new Set(exported.map((span) => span.spanId))
      for (const span of exported) {
        const parent = Option.getOrUndefined(span.parent)
        if (parent !== undefined) expect(ids.has(parent.spanId)).toBe(true)
      }
      const root = exported.at(-1)
      expect(root?.name).toBe(CYCLE_SPAN)
      // Spans 1 to 256 held (the read, 127 requests with their inner span, a 128th request); the 128th's inner span
      // and the 128 requests after it dropped, but not the inner spans under those, which were never counted.
      expect(root?.attributes.get("ot_gateway.spans_dropped")).toBe(129)
    })
  )
})

/** A device whose reads fail from `failFrom` ms on. */
const deviceFailingFrom = (failFrom: number): Driver => {
  const read = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis
    if (at >= failFrom) return yield* new DriverError({ device: "meter", reason: "timeout", message: "no reply" })
    return [{ pointId: "power", value: 1, timestamp: at } satisfies Reading]
  })
  return {
    deviceId: "meter",
    points: [{ id: "power", name: "Power", writable: false }],
    readAll: read,
    write: () => Effect.void
  }
}

describe("keepFailedCycles under the pipeline", () => {
  it.effect("exports no healthy cycle at ratio 0, and every failed one", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeMemoryPublisher
      const kept: Array<unknown> = []
      const all: Array<unknown> = []
      // Outside: every cycle as the pipeline ran it. Inside: what telemetry's tracer would export.
      const tracer = recordingTracer(
        keepFailedCycles(
          recordingTracer(Tracer.nativeTracer, (span) => {
            if (span.sampled && span.name === CYCLE_SPAN) kept.push(span.attributes.get("ot_gateway.outcome"))
          })
        ),
        (span) => {
          if (span.name === CYCLE_SPAN) all.push(span.attributes.get("ot_gateway.outcome"))
        }
      )
      const fiber = yield* runDevice(
        { site: "s", building: "b", pollIntervalMs: 1000, traceSampleRatio: 0 },
        deviceFailingFrom(5000)
      ).pipe(Effect.provide(layer), Effect.withTracer(tracer), Effect.forkChild)
      yield* TestClock.adjust("60 seconds")
      yield* Fiber.interrupt(fiber)
      const failed = all.filter((outcome) => outcome === "read_failed")
      expect(all.filter((outcome) => outcome === undefined).length).toBeGreaterThanOrEqual(5)
      expect(failed.length).toBeGreaterThanOrEqual(2)
      expect(kept).toEqual(failed)
    })
  )
})
