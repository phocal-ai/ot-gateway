/** `watch`: what it prints, and `watch --seconds` against the in-process test broker over real TCP. */
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it } from "@effect/vitest"
import { parseConfig } from "@ot-gateway/core"
import { makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Effect, Exit, Fiber, Scope } from "effect"
import { TestConsole } from "effect/testing"
import { publishOnce } from "../src/Broker.ts"
import {
  clearHint,
  contractViolation,
  describeViolation,
  formatContractSummary,
  formatMessage,
  formatSummary,
  messageRecord,
  pointArrivals,
  staleReason,
  untilValuesSeconds,
  watch,
  watchFilter,
  watchSummary
} from "../src/Watch.ts"

const configFor = (port: number) =>
  parseConfig(JSON.stringify({ site: "s", building: "b", mqtt: { url: `mqtt://127.0.0.1:${port}` }, devices: [] }))

/** A test broker on `port` (0 for any) for the current scope; its port. */
const startBroker = (port: number) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port })
    yield* serveMqtt(server, makeBrokerControl()).pipe(Effect.forkScoped)
    return server.address._tag === "UnixPathAddress" ? 0 : server.address.port
  })

/** A port on this machine that nothing listens on: one a server had, closed again. */
const closedPort = Effect.scoped(
  Effect.map(NodeSocketServer.make({ host: "127.0.0.1", port: 0 }), (server) =>
    server.address._tag === "UnixPathAddress" ? 0 : server.address.port
  )
)

describe("watch", () => {
  it("subscribes to everything under the site and building", () => {
    expect(watchFilter({ site: "site-1", building: "building-a" })).toBe("v1/site-1/building-a/#")
  })

  it("prints one line per message, marks retained ones and cuts long payloads", () => {
    const at = new Date(2026, 10, 5, 9, 4, 7)
    expect(formatMessage({ topic: "v1/s/b/ventilation-1/temp", payload: '{"value":21.5}', retain: false }, at)).toBe(
      '09:04:07 v1/s/b/ventilation-1/temp {"value":21.5}'
    )
    expect(
      formatMessage({ topic: "v1/s/b/ventilation-1/temp/$meta", payload: '{\n  "unit": "x"\n}', retain: true }, at)
    ).toBe('09:04:07 retained v1/s/b/ventilation-1/temp/$meta { "unit": "x" }')
    const long = formatMessage({ topic: "t", payload: "x".repeat(1000), retain: false }, at)
    expect(long.length).toBeLessThan(320)
    expect(long.endsWith("…")).toBe(true)
  })

  it("marks retained messages of another gateway, or of devices and points the config does not have", () => {
    const config = { id: "main", site: "s", building: "b", devices: [{ id: "meter", points: [{ id: "power" }] }] }
    const retained = (topic: string, payload = "1") => staleReason(config, { topic, payload, retain: true })
    expect(retained("v1/s/b/meter/power")).toBeUndefined()
    expect(retained("v1/s/b/meter/power/$meta", '{"gateway":"main"}')).toBeUndefined()
    expect(retained("v1/s/b/$gateway/main/health")).toBeUndefined()
    expect(retained("v1/s/b/$gateway/old-pi/health")).toBe("from gateway old-pi")
    expect(retained("v1/s/b/meter/power/$meta", '{"gateway":"hall-b"}')).toBe("from gateway hall-b")
    expect(retained("v1/s/b/meter/energy")).toBe("point not in this config")
    expect(retained("v1/s/b/boiler/temp/$meta", "{}")).toBe("device not in this config")
    // Live messages, a clearing one and other buildings are not marked.
    expect(staleReason(config, { topic: "v1/s/b/boiler/temp", payload: "1", retain: false })).toBeUndefined()
    expect(retained("v1/s/b/boiler/temp", "")).toBeUndefined()
    expect(retained("v1/s/other/boiler/temp")).toBeUndefined()
    const at = new Date(2026, 10, 5, 9, 4, 7)
    const old = { topic: "v1/s/b/$gateway/old-pi/health", payload: "offline", retain: true }
    expect(formatMessage(old, at, "from gateway old-pi")).toBe(
      "09:04:07 retained (from gateway old-pi) v1/s/b/$gateway/old-pi/health offline"
    )
    expect(JSON.parse(messageRecord(old, at, "from gateway old-pi"))).toMatchObject({ stale: "from gateway old-pi" })
  })

  it("keeps a payload nested too deep to write again as the text it is", () => {
    const payload = `${"[".repeat(200_000)}${"]".repeat(200_000)}`
    const at = new Date(0)
    expect(JSON.parse(messageRecord({ topic: "t", payload, retain: false }, at))).toMatchObject({ payload })
  })

  it("keeps a publisher's control characters off the terminal: tabs become a space, the rest ?", () => {
    const at = new Date(2026, 10, 5, 9, 4, 7)
    const line = formatMessage(
      { topic: "v1/s/b/\u001b[2Jx/\u009b31m", payload: "a\tb\r\u001b]0;title\u0007c\u009bd", retain: false },
      at
    )
    expect(line).toBe("09:04:07 v1/s/b/?[2Jx/?31m a b ?]0;title?c?d")
    expect(line).not.toMatch(/\p{Cc}/u)
  })
})

