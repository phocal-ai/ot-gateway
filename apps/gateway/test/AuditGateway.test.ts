/**
 * The audit log of a whole gateway, over real HTTP and a real file: a save from the page names who made it, a save
 * that does not start is kept as failed, a config edited in the file is found at the next start, a restart and a stop
 * are entries, and `ot-gateway audit` reads it all and says when it was changed on the disk.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { AuditEntry, AuditPage, EDIT_HEADER, EDIT_HEADER_VALUE } from "@ot-gateway/api"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Effect, Fiber, FileSystem, Result, Schema } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { createServer } from "node:net"
import { DatabaseSync } from "node:sqlite"
import { AUDIT_FILE } from "../src/Audit.ts"
import { auditReport } from "../src/AuditReport.ts"
import { UnderAgent } from "../src/ConfigNote.ts"
import { runGateway } from "../src/Gateway.ts"
import { configFileSource } from "../src/LoadConfig.ts"
import { ThroughMcp } from "../src/Output.ts"
import { setPointCommands } from "../src/PointCommands.ts"
import { settle, whileTimePasses } from "./support/VirtualTime.ts"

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

const BROKER = "10.0.0.2"
const configText = (port: number, options: { readonly max?: number; readonly broker?: string } = {}) =>
  JSON.stringify({
    site: "s",
    building: "b",
    mqtt: { url: `mqtt://${options.broker ?? BROKER}:1883`, clientId: "gw" },
    buffer: { path: "./buffer.sqlite" },
    status: { port, webRoot: "/nonexistent" },
    devices: [
      {
        // Nobody answers for it: the guard refuses the command before it would ask.
        protocol: "modbus-tcp",
        id: "ahu",
        host: "10.0.0.50",
        unitId: 1,
        points: [
          {
            id: "setpoint",
            name: "Setpoint",
            table: "holding",
            address: 1,
            dataType: "int16",
            writable: true,
            limits: { min: 15, max: options.max ?? 25 }
          }
        ]
      }
    ]
  })

const Reply = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const decodeReply = Schema.decodeUnknownSync(Reply)
const decodeAuditPage = Schema.decodeUnknownSync(AuditPage)
const decodeAuditEntry = Schema.decodeUnknownSync(Schema.fromJsonString(AuditEntry))
const decodeRows = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Boolean,
      intact: Schema.Boolean,
      entries: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          result: Schema.String,
          source: Schema.Struct({ via: Schema.String }),
          target: Schema.optionalKey(Schema.String),
          detail: Schema.optionalKey(Schema.String)
        })
      )
    })
  )
)

const send = (port: number, method: string, path: string, body: unknown, origin = `http://127.0.0.1:${port}`) =>
  whileTimePasses(async () => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin,
        [EDIT_HEADER]: EDIT_HEADER_VALUE
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    return { status: response.status, body: decodeReply(await response.text()) }
  })

const everything = { since: "all", sinceMs: Number.POSITIVE_INFINITY }

const limits = (max: number) => expect.stringContaining(`ahu/setpoint (15 to ${max})`)

/** What the command printed since the last look, as its last line. */
const lastPrinted = Effect.map(TestConsole.logLines, (lines) => String(lines.at(-1)))

