/** `gateways`: the gateways a broker knows, from their retained health and `$meta`, against the in-process broker. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it } from "@effect/vitest"
import { parseConfig } from "@ot-gateway/core"
import { makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Effect } from "effect"
import { publishOnce } from "../src/Broker.ts"
import {
  forgetGateway,
  formatForgotten,
  brokerPasswordHeld,
  brokerSettings,
  fleetBroker,
  formatGatewayList,
  formatGatewayPoints,
  formatGatewayStatus,
  gatewayOf,
  gatewayPoints,
  gatewayStatus,
  healthFilters,
  listGateways,
  parseGatewayRef,
  pickGateway,
  pointsOf,
  statusFailure
} from "../src/Fleet.ts"

const now = Date.UTC(2026, 10, 27, 9, 0, 0)

const online = (devices: Record<string, unknown>, prefix = "s/b") =>
  JSON.stringify({ status: "online", contract: "2.0", prefix, since: now - 3_600_000, ts: now - 20_000, devices })

const healthOf = (name: string, payload: string) => ({
  topic: name.replace(/\/([^/]+)$/, "/$gateway/$1/health"),
  payload
})

const meta = (fields: Record<string, unknown>) =>
  JSON.stringify({
    name: "Room temperature",
    unit: "unit:DEG_C",
    writable: false,
    publish: { mode: "sample" },
    ...fields
  })

describe("gatewayOf", () => {
  it("reads an online gateway, its devices sorted by id", () => {
    const gateway = gatewayOf(
      healthOf("s/b/main", online({ meter: { status: "ok", lastSuccess: now }, ahu: { status: "starting" } }))
    )
    expect(gateway).toMatchObject({ name: "s/b/main", prefix: "s/b", id: "main", status: "online" })
    expect(gateway?.devices.map((device) => device.id)).toEqual(["ahu", "meter"])
  })

  it("reads a gateway under any prefix, and online health that names no prefix as unreadable", () => {
    const v2 = online({}, "acme/ot/plant-3")
    expect(gatewayOf(healthOf("acme/ot/plant-3/main", v2))).toMatchObject({
      name: "acme/ot/plant-3/main",
      prefix: "acme/ot/plant-3",
      status: "online"
    })
    expect(gatewayOf(healthOf("v1/s/b/main", online({}, "v1/s/b")))).toMatchObject({
      prefix: "v1/s/b",
      status: "online"
    })
    const noPrefix = JSON.stringify({ status: "online", contract: "1.0", since: now, ts: now, devices: {} })
    expect(gatewayOf(healthOf("s/b/main", noPrefix))?.status).toBe("unreadable")
    expect(gatewayOf({ topic: "$gateway/main/health", payload: v2 })).toBeUndefined()
    expect(gatewayOf({ topic: "a/$x/$gateway/main/health", payload: v2 })).toBeUndefined()
    // A prefix level the config takes (a joiner in a word) is still a gateway; printing cleans its name.
    expect(gatewayOf({ topic: "v1/\u062e\u0627\u200c\u0646\u0647/b/$gateway/main/health", payload: v2 })?.prefix).toBe(
      "v1/\u062e\u0627\u200c\u0646\u0647/b"
    )
  })

  it("reads an offline gateway with its reason, and an unreadable one as such", () => {
    expect(
      gatewayOf(healthOf("s/b/old", JSON.stringify({ status: "offline", reason: "connection-lost" })))
    ).toMatchObject({ status: "offline", reason: "connection-lost" })
    expect(gatewayOf(healthOf("s/b/odd", "not json"))?.status).toBe("unreadable")
  })

  it("passes over other topics and cleared health", () => {
    expect(gatewayOf({ topic: "s/b/meter/power", payload: "{}" })).toBeUndefined()
    expect(gatewayOf(healthOf("s/b/main", ""))).toBeUndefined()
  })
})

describe("gateway names", () => {
  it("takes prefix/id or an id alone, and refuses anything else", () =>
    Effect.gen(function* () {
      expect(yield* parseGatewayRef("v1/s/b/main")).toEqual({ prefix: "v1/s/b", id: "main" })
      expect(yield* parseGatewayRef("acme/main")).toEqual({ prefix: "acme", id: "main" })
      expect(yield* parseGatewayRef("main")).toEqual({ id: "main" })
      expect((yield* Effect.flip(parseGatewayRef("s/+/main"))).code).toBe("gateway-not-found")
      expect((yield* Effect.flip(parseGatewayRef("s//main"))).code).toBe("gateway-not-found")
      expect((yield* Effect.flip(parseGatewayRef("+"))).code).toBe("gateway-not-found")
      expect(healthFilters({ prefix: "v1/s/b", id: "main" })).toEqual(["v1/s/b/$gateway/main/health"])
      const anywhere = healthFilters({ id: "main" })
      expect(anywhere).toHaveLength(8)
      expect(anywhere[0]).toBe("+/$gateway/main/health")
      expect(anywhere[2]).toBe("+/+/+/$gateway/main/health")
    }).pipe(Effect.runSync))

  it("says when an id alone names two gateways", () =>
    Effect.gen(function* () {
      const gateways = [
        gatewayOf(healthOf("s/a/main", online({}, "s/a"))),
        gatewayOf(healthOf("s/b/main", online({})))
      ].flatMap((gateway) => (gateway === undefined ? [] : [gateway]))
      const error = yield* Effect.flip(pickGateway(gateways, { id: "main" }, "main"))
      expect(error.code).toBe("gateway-ambiguous")
      expect(error.message).toContain("s/a/main, s/b/main")
      const odd = gateways.map((gateway) => ({ ...gateway, name: "a;id\u001b[2J/main" }))
      const hint = (yield* Effect.flip(pickGateway(odd, { id: "main" }, "main"))).hint
      expect(hint).toContain("gateways status 'a;id?[2J/main'")
      expect((yield* pickGateway(gateways, { prefix: "s/b", id: "main" }, "s/b/main")).name).toBe("s/b/main")
    }).pipe(Effect.runSync))
})

describe("pointsOf", () => {
  const gateway = gatewayOf(healthOf("s/b/main", online({ room: { status: "ok" } })))
  it("keeps the points that name the gateway, and its devices' points that name none", () => {
    if (gateway === undefined) throw new Error("no gateway")
    const points = pointsOf(gateway, [
      { topic: "s/b/room/temp/$meta", payload: meta({ gateway: "main" }) },
      { topic: "s/b/room/setpoint/$meta", payload: meta({ name: "Setpoint", writable: true }) },
      { topic: "s/b/other/temp/$meta", payload: meta({ gateway: "second" }) },
      { topic: "s/b/other/flow/$meta", payload: meta({}) },
      { topic: "x/b/room/temp/$meta", payload: meta({ gateway: "main" }) }
    ])
    expect(points.map((point) => point.topic)).toEqual(["s/b/room/setpoint", "s/b/room/temp"])
    expect(points[0]).toMatchObject({ device: "room", point: "setpoint", name: "Setpoint", writable: true })
  })
})

describe("text", () => {
  it("lists gateways one per line, and says what to check when there are none", () => {
    const gateways = [
      gatewayOf(
        healthOf("s/b/main", online({ meter: { status: "ok" }, ahu: { status: "failing", reason: "timeout" } }))
      ),
      gatewayOf(healthOf("s/b/old", JSON.stringify({ status: "offline", reason: "shutdown" })))
    ].flatMap((gateway) => (gateway === undefined ? [] : [gateway]))
    const text = formatGatewayList({ broker: "mqtt://broker:1883", gateways }, now)
    expect(text).toContain("2 gateways on mqtt://broker:1883")
    expect(text).toContain("s/b/main  online      2 devices: 1 ok, 1 failing")
    expect(text).toContain("heartbeat 20 s ago")
    expect(text).toContain("s/b/old   offline     shutdown")
    expect(formatGatewayList({ broker: "mqtt://broker:1883", gateways: [] }, now)).toContain("no gateway keeps")
  })

  it("prints a gateway's devices with why one fails, and fails the status for it", () => {
    const gateway = gatewayOf(
      healthOf(
        "s/b/main",
        online({ ahu: { status: "failing", reason: "timeout", failingSince: now - 60_000 }, meter: { status: "ok" } })
      )
    )
    if (gateway === undefined) throw new Error("no gateway")
    const text = formatGatewayStatus(gateway, now)
    expect(text).toMatch(/ahu\s+failing since .* \(timeout\)/)
    expect(statusFailure(gateway)?.code).toBe("gateway-unhealthy")
    const offline = gatewayOf(healthOf("s/b/main", JSON.stringify({ status: "offline", reason: "shutdown" })))
    expect(offline === undefined ? undefined : statusFailure(offline)?.code).toBe("gateway-offline")
    // A device id is a key the broker sent: printed with ? for an escape.
    const odd = gatewayOf(healthOf("s/b/main", online({ "x\u001b[2Jy": { status: "failing", reason: "timeout" } })))
    expect(odd === undefined ? undefined : statusFailure(odd)?.message).toBe("s/b/main: 1 device failing: x?[2Jy")
  })

  it("prints points with unit and writable", () => {
    const text = formatGatewayPoints({
      gateway: "s/b/main",
      status: "online",
      points: [
        {
          device: "room",
          point: "setpoint",
          topic: "s/b/room/setpoint",
          name: "Setpoint",
          unit: "unit:DEG_C",
          writable: true
        }
      ]
    })
    expect(text).toContain("room/setpoint  Setpoint  [unit:DEG_C]  writable")
  })
})

/** No variable came from an env file. */
const none = () => undefined
/** Only the URL came from an env file. */
const urlFromFile = (name: string) => (name === "OT_GATEWAY_BROKER_URL" ? "/gw/ot-gateway.env" : undefined)

