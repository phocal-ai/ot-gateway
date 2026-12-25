/**
 * Many devices behind one BACnet router, on an in-memory network under the test clock: the router passes one request
 * at a time to its trunk, as MS/TP does, and keeps the others in a queue.
 */
import { describe, expect, it } from "@effect/vitest"
import {
  type Driver,
  DriverError,
  makeMemoryNetwork,
  makeMemoryPublisher,
  monotonicMillis,
  pollCycles,
  runDevice
} from "@ot-gateway/core"
import { Effect, Fiber, Metric, Queue, Result } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { TestClock } from "effect/testing"
import {
  answer,
  type Apdu,
  type BacnetClient,
  decodeFrame,
  type DeviceAddress,
  encodeFrame,
  type Frame,
  makeBacnetClient,
  makeSimulatedDevice,
  ObjectType,
  PropertyId
} from "../src/index.ts"
import { makeRouterTurns } from "../src/RouterTurns.ts"

const at = (ip: string) => NetAddress.inetAddressUnsafe(NetAddress.ipFromStringUnsafe(ip), 47_808)
const TRUNK = 2001

const station = (mac: number): DeviceAddress => ({
  address: at("10.0.2.1"),
  network: { network: TRUNK, address: Uint8Array.of(mac) }
})

const presentValue = {
  object: { objectType: ObjectType["analog-value"], instance: 1 },
  property: PropertyId["present-value"]
}

/** A router whose trunk takes `messageMillis` per request; the stations `dead` never answer, after `deadMillis`. */
const trunk = Effect.fnUntraced(function* (
  messageMillis: number,
  dead: ReadonlySet<number> = new Set(),
  deadMillis = messageMillis,
  /** Stations that take this many ms longer to answer, off the trunk. */
  slow: ReadonlyMap<number, number> = new Map()
) {
  const network = makeMemoryNetwork()
  const socket = yield* network.host("10.0.2.1").udp({ address: "10.0.2.1", port: 47_808 })
  const reader = yield* socket.reader
  const writer = yield* socket.writer
  const seen = { deepest: 0, served: [] as Array<{ readonly mac: number; readonly service: number }> }
  const device = makeSimulatedDevice({
    instance: 1,
    name: "controller",
    objects: [{ objectType: "analog-value", instance: 1, name: "av", presentValue: { type: "real", value: 21.5 } }]
  })
  const waiting = yield* Queue.unbounded<{ readonly apdu: Apdu; readonly routing: Frame["destination"] }>()
  yield* Effect.forever(
    Effect.flatMap(reader.pull, (datagrams) =>
      Effect.sync(() => {
        for (const datagram of datagrams) {
          const frame = decodeFrame(datagram.payload)
          if (Result.isFailure(frame) || frame.success === undefined) continue
          Queue.offerUnsafe(waiting, { apdu: frame.success.apdu, routing: frame.success.destination })
          seen.deepest = Math.max(seen.deepest, Queue.sizeUnsafe(waiting))
        }
      })
    )
  ).pipe(Effect.forkScoped)
  yield* Effect.forever(
    Effect.gen(function* () {
      const { apdu, routing } = yield* Queue.take(waiting)
      const mac = routing?.address[0] ?? -1
      yield* Effect.sleep(dead.has(mac) ? deadMillis : messageMillis)
      if (apdu._tag === "ConfirmedRequest") seen.served.push({ mac, service: apdu.service })
      const extra = slow.get(mac)
      const response = dead.has(mac) ? undefined : answer(device, apdu, { subscriber: "gateway", now: 0 })
      if (response === undefined || routing === undefined) return
      const reply = writer.write({ payload: encodeFrame(response, { source: routing }), address: at("10.0.0.1") })
      yield* extra === undefined ? reply : Effect.delay(reply, extra).pipe(Effect.forkScoped)
    })
  ).pipe(Effect.forkScoped)
  const client = yield* makeBacnetClient(yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 }), {
    broadcastAddress: at("10.0.0.255"),
    requestTimeout: "3 seconds",
    retries: 2
  })
  return { client, seen }
})

