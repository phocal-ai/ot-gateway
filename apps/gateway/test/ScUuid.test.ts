/** The BACnet/SC device UUID a gateway keeps when its config names none. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Logger } from "effect"
import { gatewayScUuid, SC_UUID_SUFFIX } from "../src/ScUuid.ts"

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/

const configFor = (folder: string | undefined, own?: string, file = "buffer.sqlite") =>
  parseConfig(
    JSON.stringify({
      id: "main",
      site: "home",
      building: "pi",
      mqtt: { url: "mqtt://10.0.0.2:1883" },
      ...(folder === undefined ? {} : { buffer: { path: `${folder}/${file}` } }),
      bacnet: {
        sc: {
          primaryHubUri: "wss://10.0.0.9:47443",
          caFile: "ca.pem",
          certFile: "cert.pem",
          keyFile: "key.pem",
          ...(own === undefined ? {} : { uuid: own })
        }
      },
      devices: []
    })
  )

describe("gatewayScUuid", () => {
  it.effect("draws one once, keeps it for this user alone, and gives two gateways of one name different ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const config = yield* configFor(folder)
      const drawn = yield* gatewayScUuid(config)
      expect(drawn).toMatch(uuid)
      expect(yield* gatewayScUuid(config)).toBe(drawn)
      const file = `${folder}/buffer.sqlite${SC_UUID_SUFFIX}`
      expect((yield* fs.stat(file)).mode & 0o077).toBe(0)
      expect(yield* gatewayScUuid(yield* configFor(yield* fs.makeTempDirectoryScoped()))).not.toBe(drawn)
      // Another gateway with its outbox in the same folder.
      expect(yield* gatewayScUuid(yield* configFor(folder, undefined, "annex.sqlite"))).not.toBe(drawn)
      // A file that holds none (cut short by a power cut) gets a new one.
      yield* fs.writeFileString(file, "0f1e")
      const again = yield* gatewayScUuid(config)
      expect(again).toMatch(uuid)
      expect(yield* gatewayScUuid(config)).toBe(again)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("takes the configured one, and warns when it can keep none", () => {
    const lines: Array<string> = []
    const logger = Logger.layer([Logger.make((options) => void lines.push(String(options.message)))])
    return Effect.gen(function* () {
      const own = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"
      expect(yield* gatewayScUuid(yield* configFor("/nowhere", own))).toBe(own)
      expect(lines).toHaveLength(0)
      yield* gatewayScUuid(yield* configFor(undefined))
      yield* gatewayScUuid(yield* configFor("/proc/nowhere"))
      expect(lines.filter((line) => line.includes("bacnet.sc.uuid"))).toHaveLength(2)
    }).pipe(Effect.provide([logger, NodeServices.layer]))
  })
})
