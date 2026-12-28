/**
 * The driver's change-of-value bookkeeping against a scripted client, with
 * the test clock: lapses, renewals, moves and restarts take minutes.
 */
import { describe, expect, it } from "@effect/vitest"
import type { BacnetDevice, BacnetPoint, Reading } from "@ot-gateway/core"
import { makeMemoryPublisher, runDevice } from "@ot-gateway/core"
import { Clock, Effect, Fiber, Logger, References, Result, Stream } from "effect"
import type * as NetAddress from "effect/net/NetAddress"
import { TestClock } from "effect/testing"
import {
  type BacnetClient,
  BacnetDeviceError,
  BacnetTimeout,
  covTimingFor,
  type DeviceAddress,
  describeObjects,
  ErrorClass,
  ErrorCode,
  makeBacnetDriverFromClient,
  ObjectType,
  parseDeviceAddress,
  PropertyId,
  RejectReason,
  formatLinkAddress
} from "../src/index.ts"
import { captureLogs } from "./chaos/scripted.ts"

const addressOf = (text: string) => Result.getOrThrow(parseDeviceAddress(text))
const here = addressOf("10.0.0.5")
const elsewhere = addressOf("10.0.0.6")

const point = (id: string, instance: number, property = "present-value"): BacnetPoint => ({
  id,
  name: id,
  writable: false,
  priority: 8,
  objectType: "analog-input",
  instance,
  property
})

const supplyTemp = point("supply-temp", 1)
const objectType = point("ai-type", 1, "object-type")
/** Instance 99 does not exist on the scripted device. */
const missing = point("missing", 99, "object-type")

const deviceConfig = (points: ReadonlyArray<BacnetPoint>, address?: string): BacnetDevice => ({
  protocol: "bacnet-ip",
  id: "ventilation-2",
  deviceInstance: 2001,
  cov: true,
  pollIntervalMs: 1000,
  ...(address === undefined ? {} : { address }),
  points
})

const timing = { checkMs: 1000, retryMs: 5000, renewMs: 150_000, lifetimeSeconds: 300 }