/** Read `macs` at once; when each read ended (ms since the start) and whether it gave a value. */
const round = (client: BacnetClient, macs: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const started = yield* monotonicMillis
    return yield* Effect.forEach(
      macs,
      (mac) =>
        Effect.gen(function* () {
          const result = yield* Effect.result(client.readProperty(station(mac), presentValue))
          return { mac, ok: Result.isSuccess(result), result, after: (yield* monotonicMillis) - started }
        }),
      { concurrency: "unbounded" }
    )
  })
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)

/** Poll `macs` as the gateway does, `reads` requests per cycle, and count how the healthy ones' cycles ended. */
const poll = Effect.fnUntraced(function* (
  client: BacnetClient,
  macs: ReadonlyArray<number>,
  options: { readonly name: string; readonly pollIntervalMs: number; readonly reads: number }
) {
  const { layer } = yield* makeMemoryPublisher
  const driverOf = (mac: number): Driver => ({
    deviceId: `${options.name}-${mac}`,
    points: [],
    retriesTimeouts: true,
    readAll: Effect.forEach(range(0, options.reads), () => client.readProperty(station(mac), presentValue)).pipe(
      Effect.mapError((error) => new DriverError({ device: `${mac}`, reason: "timeout", message: error.message })),
      Effect.as([])
    ),
    write: () => Effect.void
  })
  yield* Effect.forEach(
    macs,
    (mac) => runDevice({ site: "s", building: "b", pollIntervalMs: options.pollIntervalMs }, driverOf(mac)),
    { concurrency: "unbounded", discard: true }
  ).pipe(Effect.provide(layer), Effect.forkScoped)
  return (of: ReadonlyArray<number>) =>
    Effect.gen(function* () {
      const count = (outcome: string) =>
        Effect.forEach(of, (mac) =>
          Metric.value(Metric.withAttributes(pollCycles, { device: `${options.name}-${mac}`, outcome }))
        ).pipe(Effect.map((states) => states.reduce((sum, state) => sum + state.count, 0)))
      return { ok: yield* count("ok"), failed: yield* count("read_failed"), timedOut: yield* count("timed_out") }
    })
})

