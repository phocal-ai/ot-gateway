/**
 * The polling pipeline for one device: read → scale → publish, repeated on the device's schedule. How a value
 * goes out is the point's publish mode (`Publish.ts`): on every read, the latest once per interval, a window's
 * aggregate, or on change. Windows close on clock-aligned timers, one per distinct interval. A cycle publishes its
 * points' values concurrently, so across points they reach the broker in no set order (each carries its own `ts`);
 * one point's values keep the order they were read in.
 */
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Latch,
  Metric,
  Option,
  Random,
  Result,
  Schedule,
  Semaphore,
  Stream
} from "effect"
import type { Driver, PointValue, QualityFlag, Reading } from "./Driver.ts"
import type { HealthReason, HealthRegistry } from "./Health.ts"
import { applyScaling, exceedsDeadband } from "./Normalize.ts"
import type { AnyPoint, Slug } from "./Point.ts"
import { defaultCycleTimeoutMs, type EquipOf } from "./Config.ts"
import { debugActive } from "./Debug.ts"
import { type DriverError, PipelineTimeout, type PublishError } from "./Errors.ts"
import type { HistorySink } from "./History.ts"
import { monotonicMillis } from "./Monotonic.ts"
import {
  addReading,
  closeWindow,
  everyRead,
  interruptWindow,
  openWindow,
  type Publish,
  publishOf,
  readIntervalMs,
  type Window,
  windowEnd,
  windowIntervalMs
} from "./Publish.ts"
import { Publisher } from "./Publisher.ts"
import { delayToNextTick } from "./Tick.ts"
import { makeTurnWait, TurnWait, turnWaitMillis } from "./TurnWait.ts"
import {
  deviceLastSuccess,
  makeValueCounters,
  pointReadFailures,
  pollCycles,
  pollDuration,
  publishFailures,
  readFailures,
  valuesMerged,
  withMetricAttributes
} from "./Telemetry.ts"
import { makePushLimit } from "./PushLimit.ts"
import { metaTopic, pointTopic, topicPrefixOf } from "./Topic.ts"

/** How often held pushed values are looked at while there are any: they go out this much late at most. */
const HELD_CHECK_MS = 250

/** At most one warning per device in this long about values pushed too fast. */
const MERGED_LOG_INTERVAL_MS = 10 * 60_000

/** The root span of one polling cycle: what sampling decides on, and what the gateway keeps when it failed. */
export const POLL_CYCLE_SPAN = "Device.pollCycle"

export interface DeviceContext {
  readonly site: Slug
  readonly building: Slug
  /** The config's `topicPrefix` template (absent: `v1/{site}/{building}`), which the device's topics start with. */
  readonly topicPrefix?: string
  /**
   * The gateway that runs the device (its config `id`), named in each `$meta` so a gateway only ever clears metadata
   * it published itself.
   */
  readonly gateway?: Slug
  readonly pollIntervalMs: number
  /**
   * Share of polling cycles exported as traces, from 0 to 1 (default 1).
   * Metrics and logs cover every cycle; this only bounds trace volume.
   */
  readonly traceSampleRatio?: number
  /** Where the device's status is recorded for the health topic, if anywhere. */
  readonly health?: HealthRegistry
  /**
   * How long one cycle, or handling one pushed value, may take before it is
   * abandoned as hung (default `defaultCycleTimeoutMs(pollIntervalMs)`).
   */
  readonly cycleTimeoutMs?: number
  /** How the device's points go out unless a point says otherwise (default: every read). */
  readonly publish?: Publish
  /** Where every read is kept on the device, if anywhere. */
  readonly history?: HistorySink
  /** Points the config asks to receive by change of value (`covPointIds`); their `$meta` says `"cov": true`. */
  readonly covPoints?: ReadonlyArray<string>
  /** The equipment each point belongs to, by point id (`equipOfPoints`), named in its `$meta` as `equip`. */
  readonly equip?: ReadonlyMap<string, EquipOf>
}

/** Payload of a value: on a read, on a change, or the latest once per interval. */
export interface ValueMessage {
  readonly value: PointValue
  /** What the number stands for, in the device's words (a multi-state point's state). */
  readonly text?: string
  /** What the device says is off about the value; absent when nothing is, never empty. */
  readonly quality?: ReadonlyArray<QualityFlag>
  readonly unit?: string
  readonly ts: number
}

/** Flags as one comparable word, in the driver's order: two readings carry the same flags when these are equal. */
const qualityKey = (quality: ReadonlyArray<QualityFlag> | undefined) => (quality === undefined ? "" : quality.join(","))

/**
 * A point's retained metadata. `cov: true` marks a point asked for by change of value: its values come when the
 * device notifies a change (in `sample` mode each notification is a message, possibly more often than the poll
 * interval), and by polling while the device does not notify.
 */
const metaPayload = (
  point: AnyPoint,
  publish: Publish,
  cov: boolean,
  gateway: string | undefined,
  equip: EquipOf | undefined
): string =>
  JSON.stringify({
    name: point.name,
    ...(point.description === undefined ? {} : { description: point.description }),
    unit: point.unit,
    writable: point.writable,
    publish,
    ...(cov ? { cov } : {}),
    semantics: point.semantics,
    ...(equip === undefined ? {} : { equip }),
    ...(point.alarmWhen === undefined ? {} : { alarmWhen: point.alarmWhen }),
    ...(gateway === undefined ? {} : { gateway })
  })

