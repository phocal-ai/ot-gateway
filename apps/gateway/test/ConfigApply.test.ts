/**
 * A config saved from the status page runs without a restart: over real HTTP, against a gateway on an in-memory
 * network. A save the gateway cannot start is rolled back (the previous config runs, the file holds it again), a
 * value buffered before an apply still reaches the broker after it, and a write that is not the page's own is
 * refused before it gets anywhere.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { EDIT_HEADER, EDIT_HEADER_VALUE } from "@ot-gateway/api"
import { makeBacnetNetwork } from "@ot-gateway/bacnet"
import { BacnetSettings, makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { type BrokerControl, makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Clock, Effect, Exit, Fiber, FileSystem, Schema, Scope } from "effect"
import { createServer } from "node:net"
import { etagOf, makeConfigStore } from "../src/ConfigStore.ts"
import { runGateway } from "../src/Gateway.ts"
import { configFileSource } from "../src/LoadConfig.ts"
import { settle, whileTimePasses } from "./support/VirtualTime.ts"

const BROKER = "10.0.0.2"

const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const decodeObject = Schema.decodeUnknownSync(JsonObject)
const decodeEvents = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.String })))
const decodeBacnetSettings = Schema.decodeUnknownSync(BacnetSettings)
const decodeValue = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ ts: Schema.Number })))

/** A port nothing listens on right now. */
const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const probe = createServer()
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address()
        probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
      })
    })
)

/** A BACnet device nobody answers for: enough for the gateway to open its BACnet/IP port. */
const ahu = {
  protocol: "bacnet-ip",
  id: "ahu",
  deviceInstance: 2001,
  address: "10.0.2.1",
  points: [{ id: "supply-temp", name: "Supply temperature", objectType: "analog-input", instance: 1 }]
}

const configText = (
  port: number,
  changes: {
    site?: string
    id?: string
    clientId?: string
    passwordEnv?: string
    buffer?: string
    broker?: string
    /** The `bacnet` block, and a BACnet device with it. */
    bacnet?: Record<string, unknown>
  }
) =>
  `${JSON.stringify(
    {
      site: changes.site ?? "s",
      building: "b",
      ...(changes.id === undefined ? {} : { id: changes.id }),
      mqtt: {
        url: `mqtt://${changes.broker ?? BROKER}:1883`,
        clientId: changes.clientId ?? "gw",
        ...(changes.passwordEnv === undefined ? {} : { passwordEnv: changes.passwordEnv })
      },
      buffer: { path: changes.buffer ?? "./buffer.sqlite" },
      status: { port, webRoot: "/nonexistent" },
      ...(changes.bacnet === undefined ? {} : { bacnet: changes.bacnet }),
      devices: [
        {
          protocol: "simulator",
          id: "meter",
          pollIntervalMs: 1000,
          points: [{ id: "power", name: "Power", waveform: "ramp", min: 0, max: 1000, periodSeconds: 1000 }]
        },
        ...(changes.bacnet === undefined ? [] : [ahu])
      ]
    },
    null,
    2
  )}\n`

interface Reply {
  readonly status: number
  readonly body: Record<string, unknown>
}

const call = (port: number, method: string, path: string, init: { body?: unknown; headers?: Record<string, string> }) =>
  whileTimePasses(async (): Promise<Reply> => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "content-type": "application/json", ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
    })
    const text = await response.text()
    return { status: response.status, body: text === "" ? {} : decodeObject(text) }
  })

const pageHeaders = (port: number) => ({ origin: `http://127.0.0.1:${port}`, [EDIT_HEADER]: EDIT_HEADER_VALUE })