describe("devices behind one router", () => {
  it.effect("all answer when they are read at once, however many wait", () =>
    Effect.gen(function* () {
      const { client, seen } = yield* trunk(100)
      const macs = Array.from({ length: 100 }, (_, index) => index)
      const reading = yield* Effect.forEach(
        macs,
        (mac) => Effect.result(client.readProperty(station(mac), presentValue)),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkChild)
      // The trunk needs 10 s for the hundred, longer than any request may take on its own.
      yield* TestClock.adjust("11 seconds")
      const results = yield* Fiber.join(reading)
      expect(results.filter(Result.isFailure)).toEqual([])
      // Nothing was resent, and the router never had more than a few to hold.
      expect(seen.served).toHaveLength(100)
      expect(seen.deepest).toBeLessThanOrEqual(4)
    }).pipe(Effect.scoped)
  )

  it.effect("all answer on a trunk too slow for four within one attempt, however long that takes", () =>
    Effect.gen(function* () {
      const { client, seen } = yield* trunk(1_000)
      const reading = yield* round(client, range(0, 60)).pipe(Effect.forkChild)
      yield* TestClock.adjust("300 seconds")
      expect((yield* Fiber.join(reading)).filter((read) => !read.ok)).toEqual([])
      // Some are resent, but only by requests that have a turn, so the router's queue does not grow.
      expect(seen.deepest).toBeLessThanOrEqual(8)
    }).pipe(Effect.scoped)
  )

  it.effect("are not held up by the ones that are off, once those did not answer", () =>
    Effect.gen(function* () {
      const dead = new Set<number>()
      const { client, seen } = yield* trunk(20, dead)
      const all = range(0, 60)
      const healthy = (
        reads: ReadonlyArray<{ readonly mac: number; readonly ok: boolean; readonly after: number }>
      ) => {
        const reached = reads.filter((read) => !dead.has(read.mac))
        return { ok: reached.every((read) => read.ok), slowest: Math.max(...reached.map((read) => read.after)) }
      }
      const first = yield* round(client, all).pipe(Effect.forkChild)
      yield* TestClock.adjust("5 seconds")
      expect((yield* Fiber.join(first)).every((read) => read.ok)).toBe(true)
      for (const mac of range(0, 40)) dead.add(mac)
      // The round they go off in: each keeps a turn for its three attempts (9 s), four at once.
      const second = yield* round(client, all).pipe(Effect.forkChild)
      yield* TestClock.adjust("100 seconds")
      const going = yield* Fiber.join(second)
      expect(healthy(going).ok).toBe(true)
      expect(Math.max(...going.map((read) => read.after))).toBeLessThan(95_000)
      const before = seen.served.length
      const third = yield* round(client, all).pipe(Effect.forkChild)
      yield* TestClock.adjust("140 seconds")
      const gone = yield* Fiber.join(third)
      expect(healthy(gone).ok).toBe(true)
      expect(healthy(gone).slowest).toBeLessThan(2_000)
      // Nothing is resent to them.
      expect(seen.served.length - before).toBe(60)
      // The ones that are off are asked one after another, 3 s apart, and the last one has its 9 s.
      expect(Math.max(...gone.map((read) => read.after))).toBeLessThan(127_000)
      // Back on, they answer in their first turn.
      dead.clear()
      const fourth = yield* round(client, all).pipe(Effect.forkChild)
      yield* TestClock.adjust("60 seconds")
      const back = yield* Fiber.join(fourth)
      expect(back.every((read) => read.ok)).toBe(true)
      expect(Math.max(...back.map((read) => read.after))).toBeLessThan(5_000)
    }).pipe(Effect.scoped)
  )

  it.effect("come back after an outage, also one that needs more than one request timeout to answer", () =>
    Effect.gen(function* () {
      const dead = new Set<number>()
      const { client } = yield* trunk(20, dead, 20, new Map([[1, 3_500]]))
      const read = Effect.gen(function* () {
        const reading = yield* round(client, [1]).pipe(Effect.forkChild)
        yield* TestClock.adjust("10 seconds")
        return (yield* Fiber.join(reading)).every((result) => result.ok)
      })
      expect(yield* read).toBe(true)
      dead.add(1)
      expect(yield* read).toBe(false)
      dead.clear()
      expect(yield* read).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect("take their turns while a write and a cancelled subscription go ahead", () =>
    Effect.gen(function* () {
      const { client, seen } = yield* trunk(1_000)
      const reading = yield* round(client, range(0, 20)).pipe(Effect.forkChild)
      yield* TestClock.adjust("1 millis")
      const before = seen.deepest
      yield* client
        .writeProperty(station(250), { ...presentValue, value: { type: "real", value: 20 }, priority: 8 })
        .pipe(Effect.ignore, Effect.forkChild)
      yield* client
        .subscribeCov(station(251), { processId: 1, object: presentValue.object })
        .pipe(Effect.ignore, Effect.forkChild)
      yield* TestClock.adjust("1 millis")
      expect(seen.deepest).toBe(before + 2)
      yield* TestClock.adjust("60 seconds")
      yield* Fiber.join(reading)
    }).pipe(Effect.scoped)
  )
})

describe("polling devices behind one router", () => {
  it.effect("reads all of them, less often, when a round takes longer than a cycle's deadline", () =>
    Effect.gen(function* () {
      const { client, seen } = yield* trunk(600)
      // 24 devices with 3 requests of 600 ms: 43 s a round, against a deadline of 35 s at this interval.
      const count = yield* poll(client, range(0, 24), { name: "slow", pollIntervalMs: 5_000, reads: 3 })
      yield* TestClock.adjust("4 minutes")
      const cycles = yield* count(range(0, 24))
      expect(cycles).toMatchObject({ failed: 0, timedOut: 0 })
      expect(cycles.ok).toBeGreaterThan(24 * 4)
      expect(seen.deepest).toBeLessThanOrEqual(4)
    }).pipe(Effect.scoped)
  )

  it.effect("fails none that answers while most are off", () =>
    Effect.gen(function* () {
      const dead = new Set<number>()
      const { client } = yield* trunk(100, dead, 300)
      const count = yield* poll(client, range(0, 30), { name: "off", pollIntervalMs: 10_000, reads: 1 })
      yield* TestClock.adjust("30 seconds")
      for (const mac of range(0, 20)) dead.add(mac)
      yield* TestClock.adjust("90 seconds")
      const before = yield* count(range(20, 30))
      yield* TestClock.adjust("1 minute")
      const after = yield* count(range(20, 30))
      expect(after).toMatchObject({ failed: 0, timedOut: 0 })
      // Every tick of the last minute.
      expect(after.ok - before.ok).toBe(10 * 6)
      dead.clear()
      yield* TestClock.adjust("1 minute")
      const back = yield* count(range(0, 20))
      yield* TestClock.adjust("1 minute")
      expect((yield* count(range(0, 20))).ok - back.ok).toBe(20 * 6)
    }).pipe(Effect.scoped)
  )
})

describe("the number of turns", () => {
  /** Rounds of 16 stations asked together, each answering after its time; the most under way at once in the last. */
  const mostAtOnce = Effect.fnUntraced(function* (answerMillis: (mac: number, others: number) => number) {
    const turns = makeRouterTurns()
    let running = 0
    let most = 0
    for (let turn = 0; turn < 8; turn++) {
      most = 0
      const asking = yield* Effect.forEach(
        range(0, 16),
        (mac) =>
          turns.inTurn({
            route: "r",
            station: `${mac}`,
            attemptMillis: 3_000,
            request: () =>
              Effect.suspend(() => {
                running++
                most = Math.max(most, running)
                return Effect.sleep(answerMillis(mac, running))
              }).pipe(Effect.ensuring(Effect.sync(() => running--))),
            heard: () => "unknown",
            noTurn: () => "none"
          }),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkChild)
      yield* TestClock.adjust("1 minute")
      yield* Fiber.join(asking)
    }
    return most
  })

  it.effect("stays when one device is slow, and falls when the network is", () =>
    Effect.gen(function* () {
      expect(yield* mostAtOnce((mac) => (mac === 7 ? 2_500 : 400))).toBe(4)
      expect(yield* mostAtOnce((_, others) => 1_000 * others)).toBe(2)
    })
  )

  it.effect("rises again once the network is quick", () =>
    Effect.gen(function* () {
      let asked = 0
      expect(yield* mostAtOnce(() => (asked++ < 16 ? 2_900 : 100))).toBe(4)
    })
  )
})

describe("a request's verdict on the device", () => {
  it.effect("keeps a device silent through a failure that says nothing about it", () =>
    Effect.gen(function* () {
      const turns = makeRouterTurns()
      type Failure = "answered" | "silent" | "unknown"
      const ask = (request: Effect.Effect<void, Failure>) =>
        turns.inTurn({
          route: "r",
          station: "1",
          attemptMillis: 3_000,
          request: () => request,
          heard: (error: Failure) => error,
          noTurn: (): Failure => "unknown"
        })
      /** Whether two requests to the station run beside each other: not when it counts as silent. */
      const together = Effect.gen(function* () {
        let running = 0
        const request = Effect.andThen(
          Effect.sync(() => running++),
          Effect.never
        )
        const fibers = [yield* ask(request).pipe(Effect.forkChild), yield* ask(request).pipe(Effect.forkChild)]
        yield* TestClock.adjust("10 millis")
        yield* Effect.forEach(fibers, Fiber.interrupt)
        return running === 2
      })
      expect(yield* together).toBe(true)
      yield* Effect.ignore(ask(Effect.fail("silent")))
      yield* Effect.ignore(ask(Effect.fail("unknown")))
      expect(yield* together).toBe(false)
      yield* Effect.ignore(ask(Effect.fail("answered")))
      expect(yield* together).toBe(true)
    })
  )
})
