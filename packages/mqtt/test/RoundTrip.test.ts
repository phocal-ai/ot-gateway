/**
 * How long the broker takes to answer the pings the client sends anyway, on an in-memory network under the test clock:
 * a host cut off holds what is sent to it until it is back, which makes an answer late.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, mqttRoundTrip, withMetricAttributes } from "@ot-gateway/core"
import { Effect, Metric } from "effect"
import { TestClock } from "effect/testing"
import { makeMqttClient } from "../src/Client.ts"
import { makeBrokerControl, serveMqtt } from "../src/TestBroker.ts"

const setup = Effect.gen(function* () {
  const network = makeMemoryNetwork()
  const control = makeBrokerControl()
  const server = yield* network.listen("10.0.0.2", 1883)
  yield* serveMqtt(server, control).pipe(Effect.forkScoped)
  const roundTrips: Array<number> = []
  const socket = yield* network.host("10.0.0.1").tcp({ host: "10.0.0.2", port: 1883, openTimeout: "5 seconds" })
  yield* makeMqttClient(socket, {
    clientId: "gateway",
    keepAliveSeconds: 30,
    onRoundTrip: (milliseconds) => Effect.sync(() => roundTrips.push(milliseconds))
  })
  yield* TestClock.adjust("1 second")
  return { network, control, roundTrips }
})

describe("the round trip to the broker", () => {
  it.effect("is timed on every ping, and is the last one in the metric", () =>
    Effect.gen(function* () {
      const { network, roundTrips } = yield* setup
      yield* TestClock.adjust("13 seconds")
      expect(roundTrips).toEqual([])
      network.partition("10.0.0.2", true)
      // The ping goes out at 15 s and arrives 200 ms later.
      yield* TestClock.adjust("1200 millis")
      network.partition("10.0.0.2", false)
      yield* TestClock.adjust("1 millis")
      expect(roundTrips).toHaveLength(1)
      expect(roundTrips[0]).toBeGreaterThanOrEqual(200)
      expect(roundTrips[0]).toBeLessThanOrEqual(1200)
      const metric = yield* Metric.value(Metric.withAttributes(mqttRoundTrip, { test: "round-trip" }))
      expect(metric.value).toBe((roundTrips[0] ?? 0) / 1000)
      yield* TestClock.adjust("15 seconds")
      expect(roundTrips.slice(1)).toEqual([0])
    }).pipe(Effect.scoped, withMetricAttributes({ test: "round-trip" }))
  )

  it.effect("gives up a ping unanswered when the next goes out, and times again after an answer", () =>
    Effect.gen(function* () {
      const { network, roundTrips } = yield* setup
      yield* TestClock.adjust("13 seconds")
      network.partition("10.0.0.2", true)
      // Two pings wait, sent at about 15 and 30 s; both are answered at once at about 32 s.
      yield* TestClock.adjust("18 seconds")
      network.partition("10.0.0.2", false)
      yield* TestClock.adjust("1 millis")
      expect(roundTrips).toEqual([])
      yield* TestClock.adjust("15 seconds")
      expect(roundTrips).toEqual([0])
    }).pipe(Effect.scoped)
  )

  it.effect("does not take the next ping's answer for one the broker skipped", () =>
    Effect.gen(function* () {
      const { control, roundTrips } = yield* setup
      control.answerPings = false
      yield* TestClock.adjust("16 seconds")
      control.answerPings = true
      yield* TestClock.adjust("15 seconds")
      expect(roundTrips).toEqual([])
      yield* TestClock.adjust("15 seconds")
      expect(roundTrips).toEqual([0])
    }).pipe(Effect.scoped)
  )

  it.effect("is not known while the broker answers no ping", () =>
    Effect.gen(function* () {
      const { control, roundTrips } = yield* setup
      control.answerPings = false
      yield* TestClock.adjust("40 seconds")
      expect(roundTrips).toEqual([])
    }).pipe(Effect.scoped)
  )
})