/** A gateway started from `ot-gateway.json` in a folder of its own, with its status page on a free port. */
const startGateway = (options: {
  readonly brokerUp: boolean
  readonly bacnet?: Record<string, unknown>
  readonly passwordEnv?: string
  /** A page save of this very config was cut off, and the start could not take it back: its `.pending` is there. */
  readonly cutOffSave?: boolean
  /** Another program on the machine holds the BACnet/IP port. */
  readonly bacnetPortTaken?: boolean
  /** The folder a gateway before this one left, with its config: this one starts in it, as `ot-gateway run` does. */
  readonly leftFolder?: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = options.leftFolder ?? (yield* fs.makeTempDirectoryScoped())
    const path = `${folder}/ot-gateway.json`
    const port = yield* freePort
    if (options.leftFolder === undefined) {
      yield* fs.writeFileString(
        path,
        configText(port, {
          ...(options.bacnet === undefined ? {} : { bacnet: options.bacnet }),
          ...(options.passwordEnv === undefined ? {} : { passwordEnv: options.passwordEnv })
        })
      )
    } else {
      yield* (yield* makeConfigStore(path)).recoverPending
    }
    if (options.cutOffSave === true) {
      const etag = etagOf(yield* fs.readFileString(path))
      yield* fs.writeFileString(`${path}.pending`, JSON.stringify({ etag, previous: "the config before" }))
    }
    const network = makeMemoryNetwork()
    const control = makeBrokerControl()
    const startBroker = Effect.gen(function* () {
      const server = yield* network.listen(BROKER, 1883)
      yield* serveMqtt(server, control).pipe(Effect.forkScoped)
    })
    if (options.brokerUp) yield* startBroker
    if (options.bacnetPortTaken === true) {
      const other = yield* network.host("10.0.0.1").udp({ address: "0.0.0.0", port: decodeBacnetSettings({}).port })
      yield* other.reader
    }
    const source = yield* configFileSource(path)
    const config = source.resolve(yield* parseConfig(yield* fs.readFileString(path)))
    const running = yield* runGateway(config, { network: network.host("10.0.0.1"), configFile: source }).pipe(
      Effect.forkScoped
    )
    yield* settle(10)
    return { fs, folder, path, port, control, startBroker, running, network }
  })

const read = (port: number) => call(port, "GET", "/api/config/file", {})

const save = (port: number, text: string, etag: unknown) =>
  call(port, "PUT", "/api/config/file", { body: { text, etag }, headers: pageHeaders(port) })

const eventTypes = (port: number) =>
  Effect.map(call(port, "GET", "/api/events", {}), (reply) =>
    decodeEvents(reply.body["events"]).map((event) => event.type)
  )

const topicsUnder = (control: BrokerControl, prefix: string) =>
  control.messages.filter((message) => message.topic.startsWith(prefix))

/** How many of the values read before `until` have reached the broker, each counted once. */
const deliveredFrom = (control: BrokerControl, until: number) =>
  new Set(
    topicsUnder(control, "v1/s/b/meter/power")
      .filter((message) => !message.topic.endsWith("$meta"))
      .map((message) => decodeValue(message.payload).ts)
      .filter((ts) => ts < until)
  ).size

/** A variable no environment sets, so the gateway starts without its broker password. */
const PASSWORD_VARIABLE = "OT_GATEWAY_TEST_PAGE_PASSWORD"

const saveWithPassword = (port: number, text: string, etag: unknown, password: string) =>
  call(port, "PUT", "/api/config/file", { body: { text, etag, password }, headers: pageHeaders(port) })