describe("brokerPasswordHeld", () => {
  it("lets the password go only to the broker OT_GATEWAY_BROKER_URL names: same scheme, host and port", () => {
    const env = { OT_GATEWAY_BROKER_URL: "mqtts://Broker.example:8883", OT_GATEWAY_BROKER_PASSWORD: "pw" }
    expect(brokerPasswordHeld("mqtts://broker.example", env, none)).toBeUndefined()
    expect(brokerPasswordHeld("mqtts://broker.example:8883", env, none)).toBeUndefined()
    for (const other of ["mqtts://evil.example:8883", "mqtts://broker.example:9883", "mqtt://broker.example:8883"]) {
      expect(brokerPasswordHeld(other, env, none)).toMatchObject({
        code: "broker-password-held",
        message: expect.stringContaining("kept for mqtts://broker.example:8883")
      })
    }
    expect(brokerPasswordHeld("mqtt://broker:1883", { OT_GATEWAY_BROKER_PASSWORD: "pw" }, none)).toMatchObject({
      code: "broker-password-held",
      message: expect.stringContaining("OT_GATEWAY_BROKER_URL is not set")
    })
  })

  it("asks for the password first, and neither takes nor prints a URL with a login in it", () => {
    expect(
      brokerPasswordHeld("mqtt://broker:1883", { OT_GATEWAY_BROKER_URL: "mqtt://broker:1883" }, none)
    ).toMatchObject({
      code: "broker-password-held",
      message: expect.stringContaining("OT_GATEWAY_BROKER_PASSWORD is not set")
    })
    const env = { OT_GATEWAY_BROKER_URL: "mqtts://viewer:hunter2@broker:8883", OT_GATEWAY_BROKER_PASSWORD: "pw" }
    const held = brokerPasswordHeld("mqtts://broker:8883", env, none)
    expect(held?.code).toBe("broker-password-held")
    expect(JSON.stringify(held)).not.toContain("hunter2")
    const other = { OT_GATEWAY_BROKER_URL: "mqtts://broker:8883", OT_GATEWAY_BROKER_PASSWORD: "pw" }
    expect(brokerPasswordHeld("mqtts://evil:8883", other, none)?.message).toContain("kept for mqtts://broker:8883")
  })

  it("takes a URL from an env file only when the password came from the same file", () => {
    const env = { OT_GATEWAY_BROKER_URL: "mqtt://broker:1883", OT_GATEWAY_BROKER_PASSWORD: "pw" }
    expect(brokerPasswordHeld("mqtt://broker:1883", env, urlFromFile)?.code).toBe("broker-password-held")
    expect(brokerPasswordHeld("mqtt://broker:1883", env, () => "/gw/ot-gateway.env")).toBeUndefined()
  })
})