/** A client for one device that answers every read with 1, unless it is offline. */
const scriptedClient = () => {
  const state = {
    at: here,
    offline: false,
    /** ReadPropertyMultiple requests sent. */
    reads: 0,
    /** Subscriptions time out although reads are answered. */
    subscriptionsTimeOut: false,
    /** Subscriptions are rejected, as by a device without SubscribeCOV. */
    subscriptionsRejected: false,
    subscribes: [] as Array<{ readonly at: string; readonly instance: number; readonly cancel: boolean }>,
    /** The process identifier of each subscription asked for, in order. */
    processIds: [] as Array<number>,
    nextProcessId: 1,
    /** The process identifier notifications are taken for. */
    listeningFor: undefined as number | undefined,
    hubSession: 0,
    listener: undefined as
      | ((notification: Parameters<NotificationListener>[0], from: DeviceAddress) => void)
      | undefined
  }
  const timeout = new BacnetTimeout({ message: "no answer" })
  const unrecognized = new BacnetDeviceError({
    kind: "reject",
    code: RejectReason.UnrecognizedService,
    message: "rejected: UnrecognizedService"
  })
  const client: BacnetClient = {
    hubSession: Effect.sync(() => state.hubSession),
    foreignDevice: Effect.succeed({ _tag: "Off" }),
    confirmed: () => Effect.die("not scripted"),
    writeProperty: () => Effect.die("not scripted"),
    // Only the driver's question at a fixed address: which device is this?
    readProperty: (_target, request) =>
      request.property === PropertyId["object-identifier"] && request.object.objectType === ObjectType.device
        ? state.offline
          ? Effect.fail(timeout)
          : Effect.succeed([
              { type: "object-identifier" as const, value: { objectType: ObjectType.device, instance: 2001 } }
            ])
        : Effect.die("not scripted"),
    readPropertyMultiple: (_target, specifications) =>
      Effect.suspend(() => {
        state.reads++
        return state.offline
          ? Effect.fail(timeout)
          : Effect.succeed(
              specifications.map((specification) => ({
                object: specification.object,
                results: specification.properties.map(({ property }) =>
                  specification.object.instance === 99
                    ? {
                        property,
                        _tag: "Error" as const,
                        errorClass: ErrorClass.object,
                        errorCode: ErrorCode["unknown-object"]
                      }
                    : { property, _tag: "Value" as const, values: [{ type: "real" as const, value: 1 }] }
                )
              }))
            )
      }),
    discover: () => Effect.succeed([]),
    locate: (instance) =>
      Effect.suspend(() =>
        state.offline
          ? Effect.fail(timeout)
          : Effect.succeed({ instance, address: state.at, maxApdu: 1476, segmentation: 3, vendorId: 1, conflicts: [] })
      ),
    subscribeCov: (target, request) =>
      Effect.suspend((): Effect.Effect<void, BacnetTimeout | BacnetDeviceError> => {
        state.processIds.push(request.processId)
        state.subscribes.push({
          at: formatLinkAddress(target.address),
          instance: request.object.instance,
          cancel: request.lifetime === undefined
        })
        if (state.offline || state.subscriptionsTimeOut) return Effect.fail(timeout)
        return state.subscriptionsRejected && request.lifetime !== undefined ? Effect.fail(unrecognized) : Effect.void
      }),
    newProcessId: Effect.sync(() => state.nextProcessId++),
    onCovNotification: (processId, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          state.listener = listener
          state.listeningFor = processId
        }),
        () =>
          Effect.sync(() => {
            if (state.listeningFor !== processId) return
            state.listener = undefined
            state.listeningFor = undefined
          })
      )
  }
  /** A notification of analog-input `instance`'s present value. */
  const notify = (value: number, options: { readonly from?: NetAddress.InetAddress; readonly device?: number } = {}) =>
    state.listener?.(
      {
        processId: 1,
        initiatingDevice: { objectType: ObjectType.device, instance: options.device ?? 2001 },
        object: { objectType: ObjectType["analog-input"], instance: 1 },
        timeRemaining: 300,
        values: [{ property: PropertyId["present-value"], values: [{ type: "real", value }] }]
      },
      { address: options.from ?? state.at }
    )
  const subscribed = () => state.subscribes.filter((subscribe) => !subscribe.cancel)
  return { state, client, notify, subscribed }
}
type NotificationListener = Parameters<BacnetClient["onCovNotification"]>[1]

const ids = (readings: ReadonlyArray<Reading>) => readings.map((reading) => reading.pointId)

/** Let forked fibers run without moving the clock. */
const settle = TestClock.adjust("1 millis")

const start = Effect.fnUntraced(function* (
  points: ReadonlyArray<BacnetPoint>,
  address?: string,
  cov: Partial<typeof timing> = timing
) {
  const scripted = scriptedClient()
  const driver = yield* makeBacnetDriverFromClient(deviceConfig(points, address), scripted.client, { cov })
  const pushed: Array<number | boolean | string> = []
  const received: Array<bigint | undefined> = []
  const poll = Effect.map(driver.readAll, ids)
  // Nothing is subscribed before the device has been found by the first cycle.
  const firstPoll = yield* poll
  if (driver.changes !== undefined) {
    yield* Stream.runForEach(driver.changes, (reading) =>
      Effect.sync(() => {
        pushed.push(reading.value)
        received.push(reading.receivedAt)
      })
    ).pipe(Effect.forkScoped)
  }
  yield* settle
  return { ...scripted, driver, pushed, received, poll, firstPoll }
})

const analog = (instance: number) => ({ objectType: ObjectType["analog-input"], instance })

describe("describeObjects", () => {
  it("names few objects by type and instance, whatever order they came in", () => {
    expect(describeObjects([analog(3), { objectType: ObjectType["binary-input"], instance: 1 }, analog(1)])).toEqual({
      objects: "analog-input:1, analog-input:3, binary-input:1"
    })
  })

  it("names the first ten of many and counts them all", () => {
    const many = Array.from({ length: 12 }, (_, index) => analog(12 - index))
    expect(describeObjects(many.slice(2))).toEqual({
      objects: Array.from({ length: 10 }, (_, index) => `analog-input:${index + 1}`).join(", ")
    })
    expect(describeObjects(many)).toEqual({
      objects: `${Array.from({ length: 10 }, (_, index) => `analog-input:${index + 1}`).join(", ")}, …`,
      count: 12
    })
  })
})

