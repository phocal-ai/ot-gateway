/**
 * Every failed polling cycle exported as a trace, whatever share of the healthy ones is sampled.
 *
 * The pipeline decides at the start of a cycle whether it is traced (head sampling, `traceSampleRatio`), long before
 * it knows whether the cycle fails. This tracer wraps telemetry's: a cycle that was not drawn is traced anyway, and
 * its spans, children included, are held until the cycle ends. A cycle that ended with an `ot_gateway.outcome`
 * (read failed, publish failed, timed out) or failed outright is exported with all its spans; any other is dropped.
 * So a site sends a tenth of its healthy cycles and every failure, each with what happened inside it.
 *
 * Held spans live only as long as their cycle, at most `MAX_HELD` of them; a cycle that opened more drops the rest.
 */
import { Cause, Exit, Option, Tracer } from "effect"

export const CYCLE_SPAN = "Device.pollCycle"
/** A cycle's child spans held while it runs: a Modbus cycle opens a few, a BACnet one a few per request batch. */
export const MAX_HELD = 256

/** One cycle that was not drawn: what it holds until it ends, then whether it was kept. */
interface Held {
  kept: boolean | undefined
  readonly ends: Array<() => void>
}

/** Whether a cycle's span says it failed: an outcome other than `ok`, or an exit that failed for any reason but a stop. */
const cycleFailed = (span: Tracer.Span, exit: Exit.Exit<unknown, unknown>) => {
  const outcome = span.attributes.get("ot_gateway.outcome")
  if (outcome !== undefined && outcome !== "ok") return true
  return Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
}

/** A span of a cycle that was not drawn: `inner` in every way, except that its end waits for the cycle's verdict. */
class HeldSpan implements Tracer.Span {
  readonly _tag = "Span"
  readonly held: Held
  readonly #inner: Tracer.Span
  readonly #root: boolean
  #status: Tracer.SpanStatus | undefined
  constructor(inner: Tracer.Span, held: Held, root: boolean) {
    this.#inner = inner
    this.held = held
    this.#root = root
  }
  get name() {
    return this.#inner.name
  }
  get spanId() {
    return this.#inner.spanId
  }
  get traceId() {
    return this.#inner.traceId
  }
  get parent() {
    return this.#inner.parent
  }
  get annotations() {
    return this.#inner.annotations
  }
  get status() {
    return this.#status ?? this.#inner.status
  }
  get attributes() {
    return this.#inner.attributes
  }
  get links() {
    return this.#inner.links
  }
  get sampled() {
    return this.#inner.sampled
  }
  get kind() {
    return this.#inner.kind
  }
  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    if (this.status._tag === "Ended") return
    const startTime = this.#inner.status.startTime
    // Ended for whoever reads it, whether or not the span is exported.
    this.#status = { _tag: "Ended", startTime, endTime, exit }
    const end = () => this.#inner.end(endTime, exit)
    const held = this.held
    if (this.#root) {
      held.kept = cycleFailed(this.#inner, exit)
      const ends = held.ends.splice(0)
      if (!held.kept) return
      // The children first: they ended first, and the cycle is the trace's root.
      for (const ended of ends) ended()
      return end()
    }
    if (held.kept === undefined) {
      if (held.ends.length < MAX_HELD) held.ends.push(end)
      return
    }
    // A child that outlived its cycle (a fiber the cycle forked) follows the cycle's verdict.
    if (held.kept) end()
  }
  attribute(key: string, value: unknown) {
    this.#inner.attribute(key, value)
  }
  event(name: string, startTime: bigint, attributes?: Record<string, unknown>) {
    this.#inner.event(name, startTime, attributes)
  }
  addLinks(links: ReadonlyArray<Tracer.SpanLink>) {
    this.#inner.addLinks(links)
  }
}

/**
 * `inner` with failed cycles kept: a `Device.pollCycle` root span that was not drawn (`sampled: false`) is opened
 * sampled and held, with every span under it, until the cycle ends. Every other span is `inner`'s own.
 */
export const keepFailedCycles = (inner: Tracer.Tracer): Tracer.Tracer =>
  Tracer.make({
    span: (options) => {
      if (options.name === CYCLE_SPAN && options.root && !options.sampled) {
        return new HeldSpan(inner.span({ ...options, sampled: true }), { kept: undefined, ends: [] }, true)
      }
      const parent = Option.getOrUndefined(options.parent)
      if (parent instanceof HeldSpan) return new HeldSpan(inner.span(options), parent.held, false)
      return inner.span(options)
    },
    ...(inner.context === undefined ? {} : { context: inner.context })
  })