describe("brokerSettings", () => {
  it("checks the URL as a config's, and reads the password from OT_GATEWAY_BROKER_PASSWORD with a login", () =>
    Effect.gen(function* () {
      expect(yield* brokerSettings("mqtt://broker:1883", undefined)).toEqual({
        url: "mqtt://broker:1883",
        version: "auto"
      })
      expect(yield* brokerSettings("mqtt://broker:1883", "viewer")).toMatchObject({
        username: "viewer",
        passwordEnv: "OT_GATEWAY_BROKER_PASSWORD"
      })
      expect((yield* Effect.flip(brokerSettings("http://broker", undefined))).code).toBe("no-broker")
      expect((yield* Effect.flip(brokerSettings("mqtt://user:pw@broker", undefined))).code).toBe("no-broker")
    }).pipe(Effect.runPromise))
})

/** A test broker for the current scope; its port. */
const startBroker = Effect.gen(function* () {
  const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
  yield* serveMqtt(server, makeBrokerControl()).pipe(Effect.forkScoped)
  return server.address._tag === "UnixPathAddress" ? 0 : server.address.port
})

describe("against a broker", () => {
  it.live("lists the gateways, one's status and its points from what the broker keeps", () =>
    Effect.gen(function* () {
      const port = yield* startBroker
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: `mqtt://127.0.0.1:${port}` }, devices: [] })
      )
      const retained = { retain: true, qos: 1 } as const
      yield* publishOnce(
        config,
        "s/b/$gateway/main/health",
        online({ room: { status: "ok", lastSuccess: now } }),
        retained
      )
      yield* publishOnce(
        config,
        "s/b/$gateway/old/health",
        JSON.stringify({ status: "offline", reason: "shutdown" }),
        retained
      )
      yield* publishOnce(config, "s/b/room/temp/$meta", meta({ gateway: "main" }), retained)
      yield* publishOnce(config, "s/b/room/temp", JSON.stringify({ value: 21, ts: now }), { retain: false, qos: 1 })

      const list = yield* listGateways(config.mqtt, "500 millis")
      expect(list.gateways.map((gateway) => [gateway.name, gateway.status])).toEqual([
        ["s/b/main", "online"],
        ["s/b/old", "offline"]
      ])

      const status = yield* gatewayStatus(config.mqtt, "main", "500 millis")
      expect(status.ok).toBe(true)
      expect(status.gateway.devices).toEqual([{ id: "room", status: "ok", lastSuccess: now }])

      const points = yield* gatewayPoints(config.mqtt, "s/b/main", "500 millis")
      expect(points.points.map((point) => point.topic)).toEqual(["s/b/room/temp"])

      const missing = yield* Effect.flip(gatewayStatus(config.mqtt, "nope", "300 millis"))
      expect(missing._tag === "FleetError" ? missing.code : missing._tag).toBe("gateway-not-found")
    }).pipe(Effect.scoped)
  )
  it.live("forgets a gateway that is gone, with its points' $meta, and refuses one that is online", () =>
    Effect.gen(function* () {
      const port = yield* startBroker
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: `mqtt://127.0.0.1:${port}` }, devices: [] })
      )
      const retained = { retain: true, qos: 1 } as const
      const wait = "200 millis"
      yield* publishOnce(
        config,
        "s/b/$gateway/main/health",
        online({ room: { status: "ok", lastSuccess: now } }),
        retained
      )
      yield* publishOnce(
        config,
        "s/b/$gateway/old/health",
        JSON.stringify({ status: "offline", reason: "shutdown" }),
        retained
      )
      yield* publishOnce(config, "s/b/room/temp/$meta", meta({ gateway: "main" }), retained)
      yield* publishOnce(config, "s/b/attic/temp/$meta", meta({ gateway: "old" }), retained)
      // Health this CLI cannot read may be a running gateway's on a newer release, and $meta that names no gateway
      // may be anyone's: neither is cleared.
      yield* publishOnce(config, "s/b/$gateway/newer/health", '{"status":"soon"}', retained)
      yield* publishOnce(config, "s/b/cellar/temp/$meta", meta({}), retained)
      const unreadable = yield* Effect.flip(forgetGateway(config.mqtt, "newer", wait, { dryRun: false }))
      expect(unreadable._tag === "FleetError" ? unreadable.code : unreadable._tag).toBe("health-unreadable")
      const running = yield* Effect.flip(forgetGateway(config.mqtt, "main", wait, { dryRun: false }))
      expect(running._tag === "FleetError" ? running.code : running._tag).toBe("gateway-online")
      const dry = yield* forgetGateway(config.mqtt, "old", wait, { dryRun: true })
      expect(dry).toMatchObject({ gateway: "s/b/old", was: "offline", cleared: [], points: 1 })
      expect(dry.wouldClear).toEqual(["s/b/$gateway/old/health", "s/b/attic/temp/$meta"])
      const forgotten = yield* forgetGateway(config.mqtt, "old", wait, { dryRun: false })
      expect(forgotten.cleared).toEqual(["s/b/$gateway/old/health", "s/b/attic/temp/$meta"])
      expect(forgotten.notCleared).toEqual(["s/b/cellar/temp/$meta"])
      expect(formatForgotten(forgotten)).toContain("1 retained $meta under s/b name no gateway")
      expect(formatForgotten(forgotten)).toContain(
        "forgot s/b/old: cleared its retained health and the $meta of 1 point"
      )
      const after = yield* gatewayPoints(config.mqtt, "main", wait)
      expect(after.points.map((point) => point.topic)).toEqual(["s/b/room/temp"])
      expect((yield* listGateways(config.mqtt, wait)).gateways.map((gateway) => gateway.name)).toEqual([
        "s/b/main",
        "s/b/newer"
      ])
    }).pipe(Effect.scoped)
  )
})

