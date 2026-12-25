/**
 * Many devices behind one BACnet router, on an in-memory network under the test clock: the router passes one request
 * at a time to its trunk, as MS/TP does, and keeps the others in a queue.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, monotonicMillis } from "@ot-gateway/core"
import { Effect, Fiber, Queue, Result } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { TestClock } from "effect/testing"
import {
  answer,
  type Apdu,
  decodeFrame,
  type DeviceAddress,
  encodeFrame,
  type Frame,
  makeBacnetClient,
  makeSimulatedDevice,
  ObjectType,
  PropertyId
} from "../src/index.ts"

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

/** A router whose trunk takes `messageMillis` per request; the stations `dead` never answer. */
const trunk = Effect.fnUntraced(function* (messageMillis: number, dead: ReadonlySet<number> = new Set()) {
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
      yield* Effect.sleep(messageMillis)
      const mac = routing?.address[0] ?? -1
      if (apdu._tag === "ConfirmedRequest") seen.served.push({ mac, service: apdu.service })
      const response = dead.has(mac) ? undefined : answer(device, apdu, { subscriber: "gateway", now: 0 })
      if (response === undefined || routing === undefined) return
      yield* writer.write({ payload: encodeFrame(response, { source: routing }), address: at("10.0.0.1") })
    })
  ).pipe(Effect.forkScoped)
  const client = yield* makeBacnetClient(yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 }), {
    broadcastAddress: at("10.0.0.255"),
    requestTimeout: "3 seconds",
    retries: 2
  })
  return { client, seen }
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

  it.effect("are not held up for a whole timeout by the ones that are off", () =>
    Effect.gen(function* () {
      const { client } = yield* trunk(10, new Set([1, 2, 3, 4]))
      yield* Effect.forEach([1, 2, 3, 4], (mac) => Effect.result(client.readProperty(station(mac), presentValue)), {
        concurrency: "unbounded"
      }).pipe(Effect.forkChild)
      yield* TestClock.adjust("1 millis")
      const started = yield* monotonicMillis
      const reading = yield* client
        .readProperty(station(5), presentValue)
        .pipe(Effect.andThen(monotonicMillis), Effect.forkChild)
      yield* TestClock.adjust("2 seconds")
      expect((yield* Fiber.join(reading)) - started).toBeLessThan(1_200)
    }).pipe(Effect.scoped)
  )

  it.effect("fail as a timeout when no turn comes, and a write needs none", () =>
    Effect.gen(function* () {
      // One message takes the trunk 12 s: nothing it is asked is answered in time.
      const { client, seen } = yield* trunk(12_000)
      const reads = yield* Effect.forEach(
        Array.from({ length: 200 }, (_, index) => index),
        (mac) => Effect.result(client.readProperty(station(mac), presentValue)),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkChild)
      yield* TestClock.adjust("1 millis")
      const before = seen.deepest
      yield* client
        .writeProperty(station(250), { ...presentValue, value: { type: "real", value: 20 }, priority: 8 })
        .pipe(Effect.ignore, Effect.forkChild)
      yield* TestClock.adjust("1 millis")
      expect(seen.deepest).toBe(before + 1)
      yield* TestClock.adjust("40 seconds")
      const messages = (yield* Fiber.join(reads)).flatMap((result) =>
        Result.isFailure(result) ? [result.failure.message] : []
      )
      expect(messages).toHaveLength(200)
      expect(messages.at(-1)).toBe(
        "too many requests wait for the router at 10.0.2.1:47808 network 2001: this one had no turn within 30 s"
      )
    }).pipe(Effect.scoped)
  )
})
