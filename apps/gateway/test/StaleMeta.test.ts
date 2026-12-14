/**
 * Retained metadata of removed points: the gateway clears what it published itself for its own devices only, and
 * leaves the metadata of points it still has, of devices it does not have and of other gateways alone. A broker
 * whose rules allow only the gateway's prefix refuses nothing it asks for.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { makeRegisterBank, makeSimulatorControl, serveModbus } from "@ot-gateway/modbus"
import { makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Effect, Fiber, Logger } from "effect"
import { TestClock } from "effect/testing"
import { runGateway } from "../src/Gateway.ts"
import { metaSubscriptions, staleMeta, staleMetaTopic } from "../src/StaleMeta.ts"

const config = {
  id: "main",
  site: "s",
  building: "b",
  devices: [{ id: "meter", points: [{ id: "power" }] }]
} as const

const retained = (topic: string, payload = '{"name":"x","gateway":"main"}') => ({ topic, payload, retain: true })

describe("staleMetaTopic", () => {
  it("names the retained metadata of a point the device no longer has", () => {
    expect(staleMetaTopic(config, retained("v1/s/b/meter/energy/$meta"))).toBe("v1/s/b/meter/energy/$meta")
  })

  it("leaves points the config has, other devices, other buildings and live or empty messages alone", () => {
    expect(staleMetaTopic(config, retained("v1/s/b/meter/power/$meta"))).toBeUndefined()
    expect(staleMetaTopic(config, retained("v1/s/b/other-gateways-device/x/$meta"))).toBeUndefined()
    expect(staleMetaTopic(config, retained("v1/s/other/meter/energy/$meta"))).toBeUndefined()
    expect(staleMetaTopic(config, retained("v1/s/b/meter/energy"))).toBeUndefined()
    expect(staleMetaTopic(config, { topic: "v1/s/b/meter/energy/$meta", payload: "{}", retain: false })).toBeUndefined()
    expect(staleMetaTopic(config, retained("v1/s/b/meter/energy/$meta", ""))).toBeUndefined()
  })

  it("leaves metadata another gateway published, or that names no gateway, alone", () => {
    const topic = "v1/s/b/meter/energy/$meta"
    expect(staleMetaTopic(config, retained(topic, '{"name":"x","gateway":"roof"}'))).toBeUndefined()
    expect(staleMetaTopic(config, retained(topic, '{"name":"x"}'))).toBeUndefined()
    expect(staleMetaTopic(config, retained(topic, "not json"))).toBeUndefined()
    expect(staleMeta(config, retained(topic, '{"name":"x","gateway":"roof"}'))).toEqual({
      _tag: "skip",
      topic,
      owner: "roof"
    })
    expect(staleMeta(config, retained(topic, '{"name":"x"}'))).toEqual({ _tag: "skip", topic, owner: undefined })
  })

  it("subscribes to the metadata of the config's devices only", () => {
    expect(metaSubscriptions(config)).toEqual([{ filter: "v1/s/b/meter/+/$meta", qos: 0 }])
  })

  it("clears this gateway's own health and $meta under a former prefix, and nobody else's", () => {
    const moved = { ...config, formerPrefixes: ["old/s/b", "v1/s/b"] }
    expect(metaSubscriptions(moved)).toEqual([
      { filter: "v1/s/b/meter/+/$meta", qos: 0 },
      { filter: "old/s/b/meter/+/$meta", qos: 0 },
      { filter: "old/s/b/$gateway/main/health", qos: 0 }
    ])
    // Under a former prefix every point of its own is stale, also one the config still has.
    expect(staleMetaTopic(moved, retained("old/s/b/meter/power/$meta"))).toBe("old/s/b/meter/power/$meta")
    expect(staleMetaTopic(moved, retained("old/s/b/$gateway/main/health", '{"status":"offline"}'))).toBe(
      "old/s/b/$gateway/main/health"
    )
    expect(staleMetaTopic(moved, retained("old/s/b/$gateway/roof/health", '{"status":"online"}'))).toBeUndefined()
    expect(
      staleMetaTopic(moved, retained("old/s/b/meter/power/$meta", '{"name":"x","gateway":"roof"}'))
    ).toBeUndefined()
    expect(staleMetaTopic(moved, retained("old/s/b/other/power/$meta"))).toBeUndefined()
    // The current prefix keeps its rules.
    expect(staleMetaTopic(moved, retained("v1/s/b/meter/power/$meta"))).toBeUndefined()
  })
})

describe("the gateway and retained metadata", () => {
  it.effect("clears a removed point's metadata on connecting, and nothing else", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const control = makeBrokerControl()
      const seed = (topic: string, gateway = "main") =>
        control.retainedMessages.set(topic, {
          clientId: "before",
          topic,
          payload: JSON.stringify({ name: "x", gateway }),
          qos: 0,
          retain: true
        })
      seed("v1/s/b/meter/old-name/$meta")
      seed("v1/s/b/meter/power/$meta")
      seed("v1/s/b/other/x/$meta")
      // Another gateway in the building with a device of the same id: its point is not this gateway's to clear.
      seed("v1/s/b/meter/roof-point/$meta", "roof")
      const server = yield* network.listen("10.0.0.2", 1883)
      yield* serveMqtt(server, control).pipe(Effect.forkScoped)
      const gateway = yield* parseConfig(
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://10.0.0.2:1883" },
          devices: [
            {
              protocol: "simulator",
              id: "meter",
              points: [{ id: "power", name: "Power", waveform: "sine", min: 0, max: 10, periodSeconds: 60 }]
            }
          ]
        })
      )
      const running = yield* runGateway(gateway, { network: network.host("10.0.0.1") }).pipe(Effect.forkScoped)
      for (let step = 0; step < 20; step++) {
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
        yield* TestClock.adjust("500 millis")
      }
      expect([...control.retainedMessages.keys()].filter((topic) => topic.endsWith("/$meta")).toSorted()).toEqual([
        "v1/s/b/meter/power/$meta",
        "v1/s/b/meter/roof-point/$meta",
        "v1/s/b/other/x/$meta"
      ])
      // The gateway's own metadata names it.
      expect(control.retainedMessages.get("v1/s/b/meter/power/$meta")?.payload).toContain('"gateway":"main"')
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("connects cleanly to a broker whose rules allow only its own prefix", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const control = makeBrokerControl()
      control.allowedTopics = ["v1/s/b/#"]
      const server = yield* network.listen("10.0.0.2", 1883)
      yield* serveMqtt(server, control).pipe(Effect.forkScoped)
      const bank = makeRegisterBank()
      bank.holding.set(100, 0x41a0)
      bank.holding.set(101, 0)
      yield* serveModbus(yield* network.listen("10.0.0.5", 502), bank, makeSimulatorControl()).pipe(Effect.forkScoped)
      const gateway = yield* parseConfig(
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://10.0.0.2:1883" },
          devices: [
            {
              protocol: "simulator",
              id: "meter",
              points: [{ id: "power", name: "Power", waveform: "sine", min: 0, max: 10, periodSeconds: 60 }]
            },
            // A point that takes commands, so the gateway subscribes to its $set topic as well.
            {
              protocol: "modbus-tcp",
              id: "boiler",
              host: "10.0.0.5",
              points: [
                {
                  id: "setpoint",
                  name: "Setpoint",
                  table: "holding",
                  address: 100,
                  dataType: "float32",
                  writable: true,
                  limits: { min: 10, max: 30 }
                }
              ]
            }
          ]
        })
      )
      const errors: Array<string> = []
      const logger = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Error" || logLevel === "Fatal" || logLevel === "Warn") {
            errors.push((Array.isArray(message) ? message : [message]).join(" "))
          }
        })
      ])
      const running = yield* runGateway(gateway, { network: network.host("10.0.0.1") }).pipe(
        Effect.provide(logger),
        Effect.forkScoped
      )
      for (let step = 0; step < 20; step++) {
        for (let tick = 0; tick < 50; tick++) yield* Effect.yieldNow
        yield* TestClock.adjust("500 millis")
      }
      // Values, $meta and health arrived, and nothing the gateway sent or asked for was refused or logged as a problem.
      const topics = new Set(control.messages.map((message) => message.topic))
      expect(topics).toContain("v1/s/b/meter/power")
      expect(topics).toContain("v1/s/b/meter/power/$meta")
      expect(topics).toContain("v1/s/b/boiler/setpoint")
      expect(topics).toContain("v1/s/b/$gateway/main/health")
      const filters = [...control.subscribers].flatMap((subscriber) =>
        subscriber.subscriptions.map((sub) => sub.filter)
      )
      expect(filters).toContain("v1/s/b/+/+/$set")
      expect(control.denied).toEqual([])
      expect(errors).toEqual([])
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