describe("a page save that was cut off, and that a start on a full disk could not take back", () => {
  it.effect("is taken back by a later start until the broker has taken the connection, then not any more", () =>
    Effect.gen(function* () {
      const { fs, path, startBroker, running } = yield* startGateway({ brokerUp: false, cutOffSave: true })
      // It runs, but an apply would have failed: the next start still has to find what to go back to.
      yield* settle(60)
      expect(yield* fs.exists(`${path}.pending`)).toBe(true)
      yield* startBroker
      yield* settle(60)
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("is still taken back while the BACnet/IP port does not open", () =>
    Effect.gen(function* () {
      const { fs, path, control, running } = yield* startGateway({
        brokerUp: true,
        cutOffSave: true,
        bacnet: {},
        bacnetPortTaken: true
      })
      yield* settle(60)
      expect(control.connects.length).toBeGreaterThan(0)
      expect(yield* fs.exists(`${path}.pending`)).toBe(true)
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("the broker password set from the status page", () => {
  it.effect("starts without it, says so, and connects once the page sets it", () =>
    Effect.gen(function* () {
      const { fs, folder, path, port, control, running } = yield* startGateway({
        brokerUp: true,
        passwordEnv: PASSWORD_VARIABLE
      })
      const text = configText(port, { passwordEnv: PASSWORD_VARIABLE })
      // No password yet: the gateway runs, its page answers, and the broker card says why there is no connection.
      expect(control.connects).toHaveLength(0)
      const before = yield* call(port, "GET", "/api/status?points=none", {})
      expect(before.body["broker"]).toMatchObject({
        connected: false,
        lastError: expect.stringContaining(`${PASSWORD_VARIABLE} is not set`)
      })
      const edit = yield* call(port, "GET", "/api/config/edit", {})
      expect(edit.body).toMatchObject({
        password: { variable: PASSWORD_VARIABLE, set: false },
        envFile: `${folder}/ot-gateway.env`
      })
      const file = yield* read(port)
      const saved = yield* saveWithPassword(port, text, file.body["etag"], "s3cret word")
      expect(saved.status).toBe(200)
      expect(saved.body).toMatchObject({ etag: file.body["etag"], applied: { changes: ["broker password changed"] } })
      // The config file is as it was (no backup of the same text), the env file has the password, the owner's alone.
      expect(yield* fs.readFileString(path)).toBe(text)
      expect(yield* fs.exists(`${path}.bak`)).toBe(false)
      expect(yield* fs.readFileString(`${folder}/ot-gateway.env`)).toBe(`${PASSWORD_VARIABLE}='s3cret word'\n`)
      expect((yield* fs.stat(`${folder}/ot-gateway.env`)).mode & 0o777).toBe(0o600)
      expect(control.connects.at(-1)).toMatchObject({ clientId: "gw", hasPassword: true })
      const after = yield* call(port, "GET", "/api/config/edit", {})
      expect(after.body).toMatchObject({ password: { variable: PASSWORD_VARIABLE, set: true } })
      const status = yield* call(port, "GET", "/api/status?points=none", {})
      expect(status.body["broker"]).toMatchObject({ connected: true })
      // The password is in no answer and no log line.
      const logs = yield* call(port, "GET", "/api/logs", {})
      expect(JSON.stringify([saved.body, after.body, status.body, logs.body])).not.toContain("s3cret")
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("takes a password the broker refuses back: the file and the running gateway as before", () =>
    Effect.gen(function* () {
      const { fs, folder, port, control, running } = yield* startGateway({
        brokerUp: true,
        passwordEnv: PASSWORD_VARIABLE
      })
      const text = configText(port, { passwordEnv: PASSWORD_VARIABLE })
      const file = yield* read(port)
      const first = yield* saveWithPassword(port, text, file.body["etag"], "right")
      expect(first.status).toBe(200)
      // Bad user name or password (MQTT 5 §3.2.2.2).
      control.connackReason = 0x86
      const refused = yield* saveWithPassword(port, text, file.body["etag"], "wrong")
      expect(refused.status).toBe(422)
      expect(refused.body).toMatchObject({
        _tag: "ConfigApplyFailed",
        message: expect.stringMatching(/bad user name or password.*The broker password is the one from before again/s)
      })
      expect(yield* fs.readFileString(`${folder}/ot-gateway.env`)).toBe(`${PASSWORD_VARIABLE}=right\n`)
      // The previous config dials again with the previous password once the broker takes logins again.
      control.connackReason = 0
      yield* settle(40)
      const status = yield* call(port, "GET", "/api/status?points=none", {})
      expect(status.body["broker"]).toMatchObject({ connected: true })
      expect(JSON.stringify(refused.body)).not.toContain("wrong")
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("names the password variable with the password, on a gateway that had no login", () =>
    Effect.gen(function* () {
      const { fs, folder, path, port, control, running } = yield* startGateway({ brokerUp: true })
      const file = yield* read(port)
      const text = configText(port, { passwordEnv: "MQTT_PASSWORD" })
      // Without a password in the same save, another variable is still refused.
      expect((yield* save(port, text, file.body["etag"])).status).toBe(400)
      const checked = yield* call(port, "POST", "/api/config/check", {
        body: { text, withPassword: true },
        headers: pageHeaders(port)
      })
      expect(checked.body).toMatchObject({ valid: true })
      // Only under the usual name: any other would let a save set that variable for the next start.
      for (const variable of ["NODE_OPTIONS", "OT_GATEWAY_EDIT_TOKEN", PASSWORD_VARIABLE]) {
        const other = yield* saveWithPassword(port, configText(port, { passwordEnv: variable }), file.body["etag"], "x")
        expect(other.status).toBe(400)
        expect(other.body).toMatchObject({ _tag: "ConfigInvalid", issues: [{ path: ["mqtt", "passwordEnv"] }] })
      }
      expect(yield* fs.exists(`${folder}/ot-gateway.env`)).toBe(false)
      const saved = yield* saveWithPassword(port, text, file.body["etag"], "pw")
      expect(saved.status).toBe(200)
      expect(saved.body).toMatchObject({ applied: { changes: ["broker: passwordEnv", "broker password changed"] } })
      expect(yield* fs.readFileString(path)).toBe(text)
      expect(yield* fs.readFileString(`${folder}/ot-gateway.env`)).toBe("MQTT_PASSWORD=pw\n")
      expect(control.connects.at(-1)).toMatchObject({ hasPassword: true })
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a password an env file cannot hold, before anything is written", () =>
    Effect.gen(function* () {
      const { fs, folder, port, running } = yield* startGateway({ brokerUp: true, passwordEnv: PASSWORD_VARIABLE })
      const file = yield* read(port)
      const text = configText(port, { passwordEnv: PASSWORD_VARIABLE })
      const refused = yield* saveWithPassword(port, text, file.body["etag"], "it's")
      expect(refused.status).toBe(400)
      expect(refused.body).toMatchObject({ _tag: "ConfigInvalid", issues: [{ path: ["mqtt", "password"] }] })
      expect(yield* fs.exists(`${folder}/ot-gateway.env`)).toBe(false)
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("tests the broker with a typed password and keeps it nowhere", () =>
    Effect.gen(function* () {
      const { fs, folder, port, control, running } = yield* startGateway({
        brokerUp: true,
        passwordEnv: PASSWORD_VARIABLE
      })
      const text = configText(port, { passwordEnv: PASSWORD_VARIABLE })
      const unset = yield* call(port, "POST", "/api/test/broker", { body: { text }, headers: pageHeaders(port) })
      expect(unset.body).toMatchObject({ ok: false, error: expect.stringContaining("is not set") })
      yield* settle(2)
      const tested = yield* call(port, "POST", "/api/test/broker", {
        body: { text, password: "typed" },
        headers: pageHeaders(port)
      })
      expect(tested.body).toMatchObject({ ok: true })
      expect(control.connects.at(-1)).toMatchObject({ hasPassword: true })
      expect(yield* fs.exists(`${folder}/ot-gateway.env`)).toBe(false)
      const edit = yield* call(port, "GET", "/api/config/edit", {})
      expect(edit.body).toMatchObject({ password: { set: false } })
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("applying a config saved from the status page", () => {
  it.effect("runs the saved config without a restart, and keeps the previous file as .bak", () =>
    Effect.gen(function* () {
      const { fs, path, port, control, running } = yield* startGateway({ brokerUp: true })
      const edit = yield* call(port, "GET", "/api/config/edit", {})
      expect(edit.body).toMatchObject({ enabled: true, auth: "none", path })
      const before = yield* read(port)
      expect(before.status).toBe(200)
      expect(control.retainedMessages.has("v1/s/b/meter/power/$meta")).toBe(true)
      // Another gateway's point under the prefix this one leaves: not this gateway's to clear.
      control.retainedMessages.set("v1/s/b/meter/roof-point/$meta", {
        clientId: "roof",
        topic: "v1/s/b/meter/roof-point/$meta",
        payload: JSON.stringify({ name: "x", writable: false, publish: { mode: "sample" }, gateway: "roof" }),
        qos: 0,
        retain: true
      })
      const saved = yield* save(port, configText(port, { site: "t", clientId: "gw-2" }), before.body["etag"])
      expect(saved.status).toBe(200)
      expect(saved.body).toMatchObject({ applied: { changes: ["gateway: site", "broker: clientId"] } })
      expect(yield* fs.readFileString(path)).toBe(configText(port, { site: "t", clientId: "gw-2" }))
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(configText(port, {}))
      // It runs: nothing pending for the next start, and no lock left.
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
      expect(yield* fs.exists(`${path}.lock`)).toBe(false)
      yield* settle(10)
      expect(topicsUnder(control, "v1/t/b/meter/").length).toBeGreaterThan(0)
      // The site moved the prefix: what this gateway left retained under the one before is cleared, another's stays.
      expect([...control.retainedMessages.keys()].filter((topic) => topic.startsWith("v1/s/b/"))).toEqual([
        "v1/s/b/meter/roof-point/$meta"
      ])
      expect(control.connects.map((connect) => connect.clientId)).toContain("gw-2")
      expect(yield* eventTypes(port)).toContain("config-applied")
      const view = yield* call(port, "GET", "/api/status?points=none", {})
      expect(view.body).toMatchObject({ site: "t", building: "b" })
      // The same ETag again: the file changed since, so the save is refused and the page offers to reload.
      const stale = yield* save(port, configText(port, { site: "u" }), before.body["etag"])
      expect(stale.status).toBe(409)
      expect(stale.body).toMatchObject({ _tag: "ConfigConflict", etag: saved.body["etag"] })
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps the running password variable: a save naming another one is refused and the file is unchanged", () =>
    Effect.gen(function* () {
      const { fs, path, port, running } = yield* startGateway({ brokerUp: true })
      const before = yield* read(port)
      const refused = yield* save(port, configText(port, { passwordEnv: "OTHER_VARIABLE" }), before.body["etag"])
      expect(refused.status).toBe(400)
      expect(refused.body).toMatchObject({ _tag: "ConfigInvalid", issues: [{ path: ["mqtt", "passwordEnv"] }] })
      expect(yield* fs.readFileString(path)).toBe(configText(port, {}))
      const checked = yield* call(port, "POST", "/api/config/check", {
        body: { text: configText(port, { passwordEnv: "OTHER_VARIABLE" }) },
        headers: pageHeaders(port)
      })
      expect(checked.body).toMatchObject({ valid: false, issues: [{ path: ["mqtt", "passwordEnv"] }] })
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("rolls a config back that does not start: the previous one runs, the file holds it again", () =>
    Effect.gen(function* () {
      const { fs, path, port, control, running } = yield* startGateway({ brokerUp: true })
      const before = yield* read(port)
      // An outbox under a regular file cannot be created.
      const broken = configText(port, { site: "t", buffer: "./ot-gateway.json/buffer.sqlite" })
      const refused = yield* save(port, broken, before.body["etag"])
      expect(refused.status).toBe(422)
      expect(refused.body).toMatchObject({ _tag: "ConfigApplyFailed" })
      expect(String(refused.body["message"])).toContain("holds the previous config again")
      expect(yield* fs.readFileString(path)).toBe(configText(port, {}))
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
      expect(yield* fs.exists(`${path}.lock`)).toBe(false)
      expect(yield* eventTypes(port)).toContain("config-apply-failed")
      const view = yield* call(port, "GET", "/api/status?points=none", {})
      expect(view.body).toMatchObject({ site: "s", building: "b" })
      const sent = control.messages.length
      yield* settle(10)
      expect(topicsUnder(control, "v1/s/b/meter/").length).toBeGreaterThan(0)
      expect(control.messages.length).toBeGreaterThan(sent)
      expect(topicsUnder(control, "t/")).toEqual([])
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("delivers values buffered before an apply once the broker is back", () =>
    Effect.gen(function* () {
      const { port, control, startBroker, running } = yield* startGateway({ brokerUp: false })
      yield* settle(10)
      const appliedAt = yield* Clock.currentTimeMillis
      const before = yield* read(port)
      // The broker is away: a change that keeps the broker settings applies without waiting for it.
      const saved = yield* save(port, configText(port, { id: "second" }), before.body["etag"])
      expect(saved.status).toBe(200)
      yield* startBroker
      yield* settle(120)
      const delivered = topicsUnder(control, "v1/s/b/meter/power")
        .filter((message) => !message.topic.endsWith("$meta"))
        .map((message) => decodeValue(message.payload).ts)
      expect(delivered.filter((ts) => ts < appliedAt).length).toBeGreaterThanOrEqual(5)
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps the values that wait when a public test broker is saved and does not answer", () =>
    Effect.gen(function* () {
      const { port, running, control, startBroker } = yield* startGateway({ brokerUp: false })
      yield* settle(20)
      const before = yield* read(port)
      const triedAt = yield* Clock.currentTimeMillis
      const refused = yield* save(port, configText(port, { broker: "test.mosquitto.org" }), before.body["etag"])
      expect(refused.status).toBe(422)
      yield* startBroker
      yield* settle(120)
      const delivered = topicsUnder(control, "v1/s/b/meter/power")
        .filter((message) => !message.topic.endsWith("$meta"))
        .map((message) => decodeValue(message.payload).ts)
      expect(delivered.filter((ts) => ts < triedAt).length).toBeGreaterThanOrEqual(5)
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("sends the values that wait when the gateway was killed while a public test broker was applied", () =>
    Effect.gen(function* () {
      const { fs, folder, path, port, running } = yield* startGateway({ brokerUp: false })
      yield* settle(20)
      const before = yield* read(port)
      const triedAt = yield* Clock.currentTimeMillis
      const saving = yield* save(port, configText(port, { broker: "test.mosquitto.org" }), before.body["etag"]).pipe(
        Effect.forkScoped
      )
      yield* settle(5)
      // Still waiting for the new broker. What a kill leaves is the folder as it is now: nothing that runs on a
      // way out (a finalizer, the rollback) has touched the copy.
      expect(saving.pollUnsafe()).toBeUndefined()
      expect(yield* fs.exists(`${path}.pending`)).toBe(true)
      const leftFolder = `${yield* fs.makeTempDirectoryScoped()}/left`
      yield* fs.copy(folder, leftFolder)
      yield* Fiber.interrupt(running)

      const next = yield* startGateway({ brokerUp: true, leftFolder })
      expect(yield* fs.readFileString(next.path)).toBe(configText(port, {}))
      yield* settle(60)
      expect(deliveredFrom(next.control, triedAt)).toBeGreaterThanOrEqual(10)
      yield* Fiber.interrupt(next.running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("sends them once the config names its own broker again, after a run on a public test broker", () =>
    Effect.gen(function* () {
      const first = yield* startGateway({ brokerUp: false })
      yield* settle(20)
      // The read of this very millisecond is still the first run's.
      const until = (yield* Clock.currentTimeMillis) + 1
      yield* Fiber.interrupt(first.running)
      const own = yield* first.fs.readFileString(first.path)

      yield* first.fs.writeFileString(first.path, configText(first.port, { broker: "test.mosquitto.org" }))
      const tried = yield* startGateway({ brokerUp: false, leftFolder: first.folder })
      yield* settle(20)
      const triedUntil = yield* Clock.currentTimeMillis
      yield* Fiber.interrupt(tried.running)

      yield* first.fs.writeFileString(first.path, own)
      const back = yield* startGateway({ brokerUp: true, leftFolder: first.folder })
      yield* settle(60)
      expect(deliveredFrom(back.control, until)).toBeGreaterThanOrEqual(10)
      // What was read for the public broker stays in the outbox of its own.
      expect(deliveredFrom(back.control, triedUntil)).toBe(deliveredFrom(back.control, until))
      yield* Fiber.interrupt(back.running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("moves the BACnet/IP socket to a new port in-process, and rolls back a port another program holds", () =>
    Effect.gen(function* () {
      const { fs, path, port, running, network } = yield* startGateway({ brokerUp: true, bacnet: {} })
      const gatewayHost = network.host("10.0.0.1")
      /** Whether a UDP port of the gateway's host can be bound now: free, or held by the gateway. */
      const bindable = (udpPort: number) =>
        makeBacnetNetwork(decodeBacnetSettings({ port: udpPort }), gatewayHost).pipe(
          Effect.scoped,
          Effect.exit,
          Effect.map(Exit.isSuccess)
        )
      expect(yield* bindable(47808)).toBe(false)
      // Another program holds 47830.
      const holder = yield* Scope.make()
      yield* makeBacnetNetwork(decodeBacnetSettings({ port: 47830 }), gatewayHost).pipe(Scope.provide(holder))
      const before = yield* read(port)
      const refused = yield* save(port, configText(port, { bacnet: { port: 47830 } }), before.body["etag"])
      expect(refused.status).toBe(422)
      expect(String(refused.body["message"])).toContain("BACnet/IP port 47830 cannot be opened")
      expect(yield* fs.readFileString(path)).toBe(configText(port, { bacnet: {} }))
      yield* settle(2)
      expect(yield* bindable(47808)).toBe(false)
      yield* Scope.close(holder, Exit.void)

      const again = yield* read(port)
      const saved = yield* save(port, configText(port, { bacnet: { port: 47831 } }), again.body["etag"])
      // The message is in the object so a failure says why the move was refused.
      expect({ status: saved.status, message: saved.body["message"] }).toEqual({ status: 200, message: undefined })
      expect(saved.body).toMatchObject({ applied: { changes: ["BACnet: port"], restartNeeded: [] } })
      expect(yield* bindable(47831)).toBe(false)
      expect(yield* bindable(47808)).toBe(true)
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a write without the page's header, from another origin, or with no origin", () =>
    Effect.gen(function* () {
      const { fs, path, port, running } = yield* startGateway({ brokerUp: true })
      const before = yield* read(port)
      const body = { text: configText(port, { site: "t" }), etag: before.body["etag"] }
      const noHeader = yield* call(port, "PUT", "/api/config/file", {
        body,
        headers: { origin: `http://127.0.0.1:${port}` }
      })
      const foreign = yield* call(port, "PUT", "/api/config/file", {
        body,
        headers: { origin: "http://evil.example", [EDIT_HEADER]: EDIT_HEADER_VALUE }
      })
      const noOrigin = yield* call(port, "PUT", "/api/config/file", {
        body,
        headers: { [EDIT_HEADER]: EDIT_HEADER_VALUE }
      })
      const check = yield* call(port, "POST", "/api/config/check", { body: { text: "{}" } })
      for (const refused of [noHeader, foreign, noOrigin, check]) {
        expect(refused.status).toBe(403)
        expect(refused.body).toMatchObject({ _tag: "EditingDisabled" })
      }
      expect(yield* fs.readFileString(path)).toBe(configText(port, {}))
      // The page's own check gets every issue with its path.
      const checked = yield* call(port, "POST", "/api/config/check", {
        body: { text: JSON.stringify({ site: "Not A Slug", building: "b", mqtt: { url: "x" }, devices: [] }) },
        headers: pageHeaders(port)
      })
      expect(checked.body).toMatchObject({ valid: false, issues: [{ path: ["site"] }, { path: ["mqtt", "url"] }] })
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
