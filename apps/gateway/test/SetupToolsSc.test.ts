/**
 * The status page's device test on a BACnet/SC device: read once through a simulated hub, as a node of its own, and
 * the hub's reason with what to check when the hub does not take it (the in-memory network under virtual time).
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { makeConfigEditor } from "../src/ConfigEditor.ts"
import { makePageSecrets } from "../src/PageSecrets.ts"
import { makeSetupTools } from "../src/SetupTools.ts"
import { room, sc, startSite } from "./support/ScSite.ts"

const text = JSON.stringify({
  site: "home",
  building: "pi",
  mqtt: { url: "mqtt://127.0.0.1" },
  bacnet: { sc },
  devices: [room()]
})

/** The page's tools on a temporary config holding `text`, on `memory` from 10.0.0.1. */
const toolsOn = (memory: ReturnType<typeof makeMemoryNetwork>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const path = `${directory}/ot-gateway.json`
    yield* fs.writeFileString(path, text)
    const running = yield* parseConfig(text)
    const editor = yield* makeConfigEditor({
      file: { path, resolve: (config) => config },
      bindAddress: "127.0.0.1",
      running: () => running,
      secrets: yield* makePageSecrets({ configPath: path }),
      apply: () => Effect.die(new Error("the test saves nothing"))
    })
    return yield* makeSetupTools({ editor, configPath: path, running: () => running, network: memory.host("10.0.0.1") })
  })

describe("the status page's device test on BACnet/SC", () => {
  it.effect("reads the device through the hub", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      const tools = yield* toolsOn(memory)
      const testing = yield* tools.testRead(text, 0, undefined).pipe(Effect.forkChild)
      for (let i = 0; i < 150; i++) yield* TestClock.adjust("100 millis")
      const result = yield* Fiber.join(testing)
      expect(result).toMatchObject({ device: "room", protocol: "bacnet-sc", ok: true })
      expect(result.points.map((point) => [point.id, point.value])).toEqual([
        ["supply-temp", 18.5],
        ["setpoint", 21]
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("says why when the hub does not take the test", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const tools = yield* toolsOn(memory)
      const testing = yield* tools.testRead(text, 0, undefined).pipe(Effect.forkChild)
      for (let i = 0; i < 150; i++) yield* TestClock.adjust("100 millis")
      const result = yield* Fiber.join(testing)
      expect(result.ok).toBe(false)
      expect(result.error).toMatchObject({ reason: "connection" })
      expect(result.error?.message).toContain("the BACnet/SC hub did not take the test")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