/** A value to publish now, and what to remember once the broker took it. */
interface Outgoing {
  readonly pointId: string
  readonly message: ValueMessage
  readonly onSent?: () => void
}
const nothing: Outgoing | undefined = undefined

/**
 * How many values of a cycle, or of the windows one boundary closes, are published at once. QoS 1 waits for the
 * broker's acknowledgement, so one at a time costs a round trip per point; the outbox drains with the same number, and
 * the MQTT client's Receive Maximum bounds it further. Values of one point never overtake each other.
 */
const PUBLISH_CONCURRENCY = 16

/**
 * Turns for window values that all devices share. Windows are aligned to the clock, so every device's close at the
 * same instant, while the MQTT client counts a publish's wait for the broker's Receive Maximum against its publish
 * timeout: with `PUBLISH_CONCURRENCY` each, many devices would queue until publishes fail. A device always sends one
 * value at a time and more only on a shared turn, so what waits at the client stays small.
 */
const WindowTurns = Context.Reference<Semaphore.Semaphore>("@ot-gateway/core/WindowTurns", {
  defaultValue: () => Semaphore.makeUnsafe(2 * PUBLISH_CONCURRENCY)
})

/** Retry transient driver failures with jittered exponential backoff, capped at 5 attempts per cycle. */
const retryPolicy = {
  schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered),
  times: 4
}

/**
 * Whether a failed read may succeed if it is sent again right away. Only
 * transport failures can: no answer, a lost connection, a garbled frame. A
 * device that answered with a refusal (`protocol`, e.g. a Modbus exception or
 * a BACnet abort) would refuse again, and retrying only multiplies requests
 * to a device that already said no; `configuration` and `not-implemented`
 * never change within a cycle. A driver that resends timeouts itself
 * (`retriesTimeouts`) is not retried on `timeout` either.
 */
const isRetryable = (driver: Driver, error: DriverError): boolean => {
  switch (error.reason) {
    case "timeout":
      return driver.retriesTimeouts !== true
    case "connection":
    case "invalid-response":
      return true
    case "protocol":
    case "configuration":
    case "not-implemented":
      return false
  }
}

const countCycle = (outcome: "ok" | "read_failed" | "publish_failed" | "timed_out") =>
  Metric.update(Metric.withAttributes(pollCycles, { outcome }), 1)

/**
 * Run one device forever. Driver failures are logged and the next cycle
 * tries again; they never stop the gateway.
 *
 * Each cycle is its own root span (`Device.pollCycle`), so a trace ends with
 * its cycle instead of hanging under a span that never closes, and updates
 * the metrics in `Telemetry.ts` with a `device` attribute. Only
 * `traceSampleRatio` of the cycles are exported as traces.
 *
 * Values the driver pushes (`driver.changes`) go through the same scaling and
 * publish mode, one at a time with the cycle's own values and the window
 * timers, so each point's state stays consistent. They are not traced.
 */