describe("the audit log of a running gateway", () => {
  it.effect("tells who changed what, across a restart, and that the record was changed on the disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const path = `${folder}/ot-gateway.json`
      const port = yield* freePort
      yield* fs.writeFileString(path, configText(port))
      const network = makeMemoryNetwork()
      yield* serveMqtt(yield* network.listen(BROKER, 1883), makeBrokerControl()).pipe(Effect.forkScoped)
      const source = yield* configFileSource(path)
      const startWith = Effect.fnUntraced(function* (off: boolean) {
        const config = source.resolve(yield* parseConfig(yield* fs.readFileString(path)))
        const running = yield* runGateway(config, {
          network: network.host("10.0.0.1"),
          configFile: source,
          version: "v9.9.9",
          audit: { file: `${folder}/${AUDIT_FILE}`, off }
        }).pipe(Effect.forkScoped)
        yield* settle(10)
        return running
      })
      const start = startWith(false)

      const first = yield* start
      const save = (text: string) =>
        Effect.flatMap(send(port, "GET", "/api/config/file", undefined), ({ body }) =>
          send(port, "PUT", "/api/config/file", { text, etag: body["etag"] })
        )
      expect((yield* save(configText(port, { max: 28 }))).status).toBe(200)
      yield* settle(4)
      expect((yield* save(configText(port, { broker: "10.0.0.99" }))).status).toBe(422)
      yield* settle(10)
      const refused = yield* send(port, "POST", "/api/test/write", { device: "ahu", point: "setpoint", value: 99 })
      expect(refused.body).toMatchObject({ status: "rejected", reason: "out-of-range" })
      // Entries of one millisecond have no order between two of the logs.
      yield* TestClock.adjust("1 second")
      expect((yield* send(port, "PUT", "/api/config/file", { text: "" }, "http://evil.example")).status).toBe(403)
      yield* TestClock.adjust("1 second")
      yield* Fiber.interrupt(first)
      yield* fs.writeFileString(path, configText(port, { max: 30 }))
      const second = yield* start

      const target = { url: `http://127.0.0.1:${port}` }
      const asked = { url: target.url }
      const ask = (options: { readonly json: boolean }) =>
        Effect.flatMap(Effect.context<FileSystem.FileSystem>(), (context) =>
          whileTimePasses(() =>
            Effect.runPromiseWith(context)(Effect.result(auditReport(target, { ...everything, asked, ...options })))
          )
        )
      const audit = (options: { readonly json: boolean }) =>
        Effect.map(ask(options), (result) => expect(Result.isSuccess(result)).toBe(true))
      yield* audit({ json: true })
      const report = decodeRows(yield* lastPrinted)
      expect([report.ok, report.intact]).toEqual([true, true])
      expect(report.entries.map(({ type, result, source: { via } }) => `${type} ${result} ${via}`)).toEqual([
        "gateway-started ok gateway",
        "config-changed ok this-machine",
        "config-changed failed this-machine",
        "command refused this-machine",
        "change-refused refused this-machine",
        "gateway-stopped ok gateway",
        "gateway-started ok gateway",
        "config-changed ok file"
      ])
      const details = report.entries.map(({ detail }) => detail)
      expect(details[0]).toBe("version v9.9.9")
      expect(details[1]).toContain("write limits changed: ahu/setpoint (15 to 28)")
      expect(details[2]).toContain("did not start, so the previous config was put back")
      expect(details[3]).toContain("out-of-range")
      expect(details[7]).toContain("write limits changed: ahu/setpoint (15 to 30)")

      yield* audit({ json: false })
      expect(yield* lastPrinted).toContain("8 entries, none changed and none missing in between")

      // Somebody edits the record on the disk: reading it says so.
      yield* Fiber.interrupt(second)
      const edit = (before: string, after: string) => {
        const database = new DatabaseSync(`${folder}/${AUDIT_FILE}`)
        database.exec(`UPDATE entries SET record = replace(record, '${before}', '${after}')`)
        database.close()
      }
      edit("(15 to 28)", "(15 to 20)")
      const changed = yield* start
      const broken = yield* ask({ json: false })
      expect(Result.isFailure(broken) ? broken.failure : undefined).toMatchObject({ code: "audit-broken" })
      yield* Fiber.interrupt(changed)
      edit("(15 to 20)", "(15 to 28)")

      const third = yield* startWith(true)
      const refusedAnswer = yield* ask({ json: false })
      expect(Result.isFailure(refusedAnswer) ? refusedAnswer.failure : undefined).toMatchObject({
        code: "audit-off",
        next: `ot-gateway logs --level warn --since all --url ${target.url}`
      })
      yield* Fiber.interrupt(third)
      yield* start
      yield* audit({ json: true })
      expect(decodeRows(yield* lastPrinted).entries.map(({ type }) => type)).toContain("audit-log-off")
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, TestConsole.layer]))
  )

  it.effect("has a change of the config file when it is made, and what made it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const path = `${folder}/ot-gateway.json`
      const port = yield* freePort
      yield* fs.writeFileString(path, configText(port))
      const network = makeMemoryNetwork()
      yield* serveMqtt(yield* network.listen(BROKER, 1883), makeBrokerControl()).pipe(Effect.forkScoped)
      const source = yield* configFileSource(path)
      const start = Effect.gen(function* () {
        const config = source.resolve(yield* parseConfig(yield* fs.readFileString(path)))
        const running = yield* runGateway(config, {
          network: network.host("10.0.0.1"),
          configFile: source,
          version: "v9.9.9",
          audit: { file: `${folder}/${AUDIT_FILE}`, off: false }
        }).pipe(Effect.forkScoped)
        yield* settle(10)
        return running
      })
      const set = (max: number) =>
        setPointCommands(path, { device: "ahu", point: "setpoint" }, { allow: true, min: 15, max }, { dryRun: false })
      const changes = Effect.gen(function* () {
        const page = yield* whileTimePasses(async () => {
          const response = await fetch(`http://127.0.0.1:${port}/api/audit?log=changes`)
          return decodeAuditPage(await response.json())
        })
        return page.entries.map(({ record }) => {
          const { type, result, source: from, detail } = decodeAuditEntry(record)
          return [type, result, from.via, detail]
        })
      })

      const first = yield* start
      yield* set(26)
      yield* settle(25)
      yield* set(27).pipe(Effect.provideService(UnderAgent, true))
      yield* settle(25)
      // A save from the page is applied at once: the entry it has always had, and no other.
      const { body } = yield* send(port, "GET", "/api/config/file", undefined)
      const saved = yield* send(port, "PUT", "/api/config/file", {
        text: configText(port, { max: 28 }),
        etag: body["etag"]
      })
      expect(saved.status).toBe(200)
      yield* settle(25)
      yield* set(27).pipe(Effect.provideService(UnderAgent, true))
      yield* settle(25)
      const byAgent = yield* fs.readFileString(path)
      yield* fs.writeFileString(path, "{")
      yield* settle(50)
      // The agent's text again, put back by hand: not the agent's doing.
      yield* fs.writeFileString(path, byAgent)
      yield* settle(25)
      yield* fs.writeFileString(path, configText(port, { max: 29 }))
      yield* settle(25)
      // Back to the config that runs, on the page: nothing to apply, and still a change of the file.
      const now = yield* send(port, "GET", "/api/config/file", undefined)
      yield* send(port, "PUT", "/api/config/file", { text: configText(port, { max: 28 }), etag: now.body["etag"] })
      yield* settle(25)
      yield* set(30).pipe(Effect.provideService(ThroughMcp, true))
      yield* settle(25)
      const edited = [
        ["config-edited", "ok", "command-line", limits(26)],
        ["config-edited", "ok", "ai-agent", limits(27)],
        ["config-changed", "ok", "this-machine", limits(28)],
        ["config-edited", "ok", "ai-agent", limits(27)],
        ["config-edited", "failed", "file", expect.stringContaining("not a valid config")],
        ["config-edited", "ok", "file", "a valid config again"],
        ["config-edited", "ok", "file", limits(29)],
        ["config-edited", "ok", "status-page", limits(28)],
        ["config-edited", "ok", "ai-agent", limits(30)]
      ]
      expect(yield* changes).toEqual(edited)

      yield* Fiber.interrupt(first)
      yield* start
      yield* settle(25)
      expect(yield* changes).toEqual([...edited, ["config-changed", "ok", "ai-agent", limits(30)]])
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, TestConsole.layer]))
  )
})