/** A meter read every 5 s, one point on change only and one with a heartbeat; a BACnet device asked by COV. */
const buildingFor = (port: number, quarterHour = false) =>
  parseConfig(
    JSON.stringify({
      site: "s",
      building: "b",
      mqtt: { url: `mqtt://127.0.0.1:${port}` },
      devices: [
        {
          id: "meter",
          protocol: "simulator",
          pollIntervalMs: 5000,
          points: [
            { id: "power", name: "Power", waveform: "sine", min: 0, max: 10, periodSeconds: 60 },
            { id: "tripped", name: "Tripped", waveform: "constant", min: 0, max: 0, publish: { mode: "change" } },
            {
              id: "energy",
              name: "Energy",
              waveform: "ramp",
              min: 0,
              max: 10,
              periodSeconds: 60,
              publish: { mode: "change", maxSilenceMs: 60_000 }
            },
            ...(quarterHour
              ? [
                  {
                    id: "demand",
                    name: "Demand",
                    waveform: "sine",
                    min: 0,
                    max: 10,
                    periodSeconds: 60,
                    publish: { mode: "aggregate", intervalMs: 900_000 }
                  }
                ]
              : [])
          ]
        },
        {
          id: "heat-pump-1",
          protocol: "bacnet-ip",
          address: "127.0.0.1",
          deviceInstance: 2001,
          points: [{ id: "flow", name: "Flow", objectType: "analog-input", instance: 1 }]
        }
      ]
    })
  )

/** A value message on `topic`, live unless `retain`. */
const value = (topic: string, retain = false) => ({ topic, payload: '{"value":1}', retain })

describe("watch: which points sent a value", () => {
  it.effect("counts live values of configured points, and tells points that send only on change apart", () =>
    Effect.gen(function* () {
      const config = yield* buildingFor(1883)
      const arrivals = pointArrivals(config, watchFilter(config))
      // The heartbeat goes out with the first read after maxSilenceMs: up to a poll later.
      expect(arrivals.promptDueMs).toBe(65_000)
      expect(untilValuesSeconds(arrivals.promptDueMs)).toBe(95)
      expect(untilValuesSeconds(undefined)).toBe(60)
      // Retained (an older run's), $meta, unknown points and empty payloads are not values.
      expect(arrivals.record(value("v1/s/b/meter/power", true))).toBe(false)
      expect(arrivals.record(value("v1/s/b/meter/power/$meta"))).toBe(false)
      expect(arrivals.record(value("v1/s/b/meter/voltage"))).toBe(false)
      expect(arrivals.record({ topic: "v1/s/b/meter/power", payload: "", retain: false })).toBe(false)
      expect(arrivals.record(value("v1/s/b/meter/power"))).toBe(false)
      expect(arrivals.devices()).toEqual([
        { id: "meter", arrived: ["power"], missing: ["energy"], onChange: ["tripped"], later: [] },
        { id: "heat-pump-1", arrived: [], missing: [], onChange: ["flow"], later: [] }
      ])
      // The last point on a timer: done, though the ones on change only stay quiet.
      expect(arrivals.record(value("v1/s/b/meter/energy"))).toBe(true)
    })
  )

  it.effect("does not wait for a point due only after the watch ends, and never calls it missing", () =>
    Effect.gen(function* () {
      const config = yield* buildingFor(1883, true)
      const every = pointArrivals(config, watchFilter(config))
      // A quarter of an hour and a poll: the watch waits for the once-a-minute points, not for this one.
      expect(every.promptDueMs).toBe(65_000)
      expect(untilValuesSeconds(every.promptDueMs)).toBe(95)
      const arrivals = pointArrivals(config, watchFilter(config), 95_000)
      expect(arrivals.record(value("v1/s/b/meter/power"))).toBe(false)
      expect(arrivals.record(value("v1/s/b/meter/energy"))).toBe(true)
      expect(arrivals.devices()[0]).toEqual({
        id: "meter",
        arrived: ["power", "energy"],
        missing: [],
        onChange: ["tripped"],
        later: ["demand"]
      })
      const summary = watchSummary(arrivals.devices(), 12, 2)
      expect(summary).toMatchObject({ points: 5, arrived: 2, missing: 0, later: 1 })
      expect(formatSummary(summary)).toBe(
        "-- 2 of 5 points sent a value in 12 s (2 messages); on change only, unchanged so far: meter: tripped; heat-pump-1: flow; sent less often than the watch lasted, not due yet: meter: demand"
      )
      // A watch long enough for it (--seconds) waits for it.
      expect(pointArrivals(config, watchFilter(config), 905_000).devices()[0]?.missing).toContain("demand")
    })
  )

  it.effect("with only points that send on change, waits for the first value of any", () =>
    Effect.gen(function* () {
      const config = yield* buildingFor(1883)
      const arrivals = pointArrivals(config, "v1/s/b/heat-pump-1/#")
      expect(arrivals.promptDueMs).toBeUndefined()
      expect(arrivals.record({ topic: "v1/s/b/heat-pump-1/flow", payload: "21", retain: false })).toBe(true)
      expect(pointArrivals(config, "other/#").expects).toBe(false)
    })
  )

  it("sums it up in one line", () => {
    expect(
      formatSummary({
        event: "summary",
        seconds: 10,
        messages: 20,
        points: 4,
        arrived: 1,
        missing: 1,
        later: 0,
        devices: [
          { id: "meter", arrived: ["power"], missing: ["energy"], onChange: ["tripped"], later: [] },
          { id: "heat-pump-1", arrived: [], missing: [], onChange: ["flow"], later: [] }
        ]
      })
    ).toBe(
      "-- 1 of 4 points sent a value in 10 s (20 messages); none from meter: energy; on change only, unchanged so far: meter: tripped; heat-pump-1: flow"
    )
  })
})