export const runDevice = Effect.fn("runDevice")(function* (ctx: DeviceContext, driver: Driver) {
  const publisher = yield* Publisher
  /** This device's own instances of the per-value counters (`makeValueCounters`). */
  const counters = makeValueCounters()
  const points = new Map(driver.points.map((p) => [p.id, p] as const))
  const policies = new Map(driver.points.map((p) => [p.id, publishOf(ctx.publish, p)] as const))
  const policyOf = (pointId: string) => policies.get(pointId) ?? everyRead
  const covPoints = new Set(ctx.covPoints)
  /**
   * Points read less often than every tick (`readIntervalMs`: a meter sent as its reading once a minute), each with
   * its interval, and those of them due at a tick that did not deliver them yet: read again at the next tick. Their
   * window closes without a value then, as any point's does when its device fails; the next one has the retry.
   */
  const sparse = new Map(
    driver.points.flatMap((p) => {
      const everyMs = readIntervalMs(policyOf(p.id), ctx.pollIntervalMs)
      return everyMs > ctx.pollIntervalMs ? [[p.id, everyMs] as const] : []
    })
  )
  const owed = new Set<string>()
  /** The points to read at the tick `tickAt` (wall time), or `undefined` for all of them. */
  const dueAt = (tickAt: number | undefined): ReadonlySet<string> | undefined => {
    if (tickAt === undefined || sparse.size === 0 || driver.readPoints === undefined) return undefined
    for (const [pointId, everyMs] of sparse) if (tickAt % everyMs === 0) owed.add(pointId)
    const due = new Set(driver.points.flatMap((p) => (!sparse.has(p.id) || owed.has(p.id) ? [p.id] : [])))
    // Nothing due (meters of different intervals between their windows): read all, so the device is still heard.
    return due.size === 0 || due.size === driver.points.length ? undefined : due
  }
  /**
   * Change mode: the last value sent, and when (monotonic), for the deadband and `maxSilenceMs`; and what went with
   * it (its text and flags), since a value that turns faulty, or gets its state's name, has changed for a consumer
   * even when the number has not.
   */
  const last = new Map<string, PointValue>()
  const lastWith = new Map<string, string>()
  const lastSentAt = new Map<string, number>()
  /** Sample mode with an interval: the latest value per point, and which points read one since the last send. */
  const latest = new Map<string, ValueMessage>()
  const fresh = new Set<string>()
  /** Aggregate mode: each point's open window. */
  const windows = new Map<string, Window>()
  const prefix = topicPrefixOf(ctx)
  const topicFor = (point: Slug) => ({
    prefix,
    device: driver.deviceId,
    point
  })

  /**
   * A message the broker refused (not authorized, too large) fails again on
   * every retry, so it must not hold up the device's other points. It is
   * counted every time and logged once per topic until that topic works again.
   */
  const refusedTopics = new Set<string>()
  const skipRefused = (error: PublishError) =>
    error.reason !== "rejected"
      ? Effect.fail(error)
      : Effect.gen(function* () {
          yield* Metric.update(publishFailures, 1)
          if (refusedTopics.has(error.topic)) return
          refusedTopics.add(error.topic)
          yield* Effect.logWarning("broker refused a message, skipping it").pipe(
            Effect.annotateLogs({ topic: error.topic, error: error.message })
          )
        })

  /**
   * A device or broker that stays down fails every cycle. Each failure is
   * counted, but logged only when it starts or changes, and once more when it
   * ends, so a gateway with many devices and no broker does not flood its log.
   * `deviceProblem` follows the health status: the reason the device is
   * failing, until a cycle completes again. `publishFailing` is set per kind
   * of message by a failed publish (values, polled or pushed; or retained
   * metadata), until a message of that kind gets through again. They fail
   * apart: behind the outbox a value is taken while the broker is down, and
   * metadata is not, so one state would flip on every cycle.
   */
  let deviceProblem: HealthReason | undefined
  const publishFailing = { values: false, metadata: false }
  type Channel = keyof typeof publishFailing
  const deviceFailed = (problem: HealthReason, message: string, annotations: Record<string, unknown>) =>
    Effect.suspend(() => {
      if (problem === deviceProblem) return Effect.void
      deviceProblem = problem
      return Effect.logWarning(message).pipe(Effect.annotateLogs(annotations))
    })
  /** A failed cycle in the health registry: why, in the error's own words, and when. */
  const recordFailure = (reason: HealthReason, message: string) =>
    ctx.health === undefined
      ? Effect.void
      : Effect.map(Clock.currentTimeMillis, (at) => ctx.health?.recordFailure(driver.deviceId, { reason, message, at }))
  const deviceRecovered = Effect.suspend(() => {
    const was = deviceProblem
    if (was === undefined) return Effect.void
    deviceProblem = undefined
    return Effect.logInfo("device works again").pipe(Effect.annotateLogs({ after: was }))
  })
  const publishFailed = (channel: Channel, message: string, annotations: Record<string, unknown>) =>
    Effect.suspend(() => {
      if (publishFailing[channel]) return Effect.void
      publishFailing[channel] = true
      return Effect.logWarning(message).pipe(Effect.annotateLogs(annotations))
    })
  const publishRecovered = (channel: Channel) =>
    Effect.suspend(() => {
      if (!publishFailing[channel]) return Effect.void
      publishFailing[channel] = false
      return Effect.logInfo(channel === "values" ? "publishing works again" : "metadata publishing works again")
    })
  // Only a message the broker took ends an outage: a cycle whose values all stayed inside their deadband publishes
  // nothing, so it proves nothing and must not reset the log state (or the next failure is logged again).
  const publishPoint = Effect.fnUntraced(function* (
    topic: string,
    payload: string,
    options?: { readonly retain?: boolean; readonly readyAt?: number }
  ) {
    yield* publisher.publish(topic, payload, options)
    refusedTopics.delete(topic)
    yield* publishRecovered(options?.retain === true ? "metadata" : "values")
  })

  // Metadata goes out once per point, retained. It is retried at the start of
  // every cycle until the broker took it, so a broker that is down when the
  // gateway starts delays metadata instead of stopping the device. Metadata the
  // broker refuses is given up on: retrying cannot help.
  const unpublishedMeta = new Set(driver.points)
  // Suspended so each retry takes the points still missing then, not the ones missing when this was defined.
  const publishMeta = Effect.suspend(() =>
    Effect.forEach(
      [...unpublishedMeta],
      (point) =>
        publishPoint(
          metaTopic(topicFor(point.id)),
          metaPayload(point, policyOf(point.id), covPoints.has(point.id), ctx.gateway, ctx.equip?.get(point.id)),
          {
            retain: true
          }
        ).pipe(
          Effect.catchTag("PublishError", skipRefused),
          Effect.andThen(Effect.sync(() => unpublishedMeta.delete(point)))
        ),
      // A broker failure interrupts the others in flight; what did not get out is retried next cycle.
      { concurrency: PUBLISH_CONCURRENCY, discard: true }
    )
  ).pipe(
    // The device is still read: its health is independent of the broker's.
    Effect.catchTag("PublishError", (error) =>
      Effect.all([
        publishFailed("metadata", "metadata publish failed", { topic: error.topic, error: error.message }),
        Metric.update(publishFailures, 1)
      ])
    )
  )

  // tla:cov begin (Handle and CycleEnd: pushed and polled values ordered by when each was known)
  /**
   * When each point's newest pushed value reached the gateway (`receivedAt`, or when it was handled), on the
   * monotonic clock. A polled value from a cycle that started before then is older than what is out already, and is
   * dropped. The readings' own timestamps are wall time, which can step back, so they are never compared.
   */
  const pushedAt = new Map<string, bigint>()
  /**
   * When each point's last polled value was read from: the start of its cycle (polledSince). A pushed value that
   * reached the gateway before then, but was handled only after the poll, is older than it, and is dropped.
   */
  const polledAt = new Map<string, bigint>()
  // tla:cov end

  /**
   * Each point's last value the broker took, with its own timestamp, in the modes that publish a read as it is. A
   * reading that repeats both is the same reading twice, not a new one (at start, the first poll and a
   * change-of-value subscription's first notification can read the same value in the same millisecond), so it is
   * neither published nor recorded again. One whose publish failed is not remembered, so a repeat retries it.
   */
  const lastPublished = new Map<string, { readonly value: PointValue; readonly ts: number; readonly with: string }>()

  /**
   * Points whose last value was not a finite number. Each one is a point read
   * failure, counted every time and logged once until the point reads a
   * number again; nothing is published and the deadband reference is kept.
   */
  const nonFinitePoints = new Set<string>()
  const nonFinite = Effect.fnUntraced(function* (pointId: string, raw: PointValue) {
    yield* Metric.update(Metric.withAttributes(pointReadFailures, { reason: "not_finite" }), 1)
    if (nonFinitePoints.has(pointId)) return
    nonFinitePoints.add(pointId)
    yield* Effect.logWarning("point value is not a finite number, not publishing it").pipe(
      Effect.annotateLogs({ point: pointId, raw: String(raw) })
    )
  })

  /**
   * Points in publish mode `aggregate` that read text: a window has no average of it. A point read failure like a
   * non-finite number, counted every time and logged once; the fix is the point's publish mode.
   */
  const textInWindow = new Set<string>()
  const notAggregated = Effect.fnUntraced(function* (pointId: string) {
    yield* Metric.update(Metric.withAttributes(pointReadFailures, { reason: "not_aggregated" }), 1)
    if (textInWindow.has(pointId)) return
    textInWindow.add(pointId)
    yield* Effect.logWarning(
      "point reads text, which cannot be aggregated, not publishing it; set its publish mode to change or sample"
    ).pipe(Effect.annotateLogs({ point: pointId }))
  })

  /**
   * Everything handling a reading does short of publishing it: drop a stale polled value, scale, refuse a
   * non-finite number, record to the history, and apply the publish mode. Returns what to publish now, if anything;
   * `onSent` is what to remember once the broker took it. Nothing here waits on I/O.
   */
  const decideReading = Effect.fnUntraced(function* (reading: Reading, polledSince?: bigint) {
    const point = points.get(reading.pointId)
    if (point === undefined) return nothing
    // tla:cov begin (Handle drops a push older than a poll and marks the cycle's poll older; CycleEnd drops it)
    if (polledSince === undefined) {
      const arrived = reading.receivedAt ?? (yield* Clock.monotonicTimeNanos)
      if ((polledAt.get(point.id) ?? -1n) > arrived) return nothing
      if (arrived > (pushedAt.get(point.id) ?? -1n)) pushedAt.set(point.id, arrived)
    } else if ((pushedAt.get(point.id) ?? -1n) >= polledSince) return nothing
    // tla:cov end
    // Not a value, says the driver, which counted and logged it: as below, it ends what the window holds.
    if (reading.unusable !== undefined) {
      const window = windows.get(point.id)
      if (window !== undefined) windows.set(point.id, interruptWindow(window, yield* monotonicMillis))
      return nothing
    }
    const value = typeof reading.value === "number" ? applyScaling(reading.value, point.scaling) : reading.value
    // NaN or ±Infinity (a float register holding NaN, or scaling that overflows) is not a reading:
    // JSON has no such number, and NaN as the deadband reference would never compare as changed again.
    // It also ends what the point's window holds, so later windows do not report the last good value as if it held.
    if (typeof value === "number" && !Number.isFinite(value)) {
      yield* nonFinite(point.id, reading.value)
      const window = windows.get(point.id)
      if (window !== undefined) windows.set(point.id, interruptWindow(window, yield* monotonicMillis))
      return nothing
    }
    // tla:cov begin (CycleEnd: a polled value counts once it is a value, so a push older than it is dropped)
    if (polledSince !== undefined) polledAt.set(point.id, polledSince)
    // tla:cov end
    if (nonFinitePoints.delete(point.id)) {
      yield* Effect.logInfo("point delivers numbers again").pipe(Effect.annotateLogs({ point: point.id }))
    }
    const quality = reading.quality === undefined || reading.quality.length === 0 ? undefined : reading.quality
    // What goes out with the value. A text of its own (a string point) has none beside it.
    const text = typeof value === "string" ? undefined : reading.text
    const withValue = `${qualityKey(quality)}|${text ?? ""}`
    const previous = lastPublished.get(point.id)
    if (
      previous !== undefined &&
      previous.ts === reading.timestamp &&
      previous.value === value &&
      previous.with === withValue
    ) {
      return nothing
    }
    const published = () => lastPublished.set(point.id, { value, ts: reading.timestamp, with: withValue })
    ctx.history?.record(driver.deviceId, point.id, value, reading.timestamp)
    const message: ValueMessage = {
      value,
      ...(text === undefined ? {} : { text }),
      ...(quality === undefined ? {} : { quality }),
      ts: reading.timestamp,
      ...(point.unit === undefined ? {} : { unit: point.unit })
    }
    const policy = policyOf(point.id)
    switch (policy.mode) {
      case "sample": {
        if (policy.intervalMs === undefined) return { pointId: point.id, message, onSent: published }
        latest.set(point.id, message)
        fresh.add(point.id)
        return nothing
      }
      case "aggregate": {
        // A polled value counts from its cycle's start, the tick it was read on, so the read's latency is not
        // credited to the value before it (nor, on a closing tick, to the window it closes).
        const atMono = polledSince === undefined ? yield* monotonicMillis : Number(polledSince / 1_000_000n)
        if (typeof value === "string") {
          // Text ends what the window held, as a value that is not a number does.
          yield* notAggregated(point.id)
          const window = windows.get(point.id)
          if (window !== undefined) windows.set(point.id, interruptWindow(window, atMono))
          return nothing
        }
        windows.set(
          point.id,
          addReading(windows.get(point.id) ?? openWindow(atMono), value, atMono, reading.timestamp, quality)
        )
        return nothing
      }
      case "change": {
        const atMono = yield* monotonicMillis
        const sentAt = lastSentAt.get(point.id)
        const quietTooLong =
          policy.maxSilenceMs !== undefined && sentAt !== undefined && atMono - sentAt >= policy.maxSilenceMs
        // Inside the deadband, but faulty now (or no longer), or named now: that is the change.
        const sameWith = (lastWith.get(point.id) ?? withValue) === withValue
        if (
          !quietTooLong &&
          sameWith &&
          !exceedsDeadband(Option.fromUndefinedOr(last.get(point.id)), value, policy.deadband)
        ) {
          yield* Metric.update(counters.suppressed, 1)
          return nothing
        }
        // Only remember the value once it is out, so a failed publish is retried with the next read.
        return {
          pointId: point.id,
          message,
          onSent: () => {
            last.set(point.id, value)
            lastWith.set(point.id, withValue)
            lastSentAt.set(point.id, atMono)
            published()
          }
        }
      }
    }
  })

  /** Handles one reading start to finish: pushed values, and a cycle that read the same point twice. */
  const handleReading = Effect.fnUntraced(function* (reading: Reading, readyAt: number, polledSince?: bigint) {
    const outgoing = yield* decideReading(reading, polledSince)
    if (outgoing === undefined) return
    if (yield* send(outgoing.pointId, outgoing.message, readyAt)) outgoing.onSent?.()
  })

  /**
   * The broker failure that ended this cycle's publishing. A broker that is down fails every publish, each after
   * waiting up to the publish timeout, so the cycle's later points are recorded but not offered to it again.
   */
  let unavailable: PublishError | undefined
  const windowTurns = yield* WindowTurns

  /**
   * Publishes one point's message, ready since monotonic `readyAt`; false when the broker refused it (counted and
   * logged once per topic).
   */
  const send = Effect.fnUntraced(function* (pointId: string, message: object, readyAt: number) {
    if (unavailable !== undefined) return false
    const sent = yield* publishPoint(pointTopic(topicFor(pointId)), JSON.stringify(message), { readyAt }).pipe(
      Effect.as(true),
      Effect.catchTag("PublishError", (error) => Effect.as(skipRefused(error), false))
    )
    if (sent) yield* Metric.update(counters.published, 1)
    return sent
  })

  /**
   * Publishes one of a cycle's values, alongside up to `PUBLISH_CONCURRENCY - 1` others. A broker failure is kept in
   * `unavailable` instead of failing, so the publishes already in flight finish on their own and none starts after it.
   */
  const publishOutgoing = Effect.fnUntraced(function* (outgoing: Outgoing, readyAt: number) {
    const sent = yield* send(outgoing.pointId, outgoing.message, readyAt).pipe(
      Effect.catchTag("PublishError", (error) =>
        Effect.sync(() => {
          unavailable ??= error
          return false
        })
      )
    )
    if (sent) outgoing.onSent?.()
  })

  /**
   * Closes the windows of one interval at `endMs`: the latest value of each sample point that read one since the
   * last send, and the aggregate of each aggregate point. A window with no read in it is sent only while the
   * device is fine: then its value held unchanged (a quiet change-of-value point); otherwise nothing is known.
   *
   * Every window of the interval closes, whether or not the broker takes its message, so no window stays open
   * across an outage and later reports it as one interval. Then the messages go out up to `PUBLISH_CONCURRENCY` at
   * a time, as far as `WindowTurns` has turns free: a device's windows all close together, and one at a time over a
   * slow uplink a large device would not be done before the deadline. After the first broker failure no new publish
   * starts (a broker that is down would make each wait for the publish timeout), and the failure is reported once,
   * after all of them. A sample point whose latest value was not sent keeps it fresh, so the next boundary offers it.
   */
  /** Closes the `intervalMs` windows labelled to `endMs`, at `atMono`, the monotonic instant of their closing tick. */
  const closeWindows = Effect.fnUntraced(function* (intervalMs: number, endMs: number, atMono: number) {
    const outgoing: Array<{ readonly pointId: string; readonly message: object; readonly onHandled?: () => void }> = []
    for (const point of driver.points) {
      const policy = policyOf(point.id)
      if (windowIntervalMs(policy) !== intervalMs) continue
      if (policy.mode === "sample") {
        const message = latest.get(point.id)
        if (message === undefined || !fresh.has(point.id)) continue
        outgoing.push({ pointId: point.id, message, onHandled: () => fresh.delete(point.id) })
        continue
      }
      const window = windows.get(point.id)
      if (window === undefined) continue
      const closed = closeWindow(window, atMono, endMs, intervalMs, point.unit)
      windows.set(point.id, closed.next)
      // Values so large that their sum is past the largest number have no average a message could carry.
      if (typeof closed.message?.avg === "number" && !Number.isFinite(closed.message.avg)) {
        yield* Metric.update(Metric.withAttributes(pointReadFailures, { reason: "not_finite" }), 1)
        continue
      }
      if (closed.message === undefined || (closed.message.count === 0 && deviceProblem !== undefined)) continue
      outgoing.push({ pointId: point.id, message: closed.message })
    }
    let failed: PublishError | undefined
    let next = 0
    // A window's values are ready when it closes: what they waited for that is the config's, not the connection's.
    const readyAt = yield* monotonicMillis
    const unsent = () => failed === undefined && next < outgoing.length
    const publishNext = Effect.suspend(() => {
      const closed = unsent() ? outgoing[next++] : undefined
      if (closed === undefined) return Effect.succeed(false)
      return Effect.result(send(closed.pointId, closed.message, readyAt)).pipe(
        Effect.map((sent) => {
          if (Result.isFailure(sent)) failed ??= sent.failure
          else closed.onHandled?.()
          return true
        })
      )
    })
    // The device's own turn never waits for another device's turn, so shared turns that are all taken hold no device up.
    // After each of its values the others look again for a free shared turn.
    const ownSent = yield* Latch.make(false)
    const onOwnTurn = Effect.gen(function* () {
      while (yield* publishNext) yield* ownSent.release
      // Open from here on: one that only now starts to wait must not wait for a value that will not come.
      yield* ownSent.open
    })
    const onSharedTurn = Effect.gen(function* () {
      while (unsent()) {
        const more = yield* windowTurns.withPermitsIfAvailable(1)(publishNext)
        if (Option.isNone(more)) yield* ownSent.await
      }
    })
    yield* Effect.all([onOwnTurn, ...Array.from({ length: PUBLISH_CONCURRENCY - 1 }, () => onSharedTurn)], {
      concurrency: "unbounded",
      discard: true
    })
    if (failed !== undefined) return yield* failed
  })

  /** A device that stops answering ends what its last values said: an outage is not averaged as if they held. */
  const interruptWindows = Effect.gen(function* () {
    if (windows.size === 0) return
    const atMono = yield* monotonicMillis
    for (const [pointId, window] of windows) windows.set(pointId, interruptWindow(window, atMono))
  })
  // Polled and pushed values for the same point must not interleave around `last`.
  const handling = yield* Semaphore.make(1)

  // A hung driver or publisher must not hold the device forever with its health still `ok`.
  const deadlineMs = ctx.cycleTimeoutMs ?? defaultCycleTimeoutMs(ctx.pollIntervalMs)
  const stageNames = {
    "poll-cycle": "polling cycle",
    "pushed-value": "pushed value",
    "publish-window": "closing a window"
  } as const
  const pastDeadline = (stage: PipelineTimeout["stage"]) =>
    Effect.suspend(() =>
      Effect.fail(
        new PipelineTimeout({
          device: driver.deviceId,
          stage,
          timeoutMs: deadlineMs,
          message: `${stageNames[stage]} did not finish within ${deadlineMs} ms`
        })
      )
    )
  const deadline = (stage: PipelineTimeout["stage"]) =>
    Effect.timeoutOrElse({ duration: deadlineMs, orElse: () => pastDeadline(stage) })

  /** The cycle's deadline, which leaves out the time the cycle waited for a turn (`TurnWait.ts`). */
  const cycleDeadline = <A, E, R>(cycle: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const wait = makeTurnWait()
      const startedAt = yield* monotonicMillis
      const past = Effect.gen(function* () {
        while (true) {
          const now = yield* monotonicMillis
          const left = startedAt + deadlineMs + turnWaitMillis(wait, now) - now
          if (left <= 0) return yield* pastDeadline("poll-cycle")
          yield* Effect.sleep(left)
        }
      })
      return yield* cycle.pipe(
        Effect.provideService(TurnWait, wait),
        Effect.raceFirst(past),
        Effect.ensuring(
          Effect.flatMap(monotonicMillis, (now) => {
            const waited = turnWaitMillis(wait, now)
            return waited === 0
              ? Effect.void
              : Effect.annotateCurrentSpan("ot_gateway.turn_wait_seconds", waited / 1000)
          })
        )
      )
    })

  const pollCycle = (tickAt: number | undefined) =>
    Effect.gen(function* () {
      if (unpublishedMeta.size > 0) yield* publishMeta
      // tla:cov begin (CycleStart: polledSince is taken before the device is read)
      const polledSince = yield* Clock.monotonicTimeNanos
      // tla:cov end
      const due = dueAt(tickAt)
      const read = due === undefined || driver.readPoints === undefined ? driver.readAll : driver.readPoints(due)
      const readings = yield* read.pipe(
        Effect.retry({
          ...retryPolicy,
          while: (error) => isRetryable(driver, error)
        })
      )
      for (const reading of readings) owed.delete(reading.pointId)
      const readAt = yield* Clock.currentTimeMillis
      const readyAt = yield* monotonicMillis
      yield* Metric.update(deviceLastSuccess, readAt / 1000)
      yield* Effect.annotateCurrentSpan("ot_gateway.readings", readings.length)
      // Two phases, both under the permit and the cycle's deadline. First every reading is decided one after another
      // (history, deadband, windows: nothing that waits), so a broker that is down cannot keep any point out of the
      // history and the status page. Then the values to send are published `PUBLISH_CONCURRENCY` at a time, so a slow
      // uplink costs one round trip per batch instead of one per point. After the first broker failure no new publish
      // starts (`send`), and the failure is reported once, after all of them. A cycle that read a point twice is
      // handled one reading at a time, so a point's values never overtake each other or race its deadband.
      // tla:cov begin (CycleEnd: the cycle's values are decided under the permit, against polledSince)
      const failedPublish = yield* handling.withPermit(
        Effect.gen(function* () {
          unavailable = undefined
          if (new Set(readings.map((reading) => reading.pointId)).size < readings.length) {
            for (const reading of readings) {
              const handled = yield* Effect.result(handleReading(reading, readyAt, polledSince))
              if (Result.isFailure(handled)) unavailable ??= handled.failure
            }
            return unavailable
          }
          const outgoing: Array<Outgoing> = []
          for (const reading of readings) {
            const decided = yield* decideReading(reading, polledSince)
            // tla:cov end
            if (decided !== undefined) outgoing.push(decided)
          }
          yield* Effect.forEach(outgoing, (each) => publishOutgoing(each, readyAt), {
            concurrency: PUBLISH_CONCURRENCY,
            discard: true
          })
          return unavailable
        }).pipe(
          // Also when the cycle's deadline interrupts it: pushed values and closing windows must not skip publishing.
          Effect.ensuring(
            Effect.sync(() => {
              unavailable = undefined
            })
          )
        )
      )
      // The device is `ok` once its values were handled: a broker that refuses or is down does not make the device
      // failing, but a cycle that hangs in publishing (and hits the deadline) never gets here.
      ctx.health?.recordSuccess(driver.deviceId, readAt)
      yield* deviceRecovered
      if (failedPublish !== undefined) return yield* failedPublish
      yield* countCycle("ok")
    }).pipe(
      cycleDeadline,
      Effect.catchTags({
        DriverError: (error) =>
          Effect.all([
            recordFailure(error.reason, error.message),
            handling.withPermit(interruptWindows),
            deviceFailed(error.reason, "device read failed", { reason: error.reason, error: error.message }),
            Effect.annotateCurrentSpan({ "ot_gateway.outcome": "read_failed", "ot_gateway.reason": error.reason }),
            Metric.update(Metric.withAttributes(readFailures, { reason: error.reason }), 1),
            countCycle("read_failed")
          ]),
        PublishError: (error) =>
          Effect.all([
            publishFailed("values", "publish failed", { topic: error.topic, error: error.message }),
            Effect.annotateCurrentSpan({ "ot_gateway.outcome": "publish_failed" }),
            Metric.update(publishFailures, 1),
            countCycle("publish_failed")
          ]),
        PipelineTimeout: (error) =>
          Effect.all([
            recordFailure("cycle-timeout", error.message),
            handling.withPermit(interruptWindows),
            deviceFailed("cycle-timeout", "polling cycle hung, abandoned it", {
              timeoutMs: error.timeoutMs,
              error: error.message
            }),
            Effect.annotateCurrentSpan({ "ot_gateway.outcome": "timed_out" }),
            countCycle("timed_out")
          ])
      }),
      Effect.timed,
      Effect.flatMap(([duration]) => Metric.update(pollDuration, Duration.toSeconds(duration)))
    )

  // Head sampling: the decision is made when the cycle starts (the gateway keeps failed cycles anyway, by this name).
  const sampleRatio = ctx.traceSampleRatio ?? 1
  const tracedCycle = (tickAt: number | undefined) =>
    Effect.gen(function* () {
      const draw = yield* Random.next
      // Debug mode traces every cycle, so each request span it opens has its cycle.
      const sampled = (yield* debugActive) || draw < sampleRatio
      return yield* pollCycle(tickAt).pipe(
        Effect.withSpan(POLL_CYCLE_SPAN, {
          root: true,
          sampled,
          attributes: {
            "ot_gateway.site": ctx.site,
            "ot_gateway.building": ctx.building,
            "ot_gateway.device": driver.deviceId
          }
        })
      )
    })

  /**
   * The first read right away, so a starting gateway has values at once; then on the clock (`Tick.ts`): every 5 s
   * at :00, :05, :10…, every minute at hh:mm:00. The tick is computed again from the wall clock before every wait,
   * and the wait is a monotonic sleep. A cycle that ran past a tick reads at the next one.
   */
  let nextRead: { readonly at: number; readonly done: Deferred.Deferred<void> } | undefined
  const polling = Effect.gen(function* () {
    const startedMono = yield* monotonicMillis
    // The first read takes every point, so a starting gateway has all its values at once.
    yield* tracedCycle(nextRead?.at).pipe(
      Effect.ensuring(nextRead === undefined ? Effect.void : Deferred.done(nextRead.done, Exit.void))
    )
    const now = yield* Clock.currentTimeMillis
    const sinceStart = (yield* monotonicMillis) - startedMono
    const delayMs = delayToNextTick(now, ctx.pollIntervalMs, sinceStart)
    nextRead = { at: now + delayMs, done: yield* Deferred.make<void>() }
    yield* Effect.sleep(delayMs)
  }).pipe(Effect.forever)

  /**
   * A window that closes on a read's tick waits for that read, so the value read at hh:mm:00 is the one a minute's
   * window ends with: the meter reading at the full minute, not the one before. It waits half the window at most
   * (or the cycle's deadline, if shorter), so a slow device cannot hold the next window's close: the window then
   * closes without that read, which goes into the next one. A cycle that slow shows in the poll duration metric, and
   * one that hangs fails the device with `cycle-timeout`.
   */
  const readOnTick = (endMs: number, intervalMs: number) => {
    const pending = nextRead
    return pending === undefined || pending.at !== endMs
      ? Effect.void
      : Deferred.await(pending.done).pipe(
          Effect.timeoutOrElse({ duration: Math.min(deadlineMs, intervalMs / 2), orElse: () => Effect.void })
        )
  }
  // A broker outage fails every pushed value: each is counted, and logged only if publishing was not failing yet.
  const pushLost = (message: string, annotations: Record<string, unknown>) =>
    Effect.all([publishFailed("values", message, annotations), Metric.update(publishFailures, 1)])
  const handlePushed = (reading: Reading) =>
    monotonicMillis.pipe(
      // Under the deadline, so a hung publish cannot keep the permit from the polling cycle forever.
      // tla:cov begin (Handle: a pushed value is handled under the same permit, without polledSince)
      Effect.flatMap((readyAt) => handling.withPermit(handleReading(reading, readyAt)).pipe(deadline("pushed-value"))),
      // tla:cov end
      // The value is lost; the next change, renewal notification or poll brings the point's value again.
      Effect.catchTags({
        PublishError: (error) =>
          pushLost("publish of a pushed value failed", { topic: error.topic, error: error.message }),
        // Publishing is the only step of handling a value that can block, so it counts as a publish failure.
        PipelineTimeout: (error) =>
          pushLost("handling a pushed value hung, dropped it", { point: reading.pointId, error: error.message })
      })
    )
  const pushLimit = makePushLimit()
  const held = yield* Latch.make(false)
  // A pushed value is let through and handled in one turn, held ones too: otherwise one taken from the limit could
  // wait for the permit while a newer one of its point passes it, and the point would end on the older value.
  const pushing = yield* Semaphore.make(1)
  let mergedLoggedAt = Number.NEGATIVE_INFINITY
  /**
   * Handles what the limit held back, when its time comes. It keeps `receivedAt`, so a poll that started after it
   * arrived wins over it as over any pushed value that waited.
   */
  const releaseHeld = Effect.gen(function* () {
    yield* held.await
    yield* Effect.sleep(HELD_CHECK_MS)
    const now = yield* monotonicMillis
    const releaseOne = Effect.gen(function* () {
      const reading = pushLimit.takeDue(now)
      if (reading !== undefined) yield* handlePushed(reading)
      else if (!pushLimit.holding()) yield* held.close
      return reading !== undefined
    }).pipe(Semaphore.withPermit(pushing))
    while (yield* releaseOne) {}
    const merged = pushLimit.takeMerged()
    if (merged === 0) return
    yield* Metric.update(valuesMerged, merged)
    if (now - mergedLoggedAt < MERGED_LOG_INTERVAL_MS) return
    mergedLoggedAt = now
    yield* Effect.logWarning(
      "the device pushes values of a point faster than once a second; sending the newest once a second"
    )
  }).pipe(Effect.forever)
  const pushed =
    driver.changes === undefined
      ? Effect.void
      : Effect.raceFirst(
          Stream.runForEach(driver.changes, (reading) =>
            Effect.gen(function* () {
              yield* Metric.update(counters.pushed, 1)
              const now = pushLimit.admit(reading, yield* monotonicMillis)
              if (now === undefined) yield* held.open
              else yield* handlePushed(now)
            }).pipe(Semaphore.withPermit(pushing))
          ),
          releaseHeld
        ).pipe(
          // A bug on the push side must not stop the device: polling goes on.
          Effect.catchDefect((defect) =>
            Effect.logError("pushed values stopped, polling continues").pipe(
              Effect.annotateLogs({ error: String(defect) })
            )
          )
        )

  /**
   * One timer per distinct publish interval, waking at each clock-aligned boundary. The boundary is computed again
   * from the wall clock after every wait, so a clock that NTP steps re-aligns at the next window instead of
   * drifting; the wait itself is a monotonic sleep. Window labels only move forward: a timer that wakes early, or a
   * clock stepped back, extends the open window rather than closing one with the same label twice.
   */
  const intervals = [...new Set([...policies.values()].flatMap((policy) => windowIntervalMs(policy) ?? []))]
  const windowTimer = (intervalMs: number) => {
    let closedUpTo = 0
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const endMs = windowEnd(Math.max(now, closedUpTo), intervalMs)
      closedUpTo = endMs
      yield* Effect.sleep(endMs - now)
      const tickMono = yield* monotonicMillis
      yield* readOnTick(endMs, intervalMs)
      yield* handling.withPermit(closeWindows(intervalMs, endMs, tickMono)).pipe(
        deadline("publish-window"),
        Effect.catchTags({
          PublishError: (error) => pushLost("publishing a window failed", { topic: error.topic, error: error.message }),
          PipelineTimeout: (error) => pushLost("closing a window hung, skipped it", { error: error.message })
        })
      )
    }).pipe(Effect.forever)
  }
  const timers = Effect.forEach(intervals, windowTimer, { concurrency: "unbounded", discard: true })

  return yield* Effect.all([polling, pushed, timers], { concurrency: 3, discard: true }).pipe(
    Effect.annotateLogs({ device: driver.deviceId }),
    withMetricAttributes({ device: driver.deviceId })
  )
})
