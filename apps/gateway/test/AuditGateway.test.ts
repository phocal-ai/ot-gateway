/**
 * The audit log of a whole gateway, over real HTTP and a real file: a save from the page names who made it, a save
 * that does not start is kept as failed, a config edited in the file is found at the next start, a restart and a stop
 * are entries, and `ot-gateway audit` reads it all, writes it to a file and checks that file again.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { EDIT_HEADER, EDIT_HEADER_VALUE } from "@ot-gateway/api"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Effect, Fiber, FileSystem, Result, Schema } from "effect"
import { TestConsole } from "effect/testing"
import { createServer } from "node:net"
import { AUDIT_FILE } from "../src/Audit.ts"
import { auditReport, verifyAuditFile } from "../src/AuditReport.ts"
import { runGateway } from "../src/Gateway.ts"
import { configFileSource } from "../src/LoadConfig.ts"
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

const everything = { since: "all", sinceMs: Number.POSITIVE_INFINITY, force: false }

/** What the command printed since the last look, as its last line. */
const lastPrinted = Effect.map(TestConsole.logLines, (lines) => String(lines.at(-1)))

describe("the audit log of a running gateway", () => {
  it.effect("tells who changed what, across a restart, and is handed over as a file that can be checked", () =>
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
      expect((yield* send(port, "PUT", "/api/config/file", { text: "" }, "http://evil.example")).status).toBe(403)
      yield* Fiber.interrupt(first)
      yield* fs.writeFileString(path, configText(port, { max: 30 }))
      const second = yield* start

      const target = { url: `http://127.0.0.1:${port}` }
      const asked = { url: target.url }
      const ask = (options: { readonly json: boolean; readonly output?: string }) =>
        Effect.flatMap(Effect.context<FileSystem.FileSystem>(), (context) =>
          whileTimePasses(() =>
            Effect.runPromiseWith(context)(Effect.result(auditReport(target, { ...everything, asked, ...options })))
          )
        )
      const audit = (options: { readonly json: boolean; readonly output?: string }) =>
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
      // The next command asks the gateway this one was told to.
      expect(yield* lastPrinted).toContain(`ot-gateway audit --since all --output audit.csv --url ${target.url}`)

      const file = `${folder}/audit.json`
      yield* audit({ json: false, output: file })
      expect(yield* lastPrinted).toContain("8 entries of s/b gateway main")
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600)
      yield* verifyAuditFile(file, false)
      expect(yield* lastPrinted).toBe(`${file}: 8 entries, none changed and none missing in between`)
      yield* fs.writeFileString(file, (yield* fs.readFileString(file)).replace("(15 to 28)", "(15 to 20)"))
      expect(yield* Effect.flip(verifyAuditFile(file, false))).toMatchObject({ code: "audit-broken" })
      yield* audit({ json: false, output: `${folder}/audit.csv` })
      const rows = (yield* fs.readFileString(`${folder}/audit.csv`)).trim().split(/\r?\n/)
      expect(rows).toHaveLength(9)
      expect(rows[0]).toContain("time,category,type,result,via,address")
      yield* Fiber.interrupt(second)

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
})
