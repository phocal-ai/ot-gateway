/** What the running gateway notes of its config file, on a real file under virtual time. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { type GatewayConfig, parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Result } from "effect"
import type { AuditInput } from "../src/Audit.ts"
import { UnderAgent } from "../src/ConfigNote.ts"
import { makeConfigStore } from "../src/ConfigStore.ts"
import { savedVia, watchConfigFile } from "../src/ConfigWatch.ts"
import { settle } from "./support/VirtualTime.ts"

const withPoints = (writable: boolean, devices = 1) =>
  JSON.stringify({
    site: "plant",
    building: "hall-a",
    mqtt: { url: "mqtt://10.0.0.9:1883" },
    devices: Array.from({ length: devices }, (_, index) => ({
      protocol: "modbus-tcp",
      id: `meter-${index}`,
      host: "10.0.0.50",
      unitId: index + 1,
      points: [
        {
          id: "setpoint",
          name: "Setpoint",
          table: "holding",
          address: 1,
          dataType: "int16",
          ...(writable && index === 0 ? { writable: true, limits: { min: 15, max: 25 } } : {})
        }
      ]
    }))
  })

const watched = Effect.fnUntraced(function* (path: string, running: GatewayConfig) {
  const entries: Array<AuditInput> = []
  const source = { path, resolve: (config: GatewayConfig) => config }
  yield* watchConfigFile(source, () => running, { record: (entry) => entries.push(entry) }).pipe(Effect.forkScoped)
  yield* settle(1)
  return entries
})

/** The file at a time of its own: two writes of a test can fall into one millisecond. */
const write = Effect.fnUntraced(function* (path: string, text: string, second: number) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(path, text)
  yield* fs.utimes(path, new Date(second * 1000), new Date(second * 1000))
})

describe("watching the config file", () => {
  it.effect("sees a config that is a link to a file elsewhere, and says the writes first", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const [folder, elsewhere] = [yield* fs.makeTempDirectoryScoped(), yield* fs.makeTempDirectoryScoped()]
      const [path, target] = [`${folder}/ot-gateway.json`, `${elsewhere}/real.json`]
      yield* write(target, withPoints(false), 1)
      yield* fs.symlink(target, path)
      const entries = yield* watched(path, yield* parseConfig(withPoints(false)))
      yield* write(target, withPoints(true, 200), 2)
      yield* settle(20)
      expect(entries).toMatchObject([
        { result: "ok", source: { via: "file" }, detail: expect.stringMatching(/^writes allowed: meter-0\/setpoint/) }
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("says who made the save that held, not the one refused after it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = `${yield* fs.makeTempDirectoryScoped()}/ot-gateway.json`
      yield* write(path, withPoints(false), 1)
      const entries = yield* watched(path, yield* parseConfig(withPoints(false)))
      const store = yield* makeConfigStore(path)
      const { etag } = yield* store.read
      yield* store.save(withPoints(false, 2), etag).pipe(Effect.provideService(UnderAgent, true))
      expect(Result.isFailure(yield* Effect.result(store.save(withPoints(false, 3), etag)))).toBe(true)
      expect(yield* savedVia(path)).toBe("ai-agent")
      yield* settle(20)
      expect(entries).toMatchObject([{ source: { via: "ai-agent" }, detail: "device meter-1 added" }])

      // The same text put back by hand is not the agent's doing.
      const saved = yield* fs.readFileString(path)
      yield* write(path, withPoints(false), 2)
      yield* settle(20)
      yield* write(path, saved, 3)
      yield* settle(20)
      expect(entries.map(({ source }) => source.via)).toEqual(["ai-agent", "file", "file"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