describe("refusals", () => {
  it.live("fails with subscribe-refused when the broker's rules refuse the health topics", () =>
    Effect.gen(function* () {
      const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
      const control = makeBrokerControl()
      // An ACL that allows one depth only (v1/+/+/…) still lists; one that refuses every depth fails.
      const depths = healthFilters({ id: "+" })
      for (const filter of depths.filter((each) => each !== "+/+/+/$gateway/+/health"))
        control.refusedFilters.add(filter)
      yield* serveMqtt(server, control).pipe(Effect.forkScoped)
      const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
      const settings = yield* brokerSettings(`mqtt://127.0.0.1:${port}`, undefined)
      expect((yield* listGateways(settings, "200 millis")).gateways).toEqual([])
      control.refusedFilters.add("+/+/+/$gateway/+/health")
      const error = yield* Effect.flip(listGateways(settings, "200 millis"))
      expect(error._tag === "FleetError" ? error.code : error._tag).toBe("subscribe-refused")
    }).pipe(Effect.scoped)
  )

  it.effect("checks the kept broker with --username before it dials, and not without a login", () =>
    Effect.gen(function* () {
      const saved = process.env["OT_GATEWAY_BROKER_URL"]
      delete process.env["OT_GATEWAY_BROKER_URL"]
      try {
        const withLogin = yield* Effect.flip(
          fleetBroker({ broker: "mqtt://other:1883", username: "viewer", config: "x.json" })
        )
        expect(withLogin._tag === "FleetError" ? withLogin.code : withLogin._tag).toBe("broker-password-held")
        expect(
          yield* fleetBroker({ broker: "mqtt://other:1883", username: undefined, config: "x.json" })
        ).toMatchObject({
          url: "mqtt://other:1883"
        })
      } finally {
        if (saved !== undefined) process.env["OT_GATEWAY_BROKER_URL"] = saved
      }
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("refuses --username without --broker, and calls unreadable health unreadable, not offline", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(fleetBroker({ broker: undefined, username: "viewer", config: "x.json" }))
      expect(error._tag).toBe("UsageMistake")
      const odd = gatewayOf(healthOf("s/b/odd", JSON.stringify({ status: "rebooting" })))
      expect(odd === undefined ? undefined : statusFailure(odd)?.code).toBe("health-unreadable")
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