describe("change of value, over time", () => {
  it.effect("renews a subscription, and polls the object again once it goes quiet", () =>
    Effect.gen(function* () {
      const { notify, pushed, poll, subscribed, firstPoll } = yield* start([supplyTemp, objectType], "10.0.0.5")
      expect(firstPoll).toEqual(["supply-temp", "ai-type"])
      expect(subscribed()).toEqual([{ at: "10.0.0.5:47808", instance: 1, cancel: false }])
      notify(21)
      yield* settle
      expect(pushed).toEqual([21])
      expect(yield* poll).toEqual(["ai-type"])

      yield* TestClock.adjust("150 seconds")
      expect(subscribed()).toHaveLength(2)
      // The device acknowledged the renewal but sent nothing since: after a lifetime it is polled again.
      yield* TestClock.adjust("150 seconds")
      expect(yield* poll).toEqual(["supply-temp", "ai-type"])
    }).pipe(Effect.scoped)
  )

  it.effect("logs one line for a device that refuses every subscription, not one per object, and polls them", () =>
    Effect.gen(function* () {
      const logs = captureLogs()
      const annotations = new Map<string, Record<string, unknown>>()
      yield* Effect.gen(function* () {
        const points = [supplyTemp, point("return-temp", 2), point("outside-temp", 3)]
        const scripted = scriptedClient()
        scripted.state.subscriptionsRejected = true
        const driver = yield* makeBacnetDriverFromClient(deviceConfig(points, "10.0.0.5"), scripted.client, {
          cov: { ...timing, refusedRetryMs: 3_600_000 }
        })
        const poll = Effect.map(driver.readAll, ids)
        yield* poll
        if (driver.changes !== undefined) yield* Stream.runDrain(driver.changes).pipe(Effect.forkScoped)
        yield* settle
        expect(scripted.subscribed()).toHaveLength(3)
        expect(yield* poll).toEqual(["supply-temp", "return-temp", "outside-temp"])
        const refused = "device refused COV subscriptions, polling those objects instead"
        expect(logs.count()[refused]).toBe(1)
        expect(annotations.get(refused)).toEqual({
          objects: "analog-input:1, analog-input:2, analog-input:3",
          reason: "rejected: UnrecognizedService"
        })
        // Asked again an hour later and refused for the same reason: nothing new to say.
        yield* TestClock.adjust("1 hour")
        expect(scripted.subscribed()).toHaveLength(6)
        expect(logs.count()[refused]).toBe(1)
        // Once it accepts them, one line says so.
        scripted.state.subscriptionsRejected = false
        yield* TestClock.adjust("1 hour")
        expect(logs.count()["COV subscriptions accepted again"]).toBe(1)
        expect(annotations.get("COV subscriptions accepted again")).toEqual({
          objects: "analog-input:1, analog-input:2, analog-input:3"
        })
      }).pipe(
        Effect.provide(
          Logger.layer([
            ...logs.loggers,
            Logger.make((options) => {
              annotations.set(String(options.message), { ...options.fiber.getRef(References.CurrentLogAnnotations) })
            })
          ])
        )
      )
    }).pipe(Effect.scoped)
  )

  it.effect("stamps a pushed value with when it arrived, on the monotonic clock, not when it was taken", () =>
    Effect.gen(function* () {
      const { notify, received } = yield* start([supplyTemp], "10.0.0.5")
      yield* TestClock.adjust("5 seconds")
      const arrivedAt = yield* Clock.monotonicTimeNanos
      notify(21)
      yield* settle
      expect(received).toEqual([arrivedAt])
    }).pipe(Effect.scoped)
  )

  it.effect("renews at half a configured lifetime, and polls again once a lifetime passes in silence", () =>
    Effect.gen(function* () {
      const { notify, poll, subscribed } = yield* start([supplyTemp, objectType], "10.0.0.5", covTimingFor(30))
      notify(21)
      yield* settle
      expect(yield* poll).toEqual(["ai-type"])
      yield* TestClock.adjust("14 seconds")
      expect(subscribed()).toHaveLength(1)
      // Checked every 3 s, so the renewal due at 15 s goes out by 18 s.
      yield* TestClock.adjust("4 seconds")
      expect(subscribed()).toHaveLength(2)
      yield* TestClock.adjust("12 seconds")
      expect(yield* poll).toEqual(["supply-temp", "ai-type"])
    }).pipe(Effect.scoped)
  )

  it.effect("reads a point that publishes on a timer on every cycle, and subscribes only to the others", () =>
    Effect.gen(function* () {
      const heating = { ...point("heating", 2), objectType: "binary-input" }
      const measured = { ...supplyTemp, publish: { mode: "aggregate" as const, intervalMs: 60_000 } }
      const { notify, poll, subscribed, firstPoll } = yield* start([measured, heating], "10.0.0.5")
      expect(firstPoll).toEqual(["supply-temp", "heating"])
      expect(subscribed()).toEqual([{ at: "10.0.0.5:47808", instance: 2, cancel: false }])
      // A notification about the measured object is not a reading of it: it is read on the tick.
      notify(21)
      yield* settle
      expect(yield* poll).toEqual(["supply-temp", "heating"])
    }).pipe(Effect.scoped)
  )

  it.effect("subscribes with a new process identifier once the device is found at another address", () =>
    Effect.gen(function* () {
      const { state, notify, poll } = yield* start([supplyTemp, objectType])
      notify(21)
      yield* settle
      expect(yield* poll).toEqual(["ai-type"])
      expect(state.processIds).toEqual([1])

      // Lost long enough to be looked for again, and found elsewhere.
      state.offline = true
      for (let cycle = 0; cycle < 3; cycle++) yield* Effect.ignore(poll)
      state.at = elsewhere
      state.offline = false
      yield* poll
      yield* TestClock.adjust(timing.checkMs)
      expect(state.processIds.at(-1)).toBe(2)
      expect(state.listeningFor).toBe(2)
      expect(yield* poll).toEqual(["supply-temp", "ai-type"])
      notify(22)
      yield* settle
      expect(yield* poll).toEqual(["ai-type"])
    }).pipe(Effect.scoped)
  )

  it.effect("polls every point and subscribes again after a BACnet/SC hub took the gateway anew", () =>
    Effect.gen(function* () {
      const { state, notify, poll, subscribed } = yield* start([supplyTemp, objectType], "10.0.0.5")
      notify(21)
      yield* settle
      expect(yield* poll).toEqual(["ai-type"])
      state.hubSession++
      expect(yield* poll).toEqual(["supply-temp", "ai-type"])
      yield* TestClock.adjust(timing.checkMs)
      expect(subscribed()).toHaveLength(2)
      notify(22)
      yield* settle
      expect(yield* poll).toEqual(["ai-type"])
    }).pipe(Effect.scoped)
  )

  it.effect("ignores a notification from another address or about another device", () =>
    Effect.gen(function* () {
      const { notify, pushed, poll } = yield* start([supplyTemp, objectType], "10.0.0.5")
      notify(30, { from: elsewhere })
      notify(31, { device: 9 })
      yield* settle
      expect(pushed).toEqual([])
      expect(yield* poll).toEqual(["supply-temp", "ai-type"])
      notify(32)
      yield* settle
      expect(pushed).toEqual([32])
    }).pipe(Effect.scoped)
  )

  it.effect("does not fail the device when only a polled point is unreadable while others are pushed", () =>
    Effect.gen(function* () {
      const scripted = scriptedClient()
      const driver = yield* makeBacnetDriverFromClient(
        deviceConfig([supplyTemp, missing], "10.0.0.5"),
        scripted.client,
        { cov: timing }
      )
      expect((yield* driver.readAll).map((reading) => reading.pointId)).toEqual(["supply-temp"])
      if (driver.changes !== undefined) yield* Stream.runDrain(driver.changes).pipe(Effect.forkScoped)
      yield* settle
      scripted.notify(21)
      yield* settle
      expect(yield* driver.readAll).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect("subscribes again and polls everything when a device answers after timing out", () =>
    Effect.gen(function* () {
      const { state, notify, poll, subscribed, driver } = yield* start([supplyTemp, objectType], "10.0.0.5")
      notify(21)
      yield* settle
      expect(yield* poll).toEqual(["ai-type"])
      state.offline = true
      expect(yield* driver.readAll.pipe(Effect.flip)).toMatchObject({ reason: "timeout" })
      state.offline = false
      // It may have restarted and lost its subscriptions: everything is read until notifications return.
      expect(yield* poll).toEqual(["supply-temp", "ai-type"])
      const before = subscribed().length
      yield* TestClock.adjust("1 second")
      expect(subscribed().length).toBe(before + 1)
    }).pipe(Effect.scoped)
  )

  it.effect("subscribes again and polls when a device found by Who-Is answers again after it was lost", () =>
    Effect.gen(function* () {
      const logs = captureLogs()
      yield* Effect.gen(function* () {
        const { state, notify, poll, subscribed, driver } = yield* start([supplyTemp, objectType])
        notify(21)
        yield* settle
        expect(yield* poll).toEqual(["ai-type"])
        state.offline = true
        // Long enough to be looked for again by Who-Is; it comes back at the same address, rebooted.
        for (let cycle = 0; cycle < 3; cycle++) yield* Effect.flip(driver.readAll)
        state.offline = false
        const linesBefore = logs.lines.length
        expect(yield* poll).toEqual(["supply-temp", "ai-type"])
        const recovery = logs.count(linesBefore)
        // One line for the recovery, not "found" and "answers again" both.
        expect((recovery["found BACnet device"] ?? 0) + (recovery["BACnet device answers again"] ?? 0)).toBe(1)
        const before = subscribed().length
        yield* TestClock.adjust("1 second")
        // Subscribed again at once, not at the renewal 150 s later, and polled until a notification arrives.
        expect(subscribed().length).toBe(before + 1)
        expect(yield* poll).toEqual(["supply-temp", "ai-type"])
      }).pipe(Effect.provide(logs.layer))
    }).pipe(Effect.scoped)
  )

  it.effect("subscribes at the new address after the device moved, and retries there at the retry pace", () =>
    Effect.gen(function* () {
      const { state, notify, poll, subscribed, driver } = yield* start([supplyTemp, objectType])
      notify(21)
      yield* settle
      state.offline = true
      for (let cycle = 0; cycle < 3; cycle++) yield* Effect.flip(driver.readAll)
      state.offline = false
      state.at = elsewhere
      state.subscriptionsTimeOut = true
      expect(yield* poll).toEqual(["supply-temp", "ai-type"])
      const before = subscribed().length
      yield* TestClock.adjust("4 seconds")
      const atNewAddress = subscribed()
        .slice(before)
        .filter((subscribe) => subscribe.at === "10.0.0.6:47808")
      // One attempt, then the 5 s retry: not one per 1 s check.
      expect(atNewAddress).toHaveLength(1)
    }).pipe(Effect.scoped)
  )

  it.effect("publishes a pushed point once per notification, not again from the cycle that checks the device", () =>
    Effect.gen(function* () {
      const { messages, layer } = yield* makeMemoryPublisher
      const scripted = scriptedClient()
      const driver = yield* makeBacnetDriverFromClient(deviceConfig([supplyTemp], "10.0.0.5"), scripted.client, {
        cov: timing
      })
      // Polled every 5 s, every read sent, while the device notifies a change every second (as the test bench does).
      const fiber = yield* runDevice({ site: "s", building: "b", pollIntervalMs: 5000 }, driver).pipe(
        Effect.provide(layer),
        Effect.forkChild
      )
      yield* TestClock.adjust("2 seconds")
      const readsBefore = scripted.state.reads
      for (let second = 0; second < 10; second++) {
        scripted.notify(20 + second)
        yield* TestClock.adjust("1 second")
      }
      yield* Fiber.interrupt(fiber)
      const values = messages
        .filter((message) => !message.topic.endsWith("$meta"))
        .map((message) => {
          const payload: unknown = JSON.parse(message.payload)
          return typeof payload === "object" && payload !== null && "value" in payload ? payload.value : undefined
        })
      // The first cycle's read, then each notification once: no polled copy every 5 s.
      expect(values).toEqual([1, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29])
      // The cycles still ask the device, so one that stopped answering is noticed within a cycle.
      expect(scripted.state.reads - readsBefore).toBe(2)
    }).pipe(Effect.scoped)
  )

  it.effect("fails the cycle when every point is pushed and the device stops answering", () =>
    Effect.gen(function* () {
      const { state, notify, poll, driver } = yield* start([supplyTemp], "10.0.0.5")
      notify(21)
      yield* settle
      expect(yield* poll).toEqual([])
      state.offline = true
      expect(yield* driver.readAll.pipe(Effect.flip)).toMatchObject({ reason: "timeout" })
    }).pipe(Effect.scoped)
  )

  it.effect("cancels its subscriptions where they were made when it stops", () =>
    Effect.gen(function* () {
      const { state, subscribed } = yield* Effect.scoped(
        Effect.gen(function* () {
          const started = yield* start([supplyTemp], "10.0.0.5")
          expect(started.subscribed()).toHaveLength(1)
          return started
        })
      )
      expect(state.subscribes.filter((subscribe) => subscribe.cancel)).toEqual([
        { at: "10.0.0.5:47808", instance: 1, cancel: true }
      ])
      expect(subscribed()).toHaveLength(1)
    })
  )

  it.effect("keeps renewing and falls back to polling when the wall clock steps back", () =>
    Effect.gen(function* () {
      const { clock, skew } = yield* skewedClock
      yield* Effect.gen(function* () {
        const { notify, pushed, poll, subscribed } = yield* start([supplyTemp, objectType], "10.0.0.5")
        notify(21)
        yield* settle
        expect(pushed).toEqual([21])
        const before = subscribed().length
        // NTP steps the wall clock back an hour; ten minutes pass on the monotonic clock.
        skew.ms -= 3_600_000
        const polls: Array<ReadonlyArray<string>> = []
        for (let minute = 0; minute < 10; minute++) {
          yield* TestClock.adjust("60 seconds")
          polls.push(yield* poll)
        }
        // Renewed every 150 s regardless, and polled again once the device stayed quiet for a lifetime.
        expect(subscribed().length - before).toBe(4)
        // Still pushed within the lifetime, polled again after it.
        expect(polls[0]).toEqual(["ai-type"])
        expect(polls.at(-1)).toEqual(["supply-temp", "ai-type"])
      }).pipe(Effect.provideService(Clock.Clock, clock))
    }).pipe(Effect.scoped)
  )
})

/**
 * A clock whose wall time is the test clock's plus `skew`, while sleeps and
 * monotonic time stay the test clock's: how `Date.now()` and timers behave
 * when NTP steps the time.
 */
const skewedClock = Effect.gen(function* () {
  const test = yield* TestClock.testClockWith(Effect.succeed)
  const skew = { ms: 1_700_000_000_000 }
  const wallNanos = () => test.currentTimeNanosUnsafe() + BigInt(skew.ms) * 1_000_000n
  // TestClock.adjust calls `adjust` on the current clock, so this one passes it on.
  const clock: Clock.Clock & Pick<TestClock.TestClock, "adjust"> = {
    currentTimeMillisUnsafe: () => test.currentTimeMillisUnsafe() + skew.ms,
    currentTimeMillis: Effect.sync(() => test.currentTimeMillisUnsafe() + skew.ms),
    currentTimeNanosUnsafe: wallNanos,
    currentTimeNanos: Effect.sync(wallNanos),
    monotonicTimeNanosUnsafe: () => test.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => test.monotonicTimeNanosUnsafe()),
    sleep: (duration) => test.sleep(duration),
    adjust: (duration) => test.adjust(duration)
  }
  return { clock, skew }
})