describe("watch --until-values", () => {
  it.live("stops once every point on a timer sent a value, and ends with the summary", () =>
    Effect.gen(function* () {
      const port = yield* startBroker(0)
      const config = yield* buildingFor(port)
      const watching = yield* watch(config, { untilValues: true, json: true }).pipe(Effect.forkChild)
      yield* Effect.sleep("300 millis")
      yield* publishOnce(config, "v1/s/b/meter/power", "1", { retain: false, qos: 1 })
      yield* publishOnce(config, "v1/s/b/meter/energy", "2", { retain: false, qos: 1 })
      yield* Fiber.join(watching)
      const last = (yield* TestConsole.logLines).map(String).findLast((line) => line.startsWith("{"))
      expect(JSON.parse(String(last))).toMatchObject({ event: "summary", points: 4, arrived: 2, missing: 0 })
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.live("fails naming the points that sent nothing in time", () =>
    Effect.gen(function* () {
      const port = yield* startBroker(0)
      const config = yield* buildingFor(port)
      const watching = yield* watch(config, { untilValues: true, seconds: 1 }).pipe(Effect.flip, Effect.forkChild)
      yield* Effect.sleep("300 millis")
      yield* publishOnce(config, "v1/s/b/meter/power", "1", { retain: false, qos: 1 })
      expect(yield* Fiber.join(watching)).toMatchObject({
        _tag: "WatchError",
        code: "values-missing",
        message: "1 of 4 points sent no value within 1 s",
        missing: ["meter/energy"]
      })
      // Only points that send on change, and none did: nothing shows the gateway works.
      const quiet = yield* Effect.flip(watch(config, { untilValues: true, topic: "v1/s/b/heat-pump-1/#", seconds: 1 }))
      expect(quiet).toMatchObject({ code: "values-missing", message: "no point sent a value within 1 s" })
      expect(quiet).toMatchObject({ missing: ["heat-pump-1/flow"] })
      const failed = yield* Effect.flip(watch(config, { untilValues: true, topic: "other/#", seconds: 1 }))
      expect(failed).toMatchObject({ code: "nothing-to-wait-for" })
      // Only a 15-minute value under the filter, and a watch far shorter: nothing failed, and nothing is shown.
      const slow = yield* buildingFor(port, true)
      const notDue = yield* Effect.flip(watch(slow, { untilValues: true, topic: "v1/s/b/meter/demand", seconds: 1 }))
      expect(notDue).toMatchObject({
        code: "values-not-due",
        message: "no point's value was due within 1 s: 1 point sent less often than the watch lasted"
      })
      expect(notDue).not.toHaveProperty("missing")
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )
})

describe("watch --seconds", () => {
  it.live("fails when it cannot reach the broker, instead of watching nothing", () =>
    Effect.gen(function* () {
      const config = yield* configFor(yield* closedPort)
      const error = yield* Effect.flip(watch(config, { seconds: 1 }))
      expect(error._tag).toBe("BrokerCommandError")
      expect(error.message).toMatch(/^could not connect to mqtt:\/\/127\.0\.0\.1:\d+/)
      expect(error).toMatchObject({ code: "broker-unreachable" })
    }).pipe(Effect.provide(TestConsole.layer))
  )

  it.live("prints what the broker sends for the seconds asked, then stops", () =>
    Effect.gen(function* () {
      const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
      yield* serveMqtt(server, makeBrokerControl()).pipe(Effect.forkScoped)
      const config = yield* configFor(server.address._tag === "UnixPathAddress" ? 0 : server.address.port)
      yield* publishOnce(config, "v1/s/b/meter/power", "42", { retain: true, qos: 1 })
      yield* watch(config, { seconds: 1 })
      // The client's own log lines reach the test console too: only the message lines count.
      const lines = (yield* TestConsole.logLines).map(String).filter((line) => line.includes("v1/s/b/"))
      // The config has no devices, so the broker keeps it for something else; how to clear it is said once.
      expect(lines).toEqual([
        expect.stringMatching(/^\d\d:\d\d:\d\d retained \(device not in this config\) v1\/s\/b\/meter\/power 42$/)
      ])
      expect((yield* TestConsole.errorLines).map(String).filter((line) => line === clearHint)).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.live("says when it loses the broker, and fails when the broker is still gone at the end", () =>
    Effect.gen(function* () {
      const brokerScope = yield* Scope.make()
      const port = yield* startBroker(0).pipe(Scope.provide(brokerScope))
      const config = yield* configFor(port)
      const watching = yield* watch(config, { seconds: 2, json: true }).pipe(Effect.flip, Effect.forkChild)
      yield* Effect.sleep("500 millis")
      yield* Scope.close(brokerScope, Exit.void)
      const error = yield* Fiber.join(watching)
      expect(error.message).toMatch(/^lost mqtt:\/\/127\.0\.0\.1:\d+ at \d\d:\d\d:\d\d and it did not come back: /)
      // The client's own log lines reach the test console too: only the JSON lines are the watch's.
      const records = (yield* TestConsole.logLines)
        .map(String)
        .filter((line) => line.startsWith("{"))
        .map((line): unknown => JSON.parse(line))
      expect(records).toEqual([
        { at: expect.any(String), atLocal: expect.any(String), event: "broker-disconnected", error: expect.any(String) }
      ])
    }).pipe(Effect.provide(TestConsole.layer))
  )

  it.live("says when the broker is back, and ends well when it came back in time", () =>
    Effect.gen(function* () {
      const brokerScope = yield* Scope.make()
      const port = yield* startBroker(0).pipe(Scope.provide(brokerScope))
      const config = yield* configFor(port)
      const watching = yield* watch(config, { seconds: 4 }).pipe(Effect.forkChild)
      yield* Effect.sleep("500 millis")
      yield* Scope.close(brokerScope, Exit.void)
      yield* Effect.sleep("200 millis")
      yield* startBroker(port)
      yield* Fiber.join(watching)
      const lines = (yield* TestConsole.logLines).map(String).filter((line) => line.includes(" -- "))
      expect(lines).toEqual([
        expect.stringMatching(/^\d\d:\d\d:\d\d -- lost the broker: .*; reconnecting$/),
        expect.stringMatching(/^\d\d:\d\d:\d\d -- broker back after \d+ s$/)
      ])
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )
})

describe("watch --check", () => {
  const site = { site: "s", building: "b" }
  const verdict = (payload: string, topic = "v1/s/b/meter/power") => contractViolation(site, { topic, payload })

  it("passes what the contract allows, and says which message and what is wrong otherwise", () => {
    expect(verdict('{"value":21.5,"unit":"unit:DEG_C","ts":1764075600000}')).toBe("ok")
    expect(verdict('{"value":21.5,"ts":1.5}')).toMatchObject({ message: "value", issues: [{ path: "ts" }] })
    // Strict, as the gateway's own tests: a field the contract does not have is off it too.
    expect(verdict('{"value":1,"ts":1,"extra":2}')).toMatchObject({ message: "value" })
    expect(verdict("not json")).toMatchObject({ message: "value", issues: [expect.objectContaining({})] })
    expect(contractViolation(site, { topic: "v1/s/b/meter/power/$set", payload: '{"value":1,"x":1}' })).toMatchObject({
      message: "command"
    })
  })

  it("lets an empty message clear a retained topic, and leaves topics outside the contract alone", () => {
    expect(verdict("", "v1/s/b/meter/power/$meta")).toBe("ok")
    expect(verdict("", "v1/s/b/$gateway/main/health")).toBe("ok")
    expect(verdict("", "v1/s/b/meter/power")).toMatchObject({ message: "value" })
    expect(verdict("x", "v1/s/b/$gateway/main/check/1")).toBeUndefined()
    expect(verdict("x", "other/b/meter/power")).toBeUndefined()
    expect(verdict("x", "v1/s/b/meter")).toBeUndefined()
  })

  it("names the message and every mistake on one line, and in the JSON line", () => {
    const violation = { message: "value" as const, issues: [{ path: "ts", message: "Expected an integer" }] }
    expect(describeViolation(violation)).toBe("off contract (value): ts: Expected an integer")
    const at = new Date(2026, 10, 5, 9, 4, 7)
    const record = messageRecord(
      { topic: "v1/s/b/m/p", payload: '{"ts":1.5}', retain: false },
      at,
      undefined,
      violation
    )
    expect(JSON.parse(record)).toMatchObject({ topic: "v1/s/b/m/p", contract: violation, payload: { ts: 1.5 } })
    expect(formatContractSummary({ event: "contract", version: "2.1", checked: 3, off: 0 })).toBe(
      "-- 3 messages checked against the MQTT contract 2.1: all on it"
    )
  })

  // Retained, so the broker hands them to the watch when it subscribes, however long that takes.
  it.live("prints only the messages off the contract, sums up, and fails when there was one", () =>
    Effect.gen(function* () {
      const port = yield* startBroker(0)
      const config = yield* configFor(port)
      const retained = { retain: true, qos: 1 } as const
      yield* publishOnce(config, "v1/s/b/meter/power", '{"value":1,"ts":1764075600000}', retained)
      yield* publishOnce(config, "v1/s/b/meter/energy", '{"value":null,"ts":1764075600000}', retained)
      yield* publishOnce(config, "v1/s/b/$gateway/main/check/1", "anything", retained)
      const error = yield* Effect.flip(watch(config, { seconds: 1, json: true, check: true }))
      expect(error).toMatchObject({ _tag: "WatchError", code: "off-contract" })
      expect(error.message).toBe("1 of 2 messages under v1/s/b were off the MQTT contract 2.2")
      const records = (yield* TestConsole.logLines)
        .map(String)
        .filter((line) => line.startsWith("{"))
        .map((line): unknown => JSON.parse(line))
      expect(records).toEqual([
        expect.objectContaining({
          topic: "v1/s/b/meter/energy",
          contract: expect.objectContaining({ message: "value" })
        }),
        { event: "contract", version: "2.2", checked: 2, off: 1 }
      ])
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.live("ends well when every message was on the contract, and fails when there was none to check", () =>
    Effect.gen(function* () {
      const port = yield* startBroker(0)
      const config = yield* configFor(port)
      const nothing = yield* Effect.flip(watch(config, { seconds: 1, check: true }))
      expect(nothing).toMatchObject({ _tag: "WatchError", code: "nothing-checked" })
      const offline = '{"status":"offline","reason":"shutdown"}'
      yield* publishOnce(config, "v1/s/b/$gateway/main/health", offline, { retain: true, qos: 1 })
      yield* watch(config, { seconds: 1, check: true })
      const lines = (yield* TestConsole.logLines)
        .map(String)
        .filter((line) => line.includes("v1/s/b/") || line.startsWith("--"))
      expect(lines).toEqual([
        "-- 0 messages checked against the MQTT contract 2.2: all on it",
        "-- 1 message checked against the MQTT contract 2.2: all on it"
      ])
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )

  it.live("with --until-values, puts the summary of the points first and keeps missing values as the code", () =>
    Effect.gen(function* () {
      const port = yield* startBroker(0)
      const config = yield* buildingFor(port)
      yield* publishOnce(config, "v1/s/b/meter/power", '{"value":1,"ts":0.5}', { retain: true, qos: 1 })
      const error = yield* Effect.flip(watch(config, { seconds: 1, json: true, check: true, untilValues: true }))
      expect(error).toMatchObject({ code: "values-missing" })
      expect(error.message).toMatch(/; and 1 of 1 message under v1\/s\/b were off the MQTT contract 2\.2$/)
      const events = (yield* TestConsole.logLines)
        .map(String)
        .filter((line) => line.startsWith('{"event"'))
        .map((line): unknown => JSON.parse(line))
      expect(events).toEqual([
        expect.objectContaining({ event: "summary" }),
        { event: "contract", version: "2.2", checked: 1, off: 1 }
      ])
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer))
  )
})
